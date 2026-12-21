import { createRequire } from 'node:module';
import type { DatabaseSync as DB } from 'node:sqlite';
// Loaded via require: Vite/Vitest strips the 'node:' prefix from a static import of this newer builtin.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { secureRemove } from '../vault/archive.js';
import { ARGON2_DEFAULT, KdfParamError, decrypt, deriveKey, deriveKeyArgon2id, deriveKeyScryptAsync, encrypt, parseKdfParams, serializeKdfParams } from './crypto.js';
import type { FingerprintConfig, ProxyConfig } from '../engine/adapter.js';
import type { FingerprintOverrides } from '../fingerprint/overrides.js';
import type { AuditSink } from '../features/audit.js';
import type { StatusStore } from '../features/status.js';
import { decryptCompat, encryptAad } from './aead.js';
import { checkPassword, checkPasswordAsync, hashPassword, hashPasswordAsync, type PasswordLock } from '../features/password.js';
import { validateBookmarks, validateExtensionIds, validateStartPages } from '../features/validate.js';

export interface ProfileBookmark { title: string; url: string; folder?: string }

export interface ProfileData {
  name: string;
  group?: string;
  tags: string[];
  notes?: string;
  fingerprint: FingerprintConfig;
  /** Per-parameter fingerprint overrides (modes/custom values); only non-auto entries are stored. Schema: fingerprint/overrides.ts. */
  fingerprintOverrides?: FingerprintOverrides;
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
  /**
   * Engine pin: fingerprint of the browser binary the profile was created with. Set by the store (never from callers) on create,
   * lazily on first successful launch for legacy profiles, or by repinEngine(). The Launcher compares it before every start.
   */
  engine?: EnginePin;
  /** Let this profile launch when the exit-IP geo lookup fails (default false: fail closed). */
  geoFailOpen?: boolean;
  /** UI accent colour, strict #rrggbb (lowercase). */
  color?: string;
  /**
   * Headful window behaviour. 'natural' (default): a normal, freely resizable browser window on the real monitor (only geolocation +
   * what the engine spoofs itself is applied). 'emulated': screen/viewport/DPR/window bounds are pinned to the preset. Headless is always emulated.
   */
  windowMode?: WindowMode;
  /** Last proxy check (POST /v1/profiles/:id/proxy-check); never holds credentials. Cleared when the proxy changes. */
  proxyCheck?: ProxyCheckSummary;
  /** Profile-management metadata (Batch 3). Set only through ProfileStore.setOrganize / recordLaunch, or the /v1 profile-meta routes. */
  favorite?: boolean;
  pinned?: boolean;
  /** Epoch ms of the last successful start and the number of successful starts (recorded quietly, no audit entry per launch). */
  lastUsedAt?: number;
  launchCount?: number;
  /**
   * Batch 5: pins this profile to a registry engine (engine/registry.ts id, e.g. `fc-148.0.7778.215`, `stock-chrome`). Absent = the default engine.
   * Set only through the /v1/engines routes (the generic profile validator does not accept it), which also re-pin the profile to that engine.
   */
  engineId?: string;
  /** Batch 5 mobile emulation: a device preset (fingerprint/mobilePresets.ts) laid over the fingerprint; applied only in emulated window mode. */
  mobile?: { device: string; orientation?: 'portrait' | 'landscape' };
  /** "Launch at app start" (Batch 4): the desktop shell starts every profile with this flag via GET /v1/profiles?autoLaunch=1. Set only through POST /v1/profiles/:id/auto-launch. */
  autoLaunch?: boolean;
  /**
   * "Bulk profiles by country" bookkeeping (docs/BULK-COUNTRY.md): the country the profile was created for, which library proxy it got
   * (label only, never credentials) and the last exit-lookup snapshot. Written only by the /v1/profiles/bulk-country routes.
   */
  bulkCountry?: BulkCountryMeta;
}

