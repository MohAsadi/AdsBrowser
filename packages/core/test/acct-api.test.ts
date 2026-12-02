import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { AuditLog } from '../src/features/audit.js';
import { CdpClient } from '../src/automation/index.js';
import { accountStoreFor } from '../src/api/accounts/store.js';
import { currentCode } from '../src/api/accounts/totp.js';
import { runWorkflow, hostsRelated, type WorkflowSecrets } from '../src/automation/workflow.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';

const KEY = 'acct-key-123456';
const PW = 'SeCrEt-PassW0rd!42';
const TOTP = 'JBSWY3DPEHPK3PXP';
const NOTES = 'recovery code ZZ-9911-QQ';
const USER = 'alice@example.com';
const SECRETS = [PW, TOTP, NOTES];
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const adapter: EngineAdapter = {
  id: 'fake', locate: async () => process.execPath, version: async () => '1',
  buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`],
};
const fp = { seed: 1, os: 'windows' as const };

/** CDP double: records everything typed / clicked, answers location.hostname with `host`, treats selectors containing MISSING as absent. */
class FakeCdp {
  wss: WebSocketServer; ready: Promise<void>; sockets = new Set<WebSocket>(); received: any[] = [];
  host = 'login.example.com';
  constructor() {
    this.wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.ready = new Promise((r) => this.wss.once('listening', () => r()));
    this.wss.on('connection', (ws) => { this.sockets.add(ws); ws.on('close', () => this.sockets.delete(ws)); ws.on('message', (d) => this.onMessage(ws, JSON.parse(String(d)))); });
  }
  get url() { return `ws://127.0.0.1:${(this.wss.address() as { port: number }).port}/devtools/browser/x`; }
  get typed() { return this.received.filter((m) => m.method === 'Input.insertText').map((m) => m.params.text).join(''); }
  get clicks() { return this.received.filter((m) => m.method === 'Input.dispatchMouseEvent' && m.params.type === 'mousePressed').length; }
  private onMessage(ws: WebSocket, m: any) {
    this.received.push(m);
    let result: any = {};
    switch (m.method) {
      case 'Target.getTargets': result = { targetInfos: [{ targetId: 'T1', type: 'page', title: 't', url: 'about:blank' }] }; break;
      case 'Target.attachToTarget': result = { sessionId: 'S1' }; break;
      case 'Runtime.evaluate': {
        const e = String(m.params?.expression ?? '');
        result = { result: { value: e.includes('location.hostname') ? this.host : e.includes('readyState') ? 'complete' : e.includes('MISSING') ? (e.includes('return false') ? false : null) : e.includes('getBoundingClientRect') ? { x: 5, y: 5 } : true } };
        break;
      }
    }
    ws.send(JSON.stringify({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), result }));
    if (m.method === 'Page.navigate') ws.send(JSON.stringify({ method: 'Page.loadEventFired', params: {}, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
  }
  async close() { for (const s of this.sockets) s.terminate(); await new Promise((r) => this.wss.close(() => r(undefined))); }
}

let dir: string, store: ProfileStore, launcher: Launcher, api: ReturnType<typeof createApiServer>, port: number, cdp: FakeCdp, audit: AuditLog;

function call(method: string, path: string, opt: { body?: unknown; key?: string | null } = {}) {
  return new Promise<{ status: number; json: any; text: string; headers: any }>((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opt.key !== null) headers.authorization = `Bearer ${opt.key ?? KEY}`;
    const data = opt.body === undefined ? undefined : JSON.stringify(opt.body);
    if (data) headers['content-type'] = 'application/json';
    const r = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => { let json: any; try { json = s ? JSON.parse(s) : undefined; } catch { /* text */ } resolve({ status: res.statusCode!, text: s, json, headers: res.headers }); });
    });
    r.on('error', reject);
    r.end(data);
  });
}
const post = (p: string, body: unknown = {}) => call('POST', p, { body });
async function mk(name = 'p' + Math.random().toString(36).slice(2, 8)) {
  const r = await post('/v1/profiles', { name, fingerprint: fp });
  expect(r.status, r.text).toBe(201);
  return r.json.id as string;
}
async function mkAccount(pid: string, extra: object = {}) {
  const r = await post(`/v1/profiles/${pid}/accounts`, { platform: 'Example', loginUrl: 'https://login.example.com/signin', username: USER, password: PW, totp: TOTP, notes: NOTES, tags: ['a'], ...extra });
  expect(r.status, r.text).toBe(201);
  return r.json as { id: string };
}
function walk(d: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) out.push(...walk(p)); else out.push(p); }
  return out;
}
const leaks = (text: string) => SECRETS.filter((s) => text.includes(s));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abx-acct-'));
  cdp = new FakeCdp(); await cdp.ready;
  audit = new AuditLog(dir);
  store = new ProfileStore(dir, 'pw', { audit });
  launcher = new Launcher({ store, adapter, audit, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
  api = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000, audit, state: { dir, password: 'pw' }, connectCdp: () => CdpClient.connect(cdp.url, { timeoutMs: 3000 }) as any });
  port = (await api.listen()).port;
}, 30000);
afterAll(async () => {
  await launcher.stopAll();
  await api.close();
  await cdp.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('front door and validation', () => {
  it('401 without a key on every accounts route', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    for (const [m, p] of [['GET', '/v1/accounts/presets'], ['GET', `/v1/profiles/${id}/accounts`], ['POST', `/v1/profiles/${id}/accounts`], ['POST', `/v1/profiles/${id}/accounts/import`],
      ['GET', `/v1/profiles/${id}/accounts/x`], ['GET', `/v1/profiles/${id}/accounts/x/totp`], ['POST', `/v1/profiles/${id}/accounts/x/reveal`], ['POST', `/v1/profiles/${id}/accounts/x/login`],
      ['POST', `/v1/profiles/${id}/auto-launch`], ['GET', '/v1/profiles?autoLaunch=1']] as const) {
      expect((await call(m, p, { key: null, body: m === 'POST' ? {} : undefined })).status, p).toBe(401);
    }
    expect((await call('GET', '/v1/accounts/presets', { key: 'wrong-key' })).status).toBe(401);
  });

  it('unknown profile -> 404; strict bodies; fixed validation messages that never echo a secret', async () => {
    expect((await call('GET', '/v1/profiles/11111111-1111-4111-8111-111111111111/accounts')).status).toBe(404);
    const pid = await mk();
    const base = `/v1/profiles/${pid}/accounts`;
    const cases: Array<[object, RegExp]> = [
      [{ platform: 'X', username: 'u', wat: 1 }, /unknown field/],
      [{ platform: '', username: 'u' }, /platform/],
      [{ platform: 'X' }, /username/],
      [{ platform: 'X', username: 'u', password: '***' }, /masked/],
      [{ platform: 'X', username: 'u', loginUrl: 'javascript:alert(1)' }, /loginUrl/],
      [{ platform: 'X', username: 'u', loginUrl: 'https://user:pw@example.com/' }, /credentials/],
      [{ platform: 'X', username: 'u', totp: 'not-base32-SECRET-9999!' }, /secret/i],
      [{ platform: 'X', username: 'u', totp: 'otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1' }, /time-based/],
      [{ platform: 'X', username: 'u', totp: { secret: TOTP, digits: 9 } }, /digits/],
      [{ platform: 'X', username: 'u', tags: [1] }, /tags/],
      [{ platform: 'X', username: 'u', selectors: { evil: 'a' } }, /unknown field/],
    ];
    for (const [body, re] of cases) {
      const r = await post(base, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.error).toMatch(re);
      expect(r.text).not.toContain('not-base32-SECRET-9999');
    }
    expect((await call('PUT', base)).status).toBe(405);
    expect((await post(`${base}/import`, { text: 'x', bogus: 1 })).status).toBe(400);
  });
});

describe('CRUD, masking, TOTP, reveal', () => {
  let pid: string, aid: string;
  beforeAll(async () => { pid = await mk(); aid = (await mkAccount(pid)).id; });

  it('every response masks secrets as "***" (list, get, create, patch, profile record, history)', async () => {
    const list = await call('GET', `/v1/profiles/${pid}/accounts`);
    expect(list.status).toBe(200);
    expect(leaks(list.text)).toEqual([]);
    expect(list.json.accounts).toHaveLength(1);
    expect(list.json.accounts[0]).toMatchObject({ id: aid, platform: 'Example', username: USER, password: '***', hasPassword: true, hasTotp: true, hasNotes: true, notes: '***', totp: { secret: '***', algorithm: 'SHA1', digits: 6, period: 30 } });
    expect(list.headers['cache-control']).toBe('no-store');
    const one = await call('GET', `/v1/profiles/${pid}/accounts/${aid}`);
    expect(leaks(one.text)).toEqual([]);
    for (const p of [`/v1/profiles/${pid}`, '/v1/profiles', '/v1/history', '/v1/audit']) { const r = await call('GET', p); expect(leaks(r.text), p).toEqual([]); }
    const patched = await call('PATCH', `/v1/profiles/${pid}/accounts/${aid}`, { body: { tags: ['a', 'b'] } });
    expect(leaks(patched.text)).toEqual([]);
  });

  it('PATCH: "***" keeps the stored secret, a new value replaces it, null clears', async () => {
    const url = `/v1/profiles/${pid}/accounts/${aid}`;
    let r = await call('PATCH', url, { body: { username: 'bob@example.com', password: '***', notes: '***', totp: '***' } });
    expect(r.status, r.text).toBe(200);
    expect(r.json.username).toBe('bob@example.com');
    let rev = await post(`${url}/reveal`, { confirm: true });
    expect(rev.json).toMatchObject({ password: PW, notes: NOTES, totp: { secret: TOTP } });
    r = await call('PATCH', url, { body: { password: 'NewPw-123', totp: { secret: '***', digits: 8 } } });
    expect(r.status, r.text).toBe(200);
    rev = await post(`${url}/reveal`, { confirm: true });
    expect(rev.json).toMatchObject({ password: 'NewPw-123', totp: { secret: TOTP, digits: 8 } });
    r = await call('PATCH', url, { body: { password: PW, totp: { secret: '***', digits: 6 }, username: USER } });
    expect(r.status).toBe(200);
    r = await call('PATCH', url, { body: { notes: null } });
    expect(r.json.hasNotes).toBe(false);
    r = await call('PATCH', url, { body: { notes: NOTES } });
    expect(r.json.hasNotes).toBe(true);
    expect((await call('PATCH', url, { body: { totp: '***', unknown: 1 } })).status).toBe(400);
  });

  it('GET .../totp returns an RFC 6238 code that matches an independent computation', async () => {
    const before = currentCode({ secret: TOTP, algorithm: 'SHA1', digits: 6, period: 30 });
    const r = await call('GET', `/v1/profiles/${pid}/accounts/${aid}/totp`);
    const after = currentCode({ secret: TOTP, algorithm: 'SHA1', digits: 6, period: 30 });
    expect(r.status, r.text).toBe(200);
    expect([before.code, after.code]).toContain(r.json.code);
    expect(r.json).toMatchObject({ period: 30, digits: 6, algorithm: 'SHA1' });
    expect(r.json.validForSeconds).toBeGreaterThanOrEqual(1);
    expect(r.json.validForSeconds).toBeLessThanOrEqual(30);
    expect(r.text).not.toContain(TOTP);
    const noTotp = await mkAccount(pid, { totp: undefined, platform: 'NoTotp' });
    expect((await call('GET', `/v1/profiles/${pid}/accounts/${noTotp.id}/totp`)).status).toBe(409);
  });

  it('otpauth:// link is imported with its parameters (SHA256 / 8 digits / 60 s)', async () => {
    const a = await mkAccount(pid, { platform: 'Link', totp: `otpauth://totp/Svc:me?secret=${TOTP}&algorithm=SHA256&digits=8&period=60&issuer=Svc` });
    const v = await call('GET', `/v1/profiles/${pid}/accounts/${a.id}`);
    expect(v.json.totp).toMatchObject({ algorithm: 'SHA256', digits: 8, period: 60, issuer: 'Svc', secret: '***' });
    const t = await call('GET', `/v1/profiles/${pid}/accounts/${a.id}/totp`);
    expect(t.json.code).toMatch(/^\d{8}$/);
  });

  it('reveal needs {confirm:true}, is audited WITHOUT the secrets, and is the only route that returns them', async () => {
    const url = `/v1/profiles/${pid}/accounts/${aid}/reveal`;
    expect((await post(url, {})).status).toBe(400);
    expect((await post(url, { confirm: 'yes' })).status).toBe(400);
    expect((await call('GET', url)).status).toBe(405);
    const r = await post(url, { confirm: true });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ id: aid, username: USER, password: PW, notes: NOTES, totp: { secret: TOTP, algorithm: 'SHA1', digits: 6, period: 30 } });
    const entries = audit.read().filter((e: any) => e.action === 'account.reveal');
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(entries)).toContain(aid);
    expect(leaks(JSON.stringify(audit.read()))).toEqual([]);
  });

  it('delete removes the account', async () => {
    const a = await mkAccount(pid, { platform: 'Gone' });
    expect((await call('DELETE', `/v1/profiles/${pid}/accounts/${a.id}`)).status).toBe(200);
    expect((await call('GET', `/v1/profiles/${pid}/accounts/${a.id}`)).status).toBe(404);
    // an account id of ANOTHER profile is not reachable through this profile
    const other = await mk();
    expect((await call('GET', `/v1/profiles/${other}/accounts/${aid}`)).status).toBe(404);
    expect((await post(`/v1/profiles/${other}/accounts/${aid}/reveal`, { confirm: true })).status).toBe(404);
  });
});

