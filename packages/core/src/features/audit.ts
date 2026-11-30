import { createHash, createHmac } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync } from 'node:fs';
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
  /** True when `hash` is an HMAC-SHA256 (keyed) instead of a plain SHA-256. Part of the hashed body. */
  keyed?: true;
  prev: string; // hash of previous entry (AUDIT_GENESIS for the first, or the rotation anchor)
  hash: string; // sha256|hmac-sha256(prev + "\n" + canonical json of {seq,ts,action,profileId,detail,keyed})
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

function entryHash(e: Omit<AuditEntry, 'hash'>, key?: Buffer): string {
  const { prev, ...body } = e;
  const data = prev + '\n' + canonical(body);
  return (e.keyed && key ? createHmac('sha256', key).update(data) : createHash('sha256').update(data)).digest('hex');
}

export const AUDIT_DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const AUDIT_KEEP_ARCHIVES = 5;

export interface AuditOptions {
  /** HMAC key (e.g. store.deriveSubKey('audit')). Can also be installed later with setKey(). */
  key?: Buffer;
  /** Rotate the log when it exceeds this many bytes (default 10 MiB). 0 disables rotation. */
  maxBytes?: number;
}

/** Call fn for each non-empty line of a file, reading in 64 KiB chunks (constant memory). Return false to stop. */
function forEachLine(file: string, fn: (line: string) => boolean | void): void {
  const fd = openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let rest = Buffer.alloc(0);
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      rest = Buffer.concat([rest, chunk.subarray(0, n)]);
      let i: number;
      while ((i = rest.indexOf(10)) >= 0) {
        const line = rest.subarray(0, i).toString('utf8');
        rest = rest.subarray(i + 1);
        if (line && fn(line) === false) return;
      }
    }
    const last = rest.toString('utf8');
    if (last) fn(last);
  } finally { closeSync(fd); }
}

function lastLine(file: string): string | undefined {
  const size = statSync(file).size;
  if (!size) return undefined;
  const len = Math.min(size, 256 * 1024);
  const fd = openSync(file, 'r');
  try {
    const b = Buffer.alloc(len);
    readSync(fd, b, 0, len, size - len);
    const lines = b.toString('utf8').split('\n').filter(Boolean);
    return lines[lines.length - 1];
  } finally { closeSync(fd); }
}

export interface ChainResult { ok: boolean; entries: number; brokenAt?: number; reason?: string }

/**
 * Append-only JSONL with hash chaining. Detects edits, deletions and reordering of any entry that is
 * followed by another; it cannot detect truncation of the tail unless you keep an external anchor of
 * `head()` and pass it to `verifyChain(expectedHead)`.
 * With a key (AuditOptions.key / setKey) entries are HMAC-SHA256 so the chain cannot be recomputed without the key.
 */
export class AuditLog implements AuditSink {
  readonly file: string;
  private prev = AUDIT_GENESIS;
  private seq = 0;
  private key?: Buffer;
  private readonly maxBytes: number;

  /** @param root store root; the log is `<root>/audit.log.jsonl` unless `file` is given */
  constructor(root: string, file?: string, opts: AuditOptions = {}) {
    this.file = file ?? join(root, 'audit.log.jsonl');
    this.key = opts.key;
    this.maxBytes = opts.maxBytes ?? AUDIT_DEFAULT_MAX_BYTES;
    mkdirSync(dirname(this.file), { recursive: true });
    if (existsSync(this.file)) {
      const last = lastLine(this.file);
      if (last) {
        try { const e = JSON.parse(last) as AuditEntry; this.prev = e.hash; this.seq = e.seq; } catch { /* verifyChain reports it */ }
      }
    }
  }

  /**
   * Install the HMAC key: from now on entries are keyed (an attacker with only file write access can no longer recompute the
   * chain). Old unkeyed entries stay verifiable; a keyed->unkeyed transition is rejected by verifyChain (downgrade).
   * Residual risk: a log that was wholly unkeyed can still be rewritten by someone with write access (nothing keyed to contradict it).
   */
  setKey(key: Buffer): void {
    if (this.key) return;
    this.key = key;
    this.record('audit.keyed');
  }

