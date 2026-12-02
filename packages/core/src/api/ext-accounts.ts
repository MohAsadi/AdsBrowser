import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ExtCtx, ExtHandler } from './ext.js';
import { HttpError } from './http.js';
import { bad, bool, exact, obj, str, type O } from './validate.js';
import { maskProfile, UUID } from './profiles/common.js';
import { accountStoreFor, AccountLimitError, type AccountRecord } from './accounts/store.js';
import { accountFields, accountView } from './accounts/validate.js';
import { ACCOUNT_PRESETS } from './accounts/presets.js';
import { parseImport } from './accounts/importer.js';
import { currentCode } from './accounts/totp.js';
import type { WorkflowStep } from '../automation/workflow.js';
import type { Features } from './features.js';

/**
 * Routes of the "accounts" batch (docs/FEATURE-PARITY.md, Batch 4). Every handler runs behind the global front door.
 *   GET    /v1/accounts/presets                                  login-page catalog (static data)
 *   GET    /v1/profiles/:id/accounts                             list (secrets masked as "***")
 *   POST   /v1/profiles/:id/accounts                             create {platform, loginUrl?, username, password?, totp?, notes?, tags?, selectors?}
 *   GET    /v1/profiles/:id/accounts/:aid                        one (masked)
 *   PATCH  /v1/profiles/:id/accounts/:aid                        partial update; "***" = unchanged, null = clear
 *   DELETE /v1/profiles/:id/accounts/:aid
 *   GET    /v1/profiles/:id/accounts/:aid/totp                   {code, validForSeconds, period, digits, algorithm} (RFC 6238)
 *   POST   /v1/profiles/:id/accounts/:aid/reveal  {confirm:true} the ONLY route that returns secrets; audited without them
 *   POST   /v1/profiles/:id/accounts/import       {text, dryRun?} lines `platform|login|password|totpSecret[|loginUrl]`; per-line errors
 *   POST   /v1/profiles/:id/accounts/:aid/login   {usernameSelector?, passwordSelector?, submitSelector?, totpSelector?} fill the login page of the RUNNING profile
 *   POST   /v1/profiles/:id/auto-launch {enabled}                "Launch at app start" flag
 *   GET    /v1/profiles?autoLaunch=1                             profiles the desktop shell starts at app start (same shape as GET /v1/profiles)
 * Secrets live in one encrypted side file (accounts/store.ts), never in the profile record, history, audit or any error message.
 */
const DEFAULT_USER_SEL = 'input[type=email], input[name=username], input[name=email], input[name=login], input[autocomplete=username], input[type=text]';
const DEFAULT_PASS_SEL = 'input[type=password]';

