import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { CdpClient } from '../src/automation/index.js';
import { Vault } from '../src/vault/vault.js';
import { AuditLog } from '../src/features/audit.js';
import { setSecretsAdapterLoader } from '../src/api/ext-migrate.js';
import { restoreMoveFile, PendingSecrets, PENDING_SECRETS_LABEL } from '../src/migrate/index.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';
import { MARK, fakeAdapter, put } from './mig-support.js';

const KEY = 'mig-key-1234567';
const PASS = 'a long enough passphrase';
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const adapter: EngineAdapter = { id: 'fake', locate: async () => process.execPath, version: async () => '1', buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`] };
const dirs: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeCdp {
  wss: WebSocketServer; ready: Promise<void>; sockets = new Set<WebSocket>();
  constructor() {
    this.wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.ready = new Promise((r) => this.wss.once('listening', () => r()));
    this.wss.on('connection', (ws) => { this.sockets.add(ws); ws.on('close', () => this.sockets.delete(ws)); ws.on('message', (d) => { const m = JSON.parse(String(d)); ws.send(JSON.stringify({ id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}), result: {} })); }); });
  }
  get url() { return `ws://127.0.0.1:${(this.wss.address() as { port: number }).port}/devtools/browser/x`; }
  async close() { for (const s of this.sockets) s.terminate(); await new Promise((r) => this.wss.close(() => r(undefined))); }
}

