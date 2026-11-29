import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { ProfileStore, ProfilePasswordError } from '../src/store/profileStore.js';
import { encrypt, deriveKey } from '../src/store/crypto.js';
import { Launcher, LauncherError } from '../src/launcher/launcher.js';
import { FingerprintChromiumAdapter } from '../src/engine/fingerprintChromium.js';
import { StockChromiumAdapter } from '../src/engine/stockChromium.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';
import { AuditLog, ExtensionManager, ExtensionError, StatusStore, crc32 } from '../src/features/index.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'abx-ft-')); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const fp = { seed: 7, os: 'windows' as const };
const sample = { name: 'p1', tags: [] as string[], fingerprint: fp };

/** Test-side zip writer (can emit hostile entry names). */
function makeZip(files: Record<string, string | Buffer>, opts: { stored?: boolean } = {}): Buffer {
  const locals: Buffer[] = [], cds: Buffer[] = [];
  let off = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const comp = opts.stored ? data : deflateRawSync(data);
    const nm = Buffer.from(name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(opts.stored ? 0 : 8, 8);
    lh.writeUInt32LE(crc32(data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(opts.stored ? 0 : 8, 10);
    cd.writeUInt32LE(crc32(data), 16); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(nm.length, 28);
    cd.writeUInt32LE(off, 42);
    locals.push(lh, nm, comp); cds.push(cd, nm);
    off += 30 + nm.length + comp.length;
  }
  const cdBuf = Buffer.concat(cds);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cdBuf, end]);
}
const manifest = (extra: object = {}) => JSON.stringify({ manifest_version: 3, name: 'Demo', version: '1.0', ...extra });

describe('ProfileData extensions + backward compat', () => {
  it('persists status/startPages/bookmarks/extensions encrypted and validates them', () => {
    const root = tmp();
    const statuses = new StatusStore(root, ['Active']);
    const s = new ProfileStore(root, 'pw', { statuses });
    const p = s.create({ ...sample, status: 'Active', startPages: ['https://a.example', 'about:blank'], bookmarks: [{ title: 'SecretBookmarkTitle', url: 'https://b.example', folder: 'f' }], extensions: ['a'.repeat(32)] });
    expect(s.get(p.id)).toMatchObject({ status: 'Active', startPages: ['https://a.example', 'about:blank'], extensions: ['a'.repeat(32)] });
    s.close();
    expect(readFileSync(join(root, 'store.db')).includes(Buffer.from('SecretBookmarkTitle'))).toBe(false);
    const s2 = new ProfileStore(root, 'pw', { statuses });
    expect(() => s2.create({ ...sample, status: 'Bogus' })).toThrow(/Unknown status/);
    expect(() => s2.create({ ...sample, startPages: Array(11).fill('https://x.example') })).toThrow(/at most 10/);
    expect(() => s2.create({ ...sample, startPages: ['javascript:alert(1)'] })).toThrow(/http/);
    expect(() => s2.create({ ...sample, startPages: ['file:///etc/passwd'] })).toThrow(/http/);
    expect(() => s2.update(p.id, { bookmarks: [{ title: 't', url: 'data:text/html,x' }] })).toThrow();
    expect(() => s2.update(p.id, { extensions: ['nope'] })).toThrow();
    s2.close();
  });

  it('loads records written by the old schema (no new fields)', () => {
    const root = tmp();
    new ProfileStore(root, 'pw').close();
    const db = new DatabaseSync(join(root, 'store.db'));
    const salt = Buffer.from((db.prepare('SELECT v FROM meta WHERE k=?').get('salt') as { v: Uint8Array }).v);
    const key = deriveKey('pw', salt);
    const id = randomUUID();
    db.prepare('INSERT INTO profiles VALUES (?,?,?,?)').run(id, 1, null, encrypt(key, JSON.stringify({ name: 'old', tags: ['x'], fingerprint: fp })));
    db.close();
    const s = new ProfileStore(root, 'pw');
    const p = s.get(id)!;
    expect(p.name).toBe('old');
    expect(p.startPages).toBeUndefined();
    expect(p.passwordProtected).toBeUndefined();
    expect(s.update(id, { notes: 'n' }).notes).toBe('n');
    expect(s.verifyPassword(id)).toBe(true);
    s.close();
  });
});

