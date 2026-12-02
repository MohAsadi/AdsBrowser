/**
 * Encrypted side store for profile-management metadata that is not part of a profile record (Batch 3):
 * explicit folders (so empty folders survive), tag colours, status colours, saved views and the proxy library.
 * The proxy library holds REAL proxy credentials, so the whole file is AES-256-GCM encrypted with a purpose subkey
 * (ProfileStore.deriveSubKey, stable across KDF upgrades) and written atomically (tmp + rename) on every mutation.
 * Without a directory it lives in memory only (tests, ephemeral servers).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decrypt, encrypt } from '../store/crypto.js';
import type { ProxyConfig } from '../engine/adapter.js';

export interface FolderRec { path: string; color?: string; emoji?: string }
export interface SavedView { id: string; name: string; config: Record<string, unknown>; createdAt: number }
export interface LibraryCheck { at: number; ok: boolean; latencyMs?: number; country?: string; city?: string; exitIp?: string }
export interface LibraryProxy {
  id: string; name: string; proxy: ProxyConfig; tags: string[]; notes?: string; country?: string; isp?: string;
  createdAt: number; lastCheck?: LibraryCheck;
}
export interface MetaData {
  v: 1;
  folders: FolderRec[];
  tagColors: Record<string, string>;
  statusColors: Record<string, string>;
  views: SavedView[];
  proxies: LibraryProxy[];
}

const MAGIC = Buffer.from('ABXM');
const FILE = 'profiles-meta.bin';
export const MAX_FOLDERS = 500, MAX_VIEWS = 50, MAX_LIBRARY = 5000;

const empty = (): MetaData => ({ v: 1, folders: [], tagColors: {}, statusColors: {}, views: [], proxies: [] });

export class MetaStoreError extends Error { constructor(m: string) { super(m); this.name = 'MetaStoreError'; } }

export class MetaStore {
  data: MetaData = empty();
  private file?: string;

  constructor(opts: { dir?: string; key?: Buffer } = {}) {
    this.key = opts.key;
    if (!opts.dir) return;
    if (!opts.key) throw new MetaStoreError('MetaStore needs a key when a directory is given');
    mkdirSync(opts.dir, { recursive: true });
    this.file = join(opts.dir, FILE);
    if (existsSync(this.file)) {
      try { this.data = MetaStore.parse(decrypt(opts.key, readFileSync(this.file).subarray(MAGIC.length))); }
      catch {
        // Never overwrite an unreadable file: keep it aside and start empty (the proxy library is re-importable).
        try { renameSync(this.file, `${this.file}.corrupt-${Date.now()}`); } catch { /* ignore */ }
        this.data = empty();
      }
    }
  }
  private key?: Buffer;

  private static parse(json: string): MetaData {
    const d = JSON.parse(json);
    if (!d || d.v !== 1) throw new Error('unsupported');
    const base = empty();
    return {
      v: 1,
      folders: Array.isArray(d.folders) ? d.folders : base.folders,
      tagColors: d.tagColors && typeof d.tagColors === 'object' ? d.tagColors : base.tagColors,
      statusColors: d.statusColors && typeof d.statusColors === 'object' ? d.statusColors : base.statusColors,
      views: Array.isArray(d.views) ? d.views : base.views,
      proxies: Array.isArray(d.proxies) ? d.proxies : base.proxies,
    };
  }

  /** Persist now (synchronous + atomic). Call after every mutation (or once after a batch). */
  save(): void {
    if (!this.file || !this.key) return;
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, Buffer.concat([MAGIC, encrypt(this.key, JSON.stringify(this.data))]), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
