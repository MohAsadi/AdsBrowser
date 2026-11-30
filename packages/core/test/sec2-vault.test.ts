import { afterAll, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 120_000 });
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, createHmac } from 'node:crypto';
import { createRequire } from 'node:module';

const hoisted = vi.hoisted(() => ({ failRm: false }));
vi.mock('node:fs/promises', async (orig) => {
  const real = await orig<typeof import('node:fs/promises')>();
  return {
    ...real,
    // Simulates "something holds the directory open": renaming TO a ".rm-" sibling fails while the flag is set.
    rename: async (a: string, b: string) => {
      if (hoisted.failRm && /\.rm-[0-9a-f]+$/.test(String(b))) throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
      return real.rename(a, b);
    },
  };
});

import { ProfileStore } from '../src/store/profileStore.js';
import { Vault, VaultError, secureRemove, validateEntryPath, processUsesPath, exportSessionBundle, plainDataIO } from '../src/vault/index.js';
import { Launcher } from '../src/launcher/launcher.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const roots: string[] = [];
const tmp = (p = 'abx-s2-') => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const FAST = { overwrite: false };
const sample = { name: 'p1', tags: [] as string[], fingerprint: { seed: 1, os: 'windows' as const } };

function put(dir: string, rel: string, data: string) { mkdirSync(join(dir, ...rel.split('/').slice(0, -1)), { recursive: true }); writeFileSync(join(dir, ...rel.split('/')), data); }
async function codeOf(p: Promise<unknown>) { try { await p; } catch (e) { return e instanceof VaultError ? e.code : 'other:' + (e as Error).message; } return 'ok'; }

describe('H1: subkeys survive upgradeKdf', () => {
  it('legacy scrypt store: vault + sealed profile + audit subkey still work after upgrade and reopen', async () => {
    const root = tmp();
    const s = new ProfileStore(root, 'pw'); // legacy scrypt
    const p = s.create(sample);
    const auditBefore = s.deriveSubKey('audit'), vaultBefore = s.deriveSubKey('vault');
    const v = new Vault({ dataDir: root, key: vaultBefore, plainDir: (id) => s.userDataDir(id), ...FAST });
    put(s.userDataDir(p.id), 'Default/Cookies', 'SESSION-1');
    await v.setProfileEnabled(p.id, true);
    expect(existsSync(v.sealedPath(p.id))).toBe(true);

    const up = await s.upgradeKdf('pw');
    expect(up.upgraded).toBe(true);
    expect(s.deriveSubKey('vault').equals(vaultBefore)).toBe(true);
    expect(s.deriveSubKey('audit').equals(auditBefore)).toBe(true);
    s.close();

    const s2 = await ProfileStore.open(root, 'pw');
    expect(s2.kdfName()).toBe('argon2id');
    expect(s2.deriveSubKey('vault').equals(vaultBefore)).toBe(true);
    expect(s2.deriveSubKey('audit').equals(auditBefore)).toBe(true);
    // Vault config.bin authenticates (constructor would throw auth-failed otherwise) and the sealed profile decrypts.
    const v2 = new Vault({ dataDir: root, key: s2.deriveSubKey('vault'), plainDir: (id) => s2.userDataDir(id), ...FAST });
    const run = await v2.beforeStart(p.id);
    expect(readFileSync(join(run, 'Default', 'Cookies'), 'utf8')).toBe('SESSION-1');
    await v2.afterStop(p.id);
    // keyed audit entries made before the upgrade verify with the same key
    const mac = (k: Buffer) => createHmac('sha256', k).update('entry').digest('hex');
    expect(mac(s2.deriveSubKey('audit'))).toBe(mac(auditBefore));
    s2.close();
  });

  it('fresh Argon2 stores and never-upgraded stores keep stable subkeys across reopen', async () => {
    const a = tmp();
    const s = await ProfileStore.open(a, 'pw');
    const k = s.deriveSubKey('vault'); s.close();
    const s2 = await ProfileStore.open(a, 'pw');
    expect(s2.deriveSubKey('vault').equals(k)).toBe(true);
    expect(new DatabaseSync(join(a, 'store.db')).prepare("SELECT 1 FROM meta WHERE k='subkey_base'").get()).toBeUndefined();
    s2.close();
    const b = tmp();
    const l = new ProfileStore(b, 'pw'); const lk = l.deriveSubKey('audit'); l.close();
    const l2 = new ProfileStore(b, 'pw'); expect(l2.deriveSubKey('audit').equals(lk)).toBe(true); l2.close();
  });

  it('a wrong master password never yields the wrapped base', async () => {
    const root = tmp();
    const s = new ProfileStore(root, 'pw'); await s.upgradeKdf('pw'); s.close();
    await expect(ProfileStore.open(root, 'other')).rejects.toThrow();
  });
});