  private append(action: string, detail: Record<string, unknown> | undefined, profileId?: string): void {
    const base: Omit<AuditEntry, 'hash'> = {
      seq: this.seq + 1, ts: Date.now(), action,
      ...(typeof profileId === 'string' ? { profileId } : {}),
      ...(detail && Object.keys(detail).length ? { detail } : {}),
      ...(this.key ? { keyed: true as const } : {}),
      prev: this.prev,
    };
    const e: AuditEntry = { ...base, hash: entryHash(base, this.key) };
    appendFileSync(this.file, JSON.stringify(e) + '\n', { mode: 0o600 });
    this.prev = e.hash; this.seq = e.seq;
  }

  /** Archive the full log (<file>.1 ... .5) and start a fresh one whose first entry anchors the previous head (chain stays continuous). */
  private rotateIfNeeded(): void {
    if (!this.maxBytes || !existsSync(this.file) || statSync(this.file).size < this.maxBytes) return;
    const anchor = { anchorSeq: this.seq, anchorHash: this.prev };
    rmSync(`${this.file}.${AUDIT_KEEP_ARCHIVES}`, { force: true });
    for (let i = AUDIT_KEEP_ARCHIVES - 1; i >= 1; i--) if (existsSync(`${this.file}.${i}`)) renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
    renameSync(this.file, `${this.file}.1`);
    this.append('audit.rotated', anchor);
  }

  record(action: string, detail?: Record<string, unknown> & { profileId?: string }): void {
    try {
      const { profileId, ...rest } = detail ?? {};
      const masked = maskSecrets(rest) as Record<string, unknown>;
      this.rotateIfNeeded();
      this.append(action, masked, profileId);
    } catch { /* auditing must never break the operation */ }
  }

  /** Hash of the newest entry; store it elsewhere to detect tail truncation. */
  head(): string { return this.prev; }

  read(): AuditEntry[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as AuditEntry);
  }

  /** Streaming verification (constant memory). A file starting with an 'audit.rotated' anchor continues the previous file's chain. */
  verifyChain(expectedHead?: string): ChainResult {
    if (!existsSync(this.file)) return { ok: true, entries: 0 };
    let prev = AUDIT_GENESIS;
    let n = 0, seq = 0, sawKeyed = false;
    let bad: ChainResult | undefined;
    const fail = (reason: string): false => { bad = { ok: false, entries: n, brokenAt: n + 1, reason }; return false; };
    forEachLine(this.file, (line) => {
      let e: AuditEntry;
      try { e = JSON.parse(line) as AuditEntry; } catch { return fail('unparseable line'); }
      if (n === 0 && e.action === 'audit.rotated') {
        const d = e.detail as { anchorSeq?: unknown; anchorHash?: unknown } | undefined;
        if (!d || d.anchorHash !== e.prev || d.anchorSeq !== e.seq - 1) return fail('bad rotation anchor');
        prev = e.prev; seq = e.seq - 1;
      }
      if (e.seq !== seq + 1) return fail('sequence gap or reorder');
      if (e.prev !== prev) return fail('previous-hash mismatch');
      const { hash, ...rest } = e;
      if (e.keyed) {
        sawKeyed = true;
        if (!this.key) return fail('keyed entry but no audit key available');
      } else if (sawKeyed) return fail('unkeyed entry after keyed entries (downgrade)');
      if (entryHash(rest, this.key) !== hash) return fail('entry content was modified');
      prev = hash; seq = e.seq; n++;
    });
    if (bad) return bad;
    if (expectedHead !== undefined && expectedHead !== prev) return { ok: false, entries: n, reason: 'head mismatch (log truncated or replaced)' };
    return { ok: true, entries: n };
  }
}