interface Stack { dir: string; exportDir: string; store: ProfileStore; launcher: Launcher; vault: Vault; api: ReturnType<typeof createApiServer>; call(m: string, p: string, body?: unknown, key?: string | null): Promise<{ s: number; j: any }>; close(): Promise<void> }
let cdp: FakeCdp;
async function stack(o: { dir?: string; open?: { password: string } } = {}): Promise<Stack> {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'abx-mapi-')); dirs.push(dir);
  const exportDir = join(dir, 'exports');
  const password = o.open?.password ?? 'pw';
  const store = o.open ? await ProfileStore.open(dir, password) : new ProfileStore(dir, password);
  const vault = new Vault({ dataDir: dir, key: store.deriveSubKey('vault'), plainDir: (id) => store.userDataDir(id), overwrite: false });
  const launcher = new Launcher({ store, adapter, vault, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
  const api = createApiServer({ launcher, store, vault, apiKey: KEY, port: 0, rateLimitPerMin: 1_000_000, audit: new AuditLog(dir), state: { dir, password }, exportDir, connectCdp: () => CdpClient.connect(cdp.url, { timeoutMs: 3000 }) as any });
  const { port } = await api.listen();
  const call: Stack['call'] = async (method, path, body, key) => {
    const r = await fetch(`http://127.0.0.1:${port}/v1${path}`, { method, headers: { ...(key === null ? {} : { authorization: `Bearer ${key ?? KEY}` }), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    let j: any; try { j = await r.json(); } catch { /* empty */ }
    return { s: r.status, j };
  };
  return { dir, exportDir, store, launcher, vault, api, call, close: async () => { await launcher.stopAll(); await api.close(); store.close(); } };
}
async function newProfile(s: Stack, name: string): Promise<string> {
  const r = await s.call('POST', '/profiles', { name, fingerprint: { seed: 7, os: 'windows' }, tags: [] });
  expect(r.s).toBe(201); return r.j.id ?? r.j.profile?.id;
}
async function done(s: Stack) { for (let i = 0; i < 300; i++) { const r = await s.call('GET', '/migrate/status'); if (!r.j.busy) return r.j; await sleep(100); } throw new Error('timeout'); }

beforeAll(async () => { cdp = new FakeCdp(); await cdp.ready; setSecretsAdapterLoader(async () => fakeAdapter()); }, 30000);
afterAll(async () => { setSecretsAdapterLoader(undefined); await cdp.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

describe('API: auth, validation, confinement', () => {
  let s: Stack;
  beforeAll(async () => { s = await stack(); });
  afterAll(async () => { await s.close(); });
  it('401 without a key on every route', async () => {
    for (const [m, p] of [['GET', '/migrate/info'], ['GET', '/migrate/status'], ['POST', '/migrate/abort'], ['POST', '/migrate/export'], ['POST', '/migrate/inspect'], ['POST', '/migrate/import']] as const) {
      expect((await s.call(m, p, m === 'POST' ? {} : undefined, null)).s, p).toBe(401);
    }
  });
  it('info reports the export dir, limits, and that secrets are available', async () => {
    const r = await s.call('GET', '/migrate/info');
    expect(r.s).toBe(200); expect(r.j.minPassphrase).toBe(12); expect(r.j.secrets.available).toBe(true); expect(r.j.notCarried.length).toBeGreaterThan(1);
  });
  it('validates bodies and confines paths to the export dir', async () => {
    const id = await newProfile(s, 'V1');
    const ex = (b: object) => s.call('POST', '/migrate/export', b);
    expect((await ex({ all: true, path: 'a.abxmove', password: PASS, extra: 1 })).s).toBe(400);
    expect((await ex({ path: 'a.abxmove', password: PASS })).s).toBe(400);              // neither ids nor all
    expect((await ex({ all: true, ids: [id], path: 'a.abxmove', password: PASS })).s).toBe(400);
    expect((await ex({ all: true, path: 'a.abxmove', password: 'short' })).s).toBe(400);
    expect((await ex({ all: true, path: 'a.zip', password: PASS })).s).toBe(400);        // wrong extension
    for (const p of ['../x.abxmove', '..\\x.abxmove', 'C:\\Windows\\x.abxmove', '\\\\srv\\share\\x.abxmove', '/etc/x.abxmove', 'a/../../x.abxmove']) {
      expect((await ex({ all: true, path: p, password: PASS })).s, p).toBe(400);
    }
    expect((await ex({ ids: ['00000000-0000-0000-0000-000000000000'], path: 'a.abxmove', password: PASS })).s).toBe(404);
    expect((await s.call('POST', '/migrate/inspect', { path: '../etc/passwd', password: 'x' })).s).toBe(400);
    expect((await s.call('POST', '/migrate/inspect', { path: 'missing.abxmove', password: 'x' })).s).toBe(400);
    expect((await s.call('POST', '/migrate/import', { path: 'a.abxmove', password: 'x', mode: 'restore' })).s).toBe(400);
    expect((await s.call('POST', '/migrate/import', { path: 'a.abxmove', password: 'x', mode: 'merge', options: { state: { bogus: true } } })).s).toBe(400);
    expect((await s.call('GET', '/migrate/export')).s).toBe(405);
  });
  it('rate limits the heavy calls (429) and answers status without limit', async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await s.call('POST', '/migrate/inspect', { path: 'nothere.abxmove', password: 'x' })).s;
    expect(last).toBe(429);
    expect((await s.call('GET', '/migrate/status')).s).toBe(200);
  });
});

describe('API: export, busy, merge round trip, abort', () => {
  let a: Stack, b: Stack;
  let ids: string[];
  beforeAll(async () => { a = await stack(); b = await stack(); }, 60000);
  afterAll(async () => { await a.close(); await b.close(); });

  it('409 lists running profiles; then exports everything incl. a vaulted profile and an account', async () => {
    ids = [await newProfile(a, 'Alpha'), await newProfile(a, 'Beta'), await newProfile(a, 'Vaulted')];
    put(a.store.userDataDir(ids[0]!), 'Default/Local Storage/leveldb/000003.log', 'LS-ALPHA');
    put(a.store.userDataDir(ids[2]!), 'Default/Preferences', '{"vaulted":true}');
    expect((await a.call('POST', `/profiles/${ids[2]}/vault`, { enabled: true })).s).toBe(200);
    expect((await a.call('POST', `/profiles/${ids[0]}/accounts`, { platform: 'GitHub', username: 'alice', password: 'pw-for-account' })).s).toBe(201);
    expect((await a.call('POST', '/templates', { name: 'T1' })).s).toBeLessThan(300);
    // a running profile blocks the export
    expect((await a.call('POST', `/profiles/${ids[1]}/start`, {})).s).toBe(200);
    const busy = await a.call('POST', '/migrate/export', { all: true, path: 'full.abxmove', password: PASS });
    expect(busy.s).toBe(409); expect(busy.j.busy.map((x: any) => x.name)).toEqual(['Beta']);
    expect(existsSync(join(a.exportDir, 'full.abxmove'))).toBe(false);
    await a.call('POST', `/profiles/${ids[1]}/stop`, {});

    const r = await a.call('POST', '/migrate/export', { all: true, path: 'full.abxmove', password: PASS, wait: true });
    expect(r.s).toBe(200);
    expect(r.j.profiles).toBe(3);
    expect(r.j.secrets.passwords).toBe(3);
    expect(JSON.stringify(r.j)).not.toContain(MARK);
    const st = await a.call('GET', '/migrate/status');
    expect(st.j.phase).toBe('done'); expect(st.j.last.ok).toBe(true);
    expect(JSON.stringify(st.j)).not.toContain(MARK);
    // exclusive create: a second export to the same name is a 409; overwrite:true replaces
    expect((await a.call('POST', '/migrate/export', { all: true, path: 'full.abxmove', password: PASS })).s).toBe(409);
    // the audit log mentions the export but never the passphrase/secrets
    const audit = readFileSync(join(a.dir, 'audit.log.jsonl'), 'utf8');
    expect(audit).toContain('migrate.export');
    expect(audit).not.toContain(PASS); expect(audit).not.toContain(MARK);
    expect(leftovers(a)).toEqual([]);
  });

  it('inspect: wrong passphrase is a generic 403, right one lists profiles and secret types without importing', async () => {
    const wrong = await a.call('POST', '/migrate/inspect', { path: 'full.abxmove', password: 'not the passphrase' });
    expect(wrong.s).toBe(403);
    const r = await a.call('POST', '/migrate/inspect', { path: 'full.abxmove', password: PASS });
    expect(r.s).toBe(200);
    expect(r.j.profiles.map((p: any) => p.name).sort()).toEqual(['Alpha', 'Beta', 'Vaulted']);
    expect(r.j.secrets).toMatchObject({ included: true, cookies: true, passwords: true });
    expect(JSON.stringify(r.j)).not.toContain(MARK);
    expect((await a.call('GET', '/profiles')).j.profiles.length).toBe(3); // nothing imported
  });

  it('merge into another app: new ids, data, secrets applied before first run, account, vault, state', async () => {
    mkdirSync(b.exportDir, { recursive: true });
    copyFileSync(join(a.exportDir, 'full.abxmove'), join(b.exportDir, 'in.abxmove'));
    expect((await b.call('POST', '/migrate/import', { path: 'in.abxmove', password: 'nope nope nope', mode: 'merge', wait: true })).s).toBe(403);
    expect((await b.call('GET', '/profiles')).j.profiles.length).toBe(0);
    const r = await b.call('POST', '/migrate/import', { path: 'in.abxmove', password: PASS, mode: 'merge', wait: true, options: { profiles: 'all', state: { templates: true, accounts: true } } });
    expect(r.s).toBe(200);
    expect(r.j.profiles.map((p: any) => p.status)).toEqual(['ok', 'ok', 'ok']);
    expect(JSON.stringify(r.j)).not.toContain(MARK);
    const list = (await b.call('GET', '/profiles')).j.profiles as Array<{ id: string; name: string }>;
    expect(list.map((p) => p.name).sort()).toEqual(['Alpha', 'Beta', 'Vaulted']);
    for (const p of list) expect(ids).not.toContain(p.id);
    const alpha = list.find((p) => p.name === 'Alpha')!;
    // the vaulted profile arrives vaulted: plaintext gone, sealed file present
    const vaulted = list.find((p) => p.name === 'Vaulted')!;
    expect(b.vault.sealedExists(vaulted.id)).toBe(true);
    expect(readdirSync(b.store.userDataDir(vaulted.id))).toEqual([]);
    // data + applied secrets (the fake adapter drops APPLIED.json) are in place before the profile ever ran
    expect(readFileSync(join(b.store.userDataDir(alpha.id), 'Default/Local Storage/leveldb/000003.log'), 'utf8')).toBe('LS-ALPHA');
    expect(JSON.parse(readFileSync(join(b.store.userDataDir(alpha.id), 'Default/APPLIED.json'), 'utf8'))).toEqual({ c: 1, p: 1 });
    const accs = await b.call('GET', `/profiles/${alpha.id}/accounts`);
    expect(accs.j.accounts?.length ?? accs.j.length).toBe(1);
    // a second import of the same file: names are made unique
    const r2 = await b.call('POST', '/migrate/import', { path: 'in.abxmove', password: PASS, mode: 'merge', wait: true, options: { profiles: [ids[0]] } });
    expect(r2.j.profiles[0].newName).toBe('Alpha (imported)');
    expect(leftovers(b)).toEqual([]);
  }, 60000);

  it('abort stops a running export, leaves no output and no temp files', async () => {
    const r = await a.call('POST', '/migrate/export', { all: true, path: 'abort.abxmove', password: PASS });
    expect(r.s).toBe(202);
    expect((await a.call('POST', '/migrate/abort', {})).j.aborted).toBe(true);
    const st = await done(a);
    expect(st.phase).toBe('aborted'); expect(st.last.ok).toBe(false);
    expect(existsSync(join(a.exportDir, 'abort.abxmove'))).toBe(false);
    expect(readdirSync(a.exportDir).filter((n) => n.includes('.tmp-'))).toEqual([]);
    expect(leftovers(a)).toEqual([]);
  });

  it('only one operation at a time (409)', async () => {
    const r1 = await a.call('POST', '/migrate/export', { all: true, path: 'one.abxmove', password: PASS });
    expect(r1.s).toBe(202);
    const r2 = await a.call('POST', '/migrate/inspect', { path: 'full.abxmove', password: PASS });
    expect(r2.s).toBe(409);
    await done(a);
    expect(existsSync(join(a.exportDir, 'one.abxmove'))).toBe(true);
  });
});

function leftovers(s: Stack): string[] {
  const t = join(s.exportDir, '.migrate-tmp');
  return existsSync(t) ? readdirSync(t) : [];
}

describe('restored data dir: pending secrets are applied right before the first start, then deleted', () => {
  it('start() applies the queued cookies/passwords through the adapter', async () => {
    const a = await stack({ open: { password: 'orig-pw' } });
    const id = await newProfile(a, 'Restoree');
    put(a.store.userDataDir(id), 'Default/Preferences', '{}');
    const w = await a.call('POST', '/migrate/export', { all: true, path: 'r.abxmove', password: PASS, wait: true });
    expect(w.s).toBe(200);
    const file = join(a.exportDir, 'r.abxmove');
    await a.close();
    const target = mkdtempSync(join(tmpdir(), 'abx-rest-')); dirs.push(target);
    const fresh = join(target, 'data');
    const rr = await restoreMoveFile(file, PASS, fresh);
    expect(rr.pendingSecrets.profiles).toBe(1);
    const b = await stack({ dir: fresh, open: { password: 'orig-pw' } });
    const ps0 = new PendingSecrets({ dir: fresh, key: b.store.deriveSubKey(PENDING_SECRETS_LABEL) });
    expect(ps0.has(id)).toBe(true);
    expect(existsSync(join(b.store.userDataDir(id), 'Default/APPLIED.json'))).toBe(false);
    expect((await b.call('POST', `/profiles/${id}/start`, {})).s).toBe(200);
    expect(JSON.parse(readFileSync(join(b.store.userDataDir(id), 'Default/APPLIED.json'), 'utf8'))).toEqual({ c: 1, p: 1 });
    const ps1 = new PendingSecrets({ dir: fresh, key: b.store.deriveSubKey(PENDING_SECRETS_LABEL) });
    expect(ps1.has(id)).toBe(false);
    await b.close();
  }, 90000);
});