describe('L5: kdf backup + legacy rows', () => {
  it('removeKdfBackup securely deletes the weak-KDF snapshot (only after upgrade)', async () => {
    const root = tmp();
    const s = new ProfileStore(root, 'pw'); s.create(sample);
    await expect(s.removeKdfBackup()).rejects.toThrow();
    const r = await s.upgradeKdf('pw');
    expect(existsSync(r.backupPath!)).toBe(true);
    const removed = await s.removeKdfBackup();
    expect(removed).toEqual(['store.db.scrypt-backup']);
    expect(existsSync(r.backupPath!)).toBe(false);
    expect(s.list()).toHaveLength(1);
    s.close();
  });

  it('upgradeKdf({removeBackup:true}) leaves no backup behind', async () => {
    const root = tmp();
    const s = new ProfileStore(root, 'pw'); s.create(sample);
    const r = await s.upgradeKdf('pw', { removeBackup: true });
    expect(r.upgraded).toBe(true); expect(r.backupPath).toBeUndefined();
    expect(readdirSync(root).some((f) => f.includes('scrypt-backup'))).toBe(false);
    s.close();
  });

  it('opening re-encrypts every legacy (no-AAD) row with AAD', async () => {
    const root = tmp();
    const s = new ProfileStore(root, 'pw');
    const p = s.create(sample); s.close();
    const db = new DatabaseSync(join(root, 'store.db'));
    const salt = Buffer.from((db.prepare("SELECT v FROM meta WHERE k='salt'").get() as { v: Uint8Array }).v);
    const { deriveKey, encrypt } = await import('../src/store/crypto.js');
    db.prepare('UPDATE profiles SET data=? WHERE id=?').run(encrypt(deriveKey('pw', salt), JSON.stringify(sample)), p.id);
    expect((db.prepare('SELECT data FROM profiles').get() as { data: Uint8Array }).data[0]).not.toBe(2);
    db.close();
    const s2 = new ProfileStore(root, 'pw'); s2.close();
    const db2 = new DatabaseSync(join(root, 'store.db'));
    expect((db2.prepare('SELECT data FROM profiles').get() as { data: Uint8Array }).data[0]).toBe(2);
    db2.close();
    const s3 = new ProfileStore(root, 'pw'); expect(s3.get(p.id)?.name).toBe('p1'); s3.close();
  });
});

describe('M1: secureRemove renames first', () => {
  it('a locked directory is left fully intact (nothing truncated) and reported not removed', async () => {
    const d = join(tmp(), 'run1');
    put(d, 'a/one.txt', 'ONE'); put(d, 'two.txt', 'TWO');
    hoisted.failRm = true;
    try { expect(await secureRemove(d, { overwrite: true })).toBe(false); } finally { hoisted.failRm = false; }
    expect(readFileSync(join(d, 'a', 'one.txt'), 'utf8')).toBe('ONE');
    expect(readFileSync(join(d, 'two.txt'), 'utf8')).toBe('TWO');
    expect(await secureRemove(d, { overwrite: true })).toBe(true);
    expect(existsSync(d)).toBe(false);
    expect(readdirSync(join(d, '..')).some((n) => n.includes('.rm-'))).toBe(false);
  });

  it('vault: failed plaintext removal keeps the run dir intact; open() re-seals or fails, never hands out a flagged dir; seal never truncates the good file', async () => {
    const data = tmp(); const plain = join(data, 'profiles-data'); mkdirSync(plain);
    const v = new Vault({ dataDir: data, key: randomBytes(32), plainDir: (id) => join(plain, id), overwrite: true, defaultGlobal: true });
    const id = 'prof1';
    const run = await v.beforeStart(id);
    put(run, 'Default/Cookies', 'GOOD-COOKIES');
    hoisted.failRm = true;
    let r;
    try {
      r = await v.afterStop(id);
      expect(r.sealed).toBe(true); expect(r.plaintextRemoved).toBe(false);
      expect(readFileSync(join(run, 'Default', 'Cookies'), 'utf8')).toBe('GOOD-COOKIES');
      expect((await v.status([id])).needsAttention.map((x) => x.id)).toContain(id);
      expect(await codeOf(v.open(id))).toBe('leftover'); // still locked: refuses rather than returning the dir
      expect(readFileSync(join(run, 'Default', 'Cookies'), 'utf8')).toBe('GOOD-COOKIES');
    } finally { hoisted.failRm = false; }
    const run2 = await v.open(id); // lock released: re-seal, remove, then unseal fresh
    expect(readFileSync(join(run2, 'Default', 'Cookies'), 'utf8')).toBe('GOOD-COOKIES');
    await v.afterStop(id);
    const run3 = await v.open(id);
    expect(readFileSync(join(run3, 'Default', 'Cookies'), 'utf8')).toBe('GOOD-COOKIES');
    await v.afterStop(id);
  });

  it('recover() discards half-removed .rm-* dirs', async () => {
    const data = tmp(); const plain = join(data, 'profiles-data'); mkdirSync(plain);
    const v = new Vault({ dataDir: data, key: randomBytes(32), plainDir: (id) => join(plain, id), ...FAST });
    put(join(data, 'run', 'abc.rm-0123abcd'), 'x', '');
    const rep = await v.recover();
    expect(rep.discarded).toContain('abc.rm-0123abcd');
    expect(existsSync(join(data, 'run', 'abc.rm-0123abcd'))).toBe(false);
  });
});

