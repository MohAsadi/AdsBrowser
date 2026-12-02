import type { IncomingMessage, ServerResponse } from 'node:http';
import { CdpClient } from '../../automation/cdp.js';
import { checkProxy } from '../../proxy/check.js';
import { DiagnosticsHistory } from '../../diagnostics/history.js';
import { buildExpected } from '../../diagnostics/expected.js';
import { DiagnosticsError, runDiagnosis, type DiagConn } from '../../diagnostics/run.js';
import type { ExtCtx } from '../ext.js';
import { HttpError } from '../http.js';
import { makeProxyGuard, UUID } from '../profiles/common.js';
import { bad, bool, exact, obj, oneOf } from '../validate.js';

/**
 * POST /v1/profiles/:id/diagnose {ipCheck?}              run "Check this profile" (the profile must be running: 409 otherwise)
 * GET  /v1/profiles/:id/diagnose/reports                 last 20 reports of this profile (no secrets; stored encrypted)
 * GET  /v1/diagnose/checkers                             the external checker sites the UI may offer (id, label, host)
 * POST /v1/profiles/:id/diagnose/open-checker {checker, acknowledgePrivacy:true}   opens that site in the profile's OWN browser (Target.createTarget)
 * The check itself is local-only. Only open-checker (explicitly acknowledged) and ipCheck (one geo lookup through the profile's own proxy, the same
 * guarded lookup as the proxy check) can reach a third party.
 */
export const CHECKERS = {
  pixelscan: { label: 'Pixelscan', url: 'https://pixelscan.net/' },
  creepjs: { label: 'CreepJS', url: 'https://abrahamjuliot.github.io/creepjs/' },
  browserscan: { label: 'BrowserScan', url: 'https://www.browserscan.net/' },
  iphey: { label: 'Iphey', url: 'https://iphey.com/' },
  browserleaks: { label: 'BrowserLeaks', url: 'https://browserleaks.com/' },
  ipleak: { label: 'ipleak.net', url: 'https://ipleak.net/' },
} as const;
type CheckerId = keyof typeof CHECKERS;

export function createDiagnoseRoutes(ctx: ExtCtx, history: DiagnosticsHistory) {
  const { launcher, store } = ctx.opts;
  const connect = ctx.opts.connectCdp ?? ((ws: string) => CdpClient.connect(ws, { timeoutMs: 20000 }) as never);
  const guard = makeProxyGuard(ctx.opts);
  const running = new Set<string>();

  async function diagnose(req: IncomingMessage, res: ServerResponse, id: string) {
    const b = obj(await ctx.readBody(req), 'body');
    exact(b, ['ipCheck'], 'body');
    const ipCheck = bool(b, 'ipCheck') === true;
    const profile = ctx.requireProfile(id);
    const st = launcher.status(id);
    if (!st.running || !st.wsEndpoint) throw new HttpError(409, 'Profile is not running: start it first, then run the check');
    const kind = ctx.features.busyKind?.(id);
    if (kind) throw new HttpError(409, `Profile is busy (${kind})`);
    if (running.has(id)) throw new HttpError(409, 'A check is already running for this profile');
    running.add(id);
    try {
      const caps = launcher.fingerprintCapabilities(st.windowMode);
      const notes: string[] = [];
      let exit: { ip?: string; country?: string; timezone?: string; source: string } | undefined;
      if (ipCheck) {
        if (!profile.proxy) notes.push('"Look up the exit IP" was ignored: the profile has no proxy.');
        else {
          const p = await guard(profile.proxy);
          if (!p) throw new HttpError(400, 'The proxy host is not allowed for lookups (private or loopback address)');
          const r = await checkProxy(p, ctx.opts.proxyCheck ?? {});
          if (r.ok) exit = { ip: r.exitIp, country: r.country, timezone: r.timezone, source: 'live lookup through the profile proxy' };
          else notes.push('The exit-IP lookup through the proxy failed.');
        }
      }
      const expected = buildExpected(profile, caps, st as never, exit);
      let report;
      try {
        report = await runDiagnosis({ connect: connect as unknown as (ws: string) => Promise<DiagConn> }, { profileId: id, wsEndpoint: st.wsEndpoint, expected, caps, engine: launcher.engineId, notes });
      } catch (e) {
        if (e instanceof DiagnosticsError) throw new HttpError(502, e.message);
        if (e instanceof HttpError) throw e;
        console.error('[abx] diagnose failed:', e instanceof Error ? e.message.slice(0, 200) : 'unknown'); // operator log only, never sent to the client
        throw new HttpError(502, 'Could not run the check in the profile browser');
      }
      history.add(report);
      ctx.send(res, 200, report);
    } finally { running.delete(id); }
  }

  async function openChecker(req: IncomingMessage, res: ServerResponse, id: string) {
    const b = obj(await ctx.readBody(req), 'body');
    exact(b, ['checker', 'acknowledgePrivacy'], 'body');
    const checker = oneOf(b, 'checker', Object.keys(CHECKERS) as CheckerId[], false)!;
    if (b.acknowledgePrivacy !== true) bad('acknowledgePrivacy must be true: the checker site will see the profile\'s exit IP');
    ctx.requireProfile(id);
    const st = launcher.status(id);
    if (!st.running || !st.wsEndpoint) throw new HttpError(409, 'Profile is not running');
    let c: { send(m: string, p?: Record<string, unknown>): Promise<unknown>; close(): Promise<void> } | undefined;
    try {
      c = (await connect(st.wsEndpoint)) as unknown as NonNullable<typeof c>;
      await c!.send('Target.createTarget', { url: CHECKERS[checker].url });
    } catch { throw new HttpError(502, 'Could not open a tab in the profile browser'); }
    finally { await c?.close().catch(() => undefined); }
    ctx.send(res, 200, { opened: checker, host: new URL(CHECKERS[checker].url).host });
  }

  return async function handle(req: IncomingMessage, res: ServerResponse, _url: URL, parts: string[], method: string): Promise<boolean> {
    if (parts[0] === 'diagnose' && parts[1] === 'checkers' && parts.length === 2) {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      ctx.send(res, 200, { checkers: Object.entries(CHECKERS).map(([id, c]) => ({ id, label: c.label, host: new URL(c.url).host })) });
      return true;
    }
    if (parts[0] !== 'profiles' || parts[2] !== 'diagnose' || !UUID.test(parts[1] ?? '')) return false;
    const id = parts[1]!;
    if (parts.length === 3) { if (method !== 'POST') throw new HttpError(405, 'Method not allowed'); await diagnose(req, res, id); return true; }
    if (parts.length === 4 && parts[3] === 'reports') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      ctx.requireProfile(id);
      history.prune((pid) => !!store.get(pid));
      ctx.send(res, 200, { reports: history.list(id) });
      return true;
    }
    if (parts.length === 4 && parts[3] === 'open-checker') { if (method !== 'POST') throw new HttpError(405, 'Method not allowed'); await openChecker(req, res, id); return true; }
    return false;
  };
}
