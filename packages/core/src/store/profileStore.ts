import { createRequire } from 'node:module';
import type { DatabaseSync as DB } from 'node:sqlite';
// Loaded via require: Vite/Vitest strips the 'node:' prefix from a static import of this newer builtin.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { decrypt, deriveKey, encrypt } from './crypto.js';
import type { FingerprintConfig, ProxyConfig } from '../engine/adapter.js';

export interface ProfileData {
  name: string;
  group?: string;
  tags: string[];
  notes?: string;
  fingerprint: FingerprintConfig;
  proxy?: ProxyConfig;
}
export interface Profile extends ProfileData { id: string; createdAt: number; deletedAt?: number }

/** Profile records are AES-256-GCM encrypted per row; only ids/timestamps are plaintext. */
export class ProfileStore {
  private db: DB;
  private key: Buffer;

  constructor(private readonly root: string, password: string) {
    mkdirSync(root, { recursive: true });
    this.db = new DatabaseSync(join(root, 'store.db'));
    this.db.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v BLOB);
      CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY, created_at INTEGER, deleted_at INTEGER, data BLOB);`);
    const row = this.db.prepare('SELECT v FROM meta WHERE k=?').get('salt') as { v: Uint8Array } | undefined;
    let salt: Buffer;
    if (row) salt = Buffer.from(row.v);
    else { salt = randomBytes(16); this.db.prepare('INSERT INTO meta VALUES (?,?)').run('salt', salt); }
    this.key = deriveKey(password, salt);
    // password check token: fail fast on wrong password
    const chk = this.db.prepare('SELECT v FROM meta WHERE k=?').get('check') as { v: Uint8Array } | undefined;
    if (chk) {
      try { decrypt(this.key, Buffer.from(chk.v)); } catch { this.db.close(); throw new Error('Wrong master password'); }
    } else this.db.prepare('INSERT INTO meta VALUES (?,?)').run('check', encrypt(this.key, 'ok'));
  }

  userDataDir(id: string) { return join(this.root, 'profiles-data', id); }

  create(data: ProfileData): Profile {
    const p: Profile = { ...data, id: randomUUID(), createdAt: Date.now() };
    this.db.prepare('INSERT INTO profiles VALUES (?,?,?,?)').run(p.id, p.createdAt, null, encrypt(this.key, JSON.stringify(data)));
    mkdirSync(this.userDataDir(p.id), { recursive: true });
    return p;
  }

  get(id: string): Profile | undefined {
    const r = this.db.prepare('SELECT * FROM profiles WHERE id=?').get(id) as any;
    return r ? this.hydrate(r) : undefined;
  }

  list(opts: { trash?: boolean } = {}): Profile[] {
    const q = opts.trash ? 'WHERE deleted_at IS NOT NULL' : 'WHERE deleted_at IS NULL';
    return (this.db.prepare(`SELECT * FROM profiles ${q} ORDER BY created_at`).all() as any[]).map((r) => this.hydrate(r));
  }

  update(id: string, patch: Partial<ProfileData>): Profile {
    const cur = this.get(id);
    if (!cur) throw new Error('No such profile');
    const { id: _i, createdAt: _c, deletedAt: _d, ...data } = cur;
    const next = { ...data, ...patch };
    this.db.prepare('UPDATE profiles SET data=? WHERE id=?').run(encrypt(this.key, JSON.stringify(next)), id);
    return this.get(id)!;
  }

  trash(id: string) { this.db.prepare('UPDATE profiles SET deleted_at=? WHERE id=?').run(Date.now(), id); }
  restore(id: string) { this.db.prepare('UPDATE profiles SET deleted_at=NULL WHERE id=?').run(id); }

  /** Permanent delete removes the DB row AND the profile's user-data-dir. */
  purge(id: string) {
    this.db.prepare('DELETE FROM profiles WHERE id=?').run(id);
    rmSync(this.userDataDir(id), { recursive: true, force: true });
  }

  close() { this.db.close(); }

  private hydrate(r: any): Profile {
    const data = JSON.parse(decrypt(this.key, Buffer.from(r.data))) as ProfileData;
    return { ...data, id: r.id, createdAt: r.created_at, deletedAt: r.deleted_at ?? undefined };
  }
}