describe('M2: live browsers are never sealed or shredded', () => {
  it('launcher: an old child exiting after a newer start took over does not seal or purge it', () => {
    const calls: string[] = [];
    const vault = { afterStop: async (id: string) => { calls.push(id); return {}; } } as unknown as Vault;
    const store = { get: () => ({ ephemeral: true }), purge: (id: string) => { calls.push('purge:' + id); } } as unknown as ProfileStore;
    const l = new Launcher({ store, adapter: {} as never, vault });
    const oldE = { exited: true, exitWaiters: [] }, newE = { exited: false, exitWaiters: [] };
    (l as any).entries.set('p', newE);
    (l as any).afterExit('p', oldE);
    expect(calls).toEqual([]);
    (l as any).entries.delete('p');
    (l as any).afterExit('p', oldE); // nobody owns it any more: the normal path still seals
    expect(calls).toContain('p');
  });

  it('recover(): a run dir used by a live process is flagged, left untouched, and open() refuses it', async () => {
    const data = tmp(); const plain = join(data, 'profiles-data'); mkdirSync(plain);
    let live = true;
    const v = new Vault({ dataDir: data, key: randomBytes(32), plainDir: (id) => join(plain, id), isLive: () => live, ...FAST });
    put(join(data, 'run', 'p1'), 'Default/Cookies', 'LIVE');
    const rep = await v.recover();
    expect(rep.live).toEqual(['p1']); expect(rep.resealed).toEqual([]);
    expect(readFileSync(join(data, 'run', 'p1', 'Default', 'Cookies'), 'utf8')).toBe('LIVE');
    expect(v.sealedExists('p1')).toBe(false);
    expect(await codeOf(v.open('p1'))).toBe('busy');
    expect(await codeOf(v.seal('p1'))).toBe('busy');
    expect(await codeOf(v.setProfileEnabled('p1', true))).toBe('busy');
    live = false; // browser gone: now it is an ordinary crash leftover and gets sealed on open
    const run = await v.open('p1');
    expect(readFileSync(join(run, 'Default', 'Cookies'), 'utf8')).toBe('LIVE');
    await v.afterStop('p1');
  });

  it('recover(): isLive that throws fails closed', async () => {
    const data = tmp();
    const v = new Vault({ dataDir: data, key: randomBytes(32), plainDir: (id) => join(data, 'pd', id), isLive: () => { throw new Error('boom'); }, ...FAST });
    put(join(data, 'run', 'p2'), 'f', 'x');
    expect((await v.recover()).live).toEqual(['p2']);
  });

  it('processUsesPath finds a real process by command line and fails closed only on errors', async () => {
    const marker = join(tmp(), 'user-data-' + randomBytes(6).toString('hex'));
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)', '--', `--user-data-dir=${marker}`], { stdio: 'ignore', windowsHide: true });
    try {
      await new Promise((r) => setTimeout(r, 500));
      expect(await processUsesPath(marker)).toBe(true);
      expect(await processUsesPath(join(tmp(), 'nobody-' + randomBytes(6).toString('hex')))).toBe(false);
    } finally { child.kill(); }
  }, 120_000);
});

