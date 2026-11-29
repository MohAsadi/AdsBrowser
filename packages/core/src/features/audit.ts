import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Anything that can receive audit events. ProfileStore and Launcher accept one via constructor options. */
export interface AuditSink {
  record(action: string, detail?: Record<string, unknown> & { profileId?: string }): void;
}

export interface AuditEntry {
  seq: number;
  ts: number;
  action: string;
  profileId?: string;
  detail?: unknown;
  prev: string; // hash of previous entry (AUDIT_GENESIS for the first)
  hash: string; // sha256(prev + "\n" + canonical json of {seq,ts,action,profileId,detail})
}

export const AUDIT_GENESIS = '0'.repeat(64);
const SECRET_KEY = /pass(word)?|secret|token|api[-_]?key|authorization|cookie|seed|mnemonic|private|credential|hash|salt/i;
const URL_CREDS = /(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;

/** Recursively mask secret-looking keys and inline URL credentials. */
export function maskSecrets(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return v.replace(URL_CREDS, '$1$2:***@');
  if (v === null || typeof v !== 'object') return v;
  if (depth > 6) return '[depth]';
  if (Array.isArray(v)) return v.map((x) => maskSecrets(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (val === undefined) continue;
    out[k] = SECRET_KEY.test(k) ? '***' : maskSecrets(val, depth + 1);
  }
  return out;
}

function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  const o = v as Record<string, unknown>;
  return '{' + Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonical(o[k])).join(',') + '}';
}

function entryHash(e: Omit<AuditEntry, 'hash'>): string {
  const { prev, ...body } = e;
  return createHash('sha256').update(prev + '\n' + canonical(body)).digest('hex');
}

export interface ChainResult { ok: boolean; entries: number; brokenAt?: number; reason?: string }

/**
 * Append-only JSONL with hash chaining. Detects edits, deletions and reordering of any entry that is
 * followed by another; it cannot detect truncation of the tail unless you keep an external anchor of
 * `head()` and pass it to `verifyChain(expectedHead)`.
 */
export class AuditLog implements AuditSink {
  readonly file: string;
  private prev = AUDIT_GENESIS;
  private seq = 0;

  /** @param root store root; the log is `<root>/audit.log.jsonl` unless `file` is given */
  constructor(root: string, file?: string) {
    this.file = file ?? join(root, 'audit.log.jsonl');
    mkdirSync(dirname(this.file), { recursive: true });
    if (existsSync(this.file)) {
      const lines = readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
      const last = lines[lines.length - 1];
      if (last) {
        try { const e = JSON.parse(last) as AuditEntry; this.prev = e.hash; this.seq = e.seq; } catch { /* verifyChain reports it */ }
      }
    }
  }

  record(action: string, detail?: Record<string, unknown> & { profileId?: string }): void {
    try {
      const { profileId, ...rest } = detail ?? {};
      const masked = maskSecrets(rest) as Record<string, unknown>;
      const base: Omit<AuditEntry, 'hash'> = {
        seq: this.seq + 1, ts: Date.now(), action,
        ...(typeof profileId === 'string' ? { profileId } : {}),
        ...(Object.keys(masked).length ? { detail: masked } : {}),
        prev: this.prev,
      };
      const e: AuditEntry = { ...base, hash: entryHash(base) };
      appendFileSync(this.file, JSON.stringify(e) + '\n', { mode: 0o600 });
      this.prev = e.hash; this.seq = e.seq;
    } catch { /* auditing must never break the operation */ }
  }

  /** Hash of the newest entry; store it elsewhere to detect tail truncation. */
  head(): string { return this.prev; }

  read(): AuditEntry[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as AuditEntry);
  }

  verifyChain(expectedHead?: string): ChainResult {
    if (!existsSync(this.file)) return { ok: true, entries: 0 };
    const lines = readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
    let prev = AUDIT_GENESIS;
    for (let i = 0; i < lines.length; i++) {
      let e: AuditEntry;
      try { e = JSON.parse(lines[i]!) as AuditEntry; } catch { return { ok: false, entries: i, brokenAt: i + 1, reason: 'unparseable line' }; }
      if (e.seq !== i + 1) return { ok: false, entries: i, brokenAt: i + 1, reason: 'sequence gap or reorder' };
      if (e.prev !== prev) return { ok: false, entries: i, brokenAt: i + 1, reason: 'previous-hash mismatch' };
      const { hash, ...rest } = e;
      if (entryHash(rest) !== hash) return { ok: false, entries: i, brokenAt: i + 1, reason: 'entry content was modified' };
      prev = hash;
    }
    if (expectedHead !== undefined && expectedHead !== prev) return { ok: false, entries: lines.length, reason: 'head mismatch (log truncated or replaced)' };
    return { ok: true, entries: lines.length };
  }
}
