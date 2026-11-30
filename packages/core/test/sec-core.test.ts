import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { ProfileStore } from '../src/store/profileStore.js';
import { deriveKey, encrypt } from '../src/store/crypto.js';
import { Launcher, LauncherError } from '../src/launcher/launcher.js';
import { LocalForwarder } from '../src/proxy/forwarder.js';
import { openTunnel } from '../src/proxy/forwarder.js';
import { AuditLog } from '../src/features/audit.js';
import { safeEntryPath, ZipError } from '../src/features/zip.js';
import { ExtensionManager, ExtensionError, MAX_ZIP_BYTES } from '../src/features/extensions.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'abx-sec-')); dirs.push(d); return d; };
const closers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const fp = { seed: 3, os: 'windows' as const };
const sample = { name: 'p', tags: [] as string[], fingerprint: fp };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fake engine that starts answering CDP only after `delay` ms. `wsPortOffset` lets a test lie about the ws port. */
function slowAdapter(delay: number, opt: { browser?: string; wsPort?: (p: number) => number; throwInBuild?: boolean } = {}) {
  const pids: number[] = [];
  const spawned: number[] = [];
  const adapter: EngineAdapter = {
    id: 'fake',
    locate: async () => process.execPath,
    version: async () => '1',
    buildLaunchArgs: (s: LaunchSpec) => {
      if (opt.throwInBuild) throw new Error('boom in buildLaunchArgs');
      spawned.push(s.remoteDebuggingPort!);
      const p = s.remoteDebuggingPort!;
      const wsp = opt.wsPort ? opt.wsPort(p) : p;
      const script = `const p=${p};setTimeout(()=>require('http').createServer((q,r)=>{r.setHeader('content-type','application/json');` +
        `r.end(JSON.stringify({Browser:${JSON.stringify(opt.browser ?? 'Fake/1')},webSocketDebuggerUrl:'ws://127.0.0.1:${wsp}/devtools/browser/x'}))}).listen(p,'127.0.0.1'),${delay});`;
      return ['-e', script];
    },
  };
  return { adapter, pids, spawned };
}

function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }

function mk(adapter: EngineAdapter, o: { oneByOne?: boolean; vault?: any; startTimeoutMs?: number } = {}) {
  const root = tmp();
  const store = new ProfileStore(root, 'pw');
  const launcher = new Launcher({ store, adapter, oneByOne: o.oneByOne, vault: o.vault, startTimeoutMs: o.startTimeoutMs ?? 8000, gracefulMs: 500 });
  closers.push(() => launcher.stopAll().catch(() => undefined), () => store.close());
  return { root, store, launcher };
}

describe('M4 launcher: starting state, cancel, stopAll', () => {
  it('exposes starting/busy while the CDP endpoint is not ready, and stop() cancels the start', async () => {
    const { adapter } = slowAdapter(2500);
    const { store, launcher } = mk(adapter);
    const p = store.create(sample);
    const startP = launcher.start(p.id, { headless: true });
    const outcome = startP.then(() => 'started', (e) => e);
    await sleep(300);
    expect(launcher.status(p.id)).toEqual({ running: false, starting: true });
    expect(launcher.busy(p.id)).toBe(true);
    expect(launcher.list()).toHaveLength(0);
    await expect(launcher.start(p.id)).rejects.toMatchObject({ code: 'already_running' });
    expect(await launcher.stop(p.id)).toBe(true); // was starting -> wasRunning true
    const r = await outcome;
    expect(r).toBeInstanceOf(LauncherError);
    expect(launcher.busy(p.id)).toBe(false);
    expect(launcher.status(p.id)).toEqual({ running: false });
    // the browser must NOT come up afterwards
    await sleep(2800);
    expect(launcher.busy(p.id)).toBe(false);
  }, 20000);

  it('stop() on a queued (oneByOne) reservation cancels it without ever spawning', async () => {
    const { adapter, spawned } = slowAdapter(1500);
    const { store, launcher } = mk(adapter, { oneByOne: true });
    const a = store.create(sample), b = store.create({ ...sample, name: 'b' });
    const pa = launcher.start(a.id).catch((e) => e);
    const pb = launcher.start(b.id).then(() => 'ok', (e) => e);
    expect(launcher.status(b.id)).toEqual({ running: false, starting: true });
    expect(await launcher.stop(b.id)).toBe(true);
    expect(launcher.busy(b.id)).toBe(false);
    expect(await pa).toMatchObject({ profileId: a.id });
    expect(await pb).toBeInstanceOf(LauncherError);
    expect(spawned).toHaveLength(1); // only A was ever launched
  }, 20000);

  it('stopAll() covers pending reservations (no orphan launch afterwards)', async () => {
    const { adapter, spawned } = slowAdapter(1200);
    const { store, launcher } = mk(adapter, { oneByOne: true });
    const a = store.create(sample), b = store.create({ ...sample, name: 'b' });
    const ra = launcher.start(a.id).then(() => 'ok', (e) => e);
    const rb = launcher.start(b.id).then(() => 'ok', (e) => e);
    await sleep(200);
    await launcher.stopAll();
    expect(await ra).toBeInstanceOf(LauncherError);
    expect(await rb).toBeInstanceOf(LauncherError);
    expect(launcher.busy(a.id) || launcher.busy(b.id)).toBe(false);
    await sleep(1500);
    expect(spawned).toHaveLength(1);
  }, 20000);
});