export function create(ctx: ExtCtx): ExtHandler {
  const { opts, send, readBody, requireProfile } = ctx;
  const store = accountStoreFor(opts);
  const f = ctx.features as Features;
  const needBody = async (req: IncomingMessage) => obj(await readBody(req, 256 * 1024), 'body');
  const audit = (action: string, detail: Record<string, unknown>) => { try { opts.audit?.record(action, detail); } catch { /* auditing never fails a request */ } };
  if (store.recoveredCorrupt) audit('accounts.store_recovered', { note: 'unreadable accounts file moved aside' });

  const need = (profileId: string, aid: string): AccountRecord => {
    const a = store.get(profileId, aid);
    if (!a) throw new HttpError(404, 'No such account');
    return a;
  };
  const limit = (fn: () => void) => { try { fn(); } catch (e) { if (e instanceof AccountLimitError) throw new HttpError(409, e.message); throw e; } };

  async function login(req: IncomingMessage, res: ServerResponse, profileId: string, a: AccountRecord) {
    const b = await needBody(req);
    exact(b, ['usernameSelector', 'passwordSelector', 'submitSelector', 'totpSelector'], 'body');
    const sel = (k: string, fallback?: string) => str(b, k, { optional: true, max: 500 }) || fallback;
    if (!a.loginUrl) bad('This account has no login URL');
    if (!opts.launcher.status(profileId).running) throw new HttpError(409, 'Profile is not running (start it first)');
    const userSel = sel('usernameSelector', a.selectors?.username ?? DEFAULT_USER_SEL);
    const passSel = sel('passwordSelector', a.selectors?.password ?? DEFAULT_PASS_SEL);
    const submit = sel('submitSelector', undefined);
    const totpSel = sel('totpSelector', undefined);
    if (totpSel && !a.totp) bad('This account has no authenticator secret');
    const steps: WorkflowStep[] = [
      { type: 'navigate', url: a.loginUrl },
      { type: 'waitLoad' },
      { type: 'fillAccount', accountId: a.id, usernameSelector: userSel!, ...(a.password ? { passwordSelector: passSel! } : {}) },
    ];
    // Never auto-submit: only an explicit selector chosen by the user is clicked. A TOTP field is only typed after that click (2nd page).
    if (submit) steps.push({ type: 'click', selector: submit });
    if (totpSel) {
      if (submit) steps.push({ type: 'waitLoad' });
      steps.push({ type: 'wait', selector: totpSel, timeoutMs: 20000 }, { type: 'typeTotp', accountId: a.id, selector: totpSel });
    }
    const { run } = await f.runs.runNow({
      kind: 'workflow', profileId, source: 'api',
      workflow: { input: { workflow: { name: 'Login helper', steps }, timeoutMs: 300_000, stepTimeoutMs: 90_000 }, name: 'Login helper' },
      autoStart: false,
    });
    audit('account.login_helper', { profileId, accountId: a.id, status: run.status });
    send(res, 200, {
      ok: run.status === 'ok', runId: run.id, status: run.status, ...(run.error ? { error: run.error } : {}), durationMs: run.durationMs,
      steps: run.logs.map((l) => ({ path: l.path, type: l.type, status: l.status, ...(l.message ? { message: l.message } : {}) })),
      submitted: !!submit,
    });
  }

  async function accountsRoute(req: IncomingMessage, res: ServerResponse, method: string, profileId: string, aid: string | undefined, action: string | undefined): Promise<void> {
    requireProfile(profileId);
    if (aid === undefined) {
      if (method === 'GET') return send(res, 200, { accounts: store.list(profileId).map(accountView), max: 200 });
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const fields = accountFields(await needBody(req));
      let rec!: AccountRecord;
      limit(() => { rec = store.add(profileId, fields); });
      audit('account.create', { profileId, accountId: rec.id });
      return send(res, 201, accountView(rec));
    }
    if (aid === 'import') {
      if (action !== undefined) throw new HttpError(404, 'Not found');
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const b = await readBody(req, 1024 * 1024) as O;
      exact(b, ['text', 'dryRun'], 'body');
      const text = str(b, 'text', { max: 900_000 })!;
      const dry = bool(b, 'dryRun') === true;
      const { accounts, errors, lines } = parseImport(text);
      if (!dry && accounts.length) {
        limit(() => { store.addMany(profileId, accounts); });
        audit('account.import', { profileId, added: accounts.length, errors: errors.length });
      }
      return send(res, 200, { dryRun: dry, lines, added: dry ? 0 : accounts.length, valid: accounts.length, errors });
    }
    const a = need(profileId, aid);
    if (action === undefined) {
      if (method === 'GET') return send(res, 200, accountView(a));
      if (method === 'PATCH') {
        const fields = accountFields(await needBody(req), a);
        const next = store.update(profileId, aid, (cur) => ({ ...fields, id: cur.id, profileId: cur.profileId, createdAt: cur.createdAt, ...(cur.lastUsed ? { lastUsed: cur.lastUsed } : {}), updatedAt: cur.updatedAt }))!;
        audit('account.update', { profileId, accountId: aid });
        return send(res, 200, accountView(next));
      }
      if (method === 'DELETE') {
        store.remove(profileId, aid);
        audit('account.delete', { profileId, accountId: aid });
        return send(res, 200, { ok: true });
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (action === 'totp') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      if (!a.totp) throw new HttpError(409, 'This account has no authenticator secret');
      return send(res, 200, currentCode(a.totp));
    }
    if (action === 'reveal') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const b = await needBody(req);
      exact(b, ['confirm'], 'body');
      if (b.confirm !== true) bad('Revealing secrets needs a fresh confirmation: send {"confirm": true}');
      audit('account.reveal', { profileId, accountId: aid }); // WITHOUT the secrets
      return send(res, 200, {
        id: a.id, username: a.username, password: a.password,
        totp: a.totp ? { secret: a.totp.secret, algorithm: a.totp.algorithm, digits: a.totp.digits, period: a.totp.period } : null,
        notes: a.notes ?? '',
      });
    }
    if (action === 'login') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      return login(req, res, profileId, a);
    }
    throw new HttpError(404, 'Not found');
  }

  return async (req, res, url, parts, method) => {
    const [r1, r2, r3, r4, r5] = parts;
    if (r1 === 'accounts') {
      if (parts.length !== 2 || r2 !== 'presets') return false;
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      send(res, 200, { presets: ACCOUNT_PRESETS }); return true;
    }
    if (r1 !== 'profiles') return false;
    // GET /v1/profiles?autoLaunch=1
    if (parts.length === 1) {
      if (method !== 'GET' || url.searchParams.get('autoLaunch') !== '1' || url.searchParams.get('trash') === '1') return false;
      send(res, 200, { profiles: opts.store.list().filter((p) => p.autoLaunch === true).map((p) => ({ ...maskProfile(p), state: opts.launcher.status(p.id) })) });
      return true;
    }
    if (!r2 || !UUID.test(r2)) return false;
    // A purged profile takes its accounts with it (the store's single onPurge slot belongs to the vault, so observe the response instead).
    if (parts.length === 2) {
      if (method === 'DELETE' && url.searchParams.get('purge') === '1') res.once('finish', () => { if (res.statusCode === 200) { try { store.removeProfile(r2); } catch { /* best effort */ } } });
      return false;
    }
    if (r3 === 'auto-launch' && parts.length === 3) {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      requireProfile(r2);
      const b = await needBody(req);
      exact(b, ['enabled'], 'body');
      if (typeof b.enabled !== 'boolean') bad('enabled must be true or false');
      const next = opts.store.update(r2, { autoLaunch: b.enabled ? true : undefined });
      send(res, 200, maskProfile(next)); return true;
    }
    if (r3 !== 'accounts' || parts.length > 5) return false;
    await accountsRoute(req, res, method, r2, r4, r5);
    return true;
  };
}