export interface BulkCountryMeta {
  country: string; batchId: string; createdAt: number;
  proxyLabel?: string; noProxy?: boolean; sharedProxy?: boolean;
  verify?: { at: number; countryStatus: 'verified' | 'mismatch' | 'unchecked'; ipStatus: 'unique' | 'duplicate' | 'unchecked'; exitIp?: string; exitCountry?: string; sharedWith?: string[]; error?: string };
}

export type WindowMode = 'natural' | 'emulated';
export interface ProxyCheckSummary { at: number; ok: boolean; country?: string; city?: string; exitIp?: string; latencyMs?: number }

export interface EnginePin { sha256: string; version: string; id: string; pinnedAt: number; /** registry id the pin was taken for (Batch 5); absent on legacy pins */ engineRef?: string }
export interface EngineFingerprint { sha256: string; version: string; id: string }
export type EngineInfoProvider = () => Promise<EngineFingerprint | undefined> | EngineFingerprint | undefined;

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
  /** ProfileStore.open only: KDF for a NEW store (default 'argon2id'). Existing stores keep their own KDF. */
  kdf?: 'argon2id' | 'scrypt';
  /** Called by purge() (incl. the trash sweep) after the row + data dir are gone, e.g. to delete the profile's sealed vault file. Errors are audited, never thrown. */
  onPurge?: (id: string) => void | Promise<void>;
  /**
   * Current engine fingerprint, recorded as the profile's engine pin on create(). A synchronous provider pins immediately;
   * an async one pins right after create() returns (the pin is then visible on the next get()). See setEngineInfoProvider.
   */
  engineInfo?: EngineInfoProvider;
}

/** @internal state handed to the constructor by ProfileStore.open(). */
interface PreOpened { db: DB; key: Buffer }

export class KdfMismatchError extends Error {
  readonly code = 'kdf_async_required';
  constructor() { super('This store uses Argon2id: open it with `await ProfileStore.open(root, password)` (the synchronous constructor only supports legacy scrypt stores).'); }
}

const WRONG_PW = 'Wrong master password';
const WRONG_PW_ARGON = 'Wrong master password (or the KDF parameters were modified)';

/** Profile records are AES-256-GCM encrypted per row; only ids/timestamps are plaintext. */
export class ProfileStore {
  private db: DB;
  private key: Buffer;
  private readonly audit?: AuditSink;
  private readonly statuses?: StatusStore;
  private onPurge?: (id: string) => void | Promise<void>;
  private engineInfo?: EngineInfoProvider;
  /** Master key the purpose subkeys were originally derived from (see deriveSubKey); undefined = the master key itself. */
  private subBase?: Buffer;

  /** Synchronous open: new stores and legacy stores use scrypt. Argon2id stores need ProfileStore.open(). */
  constructor(private readonly root: string, password: string, opts: ProfileStoreOptions = {}, pre?: PreOpened) {
    this.audit = opts.audit;
    this.statuses = opts.statuses;
    this.onPurge = opts.onPurge;
    this.engineInfo = opts.engineInfo;
    if (pre) { this.db = pre.db; this.key = pre.key; this.afterKeyVerified(); return; }
    this.db = ProfileStore.openDb(root);
    if (ProfileStore.meta(this.db, 'kdf')) { this.db.close(); throw new KdfMismatchError(); }
    const row = ProfileStore.meta(this.db, 'salt');
    let salt: Buffer;
    if (row) salt = Buffer.from(row);
    else { salt = randomBytes(16); this.db.prepare('INSERT INTO meta VALUES (?,?)').run('salt', salt); }
    this.key = deriveKey(password, salt);
    // password check token: fail fast on wrong password
    const chk = ProfileStore.meta(this.db, 'check');
    if (chk) {
      try { decrypt(this.key, Buffer.from(chk)); } catch { this.db.close(); throw new Error(WRONG_PW); }
    } else this.db.prepare('INSERT INTO meta VALUES (?,?)').run('check', encrypt(this.key, 'ok'));
    this.afterKeyVerified();
  }

