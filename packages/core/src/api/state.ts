/**
 * Small persisted state for the API layer: templates, action history and schedules.
 * Stored as ONE encrypted file (AES-256-GCM, key derived from the master password; see store/crypto.ts)
 * because templates/schedules/history can contain sensitive material. Without `dir` it is in-memory only.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { decrypt, deriveKey, encrypt } from '../store/crypto.js';
import { TemplateStore } from '../data/templates.js';
import { HistoryLog, type HistoryInput } from '../data/history.js';
import type { Schedule } from '../automation/workflow.js';

export type StoredTask =
  | { type: 'start'; profileId: string; headless?: boolean }
  | { type: 'stop'; profileId: string }
  | { type: 'robot'; profileId: string; input: Record<string, unknown> }
  | { type: 'workflow'; profileId: string; input: Record<string, unknown> };

export interface StoredSchedule { id: string; name?: string; schedule: Schedule; task: StoredTask; createdAt: number }

/** Operator-tunable settings; only explicitly set keys are stored (the rest fall back to startup defaults). */
export interface StoredSettings { oneByOne?: boolean; trashRetentionDays?: number }

/**
 * A change-IP rotation. Exactly one of `profileId` / `proxy` identifies what it belongs to.
 * `changeIpUrl` is a secret (providers put tokens in it): it is stored only in the encrypted state file and
 * never returned, logged or audited (views show host only).
 */
export interface StoredRotation {
  id: string;
  profileId?: string;
  proxy?: { host: string; port: number };
  changeIpUrl: string;
  intervalSec?: number;
  createdAt: number;
}

export interface ApiStateOptions {
  dir?: string; password?: string;
  /** Start with empty state when the existing file cannot be read (default: env ABX_RESET_STATE=1). The old file is kept as *.corrupt-<ts>. */
  reset?: boolean;
}

export class StateFileError extends Error { constructor(m: string) { super(m); this.name = 'StateFileError'; } }

const MAGIC = Buffer.from('ABXS');
const HISTORY_MAX = 10_000, HISTORY_KEEP = 5_000;

function capEvents(json: string): string {
  const d = JSON.parse(json);
  if (!d || !Array.isArray(d.events) || d.events.length <= HISTORY_MAX) return json;
  const events = d.events.slice(-HISTORY_KEEP).map((e: object, i: number) => ({ ...e, seq: i + 1 }));
  return JSON.stringify({ v: 1, events });
}

export class ApiState {
  templates = new TemplateStore();
  history = new HistoryLog();
  schedules = new Map<string, StoredSchedule>();
  rotations = new Map<string, StoredRotation>();
  settings: StoredSettings = {};
  private file?: string;
  private key?: Buffer;
  private salt?: Buffer;
  private timer?: ReturnType<typeof setTimeout>;
  private dirty = false;

  constructor(opts: ApiStateOptions = {}) {
    if (!opts.dir) return;
    if (!opts.password) throw new Error('ApiState needs a password when a directory is given');
    mkdirSync(opts.dir, { recursive: true });
    this.file = join(opts.dir, 'api-state.bin');
    if (existsSync(this.file)) {
      try { this.load(readFileSync(this.file), opts.password); return; }
      catch {
        // Never silently drop rotations (secret URLs) and schedules: refuse to start unless explicitly told to reset.
        if (!(opts.reset ?? process.env.ABX_RESET_STATE === '1')) {
          throw new StateFileError(`Cannot read ${this.file} (wrong ABX_PASSWORD or corrupt file). It was left untouched. Fix the password / restore a backup, or set ABX_RESET_STATE=1 to start with empty templates, history, schedules and rotations (the old file is kept as .corrupt-<time>).`);
        }
        try { renameSync(this.file, `${this.file}.corrupt-${Date.now()}`); } catch { /* ignore */ }
      }
    }
    this.salt = randomBytes(16);
    this.key = deriveKey(opts.password, this.salt);
  }

  private load(buf: Buffer, password: string) {
    if (buf.length < 4 + 16 + 28 || !buf.subarray(0, 4).equals(MAGIC)) throw new Error('bad state file');
    this.salt = Buffer.from(buf.subarray(4, 20));
    this.key = deriveKey(password, this.salt);
    const d = JSON.parse(decrypt(this.key, buf.subarray(20)));
    if (d?.v !== 1) throw new Error('unsupported state file');
    this.templates = TemplateStore.load(d.templates);
    this.history = HistoryLog.load(capEvents(d.history));
    // v1 files written before settings/rotations existed simply lack these fields.
    const st = d.settings;
    if (st && typeof st === 'object') {
      if (typeof st.oneByOne === 'boolean') this.settings.oneByOne = st.oneByOne;
      if (Number.isInteger(st.trashRetentionDays) && st.trashRetentionDays >= 0 && st.trashRetentionDays <= 3650) this.settings.trashRetentionDays = st.trashRetentionDays;
    }
    for (const r of Array.isArray(d.rotations) ? d.rotations : []) {
      if (r && typeof r.id === 'string' && typeof r.changeIpUrl === 'string' && typeof r.createdAt === 'number'
        && ((typeof r.profileId === 'string') !== (r.proxy !== undefined))
        && (r.proxy === undefined || (typeof r.proxy.host === 'string' && Number.isInteger(r.proxy.port)))
        && (r.intervalSec === undefined || (Number.isFinite(r.intervalSec) && r.intervalSec >= 60 && r.intervalSec <= 86400))) {
        this.rotations.set(r.id, { id: r.id, changeIpUrl: r.changeIpUrl, createdAt: r.createdAt, ...(r.profileId !== undefined ? { profileId: r.profileId } : {}), ...(r.proxy ? { proxy: { host: r.proxy.host, port: r.proxy.port } } : {}), ...(r.intervalSec !== undefined ? { intervalSec: Math.floor(r.intervalSec) } : {}) });
      }
    }
    for (const s of Array.isArray(d.schedules) ? d.schedules : []) {
      if (s && typeof s.id === 'string' && s.schedule && s.task) this.schedules.set(s.id, s as StoredSchedule);
    }
  }

  /** Append a history event; never throws (a history failure must not fail the request). */
  record(input: HistoryInput): void {
    try {
      this.history.record({ ...input, user: input.user ?? 'api' });
      if (this.history.size > HISTORY_MAX) this.history = HistoryLog.load(capEvents(this.history.serialize()));
      this.touch();
    } catch { /* ignore */ }
  }

  /** Mark state as changed; written to disk shortly after (debounced). */
  touch(): void {
    if (!this.file) return;
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.flush(); }, 250);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (!this.file || !this.key || !this.salt || !this.dirty) return;
    this.dirty = false;
    try {
      const payload = JSON.stringify({ v: 1, templates: this.templates.serialize(), history: this.history.serialize(), schedules: [...this.schedules.values()], rotations: [...this.rotations.values()], settings: this.settings });
      const tmp = this.file + '.tmp';
      writeFileSync(tmp, Buffer.concat([MAGIC, this.salt, encrypt(this.key, payload)]), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch { /* best effort; next change retries */ }
  }
}
