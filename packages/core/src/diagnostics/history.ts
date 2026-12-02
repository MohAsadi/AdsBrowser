/**
 * Last MAX_PER_PROFILE diagnostic reports per profile. Reports hold no secrets (no proxy credentials, no cookie values), but they do name the
 * exit IP and the machine's local WebRTC address, so the file is encrypted like the other state files (AES-256-GCM, purpose subkey, atomic write).
 * Without a directory it lives in memory only.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decrypt, encrypt } from '../store/crypto.js';
import type { DiagnosticReport } from './run.js';

const MAGIC = Buffer.from('ABXD');
const FILE = 'diagnostics.bin';
export const MAX_PER_PROFILE = 20;
export const MAX_PROFILES = 2000;

export class DiagnosticsHistory {
  private data: { v: 1; reports: Record<string, DiagnosticReport[]> } = { v: 1, reports: {} };
  private file?: string;
  private key?: Buffer;

  constructor(opts: { dir?: string; key?: Buffer } = {}) {
    this.key = opts.key;
    if (!opts.dir || !opts.key) return;
    mkdirSync(opts.dir, { recursive: true });
    this.file = join(opts.dir, FILE);
    if (existsSync(this.file)) {
      try {
        const d = JSON.parse(decrypt(opts.key, readFileSync(this.file).subarray(MAGIC.length)));
        if (d && d.v === 1 && d.reports && typeof d.reports === 'object') this.data = d;
      } catch { try { renameSync(this.file, `${this.file}.corrupt-${Date.now()}`); } catch { /* ignore */ } }
    }
  }

  private save(): void {
    if (!this.file || !this.key) return;
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, Buffer.concat([MAGIC, encrypt(this.key, JSON.stringify(this.data))]), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  add(r: DiagnosticReport): void {
    const list = this.data.reports[r.profileId] ?? [];
    list.unshift(r);
    this.data.reports[r.profileId] = list.slice(0, MAX_PER_PROFILE);
    const ids = Object.keys(this.data.reports);
    if (ids.length > MAX_PROFILES) for (const id of ids.slice(0, ids.length - MAX_PROFILES)) delete this.data.reports[id];
    this.save();
  }

  /** Newest first. */
  list(profileId: string): DiagnosticReport[] { return [...(this.data.reports[profileId] ?? [])]; }

  prune(exists: (id: string) => boolean): void {
    let changed = false;
    for (const id of Object.keys(this.data.reports)) if (!exists(id)) { delete this.data.reports[id]; changed = true; }
    if (changed) this.save();
  }
}