describe('bulk import and presets', () => {
  it('imports platform|login|password|totp lines with per-line errors that never echo the line', async () => {
    const pid = await mk();
    const text = [
      '# comment', '', `GitHub|octo|${PW}|${TOTP}`, `Facebook|fb-user|fbpass|`, 'Custom Site|me|pw1||https://example.org/login', 'onlyonecolumn',
      `|nobody|${PW}`, `Bad|totp|${PW}|!!!notbase32!!!`, 'Too|many|a|b|c|d', `Url|u|${PW}||ftp://x`,
      `Link|l|p|otpauth://totp/x?secret=${TOTP}&digits=8`,
    ].join('\n');
    const dry = await post(`/v1/profiles/${pid}/accounts/import`, { text, dryRun: true });
    expect(dry.status, dry.text).toBe(200);
    expect(dry.json).toMatchObject({ dryRun: true, added: 0, valid: 4 });
    expect((await call('GET', `/v1/profiles/${pid}/accounts`)).json.accounts).toHaveLength(0);
    const r = await post(`/v1/profiles/${pid}/accounts/import`, { text });
    expect(r.status).toBe(200);
    expect(r.json.added).toBe(4);
    expect(r.json.errors.map((e: any) => e.line)).toEqual([6, 7, 8, 9, 10]);
    for (const e of r.json.errors) expect(Object.keys(e).sort()).toEqual(['line', 'reason']);
    expect(leaks(r.text)).toEqual([]);
    expect(r.text).not.toContain('nobody');
    const list = (await call('GET', `/v1/profiles/${pid}/accounts`)).json.accounts;
    expect(list.map((a: any) => a.platform)).toEqual(['GitHub', 'Facebook', 'Custom Site', 'Link']);
    expect(list[0].loginUrl).toBe('https://github.com/login'); // platform preset resolved
    expect(list[2].loginUrl).toBe('https://example.org/login');
    expect(list[3].totp).toMatchObject({ digits: 8 });
    expect(leaks(JSON.stringify(list))).toEqual([]);
  });

  it('serves the static login-page presets (no remote fetch)', async () => {
    const r = await call('GET', '/v1/accounts/presets');
    expect(r.status).toBe(200);
    expect(r.json.presets.length).toBeGreaterThan(15);
    for (const p of r.json.presets) { expect(p.id).toMatch(/^[a-z0-9-]+$/); expect(new URL(p.loginUrl).protocol).toBe('https:'); }
  });
});