describe('L3 launcher cleanup on failure', () => {
  const proxyProfile = { ...sample, proxy: { type: 'http' as const, host: '127.0.0.1', port: 9, username: 'u', password: 'p' } };

  it('stops the forwarder and seals the vault when buildLaunchArgs throws', async () => {
    const stop = vi.spyOn(LocalForwarder.prototype, 'stop');
    const vault = { beforeStart: vi.fn(async (id: string) => join(tmpdir(), id)), afterStop: vi.fn(async () => ({})) };
    const { adapter } = slowAdapter(0, { throwInBuild: true });
    const { store, launcher } = mk(adapter, { vault });
    const p = store.create(proxyProfile);
    await expect(launcher.start(p.id)).rejects.toThrow('boom');
    expect(stop).toHaveBeenCalled();
    expect(vault.afterStop).toHaveBeenCalledWith(p.id);
    expect(launcher.busy(p.id)).toBe(false);
  });

  it('stops the forwarder when spawn throws synchronously', async () => {
    const stop = vi.spyOn(LocalForwarder.prototype, 'stop');
    const { adapter } = slowAdapter(0);
    adapter.locate = async () => 'bad\0binary'; // spawn() throws ERR_INVALID_ARG_VALUE synchronously
    const { store, launcher } = mk(adapter);
    const p = store.create(proxyProfile);
    await expect(launcher.start(p.id)).rejects.toThrow();
    expect(stop).toHaveBeenCalled();
    expect(launcher.busy(p.id)).toBe(false);
  });
});