describe('M3: purge deletes the sealed file', () => {
  it('onPurge fires for purge and trash expiry; vault.forget removes the sealed file; orphans are found', async () => {
    const root = tmp();
    const s = await ProfileStore.open(root, 'pw');
    const v = new Vault({ dataDir: root, key: s.deriveSubKey('vault'), plainDir: (id) => s.userDataDir(id), ...FAST });
    s.setOnPurge((id) => v.forget(id));
    const a = s.create({ ...sample, name: 'a' }), b = s.create({ ...sample, name: 'b' });
    for (const p of [a, b]) { put(s.userDataDir(p.id), 'Default/Cookies', 'c-' + p.name); await v.setProfileEnabled(p.id, true); expect(v.sealedExists(p.id)).toBe(true); }
    s.purge(a.id);
    await vi.waitFor(() => expect(v.sealedExists(a.id)).toBe(false));
    s.trash(b.id);
    expect(s.purgeExpiredTrash(1, Date.now() + 2 * 86_400_000)).toEqual([b.id]);
    await vi.waitFor(() => expect(v.sealedExists(b.id)).toBe(false));
    // orphan sweep
    put(s.userDataDir('ghost'), 'x', 'y'); await v.setProfileEnabled('ghost', true);
    expect(await v.orphans(s.list().map((p) => p.id))).toEqual(['ghost']);
    s.close();
  });
});

