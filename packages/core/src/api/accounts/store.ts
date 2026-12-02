/**
 * Platform accounts per profile (site, login, password, TOTP secret, recovery notes).
 *
 * WHERE THE SECRETS LIVE: NOT in the profile record. ProfileStore.hydrate() hands every field of a record to list/export/duplicate/
 * history/CLI/MCP callers, so anything stored there would leak into all of them. Instead ONE side file `accounts.bin` in the API state
 * directory holds every account, AES-256-GCM encrypted (store/aead.ts, AAD-bound) with the purpose subkey
 * `ProfileStore.deriveSubKey('accounts-v1')` (stable across KDF upgrades), written atomically (tmp + rename) on every mutation.
 * Without a state directory the accounts live in memory only (tests, throwaway servers).
 * The file is only ever plaintext inside this process's memory; views handed to callers are masked (see ext-accounts.ts).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { decryptCompat, encryptAad } from '../../store/aead.js';
import type { ApiOptions } from '../server.js';
import { currentCode, type TotpCode, type TotpConfig } from './totp.js';

export interface AccountSelectors { username?: string; password?: string; totp?: string; submit?: string }
export interface AccountRecord {
  id: string;
  profileId: string;
  /** Site / platform label ("GitHub", "Facebook", ...). */
  platform: string;
  loginUrl?: string;
  username: string;
  password: string;
  totp?: TotpConfig;
  /** Recovery notes (may hold recovery codes): treated as a secret. */
  notes?: string;
  tags: string[];
  selectors?: AccountSelectors;
  lastUsed?: number;
  createdAt: number;
  updatedAt: number;
}

export const MAX_ACCOUNTS_PER_PROFILE = 200;
export const MAX_ACCOUNTS_TOTAL = 5000;
const MAGIC = Buffer.from('ABXA');
const FILE = 'accounts.bin';
const CTX = 'accounts-file-v1';

interface FileData { v: 1; accounts: AccountRecord[] }

export class AccountLimitError extends Error { constructor(m: string) { super(m); this.name = 'AccountLimitError'; } }

export class AccountStore {
  private list_: AccountRecord[] = [];
  private file?: string;
  private key?: Buffer;
  /** Set when an unreadable file was moved aside at start (the operator can audit this). */
  recoveredCorrupt?: string;

  constructor(o: { dir?: string; key?: Buffer } = {}) {
    if (!o.dir) return;
    if (!o.key) throw new Error('AccountStore needs a key when a directory is given');
    mkdirSync(o.dir, { recursive: true });
    this.file = join(o.dir, FILE);
    this.key = o.key;
    if (existsSync(this.file)) {
      try {
        const buf = readFileSync(this.file);
        if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('bad magic');
        const d = JSON.parse(decryptCompat(o.key, buf.subarray(MAGIC.length), CTX).plain) as FileData;
        if (!d || d.v !== 1 || !Array.isArray(d.accounts)) throw new Error('bad file');
        this.list_ = d.accounts;
      } catch {
        // Never overwrite an unreadable file: keep it aside, start empty.
        const aside = `${this.file}.corrupt-${Date.now()}`;
        try { renameSync(this.file, aside); this.recoveredCorrupt = aside; } catch { /* ignore */ }
        this.list_ = [];
      }
    }
  }

