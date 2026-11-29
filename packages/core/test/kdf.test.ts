import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, existsSync, copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfileStore, KdfMismatchError } from '../src/store/profileStore.js';
import { ARGON2_DEFAULT, KdfParamError, parseKdfParams, serializeKdfParams, deriveKeyAsync, deriveKey } from '../src/store/crypto.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'abx-kdf-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
const sample = { name: 'p1', tags: ['a'], fingerprint: { seed: 1, os: 'windows' as const } };

function setMeta(root: string, k: string, v: string | Buffer) {
  const db = new DatabaseSync(join(root, 'store.db'));
  db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run(k, typeof v === 'string' ? Buffer.from(v) : v);
  db.close();
}
function getMeta(root: string, k: string): Buffer | undefined {
  const db = new DatabaseSync(join(root, 'store.db'));
  const r = db.prepare('SELECT v FROM meta WHERE k=?').get(k) as { v: Uint8Array } | undefined;
  db.close();
  return r ? Buffer.from(r.v) : undefined;
}

describe('Argon2id master key', () => {
  it('new stores use Argon2id with params in meta and round-trip', async () => {
    const root = tmp();
    const s = await ProfileStore.open(root, 'pw');
    expect(s.kdfName()).toBe('argon2id');
    const p = s.create(sample);
    s.close();
    expect(JSON.parse(getMeta(root, 'kdf')!.toString())).toEqual({ alg: 'argon2id', v: 19, m: 65536, t: 3, p: 1 });
    const s2 = await ProfileStore.open(root, 'pw');
    expect(s2.get(p.id)?.name).toBe('p1');
    s2.close();
    await expect(ProfileStore.open(root, 'bad')).rejects.toThrow('Wrong master password');
  }, 60_000);

  it('sync constructor refuses Argon2id stores with a clear error', async () => {
    const root = tmp();
    (await ProfileStore.open(root, 'pw')).close();
    expect(() => new ProfileStore(root, 'pw')).toThrow(KdfMismatchError);
    expect(() => new ProfileStore(root, 'pw')).toThrow(/ProfileStore\.open/);
  }, 60_000);

  it('deriveKeyAsync equals sync scrypt without params; Argon2id is deterministic and different', async () => {
    const salt = Buffer.alloc(16, 7);
    expect((await deriveKeyAsync('x', salt)).equals(deriveKey('x', salt))).toBe(true);
    const a = await deriveKeyAsync('x', salt, ARGON2_DEFAULT);
    expect(a.length).toBe(32);
    expect(a.equals(await deriveKeyAsync('x', salt, ARGON2_DEFAULT))).toBe(true);
    expect(a.equals(deriveKey('x', salt))).toBe(false);
  }, 60_000);
});

describe('legacy scrypt stores', () => {
  it('open via sync constructor and via open(); open() with kdf=scrypt creates a legacy store', async () => {
    const root = tmp();
    const s = new ProfileStore(root, 'pw');
    const p = s.create(sample); s.close();
    expect(getMeta(root, 'kdf')).toBeUndefined();
    const s2 = await ProfileStore.open(root, 'pw');
    expect(s2.kdfName()).toBe('scrypt');
    expect(s2.get(p.id)?.name).toBe('p1');
    s2.close();
    await expect(ProfileStore.open(root, 'bad')).rejects.toThrow('Wrong master password');
    const r2 = tmp();
    const s3 = await ProfileStore.open(r2, 'pw', { kdf: 'scrypt' });
    expect(s3.kdfName()).toBe('scrypt'); s3.close();
    expect(() => new ProfileStore(r2, 'pw').close()).not.toThrow();
  }, 60_000);
});