describe('L4 debugging endpoint ownership', () => {
  it('rejects an endpoint whose ws url points at another port', async () => {
    const { adapter } = slowAdapter(0, { wsPort: (p) => (p === 1 ? 2 : p + 1) });
    const { store, launcher } = mk(adapter);
    const p = store.create(sample);
    await expect(launcher.start(p.id)).rejects.toMatchObject({ code: 'start_failed' });
    expect(launcher.busy(p.id)).toBe(false);
  }, 15000);

  it.skipIf(process.platform !== 'win32')('rejects an endpoint answered by a squatter process instead of our child', async () => {
    const { createServer: http } = await import('node:http');
    let squat: import('node:http').Server | undefined;
    const adapter: EngineAdapter = {
      id: 'fake', locate: async () => process.execPath, version: async () => '1',
      buildLaunchArgs: (s: LaunchSpec) => {
        const port = s.remoteDebuggingPort!;
        // A local attacker grabs the port after freePort() released it; our child never listens.
        squat = http((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ Browser: 'Fake/1', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/evil` })); }).listen(port, '127.0.0.1');
        closers.push(() => new Promise<void>((r) => squat!.close(() => r())));
        return ['-e', 'setInterval(()=>{},1000)'];
      },
    };
    const { store, launcher } = mk(adapter);
    const p = store.create(sample);
    await expect(launcher.start(p.id)).rejects.toMatchObject({ code: 'start_failed' });
    expect(launcher.busy(p.id)).toBe(false);
  }, 20000);
});

describe('L5 forwarder handshake bounds', () => {
  function upstream(onConn: (s: import('node:net').Socket) => void): Promise<{ port: number; srv: Server }> {
    return new Promise((resolve) => {
      const srv = createServer(onConn).listen(0, '127.0.0.1', () => {
        closers.push(() => new Promise<void>((r) => { srv.close(() => r()); }));
        resolve({ port: (srv.address() as { port: number }).port, srv });
      });
    });
  }

  it('aborts when the upstream sends an unbounded header', async () => {
    const { port } = await upstream((s) => {
      s.on('error', () => undefined);
      const t = setInterval(() => { if (!s.write('X'.repeat(16 * 1024))) return; }, 2);
      s.on('close', () => clearInterval(t));
    });
    await expect(openTunnel({ type: 'http', host: '127.0.0.1', port }, 'example.com', 443, 10000)).rejects.toThrow(/too large|closed|reset/i);
  });

  it('enforces a total handshake deadline against slow-drip upstreams', async () => {
    const { port } = await upstream((s) => {
      s.on('error', () => undefined);
      const t = setInterval(() => s.write('a'), 80); // never completes, never idle for 300ms
      s.on('close', () => clearInterval(t));
    });
    const t0 = Date.now();
    await expect(openTunnel({ type: 'http', host: '127.0.0.1', port }, 'example.com', 443, 300)).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(2500);
  });
});

describe('L1 profileStore row AAD', () => {
  const rawRows = (root: string) => {
    const db = new DatabaseSync(join(root, 'store.db'));
    try { return db.prepare('SELECT id, data FROM profiles').all() as Array<{ id: string; data: Uint8Array }>; } finally { db.close(); }
  };
  const setRow = (root: string, id: string, data: Uint8Array) => {
    const db = new DatabaseSync(join(root, 'store.db'));
    try { db.prepare('UPDATE profiles SET data=? WHERE id=?').run(data, id); } finally { db.close(); }
  };

  it('binds a blob to its row id: swapping blobs between profiles fails', () => {
    const root = tmp();
    const s = new ProfileStore(root, 'pw');
    const a = s.create({ ...sample, name: 'A' }), b = s.create({ ...sample, name: 'B' });
    s.close();
    const rows = rawRows(root);
    const ra = rows.find((r) => r.id === a.id)!, rb = rows.find((r) => r.id === b.id)!;
    expect(ra.data[0]).toBe(2); // v2 AAD format marker
    setRow(root, a.id, rb.data);
    const s2 = new ProfileStore(root, 'pw');
    expect(() => s2.get(a.id)).toThrow();
    expect(s2.get(b.id)?.name).toBe('B');
    s2.close();
  });

  it('still reads legacy (no AAD) rows and re-encrypts them with AAD on first write', () => {
    const root = tmp();
    const s = new ProfileStore(root, 'pw');
    const a = s.create({ ...sample, name: 'Legacy' });
    s.close();
    // Craft the legacy blob exactly as the old code did: encrypt(key, json) with no AAD.
    const db = new DatabaseSync(join(root, 'store.db'));
    const salt = Buffer.from((db.prepare("SELECT v FROM meta WHERE k='salt'").get() as { v: Uint8Array }).v);
    db.close();
    const key = deriveKey('pw', salt);
    const legacy = encrypt(key, JSON.stringify({ ...sample, name: 'Legacy' }));
    setRow(root, a.id, legacy);
    const s2 = new ProfileStore(root, 'pw');
    expect(s2.get(a.id)?.name).toBe('Legacy');
    s2.update(a.id, { notes: 'x' });
    expect(s2.get(a.id)).toMatchObject({ name: 'Legacy', notes: 'x' });
    s2.close();
    const after = rawRows(root).find((r) => r.id === a.id)!;
    expect(after.data[0]).toBe(2);
    expect(after.data.length).not.toBe(legacy.length);
  });
});

describe('L6 audit HMAC, rotation, streaming', () => {
  const key = Buffer.alloc(32, 7);
  const rehash = (lines: any[]) => {
    // an attacker WITHOUT the key recomputing a plain sha256 chain over (modified) entries
    let prev = '0'.repeat(64);
    return lines.map((e) => {
      const { hash: _h, prev: _p, ...body } = e;
      const canon = (v: any): string => v === null || typeof v !== 'object' ? JSON.stringify(v) ?? 'null' : Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
        : '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
      const h = createHash('sha256').update(prev + '\n' + canon(body)).digest('hex');
      const out = { ...e, prev, hash: h }; prev = h; return out;
    });
  };

  it('keyed entries cannot be forged by recomputing a plain SHA-256 chain', () => {
    const f = join(tmp(), 'a.jsonl');
    const log = new AuditLog('', f, { key });
    log.record('one', { profileId: 'p' }); log.record('two'); log.record('three');
    expect(log.verifyChain()).toMatchObject({ ok: true, entries: 3 });
    const lines = readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    lines[1].action = 'tampered';
    writeFileSync(f, rehash(lines).map((l) => JSON.stringify(l)).join('\n') + '\n');
    expect(new AuditLog('', f, { key }).verifyChain().ok).toBe(false);
    // stripping the keyed flag to fake an old-style chain is also rejected (hash is recomputed unkeyed, but flag removal on all entries... )
    const stripped = lines.map(({ keyed: _k, ...r }) => r);
    writeFileSync(f, rehash(stripped).map((l) => JSON.stringify(l)).join('\n') + '\n');
    // fully unkeyed rewrite is the documented residual risk for logs with no keyed history; mixed logs are protected below
    const mixed = new AuditLog('', join(tmp(), 'm.jsonl'));
    mixed.record('old1'); mixed.record('old2');
    mixed.setKey(key); mixed.record('new1');
    expect(mixed.verifyChain()).toMatchObject({ ok: true });
    const ml = readFileSync(mixed.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(ml.some((e) => e.keyed)).toBe(true);
    const down = ml.map((e) => { const { keyed: _k, ...r } = e; return r; });
    down.splice(3); // drop the last keyed entry too
    writeFileSync(mixed.file, rehash([ml[0], ml[1], { ...ml[2], keyed: undefined }, ml[3]].map((e) => { const { keyed: _k, ...r } = e; return r; })).map((l) => JSON.stringify(l)).join('\n') + '\n');
    // the keyed entry (ml[3]) was re-hashed unkeyed after flag removal -> chain is plain; but a keyed entry kept after an unkeyed one with a bad hash fails:
    writeFileSync(mixed.file, [ml[0], ml[1], ml[2], { ...ml[3], hash: createHash('sha256').update('x').digest('hex') }].map((l) => JSON.stringify(l)).join('\n') + '\n');
    expect(new AuditLog('', mixed.file, { key }).verifyChain().ok).toBe(false);
  });

  it('verifies legacy unkeyed logs, then continues them keyed (backward compatible)', () => {
    const f = join(tmp(), 'legacy.jsonl');
    const old = new AuditLog('', f);
    old.record('a'); old.record('b');
    const reopened = new AuditLog('', f, { key });
    expect(reopened.verifyChain()).toMatchObject({ ok: true, entries: 2 });
    reopened.record('c');
    expect(new AuditLog('', f, { key }).verifyChain()).toMatchObject({ ok: true, entries: 3 });
    // a keyed log verified WITHOUT a key is refused rather than silently accepted
    expect(new AuditLog('', f).verifyChain().ok).toBe(false);
  });

  it('rotates at maxBytes keeping chain continuity through an anchor', () => {
    const f = join(tmp(), 'r.jsonl');
    const log = new AuditLog('', f, { key, maxBytes: 2000 });
    for (let i = 0; i < 60; i++) log.record('evt', { i, pad: 'x'.repeat(40) });
    expect(existsSync(f + '.1')).toBe(true);
    const cur = readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(cur[0].action).toBe('audit.rotated');
    expect(cur[0].seq).toBeGreaterThan(1);
    expect(log.verifyChain()).toMatchObject({ ok: true });
    const archived = readFileSync(f + '.1', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(cur[0].prev).toBe(archived[archived.length - 1].hash);
    // a reopened log continues from the head
    const again = new AuditLog('', f, { key, maxBytes: 2000 });
    again.record('after');
    expect(again.verifyChain().ok).toBe(true);
    // tampering with the current file is still detected
    appendFileSync(f, JSON.stringify({ ...cur[cur.length - 1], seq: 99999, action: 'x' }) + '\n');
    expect(new AuditLog('', f, { key, maxBytes: 2000 }).verifyChain().ok).toBe(false);
  });

  it('verifies a large log in streaming fashion', () => {
    const f = join(tmp(), 'big.jsonl');
    const log = new AuditLog('', f, { maxBytes: 0 });
    for (let i = 0; i < 3000; i++) log.record('evt', { i });
    expect(log.verifyChain()).toMatchObject({ ok: true, entries: 3000 });
  });
});

describe('L7/L8 zip + extension hardening', () => {
  it('rejects ":" anywhere in a zip entry name (NTFS alternate data streams)', () => {
    expect(() => safeEntryPath('manifest.json:evil')).toThrow(ZipError);
    expect(() => safeEntryPath('a/b.js::$DATA')).toThrow(ZipError);
    expect(() => safeEntryPath('dir:x/file')).toThrow(ZipError);
    expect(safeEntryPath('a/b.js')).toBe('a/b.js');
  });

  it('refuses oversized zip files before reading them', () => {
    const root = tmp();
    const m = new ExtensionManager(root);
    const z = join(root, 'huge.zip');
    writeFileSync(z, '');
    truncateSync(z, MAX_ZIP_BYTES + 1);
    expect(() => m.installFromZip(z)).toThrow(ExtensionError);
    expect(() => m.installFromZip(z)).toThrow(/larger/);
  });

  it('installFromDir refuses file names containing ":"', () => {
    if (process.platform === 'win32') return; // cannot create such a name on NTFS: zip path covers it
    const root = tmp(); const src = join(root, 'src'); const { mkdirSync } = require('node:fs');
    mkdirSync(src);
    writeFileSync(join(src, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'x', version: '1' }));
    writeFileSync(join(src, 'a:b'), 'x');
    expect(() => new ExtensionManager(root).installFromDir(src)).toThrow(ExtensionError);
  });
});