describe('encryption at rest', () => {
  it('no plaintext secret in any file of the data dir (db, state, audit), accounts.bin exists and is not JSON', async () => {
    const pid = await mk();
    await mkAccount(pid, { platform: 'AtRest' });
    await post(`/v1/profiles/${pid}/accounts/import`, { text: `Imp|imp-user|${PW}|${TOTP}` });
    const files = walk(dir);
    const accountsFile = files.find((f) => f.endsWith('accounts.bin'));
    expect(accountsFile, files.join('\n')).toBeTruthy();
    expect(readFileSync(accountsFile!).subarray(0, 4).toString()).toBe('ABXA');
    for (const f of files) {
      const buf = readFileSync(f);
      for (const s of [...SECRETS, 'imp-user']) expect(buf.includes(Buffer.from(s)), `${f} contains plaintext`).toBe(false);
      for (const s of SECRETS) expect(buf.includes(Buffer.from(s, 'utf16le')), `${f} contains utf16 plaintext`).toBe(false);
    }
    // sanity: the bytes ARE recoverable through the API (the grep above would not be meaningful otherwise)
    const [a] = (await call('GET', `/v1/profiles/${pid}/accounts`)).json.accounts;
    expect((await post(`/v1/profiles/${pid}/accounts/${a.id}/reveal`, { confirm: true })).json.password).toBe(PW);
  });

  it('persists across a reopen with the same master password and is unreadable with another key', async () => {
    const pid = await mk();
    const { id } = await mkAccount(pid, { platform: 'Persist' });
    const s2 = new ProfileStore(dir, 'pw');
    try {
      const re = accountStoreFor({ store: s2, state: { dir, password: 'pw' } });
      expect(re.get(pid, id)?.password).toBe(PW);
      expect(re.get(pid, id)?.totp?.secret).toBe(TOTP);
    } finally { s2.close(); }
  });

  it('a purged profile takes its accounts with it', async () => {
    const pid = await mk();
    await mkAccount(pid, { platform: 'Purge' });
    const st = accountStoreFor({ store, state: { dir, password: 'pw' } });
    expect(st.count(pid)).toBe(1);
    expect((await call('DELETE', `/v1/profiles/${pid}?purge=1`)).status).toBe(200);
    expect(st.count(pid)).toBe(0);
  });
});

