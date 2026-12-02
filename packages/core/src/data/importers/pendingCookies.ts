/**
 * Cookies imported with a profile that is not running yet. They are the user's sessions, so they are secrets:
 * the whole file is AES-256-GCM encrypted with a purpose subkey (ProfileStore.deriveSubKey), written atomically, and an entry is
 * deleted as soon as it has been applied (or after MAX_AGE_MS / MAX_ATTEMPTS). Without a directory it lives in memory only.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decrypt, encrypt } from '../../store/crypto.js';
import type { Cookie } from '../cookies.js';

const MAGIC = Buffer.from('ABXP');
const FILE = 'pending-cookies.bin';
export const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
export const MAX_ATTEMPTS = 8;
export const MAX_PENDING_COOKIES = 100_000;

interface Entry { cookies: Cookie[]; createdAt: number; attempts: number }
interface Data { v: 1; items: Record<string, Entry> }

export class PendingCookies {
  private data: Data = { v: 1, items: {} };
  private file?: string;
  private key?: Buffer;

  constructor(opts: { dir?: string; key?: Buffer; now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    this.key = opts.key;
    if (!opts.dir || !opts.key) return;
    mkdirSync(opts.dir, { recursive: true });
    this.file = join(opts.dir, FILE);
    if (existsSync(this.file)) {
      try {
        const d = JSON.parse(decrypt(opts.key, readFileSync(this.file).subarray(MAGIC.length)));
        if (d && d.v === 1 && d.items && typeof d.items === 'object') this.data = d;
      } catch {
        try { renameSync(this.file, `${this.file}.corrupt-${this.now()}`); } catch { /* ignore */ }
      }
    }
  }
  private now: () => number;

  private save(): void {
    if (!this.file || !this.key) return;
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, Buffer.concat([MAGIC, encrypt(this.key, JSON.stringify(this.data))]), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  total(): number { let n = 0; for (const e of Object.values(this.data.items)) n += e.cookies.length; return n; }
  size(): number { return Object.keys(this.data.items).length; }
  ids(): string[] { return Object.keys(this.data.items); }
  has(id: string): boolean { return id in this.data.items; }
  count(id: string): number { return this.data.items[id]?.cookies.length ?? 0; }
  get(id: string): Cookie[] | undefined { return this.data.items[id]?.cookies; }

  /** Replaces any earlier pending set for the profile. Returns false when the global cap would be exceeded. */
  set(id: string, cookies: Cookie[]): boolean {
    const other = this.total() - this.count(id);
    if (other + cookies.length > MAX_PENDING_COOKIES) return false;
    this.data.items[id] = { cookies, createdAt: this.now(), attempts: 0 };
    this.save();
    return true;
  }

  /** Remove (after a successful apply, a profile delete or an expiry). */
  delete(id: string): boolean {
    if (!(id in this.data.items)) return false;
    delete this.data.items[id];
    this.save();
    return true;
  }

  /** Record a failed apply; the entry is dropped after MAX_ATTEMPTS. Returns true if it is still pending. */
  failed(id: string): boolean {
    const e = this.data.items[id];
    if (!e) return false;
    e.attempts++;
    if (e.attempts >= MAX_ATTEMPTS) { delete this.data.items[id]; this.save(); return false; }
    this.save();
    return true;
  }

  /** Drop entries of profiles that no longer exist and entries older than MAX_AGE_MS. Returns the ids removed. */
  prune(exists: (id: string) => boolean): string[] {
    const gone: string[] = [];
    for (const [id, e] of Object.entries(this.data.items)) {
      if (!exists(id) || this.now() - e.createdAt > MAX_AGE_MS) { delete this.data.items[id]; gone.push(id); }
    }
    if (gone.length) this.save();
    return gone;
  }
}