describe('adapters pass start URLs and extensions', () => {
  const spec: LaunchSpec = { profileId: '1', userDataDir: 'd', fingerprint: fp, startUrls: ['https://a.example', 'https://b.example'], extensionDirs: ['C:\\e\\one', 'C:\\e\\two'] };
  it('stock adapter declares cdp extension loading', () => { expect(new StockChromiumAdapter('x').extensionLoading).toBe('cdp'); });
  for (const [n, ad] of [['stock', new StockChromiumAdapter('x')], ['fingerprint', new FingerprintChromiumAdapter('x')]] as const) {
    it(`${n} adapter`, () => {
      const a = ad.buildLaunchArgs(spec);
      expect(a.slice(-2)).toEqual(['https://a.example', 'https://b.example']);
      if (ad.extensionLoading === 'cdp') expect(a.some((x) => x.startsWith('--load-extension'))).toBe(false); // loaded via CDP instead
      else expect(a).toContain('--load-extension=C:\\e\\one,C:\\e\\two');
      const none = ad.buildLaunchArgs({ ...spec, startUrls: undefined, extensionDirs: undefined });
      expect(none[none.length - 1]).toBe('about:blank');
      expect(none.some((x) => x.startsWith('--load-extension'))).toBe(false);
    });
  }
});