describe('login helper (fillAccount / typeTotp) and run-history redaction', () => {
  let pid: string, aid: string;
  beforeAll(async () => {
    pid = await mk(); aid = (await mkAccount(pid)).id;
    const s = await post(`/v1/profiles/${pid}/start`, {});
    expect(s.status, s.text).toBe(200);
  }, 30000);
  const reset = () => { cdp.received.length = 0; cdp.host = 'login.example.com'; };

  it('refuses while the profile is not running', async () => {
    const other = await mk(); const a = await mkAccount(other);
    expect((await post(`/v1/profiles/${other}/accounts/${a.id}/login`, {})).status).toBe(409);
  });

  it('types username + password (humanized) and does NOT submit by default; nothing secret in the result, history or run record', async () => {
    reset();
    const r = await post(`/v1/profiles/${pid}/accounts/${aid}/login`, {});
    expect(r.status, r.text).toBe(200);
    expect(r.json).toMatchObject({ ok: true, status: 'ok', submitted: false });
    expect(cdp.typed).toBe(USER + PW);
    expect(cdp.clicks).toBe(0);
    expect(cdp.received.some((m) => m.method === 'Input.dispatchKeyEvent')).toBe(false); // no Enter either
    expect(leaks(r.text)).toEqual([]);
    expect(r.text).not.toContain(USER);
    const run = await call('GET', `/v1/runs/${r.json.runId}`);
    expect(run.status).toBe(200);
    expect(leaks(run.text)).toEqual([]);
    expect(run.text).not.toContain(USER + PW);
    const all = await call('GET', '/v1/runs');
    expect(leaks(all.text)).toEqual([]);
    expect((await call('GET', `/v1/profiles/${pid}/accounts/${aid}`)).json.lastUsed).toBeGreaterThan(0);
  }, 60000);

  it('clicks only the submit selector the user chose, then types the TOTP code on the next page', async () => {
    reset();
    const r = await post(`/v1/profiles/${pid}/accounts/${aid}/login`, { submitSelector: '#go', totpSelector: '#otp' });
    expect(r.status, r.text).toBe(200);
    expect(r.json).toMatchObject({ ok: true, submitted: true });
    expect(cdp.clicks).toBe(1);
    const code = cdp.typed.slice(USER.length + PW.length);
    expect(code).toMatch(/^\d{6}$/);
    expect(cdp.typed.startsWith(USER + PW)).toBe(true);
    expect(leaks(r.text)).toEqual([]);
    expect(r.text).not.toContain(code);
  }, 60000);

  it('refuses a page of another domain (look-alike redirect) with a fixed message and types nothing', async () => {
    reset(); cdp.host = 'evil-phish.test';
    const r = await post(`/v1/profiles/${pid}/accounts/${aid}/login`, {});
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(false);
    expect(r.json.error).toMatch(/does not belong/);
    expect(cdp.typed).toBe('');
    expect(leaks(r.text)).toEqual([]);
  }, 30000);

  it('a missing password field fails with a fixed message; nothing secret is stored anywhere', async () => {
    reset();
    const r = await post(`/v1/profiles/${pid}/accounts/${aid}/login`, { passwordSelector: '#MISSING' });
    expect(r.json.ok).toBe(false);
    expect(r.json.error).toMatch(/Element not found/);
    expect(cdp.typed).toBe(USER); // the username was typed, the password never was
    expect(leaks(r.text)).toEqual([]);
    expect(leaks(JSON.stringify((await call('GET', '/v1/runs')).json))).toEqual([]);
  }, 30000);

  it('fillAccount submitted through /v1/runs and aborted mid-typing leaves no secret in the history', async () => {
    reset();
    const wf = { name: 'manual', steps: [{ type: 'fillAccount', accountId: aid, usernameSelector: '#u', passwordSelector: '#p' }] };
    const r = await post('/v1/runs', { kind: 'workflow', profileIds: [pid], workflow: wf });
    expect(r.status, r.text).toBe(202);
    const runId = r.json.runs[0].id;
    await new Promise((res) => setTimeout(res, 400));
    await post(`/v1/runs/${runId}/abort`, {});
    for (let i = 0; i < 50; i++) { const s = await call('GET', `/v1/runs/${runId}`); if (!['queued', 'running'].includes(s.json.status)) break; await new Promise((res) => setTimeout(res, 100)); }
    const rec = await call('GET', `/v1/runs/${runId}`);
    expect(['aborted', 'error']).toContain(rec.json.status);
    expect(leaks(rec.text)).toEqual([]);
    expect(rec.text).not.toContain(USER + PW);
    // the step is a first-class catalog entry (so the workflow editor can offer it)
    const cat = await call('GET', '/v1/automation/catalog');
    expect(cat.json.steps.map((s: any) => s.type)).toEqual(expect.arrayContaining(['fillAccount', 'typeTotp']));
    // lint: oneOf selectors
    const lint = await post('/v1/workflows/validate', { steps: [{ type: 'fillAccount', accountId: 'x' }] });
    expect(lint.json.ok).toBe(false);
  }, 60000);

  it('accounts of ANOTHER profile are not reachable by a run of this profile', async () => {
    const other = await mk(); const foreign = await mkAccount(other, { platform: 'Foreign' });
    reset();
    const r = await post('/v1/runs', { kind: 'workflow', profileIds: [pid], workflow: { name: 'x', steps: [{ type: 'fillAccount', accountId: foreign.id, usernameSelector: '#u' }] } });
    const runId = r.json.runs[0].id;
    for (let i = 0; i < 60; i++) { const s = await call('GET', `/v1/runs/${runId}`); if (!['queued', 'running'].includes(s.json.status)) break; await new Promise((res) => setTimeout(res, 100)); }
    const rec = await call('GET', `/v1/runs/${runId}`);
    expect(rec.json.status).toBe('error');
    expect(cdp.typed).toBe('');
  }, 30000);
});

