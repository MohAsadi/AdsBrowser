import { createRequire } from 'node:module';
import type { DatabaseSync as DB } from 'node:sqlite';
// Loaded via require: Vite/Vitest strips the 'node:' prefix from a static import of this newer builtin.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { decrypt, deriveKey, encrypt } from './crypto.js';
import type { FingerprintConfig, ProxyConfig } from '../engine/adapter.js';
import type { AuditSink } from '../features/audit.js';
import type { StatusStore } from '../features/status.js';
import { checkPassword, hashPassword, type PasswordLock } from '../features/password.js';
import { validateBookmarks, validateExtensionIds, validateStartPages } from '../features/validate.js';

export interface ProfileBookmark { title: string; url: string; folder?: string }

export interface ProfileData {
  name: string;
  group?: string;
  tags: string[];
  notes?: string;
  fingerprint: FingerprintConfig;
  proxy?: ProxyConfig;
  /** Admin-managed status label (see StatusStore). */
  status?: string;
  /** URLs opened at launch (max 10; http/https/about:blank). */
  startPages?: string[];
  bookmarks?: ProfileBookmark[];
  /** Ids of installed extensions (ExtensionManager) enabled for this profile. */
  extensions?: string[];
  /** Quick/disposable profile: wiped and purged when it stops, unless saved with saveAsRegular(). */
  ephemeral?: boolean;
}

/** What callers see. The password hash itself never leaves the store; only `passwordProtected`. */
export interface Profile extends ProfileData { id: string; createdAt: number; deletedAt?: number; passwordProtected?: boolean }

/** Stored record = ProfileData + secret lock. */
type StoredData = ProfileData & { lock?: PasswordLock };

export class ProfilePasswordError extends Error {
  readonly code = 'wrong_password';
  constructor(msg = 'Wrong profile password') { super(msg); }
}

export interface ProfileStoreOptions {
  audit?: AuditSink;
  /** If given, `status` must be one of its entries. */
  statuses?: StatusStore;
}

/** Profile records are AES-256-GCM encrypted per row; only ids/timestamps are plaintext. */
export class ProfileStore {
  private db: DB;
  private key: Buffer;
  private readonly audit?: AuditSink;
  private readonly statuses?: StatusStore;