describe('M6: interrupted migrations', () => {
  const setup = async () => {
    const data = tmp(); const plain = join(data, 'profiles-data'); mkdirSync(plain);
    const key = randomBytes(32);
    const mk = () => new Vault({ dataDir: data, key, plainDir: (id) => join(plain, id), ...FAST });
    return { data, plain, key, mk };
  };

  it('crash after sealing but before removal: recover() verifies the sealed file and clears the plaintext', async () => {
    const { data, plain, mk } = await setup();
    put(join(plain, 'p1'), 'Default/Cookies', 'MIG');
    const v = mk();
    await v.setProfileEnabled('p1', true);
    expect(readdirSync(join(plain, 'p1'))).toEqual([]);
    put(join(plain, 'p1'), 'Default/Cookies', 'MIG'); // the plaintext the crash left behind
    writeFileSync(join(data, 'vault', 'p1.migrating'), 'migrate');
    const rep = await mk().recover();
    expect(rep.migrations).toEqual(['p1']);
    expect(readdirSync(join(plain, 'p1'))).toEqual([]);
    expect(existsSync(join(data, 'vault', 'p1.migrating'))).toBe(false);
    const v2 = mk(); const run = await v2.beforeStart('p1');
    expect(readFileSync(join(run, 'Default', 'Cookies'), 'utf8')).toBe('MIG');
    await v2.afterStop('p1');
  });

  it('crash while sealing (no sealed file): plaintext is kept and the marker removed', async () => {
    const { data, plain, mk } = await setup();
    put(join(plain, 'p2'), 'f', 'keep'); mk();
    writeFileSync(join(data, 'vault', 'p2.migrating'), 'migrate');
    const rep = await mk().recover();
    expect(rep.migrations).toEqual([]);
    expect(readFileSync(join(plain, 'p2', 'f'), 'utf8')).toBe('keep');
    expect(existsSync(join(data, 'vault', 'p2.migrating'))).toBe(false);
  });

  it('marker + sealed file that does not authenticate: plaintext is NOT removed', async () => {
    const { data, plain, mk } = await setup();
    put(join(plain, 'p3'), 'f', 'keep'); mk();
    writeFileSync(join(data, 'vault', 'p3.abxv'), randomBytes(200));
    writeFileSync(join(data, 'vault', 'p3.migrating'), 'migrate');
    const rep = await mk().recover();
    expect(rep.failed.map((f) => f.id)).toEqual(['p3']);
    expect(readFileSync(join(plain, 'p3', 'f'), 'utf8')).toBe('keep');
  });

  it('crash after unmigrate swap: recover() drops the leftover sealed file', async () => {
    const { data, plain, mk } = await setup();
    put(join(plain, 'p4'), 'Default/Cookies', 'UN');
    const v = mk();
    await v.setProfileEnabled('p4', true);
    const copy = join(data, 'copy.abxv'); copyFileSync(v.sealedPath('p4'), copy);
    await v.setProfileEnabled('p4', false);
    expect(readFileSync(join(plain, 'p4', 'Default', 'Cookies'), 'utf8')).toBe('UN');
    copyFileSync(copy, v.sealedPath('p4')); // crash left both copies
    writeFileSync(join(data, 'vault', 'p4.migrating'), 'unmigrate');
    const rep = await mk().recover();
    expect(rep.migrations).toEqual(['p4']);
    expect(existsSync(join(data, 'vault', 'p4.abxv'))).toBe(false);
    expect(readFileSync(join(plain, 'p4', 'Default', 'Cookies'), 'utf8')).toBe('UN');
  });

  it('no marker survives a normal migrate/unmigrate', async () => {
    const { data, plain, mk } = await setup();
    put(join(plain, 'p5'), 'f', 'x');
    const v = mk();
    await v.setProfileEnabled('p5', true); await v.setProfileEnabled('p5', false);
    expect(readdirSync(join(data, 'vault')).filter((n) => n.endsWith('.migrating'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('POSIX: run/ and vault dirs are 0700, extracted files 0600', async () => {
    const { data, plain, mk } = await setup();
    put(join(plain, 'p6'), 'Default/Cookies', 'x');
    const v = mk();
    const run = await v.beforeStart('p6');
    expect(statSync(join(data, 'run')).mode & 0o777).toBe(0o700);
    expect(statSync(join(data, 'vault')).mode & 0o777).toBe(0o700);
    expect(statSync(run).mode & 0o777).toBe(0o700);
    expect(statSync(join(run, 'Default', 'Cookies')).mode & 0o777).toBe(0o600);
    await v.afterStop('p6');
  });
});

describe('L6: vault race windows + reserved names', () => {
  it('beforeStart racing setProfileEnabled(true) sees the vaulted state (decided under the lock)', async () => {
    const data = tmp(); const plain = join(data, 'profiles-data'); mkdirSync(plain);
    const v = new Vault({ dataDir: data, key: randomBytes(32), plainDir: (id) => join(plain, id), ...FAST });
    put(join(plain, 'p1'), 'Default/Cookies', 'RACE');
    const enable = v.setProfileEnabled('p1', true);
    const start = v.beforeStart('p1'); // issued while the migration holds the lock
    await enable;
    const dir = await start;
    expect(dir).toBe(v.runPath('p1')); // before the fix: the plain dir, which was being shredded underneath the browser
    expect(readFileSync(join(dir, 'Default', 'Cookies'), 'utf8')).toBe('RACE');
    await v.afterStop('p1');
  });

  it('isBusy (launcher running/starting) blocks setProfileEnabled / withData / replaceData but not beforeStart', async () => {
    const data = tmp(); const plain = join(data, 'profiles-data'); mkdirSync(plain);
    let busy = true;
    const v = new Vault({ dataDir: data, key: randomBytes(32), plainDir: (id) => join(plain, id), isBusy: () => busy, ...FAST });
    expect(await codeOf(v.setProfileEnabled('p1', true))).toBe('busy');
    expect(await codeOf(v.withData('p1', async () => undefined))).toBe('busy');
    expect(await codeOf(v.replaceData('p1', async () => undefined))).toBe('busy');
    expect(await codeOf(v.beforeStart('p1'))).toBe('ok');
    busy = false;
  });

  it('Windows reserved names: CONIN$, CONOUT$, superscript COM/LPT are rejected', () => {
    for (const n of ['CONIN$', 'conout$', 'conout$.txt', 'COM¹', 'com².log', 'LPT³', 'NUL', 'com1']) {
      expect(() => validateEntryPath('Default/' + n), n).toThrow();
    }
    expect(() => validateEntryPath('Default/console.txt')).not.toThrow();
  });
});

describe('L3: exclusive export output', () => {
  it('overwrite:false never replaces an existing file and leaves no temp files; default replaces', async () => {
    const root = tmp(); const store = new ProfileStore(root, 'pw');
    const p = store.create(sample);
    put(store.userDataDir(p.id), 'Default/Cookies', 'c');
    const outDir = tmp(); const out = join(outDir, 'o.abxs');
    const io = plainDataIO((id) => store.userDataDir(id));
    await exportSessionBundle([p], 'longenough', io, out, { overwrite: false });
    const first = readFileSync(out);
    expect(readdirSync(outDir)).toEqual(['o.abxs']);
    expect(await codeOf(exportSessionBundle([p], 'longenough', io, out, { overwrite: false }))).toBe('exists');
    expect(readFileSync(out).equals(first)).toBe(true);
    expect(readdirSync(outDir)).toEqual(['o.abxs']);
    await exportSessionBundle([p], 'longenough', io, out);
    expect(readFileSync(out).equals(first)).toBe(false);
    store.close();
  });
});