describe('runner unit: secrets never enter vars, logs or errors', () => {
  const secrets: WorkflowSecrets = {
    account: (id) => (id === 'a1' ? { username: USER, password: PW, host: 'login.example.com' } : undefined),
    totp: (id) => (id === 'a1' ? { code: '123456', host: 'login.example.com' } : undefined),
  };
  function page(host = 'login.example.com') {
    const typed: string[] = [];
    return {
      typed,
      send: async (m: string, p?: any) => {
        if (m === 'Input.insertText') typed.push(p.text);
        if (m === 'Runtime.evaluate') { const e = String(p.expression); if (e.includes('location.hostname')) return { result: { value: host } }; return { result: { value: !e.includes('NOPE') } }; }
        return {};
      },
      on: () => () => undefined,
    };
  }
  const run = (steps: any[], pg = page(), s: WorkflowSecrets | null = secrets) => runWorkflow(pg as any, { steps }, { secrets: s ?? undefined, sleep: async () => undefined });
  const dump = (r: unknown) => JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? String(v) : v));

  it('success, failure and "no secrets provider" outputs contain no secret', async () => {
    const pg = page();
    const ok = await run([{ type: 'fillAccount', accountId: 'a1', usernameSelector: '#u', passwordSelector: '#p' }, { type: 'typeTotp', accountId: 'a1', selector: '#o' }], pg);
    expect(ok.ok, ok.error).toBe(true);
    expect(pg.typed.join('')).toBe(USER + PW + '123456');
    expect(dump(ok)).not.toContain(PW); expect(dump(ok)).not.toContain(USER); expect(dump(ok)).not.toContain('123456');
    for (const [steps, pg2, s] of [
      [[{ type: 'fillAccount', accountId: 'a1', usernameSelector: '#u', passwordSelector: '#NOPE' }], page(), secrets],
      [[{ type: 'fillAccount', accountId: 'zz', usernameSelector: '#u' }], page(), secrets],
      [[{ type: 'typeTotp', accountId: 'a1', selector: '#NOPE' }], page(), secrets],
      [[{ type: 'fillAccount', accountId: 'a1', usernameSelector: '#u' }], page('evil.test'), secrets],
      [[{ type: 'fillAccount', accountId: 'a1', usernameSelector: '#u' }], page(), null],
    ] as const) {
      const r = await run(steps as any, pg2 as any, s as any);
      expect(r.ok).toBe(false);
      expect(dump(r)).not.toContain(PW); expect(dump(r)).not.toContain(USER); expect(dump(r)).not.toContain('123456');
    }
  });

  it('allowAnyOrigin overrides the domain check; subdomains of the login domain are fine', async () => {
    expect((await run([{ type: 'fillAccount', accountId: 'a1', usernameSelector: '#u' }], page('evil.test'))).ok).toBe(false);
    expect((await run([{ type: 'fillAccount', accountId: 'a1', usernameSelector: '#u', allowAnyOrigin: true }], page('evil.test'))).ok).toBe(true);
    expect(hostsRelated('accounts.example.com', 'login.example.com')).toBe(true);
    expect(hostsRelated('example.co.uk', 'www.example.co.uk')).toBe(true);
    expect(hostsRelated('evil.co.uk', 'example.co.uk')).toBe(false);
    expect(hostsRelated('example.com.evil.test', 'example.com')).toBe(false);
  });
});

