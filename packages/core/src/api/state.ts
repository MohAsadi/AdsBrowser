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

export interface ApiStateOptions { dir?: string; password?: string }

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
        // Keep the unreadable file for inspection instead of silently overwriting it.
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
      const payload = JSON.stringify({ v: 1, templates: this.templates.serialize(), history: this.history.serialize(), schedules: [...this.schedules.values()] });
      const tmp = this.file + '.tmp';
      writeFileSync(tmp, Buffer.concat([MAGIC, this.salt, encrypt(this.key, payload)]), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch { /* best effort; next change retries */ }
  }
}