  private save(): void {
    if (!this.file || !this.key) return;
    const tmp = this.file + '.tmp';
    const body: FileData = { v: 1, accounts: this.list_ };
    writeFileSync(tmp, Buffer.concat([MAGIC, encryptAad(this.key, JSON.stringify(body), CTX)]), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** Drop accounts whose profile no longer exists (purged profiles; the single onPurge slot belongs to the vault). */
  prune(exists: (profileId: string) => boolean): number {
    const keep = this.list_.filter((a) => exists(a.profileId));
    const n = this.list_.length - keep.length;
    if (n) { this.list_ = keep; this.save(); }
    return n;
  }

  count(profileId?: string): number { return profileId ? this.list_.filter((a) => a.profileId === profileId).length : this.list_.length; }
  list(profileId: string): AccountRecord[] { return this.list_.filter((a) => a.profileId === profileId).map((a) => ({ ...a })); }
  get(profileId: string, id: string): AccountRecord | undefined {
    const a = this.list_.find((x) => x.id === id && x.profileId === profileId);
    return a ? { ...a } : undefined;
  }

  add(profileId: string, input: Omit<AccountRecord, 'id' | 'profileId' | 'createdAt' | 'updatedAt'>): AccountRecord {
    if (this.count(profileId) >= MAX_ACCOUNTS_PER_PROFILE) throw new AccountLimitError(`Too many accounts for this profile (max ${MAX_ACCOUNTS_PER_PROFILE})`);
    if (this.count() >= MAX_ACCOUNTS_TOTAL) throw new AccountLimitError(`Too many accounts (max ${MAX_ACCOUNTS_TOTAL})`);
    const now = Date.now();
    const rec: AccountRecord = { ...input, id: randomUUID(), profileId, createdAt: now, updatedAt: now };
    this.list_.push(rec);
    this.save();
    return { ...rec };
  }

  /** Add several at once with ONE write (bulk import). Stops at the limits: returns how many were added. */
  addMany(profileId: string, inputs: Array<Omit<AccountRecord, 'id' | 'profileId' | 'createdAt' | 'updatedAt'>>): AccountRecord[] {
    const out: AccountRecord[] = [];
    const now = Date.now();
    for (const input of inputs) {
      if (this.count(profileId) >= MAX_ACCOUNTS_PER_PROFILE || this.count() >= MAX_ACCOUNTS_TOTAL) throw new AccountLimitError('Account limit reached; nothing was imported');
      const rec: AccountRecord = { ...input, id: randomUUID(), profileId, createdAt: now, updatedAt: now };
      this.list_.push(rec); out.push(rec);
    }
    this.save();
    return out.map((a) => ({ ...a }));
  }

  update(profileId: string, id: string, fn: (cur: AccountRecord) => AccountRecord): AccountRecord | undefined {
    const i = this.list_.findIndex((x) => x.id === id && x.profileId === profileId);
    if (i < 0) return undefined;
    const next = { ...fn({ ...this.list_[i]! }), id, profileId, updatedAt: Date.now() };
    this.list_[i] = next;
    this.save();
    return { ...next };
  }

  touch(profileId: string, id: string, at = Date.now()): void {
    const a = this.list_.find((x) => x.id === id && x.profileId === profileId);
    if (a) { a.lastUsed = at; this.save(); }
  }

  remove(profileId: string, id: string): boolean {
    const n = this.list_.length;
    this.list_ = this.list_.filter((x) => !(x.id === id && x.profileId === profileId));
    if (this.list_.length === n) return false;
    this.save();
    return true;
  }

  removeProfile(profileId: string): number {
    const n = this.list_.length;
    this.list_ = this.list_.filter((x) => x.profileId !== profileId);
    if (this.list_.length !== n) this.save();
    return n - this.list_.length;
  }

  totp(profileId: string, id: string, nowMs?: number): TotpCode | undefined {
    const a = this.get(profileId, id);
    return a?.totp ? currentCode(a.totp, nowMs) : undefined;
  }
}

const cache = new WeakMap<object, AccountStore>();

/** ONE AccountStore per ProfileStore, shared by the route module and the workflow runner. */
export function accountStoreFor(opts: Pick<ApiOptions, 'store' | 'state'>): AccountStore {
  let s = cache.get(opts.store);
  if (s) return s;
  let key: Buffer | undefined;
  try { key = opts.state ? opts.store.deriveSubKey('accounts-v1') : undefined; } catch { key = undefined; }
  s = new AccountStore(key && opts.state ? { dir: opts.state.dir, key } : {});
  s.prune((id) => !!opts.store.get(id));
  cache.set(opts.store, s);
  return s;
}

/** What the workflow runner may see. Resolved per run for ONE profile; never copied into vars, logs or errors. */
export function workflowSecretsFor(store: AccountStore, profileId: string) {
  const hostOf = (a: AccountRecord): string | undefined => { try { return a.loginUrl ? new URL(a.loginUrl).hostname.toLowerCase() : undefined; } catch { return undefined; } };
  return {
    account(id: string) {
      const a = store.get(profileId, id);
      return a ? { username: a.username, password: a.password, host: hostOf(a) } : undefined;
    },
    totp(id: string) {
      const a = store.get(profileId, id);
      if (!a?.totp) return undefined;
      return { code: currentCode(a.totp).code, host: hostOf(a) };
    },
    used(id: string) { store.touch(profileId, id); },
  };
}