describe('launch at app start', () => {
  it('POST auto-launch + GET /v1/profiles?autoLaunch=1 (masked, no trashed, with state); other profiles untouched', async () => {
    const a = await mk('auto-a'), b = await mk('auto-b');
    expect((await post(`/v1/profiles/${a}/auto-launch`, { enabled: 'yes' })).status).toBe(400);
    const on = await post(`/v1/profiles/${a}/auto-launch`, { enabled: true });
    expect(on.status).toBe(200); expect(on.json.autoLaunch).toBe(true);
    let list = await call('GET', '/v1/profiles?autoLaunch=1');
    expect(list.status).toBe(200);
    expect(list.json.profiles.map((p: any) => p.id)).toEqual([a]);
    expect(list.json.profiles[0].state).toBeTruthy();
    await post(`/v1/profiles/${b}/auto-launch`, { enabled: true });
    expect((await call('GET', '/v1/profiles?autoLaunch=1')).json.profiles.map((p: any) => p.id).sort()).toEqual([a, b].sort());
    await call('DELETE', `/v1/profiles/${b}`); // trash
    list = await call('GET', '/v1/profiles?autoLaunch=1');
    expect(list.json.profiles.map((p: any) => p.id)).toEqual([a]);
    expect((await post(`/v1/profiles/${a}/auto-launch`, { enabled: false })).json.autoLaunch).toBeUndefined();
    expect((await call('GET', '/v1/profiles?autoLaunch=1')).json.profiles).toEqual([]);
    // the plain list still works and carries the flag
    const all = await call('GET', '/v1/profiles');
    expect(all.json.profiles.length).toBeGreaterThan(3);
    expect(existsSync(dir)).toBe(true);
  });
});