const fakeAdapter: EngineAdapter = {
  id: 'fake', locate: async () => process.execPath, version: async () => '1',
  buildLaunchArgs: (s) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`],
};

describe('quick profiles', () => {
  it('wipes data dir and purges on stop; saveAsRegular keeps it', async () => {
    const store = new ProfileStore(tmp(), 'pw');
    const l = new Launcher({ store, adapter: fakeAdapter, spawnPrefixArgs: [fake], gracefulMs: 500 });
    const { profile, info } = await l.startQuick();
    expect(profile.ephemeral).toBe(true);
    writeFileSync(join(store.userDataDir(profile.id), 'junk'), 'x');
    expect(info.port).toBeGreaterThan(0);
    await l.stop(profile.id);
    expect(existsSync(store.userDataDir(profile.id))).toBe(false);
    expect(store.get(profile.id)).toBeUndefined();

    const q = l.createQuick();
    await l.start(q.id);
    const kept = l.saveAsRegular(q.id, 'Kept');
    expect(kept).toMatchObject({ ephemeral: false, name: 'Kept' });
    await l.stop(q.id);
    expect(store.get(q.id)?.name).toBe('Kept');
    expect(existsSync(store.userDataDir(q.id))).toBe(true);
    store.close();
  }, 30000);

  it('purgeStaleQuick removes leftovers', () => {
    const store = new ProfileStore(tmp(), 'pw');
    const l = new Launcher({ store, adapter: fakeAdapter });
    const a = store.createQuick(), b = store.create(sample);
    expect(l.purgeStaleQuick()).toEqual([a.id]);
    expect(store.get(b.id)).toBeDefined();
    store.close();
  });
});

describe('profile passwords', () => {
  it('requires the password to start; change/remove need the old one', async () => {
    const store = new ProfileStore(tmp(), 'pw');
    const l = new Launcher({ store, adapter: fakeAdapter, spawnPrefixArgs: [fake], gracefulMs: 500 });
    const p = store.create(sample);
    store.setPassword(p.id, 'hunter2');
    expect(store.get(p.id)!.passwordProtected).toBe(true);
    expect(JSON.stringify(store.get(p.id))).not.toMatch(/salt|hash|lock/);
    await expect(l.start(p.id)).rejects.toMatchObject({ code: 'locked' });
    await expect(l.start(p.id, { password: 'wrong' })).rejects.toBeInstanceOf(LauncherError);
    expect((await l.start(p.id, { password: 'hunter2' })).port).toBeGreaterThan(0);
    await l.stop(p.id);
    expect(() => store.setPassword(p.id, 'new')).toThrow(ProfilePasswordError);
    expect(() => store.setPassword(p.id, 'new', 'bad')).toThrow(ProfilePasswordError);
    store.setPassword(p.id, 'new', 'hunter2');
    expect(store.verifyPassword(p.id, 'hunter2')).toBe(false);
    expect(() => store.removePassword(p.id, 'bad')).toThrow(ProfilePasswordError);
    // a generic update cannot smuggle in / strip the lock
    store.update(p.id, { lock: undefined, notes: 'z' } as never);
    expect(store.verifyPassword(p.id, 'new')).toBe(true);
    store.removePassword(p.id, 'new');
    expect(store.get(p.id)!.passwordProtected).toBeUndefined();
    await l.start(p.id); await l.stop(p.id);
    store.close();
  }, 30000);
});

describe('ExtensionManager', () => {
  it('installs a zip, pins hashes, warns on dangerous permissions, detects tampering', () => {
    const root = tmp(), work = tmp();
    const zip = join(work, 'e.zip');
    writeFileSync(zip, makeZip({ 'manifest.json': manifest({ permissions: ['nativeMessaging', 'debugger', 'storage'], host_permissions: ['<all_urls>'] }), 'bg.js': 'console.log(1)' }));
    const m = new ExtensionManager(root);
    const r = m.installFromZip(zip);
    const codes = r.warnings.map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining(['all_hosts', 'permission:nativeMessaging', 'permission:debugger', 'wallet_theft_risk']));
    expect(r.meta.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.meta.id).toMatch(/^[a-p]{32}$/);
    expect(m.verify(r.meta.id)).toEqual({ ok: true, problems: [] });
    expect(m.resolveForLaunch([r.meta.id])).toEqual([m.packageDir(r.meta.id)]);
    writeFileSync(join(m.packageDir(r.meta.id), 'bg.js'), 'steal()');
    const v = m.verify(r.meta.id);
    expect(v.ok).toBe(false);
    expect(() => m.resolveForLaunch([r.meta.id])).toThrow(ExtensionError);
  });

  it('detects a tampered source archive and extra files', () => {
    const root = tmp(), work = tmp();
    const zip = join(work, 'e.zip');
    writeFileSync(zip, makeZip({ 'manifest.json': manifest() }, { stored: true }));
    const m = new ExtensionManager(root);
    const { meta } = m.installFromZip(zip);
    appendFileSync(join(root, 'extensions', meta.id, 'source.zip'), 'x');
    expect(m.verify(meta.id).problems.join()).toMatch(/archive/);
    const m2 = new ExtensionManager(root);
    writeFileSync(join(m2.packageDir(meta.id), 'extra.js'), '1');
    expect(m2.verify(meta.id).ok).toBe(false);
  });

  it('blocks zip-slip and other hostile archives', () => {
    const root = tmp(), work = tmp();
    const m = new ExtensionManager(root);
    const bad: Array<[string, Record<string, string>]> = [
      ['dotdot', { 'manifest.json': manifest(), '../../evil.js': 'x' }],
      ['nested dotdot', { 'manifest.json': manifest(), 'a/../../evil.js': 'x' }],
      ['backslash', { 'manifest.json': manifest(), '..\\..\\evil.js': 'x' }],
      ['absolute', { 'manifest.json': manifest(), '/etc/evil.js': 'x' }],
      ['drive', { 'manifest.json': manifest(), 'C:\\evil.js': 'x' }],
    ];
    for (const [label, files] of bad) {
      const z = join(work, `${label.replace(/ /g, '_')}.zip`);
      writeFileSync(z, makeZip(files));
      expect(() => m.installFromZip(z), label).toThrow(ExtensionError);
    }
    expect(existsSync(join(work, 'evil.js'))).toBe(false);
    expect(existsSync(join(root, 'evil.js'))).toBe(false);
    expect(m.list()).toHaveLength(0);
    expect(readdirSync(join(root, 'extensions'))).toEqual([]);
    // missing manifest, bad json, corrupt crc, non-zip
    const z1 = join(work, 'nomf.zip'); writeFileSync(z1, makeZip({ 'a.js': 'x' }));
    expect(() => m.installFromZip(z1)).toThrow(/manifest/);
    const z2 = join(work, 'badjson.zip'); writeFileSync(z2, makeZip({ 'manifest.json': '{nope' }));
    expect(() => m.installFromZip(z2)).toThrow(/JSON/);
    const z3 = join(work, 'notzip.zip'); writeFileSync(z3, 'hello');
    expect(() => m.installFromZip(z3)).toThrow(ExtensionError);
    const good = makeZip({ 'manifest.json': manifest() }, { stored: true });
    good[good.indexOf(Buffer.from('{"manifest_version"')) + 3] ^= 0xff; // flip a data byte -> CRC mismatch
    const z4 = join(work, 'crc.zip'); writeFileSync(z4, good);
    expect(() => m.installFromZip(z4)).toThrow(/CRC/);
    expect(() => m.installFromZip(join(work, 'x.txt'))).toThrow(/\.zip/);
  });

  it('installs from an unpacked dir, strips a single top folder from zips, flags wallets', () => {
    const root = tmp(), work = tmp();
    const m = new ExtensionManager(root);
    const d = join(work, 'unpacked'); mkdirSync(d);
    writeFileSync(join(d, 'manifest.json'), manifest({ name: 'My Wallet Helper', permissions: ['cookies'] }));
    const r = m.installFromDir(d);
    expect(r.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['wallet_related', 'permission:cookies']));
    expect(r.meta.archiveSha256).toBeUndefined();
    const z = join(work, 'top.zip'); writeFileSync(z, makeZip({ 'ext/manifest.json': manifest({ name: 'Other' }), 'ext/a.js': '1' }));
    const r2 = m.installFromZip(z);
    expect(existsSync(join(m.packageDir(r2.meta.id), 'manifest.json'))).toBe(true);
    expect(m.list()).toHaveLength(2);
    expect(m.remove(r2.meta.id)).toBe(true);
    expect(m.get(r2.meta.id)).toBeUndefined();
  });

  it('launcher loads verified extensions and refuses tampered ones', async () => {
    const root = tmp(), work = tmp();
    const m = new ExtensionManager(root);
    const d = join(work, 'u'); mkdirSync(d); writeFileSync(join(d, 'manifest.json'), manifest());
    const { meta } = m.installFromDir(d);
    const store = new ProfileStore(root, 'pw');
    const seen: LaunchSpec[] = [];
    const ad: EngineAdapter = { ...fakeAdapter, buildLaunchArgs: (s) => { seen.push(s); return fakeAdapter.buildLaunchArgs(s); } };
    const l = new Launcher({ store, adapter: ad, spawnPrefixArgs: [fake], gracefulMs: 500, extensions: m });
    const p = store.create({ ...sample, extensions: [meta.id], startPages: ['https://start.example'] });
    await l.start(p.id);
    expect(seen[0]!.extensionDirs).toEqual([m.packageDir(meta.id)]);
    expect(seen[0]!.startUrls).toEqual(['https://start.example']);
    await l.stop(p.id);
    writeFileSync(join(m.packageDir(meta.id), 'manifest.json'), manifest({ name: 'Evil' }));
    await expect(l.start(p.id)).rejects.toMatchObject({ code: 'start_failed' });
    store.close();
  }, 30000);
});


describe('AuditLog', () => {
  it('chains, masks secrets, resumes after reopen, and detects tampering', () => {
    const root = tmp();
    const a = new AuditLog(root);
    a.record('x.one', { profileId: 'p', password: 'hunter2', proxy: 'http://user:pw123@h:1', nested: { apiKey: 'K', ok: 1 } });
    a.record('x.two', { profileId: 'p' });
    new AuditLog(root).record('x.three');
    const raw = readFileSync(a.file, 'utf8');
    expect(raw).not.toMatch(/hunter2|pw123|"K"/);
    expect(raw).toContain('***');
    expect(a.verifyChain()).toEqual({ ok: true, entries: 3 });

    const lines = raw.split('\n').filter(Boolean);
    // modify an entry
    const mod = [...lines]; mod[1] = mod[1]!.replace('x.two', 'x.TWO');
    writeFileSync(a.file, mod.join('\n') + '\n');
    expect(a.verifyChain()).toMatchObject({ ok: false, brokenAt: 2 });
    // delete a middle entry
    writeFileSync(a.file, [lines[0], lines[2]].join('\n') + '\n');
    expect(a.verifyChain()).toMatchObject({ ok: false, brokenAt: 2 });
    // reorder
    writeFileSync(a.file, [lines[1], lines[0], lines[2]].join('\n') + '\n');
    expect(a.verifyChain().ok).toBe(false);
    // tail truncation caught only with an anchor
    const head = new AuditLog(root).head();
    writeFileSync(a.file, lines.slice(0, 2).join('\n') + '\n');
    expect(a.verifyChain().ok).toBe(true);
    expect(a.verifyChain(head)).toMatchObject({ ok: false });
    // garbage
    writeFileSync(a.file, lines.join('\n') + '\nnot json\n');
    expect(a.verifyChain().ok).toBe(false);
  });

  it('records store, launcher and extension events through the sink hook', async () => {
    const root = tmp();
    const audit = new AuditLog(root);
    const store = new ProfileStore(root, 'pw', { audit });
    const l = new Launcher({ store, adapter: fakeAdapter, spawnPrefixArgs: [fake], gracefulMs: 500, audit });
    const p = store.create({ ...sample, proxy: { type: 'http', host: 'h', port: 1, username: 'u', password: 'PROXYPW' } });
    store.setPassword(p.id, 'LOCKPW');
    await expect(l.start(p.id)).rejects.toBeInstanceOf(LauncherError);
    await l.start(p.id, { password: 'LOCKPW' });
    await l.stop(p.id);
    store.update(p.id, { notes: 'SECRETNOTE' });
    store.trash(p.id);
    const text = readFileSync(audit.file, 'utf8');
    for (const a of ['profile.create', 'profile.password_set', 'launch.locked', 'launch.start', 'launch.stop', 'profile.update', 'profile.trash']) expect(text).toContain(a);
    expect(text).not.toMatch(/PROXYPW|LOCKPW|SECRETNOTE/);
    expect(audit.verifyChain().ok).toBe(true);
    store.close();
  }, 30000);
});

describe('StatusStore', () => {
  it('persists add/rename/remove', () => {
    const root = tmp();
    const s = new StatusStore(root);
    s.add('New'); s.add('Warm'); s.rename('New', 'Fresh'); s.remove('Warm');
    expect(new StatusStore(root).list()).toEqual(['Fresh']);
  });
});