  constructor(private readonly root: string, password: string, opts: ProfileStoreOptions = {}) {
    this.audit = opts.audit;
    this.statuses = opts.statuses;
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

  private validate(d: Partial<ProfileData>) {
    if (d.startPages !== undefined) d.startPages = validateStartPages(d.startPages);
    if (d.bookmarks !== undefined) d.bookmarks = validateBookmarks(d.bookmarks);
    if (d.extensions !== undefined) d.extensions = validateExtensionIds(d.extensions);
    if (d.status !== undefined && this.statuses && !this.statuses.has(d.status)) throw new Error(`Unknown status "${d.status}"`);
  }

  create(data: ProfileData): Profile {
    // `lock` can only be set through setPassword(); never accept it from callers.
    const { lock: _l, passwordProtected: _p, ...clean } = data as StoredData & { passwordProtected?: boolean };
    this.validate(clean);
    const p: Profile = { ...clean, id: randomUUID(), createdAt: Date.now() };
    this.db.prepare('INSERT INTO profiles VALUES (?,?,?,?)').run(p.id, p.createdAt, null, encrypt(this.key, JSON.stringify(clean)));
    mkdirSync(this.userDataDir(p.id), { recursive: true });
    this.audit?.record(clean.ephemeral ? 'profile.create_quick' : 'profile.create', { profileId: p.id, name: clean.name });
    return p;
  }

  /** Quick/disposable profile: ephemeral, wiped and purged when it stops. */
  createQuick(data: Partial<ProfileData> = {}): Profile {
    const seed = data.fingerprint?.seed ?? randomBytes(4).readUInt32BE(0);
    return this.create({
      tags: [], ...data,
      name: data.name ?? `Quick ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`,
      fingerprint: data.fingerprint ?? { seed, os: 'windows' },
      ephemeral: true,
    });
  }

  /** Keep a quick profile permanently. */
  saveAsRegular(id: string, name?: string): Profile {
    const cur = this.get(id);
    if (!cur) throw new Error('No such profile');
    if (!cur.ephemeral) return cur;
    const next = this.rawUpdate(id, (d) => ({ ...d, ephemeral: false, ...(name ? { name } : {}) }));
    this.audit?.record('profile.save_as_regular', { profileId: id });
    return next;
  }

  /** Purge every ephemeral profile except the given (e.g. currently running) ids. Returns purged ids. */
  purgeEphemeral(except: string[] = []): string[] {
    const out: string[] = [];
    for (const p of [...this.list(), ...this.list({ trash: true })]) {
      if (p.ephemeral && !except.includes(p.id)) { this.purge(p.id); out.push(p.id); }
    }
    return out;
  }

  get(id: string): Profile | undefined {
    const r = this.db.prepare('SELECT * FROM profiles WHERE id=?').get(id) as any;
    return r ? this.hydrate(r) : undefined;
  }

  list(opts: { trash?: boolean } = {}): Profile[] {
    const q = opts.trash ? 'WHERE deleted_at IS NOT NULL' : 'WHERE deleted_at IS NULL';
    return (this.db.prepare(`SELECT * FROM profiles ${q} ORDER BY created_at`).all() as any[]).map((r) => this.hydrate(r));
  }

  private readStored(id: string): StoredData | undefined {
    const r = this.db.prepare('SELECT data FROM profiles WHERE id=?').get(id) as any;
    return r ? (JSON.parse(decrypt(this.key, Buffer.from(r.data))) as StoredData) : undefined;
  }

  private rawUpdate(id: string, fn: (d: StoredData) => StoredData): Profile {
    const cur = this.readStored(id);
    if (!cur) throw new Error('No such profile');
    const next = fn(cur);
    this.db.prepare('UPDATE profiles SET data=? WHERE id=?').run(encrypt(this.key, JSON.stringify(next)), id);
    return this.get(id)!;
  }

  update(id: string, patch: Partial<ProfileData>): Profile {
    // Neither the password lock nor the ephemeral flag may be changed through a generic patch.
    const { lock: _l, passwordProtected: _p, ephemeral: _e, id: _i, createdAt: _c, deletedAt: _d, ...clean } =
      patch as Partial<ProfileData> & { lock?: unknown; passwordProtected?: unknown; id?: unknown; createdAt?: unknown; deletedAt?: unknown };
    this.validate(clean);
    const next = this.rawUpdate(id, (d) => ({ ...d, ...clean }));
    this.audit?.record('profile.update', { profileId: id, fields: Object.keys(clean) });
    return next;
  }

  // ---- per-profile password ----

  isPasswordProtected(id: string): boolean { return !!this.readStored(id)?.lock; }

  /** True if the profile has no password, or `pw` matches. */
  verifyPassword(id: string, pw?: string): boolean {
    const lock = this.readStored(id)?.lock;
    return !lock || checkPassword(lock, pw);
  }

  /** Set or change the profile password. Changing an existing password requires the old one. */
  setPassword(id: string, newPassword: string, oldPassword?: string): void {
    const cur = this.readStored(id);
    if (!cur) throw new Error('No such profile');
    if (cur.lock && !checkPassword(cur.lock, oldPassword)) {
      this.audit?.record('profile.password_change_denied', { profileId: id });
      throw new ProfilePasswordError();
    }
    const lock = hashPassword(newPassword);
    this.rawUpdate(id, (d) => ({ ...d, lock }));
    this.audit?.record(cur.lock ? 'profile.password_changed' : 'profile.password_set', { profileId: id });
  }

  removePassword(id: string, oldPassword: string): void {
    const cur = this.readStored(id);
    if (!cur) throw new Error('No such profile');
    if (!cur.lock) return;
    if (!checkPassword(cur.lock, oldPassword)) {
      this.audit?.record('profile.password_change_denied', { profileId: id });
      throw new ProfilePasswordError();
    }
    this.rawUpdate(id, (d) => { const { lock: _l, ...rest } = d; return rest; });
    this.audit?.record('profile.password_removed', { profileId: id });
  }

  trash(id: string) { this.db.prepare('UPDATE profiles SET deleted_at=? WHERE id=?').run(Date.now(), id); this.audit?.record('profile.trash', { profileId: id }); }
  restore(id: string) { this.db.prepare('UPDATE profiles SET deleted_at=NULL WHERE id=?').run(id); this.audit?.record('profile.restore', { profileId: id }); }

  /** Permanent delete removes the DB row AND the profile's user-data-dir. */
  purge(id: string) {
    this.db.prepare('DELETE FROM profiles WHERE id=?').run(id);
    rmSync(this.userDataDir(id), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    this.audit?.record('profile.purge', { profileId: id });
  }

  /**
   * Permanently delete trashed profiles (DB row + data dir) that have been in the trash for at least `days` days.
   * days <= 0 (or non-integer) means "never expire" and does nothing. Each purge is audit-logged
   * (profile.purge, plus profile.trash_expired with the retention); one failing profile does not stop the rest.
   * Returns the purged ids. `now` is injectable for tests.
   */
  purgeExpiredTrash(days: number, now: number = Date.now()): string[] {
    if (!Number.isInteger(days) || days <= 0) return [];
    const cutoff = now - days * 86_400_000;
    const rows = this.db.prepare('SELECT id FROM profiles WHERE deleted_at IS NOT NULL AND deleted_at <= ?').all(cutoff) as Array<{ id: string }>;
    const out: string[] = [];
    for (const r of rows) {
      try { this.purge(r.id); this.audit?.record('profile.trash_expired', { profileId: r.id, days }); out.push(r.id); }
      catch { /* dir busy etc.: leave it for the next sweep */ }
    }
    return out;
  }

  close() { this.db.close(); }

  private hydrate(r: any): Profile {
    const { lock, ...data } = JSON.parse(decrypt(this.key, Buffer.from(r.data))) as StoredData;
    return { ...data, id: r.id, createdAt: r.created_at, deletedAt: r.deleted_at ?? undefined, ...(lock ? { passwordProtected: true } : {}) };
  }
}
