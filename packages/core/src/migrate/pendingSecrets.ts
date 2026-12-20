/**
 * Cookies + saved passwords that arrived with a RESTORED data dir and wait for their profile's first start on this PC.
 * They are secrets: the file is AES-256-GCM encrypted with the purpose subkey `move-pending-secrets-v1`. restoreMoveFile() has no
 * master password, so that subkey travels inside the (passphrase-encrypted) move file, is used once to write this file, and is
 * discarded; the backend re-derives the same subkey from the master password after unlock (ProfileStore.deriveSubKey).
 * An entry is deleted as soon as it was applied (or after MAX_AGE_MS / MAX_ATTEMPTS). Import-light (Electron main loads it).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decrypt, encrypt } from '../store/crypto.js';
import type { SecretsPayload } from './secrets-contract.js';

export const PENDING_SECRETS_LABEL = 'move-pending-secrets-v1';
const MAGIC = Buffer.from('ABXQ');
export const PENDING_FILE = 'pending-secrets.bin';
export const MAX_AGE_MS = 90 * 24 * 3600 * 1000;
export const MAX_ATTEMPTS = 8;

interface Entry { payload: SecretsPayload; createdAt: number; attempts: number }
interface Data { v: 1; items: Record<string, Entry> }

export class PendingSecrets {
  private data: Data = { v: 1, items: {} };
  private file?: string;
  private key?: Buffer;
  private now: () => number;

  constructor(opts: { dir?: string; key?: Buffer; now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    this.key = opts.key;
    if (!opts.dir || !opts.key) return;
    mkdirSync(opts.dir, { recursive: true });
    this.file = join(opts.dir, PENDING_FILE);
    if (existsSync(this.file)) {
      try {
        const buf = readFileSync(this.file);
        if (!buf.subarray(0, 4).equals(MAGIC)) throw new Error('magic');
        const d = JSON.parse(decrypt(opts.key, buf.subarray(4)));
        if (d && d.v === 1 && d.items && typeof d.items === 'object') this.data = d;
      } catch { try { renameSync(this.file, `${this.file}.corrupt-${this.now()}`); } catch { /* ignore */ } }
    }
  }

  private save(): void {
    if (!this.file || !this.key) return;
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, Buffer.concat([MAGIC, encrypt(this.key, JSON.stringify(this.data))]), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  size(): number { return Object.keys(this.data.items).length; }
  ids(): string[] { return Object.keys(this.data.items); }
  has(id: string): boolean { return id in this.data.items; }
  get(id: string): SecretsPayload | undefined { return this.data.items[id]?.payload; }
  /** Counts only (never the values). */
  counts(id: string): { cookies: number; passwords: number } | undefined {
    const p = this.data.items[id]?.payload; return p ? { cookies: p.cookies.length, passwords: p.passwords.length } : undefined;
  }
  set(id: string, payload: SecretsPayload): void { this.data.items[id] = { payload, createdAt: this.now(), attempts: 0 }; this.save(); }
  delete(id: string): boolean { if (!(id in this.data.items)) return false; delete this.data.items[id]; this.save(); return true; }
  failed(id: string): boolean {
    const e = this.data.items[id]; if (!e) return false;
    if (++e.attempts >= MAX_ATTEMPTS) { delete this.data.items[id]; this.save(); return false; }
    this.save(); return true;
  }
  prune(exists: (id: string) => boolean): string[] {
    const gone: string[] = [];
    for (const [id, e] of Object.entries(this.data.items)) if (!exists(id) || this.now() - e.createdAt > MAX_AGE_MS) { delete this.data.items[id]; gone.push(id); }
    if (gone.length) this.save();
    return gone;
  }
}