  /** Load the wrapped subkey base and re-encrypt any legacy (no-AAD) rows so a rolled-back/swapped legacy copy stops being accepted. */
  private afterKeyVerified(): void {
    const sb = ProfileStore.meta(this.db, 'subkey_base');
    if (sb) {
      try { this.subBase = Buffer.from(decryptCompat(this.key, Buffer.from(sb), 'meta|subkey_base').plain, 'hex'); }
      catch { this.db.close(); throw new Error('Corrupt store (subkey base cannot be read)'); }
      if (this.subBase.length !== 32) { this.db.close(); throw new Error('Corrupt store (bad subkey base)'); }
    }
    const rows = this.db.prepare('SELECT id, data FROM profiles').all() as Array<{ id: string; data: Uint8Array }>;
    const legacy: Array<{ id: string; plain: string }> = [];
    for (const r of rows) {
      let d: { plain: string; legacy: boolean };
      try { d = decryptCompat(this.key, Buffer.from(r.data), r.id); } catch { continue; } // corrupt/swapped row: surfaces on access, never blocks opening
      if (d.legacy) legacy.push({ id: r.id, plain: d.plain });
    }
    if (!legacy.length) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const upd = this.db.prepare('UPDATE profiles SET data=? WHERE id=?');
      for (const l of legacy) upd.run(encryptAad(this.key, l.plain, l.id), l.id);
      this.db.exec('COMMIT');
    } catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* ignore */ } throw e; }
  }

  /** Called by purge()/trash sweep. Wire to vault.forget(id) so the sealed file dies with the profile. */
  setOnPurge(fn: ((id: string) => void | Promise<void>) | undefined): void { this.onPurge = fn; }

  /** Provider of the CURRENT engine fingerprint (see ProfileStoreOptions.engineInfo). */
  setEngineInfoProvider(fn: EngineInfoProvider | undefined): void { this.engineInfo = fn; }

  private static openDb(root: string): DB {
    mkdirSync(root, { recursive: true });
    const db = new DatabaseSync(join(root, 'store.db'));
    db.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v BLOB);
      CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY, created_at INTEGER, deleted_at INTEGER, data BLOB);`);
    return db;
  }

  private static meta(db: DB, k: string): Uint8Array | undefined {
    return (db.prepare('SELECT v FROM meta WHERE k=?').get(k) as { v: Uint8Array } | undefined)?.v;
  }

  /**
   * Async factory (preferred). New stores use Argon2id (m=64MiB, t=3, p=1; marker + params in meta `kdf`) unless
   * `opts.kdf === 'scrypt'`. Existing Argon2id and legacy scrypt stores both open. Out-of-range stored KDF
   * parameters are rejected before any key derivation (downgrade / DoS protection).
   */
  static async open(root: string, password: string, opts: ProfileStoreOptions = {}): Promise<ProfileStore> {
    const db = ProfileStore.openDb(root);
    try {
      const kdfRaw = ProfileStore.meta(db, 'kdf');
      const saltRaw = ProfileStore.meta(db, 'salt');
      let key: Buffer;
      if (kdfRaw) {
        const params = parseKdfParams(kdfRaw);
        if (!saltRaw) throw new KdfParamError('Corrupt store (missing salt)');
        key = await deriveKeyArgon2id(password, Buffer.from(saltRaw), params);
        const chk = ProfileStore.meta(db, 'check');
        if (!chk) throw new KdfParamError('Corrupt store (missing check token)');
        try { decrypt(key, Buffer.from(chk)); } catch { throw new Error(WRONG_PW_ARGON); }
      } else if (saltRaw) {
        key = deriveKey(password, Buffer.from(saltRaw));
        const chk = ProfileStore.meta(db, 'check');
        if (chk) { try { decrypt(key, Buffer.from(chk)); } catch { throw new Error(WRONG_PW); } }
        else db.prepare('INSERT INTO meta VALUES (?,?)').run('check', encrypt(key, 'ok'));
      } else if ((opts.kdf ?? 'argon2id') === 'argon2id') {
        const salt = randomBytes(16);
        key = await deriveKeyArgon2id(password, salt, ARGON2_DEFAULT);
        db.exec('BEGIN');
        db.prepare('INSERT INTO meta VALUES (?,?)').run('salt', salt);
        db.prepare('INSERT INTO meta VALUES (?,?)').run('kdf', serializeKdfParams(ARGON2_DEFAULT));
        db.prepare('INSERT INTO meta VALUES (?,?)').run('check', encrypt(key, 'ok'));
        db.exec('COMMIT');
      } else {
        const salt = randomBytes(16);
        key = deriveKey(password, salt);
        db.prepare('INSERT INTO meta VALUES (?,?)').run('salt', salt);
        db.prepare('INSERT INTO meta VALUES (?,?)').run('check', encrypt(key, 'ok'));
      }
      return new ProfileStore(root, password, opts, { db, key });
    } catch (e) { try { db.close(); } catch { /* already closed */ } throw e; }
  }

  /** 'argon2id' or 'scrypt' (legacy) for this open store. */
  kdfName(): 'argon2id' | 'scrypt' { return ProfileStore.meta(this.db, 'kdf') ? 'argon2id' : 'scrypt'; }

  /**
   * Migrate a legacy scrypt store to Argon2id: verifies `password`, snapshots the db (VACUUM INTO store.db.scrypt-backup[-n]),
   * then re-encrypts every row (trashed included) under a fresh salt/key and swaps meta in ONE transaction.
   * On any failure the transaction is rolled back and the old key stays active. No-op for Argon2id stores.
   * Purpose subkeys (vault/audit) stay STABLE: the old master key is stored wrapped under the new one ('subkey_base') and
   * deriveSubKey keeps deriving from it, so sealed vault files, vault config and the keyed audit chain survive the upgrade.
   * The returned `backupPath` is a copy of the old store protected only by the WEAK legacy KDF: delete it with
   * removeKdfBackup() (or pass { removeBackup: true }) once you have verified the upgraded store.
   */
  async upgradeKdf(password: string, o: { removeBackup?: boolean } = {}): Promise<{ upgraded: boolean; backupPath?: string }> {
    if (this.kdfName() === 'argon2id') return { upgraded: false };
    const oldSalt = ProfileStore.meta(this.db, 'salt');
    if (!oldSalt) throw new Error('Corrupt store (missing salt)');
    const cur = await deriveKeyScryptAsync(password, Buffer.from(oldSalt));
    if (cur.length !== this.key.length || !timingSafeEqual(cur, this.key)) throw new Error(WRONG_PW);
    const newSalt = randomBytes(16);
    const newKey = await deriveKeyArgon2id(password, newSalt, ARGON2_DEFAULT);
    let backupPath = join(this.root, 'store.db.scrypt-backup');
    for (let i = 2; existsSync(backupPath); i++) backupPath = join(this.root, `store.db.scrypt-backup-${i}`);
    this.db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
    const rows = this.db.prepare('SELECT id, data FROM profiles').all() as Array<{ id: string; data: Uint8Array }>;
    const upd = this.db.prepare('UPDATE profiles SET data=? WHERE id=?');
    const setMeta = this.db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) upd.run(encryptAad(newKey, decryptCompat(this.key, Buffer.from(r.data), r.id).plain, r.id), r.id);
      setMeta.run('salt', newSalt);
      setMeta.run('kdf', serializeKdfParams(ARGON2_DEFAULT));
      setMeta.run('check', encrypt(newKey, 'ok'));
      const base = this.subBase ?? this.key;
      setMeta.run('subkey_base', encryptAad(newKey, base.toString('hex'), 'meta|subkey_base'));
      this.db.exec('COMMIT');
      this.subBase = Buffer.from(base);
    } catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* ignore */ } throw e; }
    this.key = newKey;
    this.audit?.record('store.kdf_upgraded', { kdf: 'argon2id' });
    if (o.removeBackup) await this.removeKdfBackup();
    return { upgraded: true, backupPath: o.removeBackup ? undefined : backupPath };
  }

  /**
   * Securely delete the weak-KDF snapshot(s) store.db.scrypt-backup[-n] left by upgradeKdf(). Only allowed on an Argon2id
   * store and only after every row decrypts under the current key. Returns the removed file names.
   */
  async removeKdfBackup(): Promise<string[]> {
    if (this.kdfName() !== 'argon2id') throw new Error('Nothing to remove: the store has not been upgraded');
    for (const r of this.db.prepare('SELECT id, data FROM profiles').all() as Array<{ id: string; data: Uint8Array }>) decryptCompat(this.key, Buffer.from(r.data), r.id);
    const out: string[] = [];
    for (const f of readdirSync(this.root)) {
      if (!/^store\.db\.scrypt-backup(-\d+)?$/.test(f)) continue;
      if (await secureRemove(join(this.root, f))) out.push(f);
    }
    if (out.length) this.audit?.record('store.kdf_backup_removed', { files: out.length });
    return out;
  }

  /** Purpose-bound 32-byte key derived from the master key (HMAC-SHA256); the master key itself never leaves the store. */
  deriveSubKey(label: string): Buffer { return createHmac('sha256', this.subBase ?? this.key).update(`abx-subkey-v1|${label}`).digest(); }

  userDataDir(id: string) { return join(this.root, 'profiles-data', id); }

  private validate(d: Partial<ProfileData>) {
    if (d.startPages !== undefined) d.startPages = validateStartPages(d.startPages);
    if (d.bookmarks !== undefined) d.bookmarks = validateBookmarks(d.bookmarks);
    if (d.extensions !== undefined) d.extensions = validateExtensionIds(d.extensions);
    if (d.status !== undefined && this.statuses && !this.statuses.has(d.status)) throw new Error(`Unknown status "${d.status}"`);
  }

  create(data: ProfileData): Profile {
    // `lock` can only be set through setPassword(); never accept it from callers.
    // `engine` is likewise store-controlled (a caller cannot forge or pre-seed a pin).
    const { lock: _l, passwordProtected: _p, engine: _e, ...clean } = data as StoredData & { passwordProtected?: boolean };
    this.validate(clean);
    const now = Date.now();
    let pin: EngineFingerprint | undefined | Promise<EngineFingerprint | undefined>;
    try { pin = this.engineInfo?.(); } catch { pin = undefined; }
    const sync = pin && typeof (pin as Promise<unknown>).then !== 'function' ? (pin as EngineFingerprint) : undefined;
    if (sync) (clean as ProfileData).engine = { sha256: sync.sha256, version: sync.version, id: sync.id, pinnedAt: now };
    const p: Profile = { ...clean, id: randomUUID(), createdAt: now };
    this.db.prepare('INSERT INTO profiles VALUES (?,?,?,?)').run(p.id, p.createdAt, null, encryptAad(this.key, JSON.stringify(clean), p.id));
    mkdirSync(this.userDataDir(p.id), { recursive: true });
    this.audit?.record(clean.ephemeral ? 'profile.create_quick' : 'profile.create', { profileId: p.id, name: clean.name });
    if (sync) this.audit?.record('engine.pinned', { profileId: p.id, sha256: sync.sha256, version: sync.version, engine: sync.id, source: 'create' });
    else if (pin) {
      // Async provider: pin as soon as it resolves (never blocks or fails create()).
      void Promise.resolve(pin).then((i) => { if (i) this.pinEngineIfUnset(p.id, i, 'create'); }).catch(() => undefined);
    }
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
    return r ? (JSON.parse(decryptCompat(this.key, Buffer.from(r.data), id).plain) as StoredData) : undefined;
  }

  private rawUpdate(id: string, fn: (d: StoredData) => StoredData): Profile {
    const cur = this.readStored(id);
    if (!cur) throw new Error('No such profile');
    const next = fn(cur);
    this.db.prepare('UPDATE profiles SET data=? WHERE id=?').run(encryptAad(this.key, JSON.stringify(next), id), id);
    return this.get(id)!;
  }

  update(id: string, patch: Partial<ProfileData>): Profile {
    // Neither the password lock nor the ephemeral flag may be changed through a generic patch.
    const { lock: _l, passwordProtected: _p, ephemeral: _e, engine: _en, id: _i, createdAt: _c, deletedAt: _d, ...clean } =
      patch as Partial<ProfileData> & { lock?: unknown; passwordProtected?: unknown; id?: unknown; createdAt?: unknown; deletedAt?: unknown };
    this.validate(clean);
    const next = this.rawUpdate(id, (d) => {
      const merged = { ...d, ...clean };
      // A stored proxy check describes the OLD proxy: drop it whenever the proxy changes (PATCH, assign, import...) unless the caller sets a fresh one.
      if ('proxy' in clean && !('proxyCheck' in clean) && JSON.stringify(clean.proxy ?? null) !== JSON.stringify(d.proxy ?? null)) delete merged.proxyCheck;
      // The bulk-country snapshot (exit country/IP, proxy label) describes the OLD proxy as well: drop it, never show a stale "unique IP".
      if ('proxy' in clean && !('bulkCountry' in clean) && merged.bulkCountry && JSON.stringify(clean.proxy ?? null) !== JSON.stringify(d.proxy ?? null)) {
        const { verify: _v, proxyLabel: _l, sharedProxy: _s, noProxy: _n, ...keep } = merged.bulkCountry;
        merged.bulkCountry = { ...keep, ...(clean.proxy ? {} : { noProxy: true }) };
      }
      return merged;
    });
    this.audit?.record('profile.update', { profileId: id, fields: Object.keys(clean) });
    return next;
  }

  /** Quietly record a successful start (lastUsedAt + launchCount). Never throws; returns false for a missing profile. */
  recordLaunch(id: string, at: number = Date.now()): boolean {
    try { this.rawUpdate(id, (d) => ({ ...d, lastUsedAt: at, launchCount: (Number.isInteger(d.launchCount) ? d.launchCount! : 0) + 1 })); return true; }
    catch { return false; }
  }

  /** Set favorite / pinned flags (false removes the key). Audited as profile.update. */
  setOrganize(id: string, flags: { favorite?: boolean; pinned?: boolean }): Profile {
    const next = this.rawUpdate(id, (d) => {
      const out = { ...d };
      for (const k of ['favorite', 'pinned'] as const) if (flags[k] !== undefined) { if (flags[k]) out[k] = true; else delete out[k]; }
      return out;
    });
    this.audit?.record('profile.update', { profileId: id, fields: Object.keys(flags) });
    return next;
  }

  // ---- engine pinning ----

  /**
   * Record `info` as the profile's engine pin unless it already has one. Returns true when it pinned. Used for lazy pinning of
   * legacy profiles on their first successful launch. Never throws for a missing/trashed profile (returns false).
   */
  pinEngineIfUnset(id: string, info: EngineFingerprint, source: 'create' | 'lazy' = 'lazy', engineRef?: string): boolean {
    let did = false;
    try {
      this.rawUpdate(id, (d) => {
        if (d.engine) return d;
        did = true;
        return { ...d, engine: { sha256: info.sha256, version: info.version, id: info.id, pinnedAt: Date.now(), ...(engineRef ? { engineRef } : {}) } };
      });
    } catch { return false; }
    if (did) this.audit?.record('engine.pinned', { profileId: id, sha256: info.sha256, version: info.version, engine: info.id, source });
    return did;
  }

  /** Deliberate engine upgrade: re-pin the profile to the CURRENT engine (from the configured provider). */
  async repinEngine(id: string, explicit?: { info: EngineFingerprint; engineRef?: string }): Promise<Profile> {
    const cur = this.readStored(id);
    if (!cur) throw new Error('No such profile');
    if (!explicit && !this.engineInfo) throw new Error('No engine info provider configured');
    const info = explicit ? explicit.info : await this.engineInfo!();
    if (!info) throw new Error('Browser engine is not installed');
    const ref = explicit?.engineRef;
    const next = this.rawUpdate(id, (d) => ({ ...d, engine: { sha256: info.sha256, version: info.version, id: info.id, pinnedAt: Date.now(), ...(ref ? { engineRef: ref } : {}) } }));
    this.audit?.record('engine.repinned', {
      profileId: id, expectedSha256: cur.engine?.sha256, sha256: info.sha256, previousVersion: cur.engine?.version, version: info.version, engine: info.id,
    });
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

  /** Non-blocking verifyPassword (hot path on every locked start). */
  async verifyPasswordAsync(id: string, pw?: string): Promise<boolean> {
    const lock = this.readStored(id)?.lock;
    return !lock || (await checkPasswordAsync(lock, pw));
  }

  /** Non-blocking setPassword; same semantics and stored format. */
  async setPasswordAsync(id: string, newPassword: string, oldPassword?: string): Promise<void> {
    const cur = this.readStored(id);
    if (!cur) throw new Error('No such profile');
    if (cur.lock && !(await checkPasswordAsync(cur.lock, oldPassword))) {
      this.audit?.record('profile.password_change_denied', { profileId: id });
      throw new ProfilePasswordError();
    }
    const lock = await hashPasswordAsync(newPassword);
    // The lock may have changed while we were hashing; refuse rather than overwrite it blindly.
    if (this.readStored(id)?.lock?.hash !== cur.lock?.hash) throw new ProfilePasswordError();
    this.rawUpdate(id, (d) => ({ ...d, lock }));
    this.audit?.record(cur.lock ? 'profile.password_changed' : 'profile.password_set', { profileId: id });
  }

  async removePasswordAsync(id: string, oldPassword: string): Promise<void> {
    const cur = this.readStored(id);
    if (!cur) throw new Error('No such profile');
    if (!cur.lock) return;
    if (!(await checkPasswordAsync(cur.lock, oldPassword))) {
      this.audit?.record('profile.password_change_denied', { profileId: id });
      throw new ProfilePasswordError();
    }
    if (this.readStored(id)?.lock?.hash !== cur.lock.hash) throw new ProfilePasswordError();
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
    if (this.onPurge) {
      const fail = (e: unknown) => { try { this.audit?.record('profile.purge_hook_failed', { profileId: id, error: (e as Error)?.message }); } catch { /* ignore */ } };
      try { void Promise.resolve(this.onPurge(id)).catch(fail); } catch (e) { fail(e); }
    }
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

  /** Consistent copy of the whole database (VACUUM INTO) for "Move to another PC". `dest` must not exist. Rows stay encrypted under this store's key. */
  snapshotTo(dest: string): void {
    this.db.prepare('VACUUM INTO ?').run(dest);
  }

  close() { this.db.close(); }

  private hydrate(r: any): Profile {
    const { lock, ...data } = JSON.parse(decryptCompat(this.key, Buffer.from(r.data), r.id).plain) as StoredData;
    return { ...data, id: r.id, createdAt: r.created_at, deletedAt: r.deleted_at ?? undefined, ...(lock ? { passwordProtected: true } : {}) };
  }
}