describe('upgradeKdf', () => {
  it('migrates all rows (incl. trashed + password-locked), keeps a backup, and the password still works', async () => {
    const root = tmp();
    const s = new ProfileStore(root, 'pw');
    const a = s.create(sample);
    const b = s.create({ ...sample, name: 'p2', notes: 'secret note' });
    s.setPassword(b.id, 'profilepw');
    s.trash(a.id);
    await expect(s.upgradeKdf('wrong')).rejects.toThrow('Wrong master password');
    const r = await s.upgradeKdf('pw');
    expect(r.upgraded).toBe(true);
    expect(s.kdfName()).toBe('argon2id');
    expect(existsSync(r.backupPath!)).toBe(true);
    expect(s.get(b.id)?.notes).toBe('secret note');
    expect(s.verifyPassword(b.id, 'profilepw')).toBe(true);
    expect((await s.upgradeKdf('pw')).upgraded).toBe(false);
    s.close();
    expect(() => new ProfileStore(root, 'pw')).toThrow(KdfMismatchError);
    const s2 = await ProfileStore.open(root, 'pw');
    expect(s2.list().map((x) => x.name)).toEqual(['p2']);
    expect(s2.list({ trash: true }).map((x) => x.name)).toEqual(['p1']);
    s2.close();
    await expect(ProfileStore.open(root, 'bad')).rejects.toThrow('Wrong master password');
    // the backup is a usable legacy scrypt store with the original data
    const bk = tmp();
    copyFileSync(r.backupPath!, join(bk, 'store.db'));
    const old = new ProfileStore(bk, 'pw');
    expect(old.list().length).toBe(1);
    old.close();
    expect(readdirSync(root).filter((f) => f.startsWith('store.db.scrypt-backup')).length).toBe(1);
  }, 60_000);

  it('rolls back on failure and keeps the old key usable', async () => {
    const root = tmp();
    const s = new ProfileStore(root, 'pw');
    const p = s.create(sample);
    const db = new DatabaseSync(join(root, 'store.db'));
    db.prepare('INSERT INTO profiles VALUES (?,?,?,?)').run('bad', 1, null, Buffer.from('garbage-garbage-garbage-garbage-garbage'));
    db.close();
    await expect(s.upgradeKdf('pw')).rejects.toThrow();
    expect(s.kdfName()).toBe('scrypt');
    expect(s.get(p.id)?.name).toBe('p1');
    s.close();
    expect(getMeta(root, 'kdf')).toBeUndefined();
    const again = new ProfileStore(root, 'pw');
    expect(again.get(p.id)?.name).toBe('p1');
    again.close();
  }, 60_000);
});

describe('KDF parameter tamper detection', () => {
  it('rejects out-of-range or malformed stored params before deriving', async () => {
    const root = tmp();
    (await ProfileStore.open(root, 'pw')).close();
    const good = serializeKdfParams(ARGON2_DEFAULT);
    for (const bad of [
      { ...ARGON2_DEFAULT, m: 1024 },
      { ...ARGON2_DEFAULT, t: 1 },
      { ...ARGON2_DEFAULT, m: 64 * 1024 * 1024 },
      { ...ARGON2_DEFAULT, alg: 'scrypt' },
      { ...ARGON2_DEFAULT, extra: 1 },
      { ...ARGON2_DEFAULT, t: 3.5 },
    ]) {
      setMeta(root, 'kdf', JSON.stringify(bad));
      await expect(ProfileStore.open(root, 'pw')).rejects.toThrow(KdfParamError);
    }
    setMeta(root, 'kdf', 'not json');
    await expect(ProfileStore.open(root, 'pw')).rejects.toThrow(KdfParamError);
    setMeta(root, 'kdf', good);
    (await ProfileStore.open(root, 'pw')).close();
  }, 60_000);

  it('an in-range parameter change breaks the key and is reported as wrong password / modified params', async () => {
    const root = tmp();
    const s = await ProfileStore.open(root, 'pw'); s.create(sample); s.close();
    setMeta(root, 'kdf', JSON.stringify({ ...ARGON2_DEFAULT, t: 4 }));
    await expect(ProfileStore.open(root, 'pw')).rejects.toThrow(/KDF parameters were modified/);
    const db = new DatabaseSync(join(root, 'store.db')); db.prepare('DELETE FROM meta WHERE k=?').run('kdf'); db.close();
    expect(() => new ProfileStore(root, 'pw')).toThrow('Wrong master password');
  }, 60_000);

  it('parseKdfParams accepts the defaults', () => {
    expect(parseKdfParams(serializeKdfParams(ARGON2_DEFAULT))).toEqual(ARGON2_DEFAULT);
  });
});
