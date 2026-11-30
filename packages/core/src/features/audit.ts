import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
/** Rotated archives kept (<file>.1 ... .20). */
export const AUDIT_KEEP_ARCHIVES = 20;
const AUDIT_DEFAULT_ROTATIONS_PER_HOUR = 12;
const AUDIT_DEFAULT_ANCHOR_EVERY = 8;

export interface AuditOptions {
  /** HMAC key (e.g. store.deriveSubKey('audit')). Can also be installed later with setKey(). */
  key?: Buffer;
  /** Rotate the log when it exceeds this many bytes (default 10 MiB). 0 disables rotation. */
  maxBytes?: number;
  /** Anchor file path (default `<root>/audit.anchor` for the default log, else `<file>.anchor`). */
  anchorFile?: string;
  /** Persist the anchor every N entries (default 8); it is also written on first use, setKey, every rotation and close(). */
  anchorEvery?: number;
  /** Max rotations per rolling hour (default 12, <=0 unlimited). Beyond it entries are still appended but rotation is deferred, so evidence cannot be evicted by forcing rotations. */
  maxRotationsPerHour?: number;
  /** When true record() throws on I/O or integrity failure instead of swallowing it (default false). Failures are always exposed via lastError / healthy(). */
  failClosed?: boolean;
}

/** Persisted anchor: proves how far the chain had progressed and since when entries are keyed. */
export interface AuditAnchor { keyedSince?: number; headSeq: number; headHash: string; updatedAt: number; mac?: string }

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

const isFile = (p: string): boolean => { try { return statSync(p).isFile(); } catch { return false; } };

export interface ChainResult { ok: boolean; entries: number; brokenAt?: number; reason?: string; warnings?: string[] }

type AnchorRead =
  | { status: 'missing' }
  | { status: 'invalid'; reason: string }
  | { status: 'ok'; a: AuditAnchor };

/**
 * Append-only JSONL with hash chaining. Detects edits, deletions and reordering of any entry that is
 * followed by another. Tail truncation / rollback / deletion of the log is detected through a persisted anchor file
 * (`audit.anchor`: head seq+hash, and the seq since which entries are keyed; HMAC-authenticated when a key is set),
 * or an external anchor of `head()` passed to `verifyChain(expectedHead)`.
 * With a key (AuditOptions.key / setKey) entries are HMAC-SHA256 so the chain cannot be recomputed without the key.
 * Residual risk: an attacker who can rewrite BOTH the log and the anchor of a never-keyed log (no key to contradict them) stays undetected.
 */
export class AuditLog implements AuditSink {
  readonly file: string;
  readonly anchorFile: string;
  private prev = AUDIT_GENESIS;
  private seq = 0;
  private key?: Buffer;
  private keyedSince?: number;
  private readonly maxBytes: number;
  private readonly anchorEvery: number;
  private readonly maxRotationsPerHour: number;
  private readonly failClosed: boolean;
  private rotations: number[] = [];
  private pendingRotationEntry = false;
  private anchorWritten = false;
  private frozen?: string; // permanent integrity problem found at open: anchor is never lowered / overwritten
  private err?: string;
  private nextRotationTry = 0;
  /** Number of rotations skipped because maxRotationsPerHour was reached. */
  rotationsDeferred = 0;

  /** @param root store root; the log is `<root>/audit.log.jsonl` unless `file` is given */
  constructor(root: string, file?: string, opts: AuditOptions = {}) {
    this.file = file ?? join(root, 'audit.log.jsonl');
    this.anchorFile = opts.anchorFile ?? (file ? `${file}.anchor` : join(root, 'audit.anchor'));
    this.key = opts.key;
    this.maxBytes = opts.maxBytes ?? AUDIT_DEFAULT_MAX_BYTES;
    this.anchorEvery = Math.max(1, opts.anchorEvery ?? AUDIT_DEFAULT_ANCHOR_EVERY);
    this.maxRotationsPerHour = opts.maxRotationsPerHour ?? AUDIT_DEFAULT_ROTATIONS_PER_HOUR;
    this.failClosed = opts.failClosed ?? false;
    mkdirSync(dirname(this.file), { recursive: true });
    const parseLast = (f: string): boolean => {
      const last = lastLine(f);
      if (!last) return false;
      try { const e = JSON.parse(last) as AuditEntry; this.prev = e.hash; this.seq = e.seq; } catch { /* verifyChain reports it */ }
      return true;
    };
    const haveCurrent = existsSync(this.file) && parseLast(this.file);
    if (!haveCurrent) {
      // current file missing/empty: a crash between rename(file, .1) and the 'audit.rotated' append; continue from the newest archive
      for (let i = 1; i <= AUDIT_KEEP_ARCHIVES; i++) {
        const a = `${this.file}.${i}`;
        if (existsSync(a) && parseLast(a)) { this.pendingRotationEntry = true; break; }
      }
    }
    const an = this.readAnchor();
    if (an.status === 'ok') {
      this.keyedSince = an.a.keyedSince;
      this.anchorWritten = true;
      if (an.a.headSeq > this.seq || (an.a.headSeq === this.seq && an.a.headHash !== this.prev)) {
        this.frozen = 'audit log is shorter than its anchor (truncated or rolled back)';
      }
    } else if (an.status === 'invalid') {
      this.frozen = `audit anchor invalid: ${an.reason}`;
      this.anchorWritten = true;
    }
    if (this.frozen) this.err = this.frozen;
  }

  /** Last I/O or integrity error (undefined when none). Rotation failures end up here instead of being swallowed. */
  get lastError(): string | undefined { return this.err; }
  /** False after an unrecovered write/rotation/anchor failure or when the log was found truncated at open. */
  healthy(): boolean { return this.err === undefined; }

  /**
   * Install the HMAC key: from now on entries are keyed (an attacker with only file write access can no longer recompute the
   * chain). Old unkeyed entries stay verifiable; a keyed->unkeyed transition is rejected by verifyChain (downgrade),
   * and the anchor records the first keyed seq so that truncating back to the unkeyed prefix is detected.
   */
  setKey(key: Buffer): void {
    if (this.key) return;
    this.key = key;
    this.record('audit.keyed');
    this.flushAnchor();
  }

  /** Persist the anchor (call at shutdown). */
  close(): void { this.flushAnchor(); }

  private fail(where: string, e: unknown): void {
    this.err = `${where}: ${e instanceof Error ? e.message : String(e)}`;
  }

  private macOf(a: Omit<AuditAnchor, 'mac'>): string | undefined {
    if (!this.key) return undefined;
    return createHmac('sha256', this.key).update('audit-anchor\n' + canonical(a)).digest('hex');
  }

  private readAnchor(): AnchorRead {
    if (!existsSync(this.anchorFile)) return { status: 'missing' };
    let a: AuditAnchor;
    try { a = JSON.parse(readFileSync(this.anchorFile, 'utf8')) as AuditAnchor; } catch { return { status: 'invalid', reason: 'unparseable' }; }
    if (!a || typeof a !== 'object' || !Number.isInteger(a.headSeq) || a.headSeq < 0 || typeof a.headHash !== 'string' || !/^[0-9a-f]{64}$/.test(a.headHash)
      || typeof a.updatedAt !== 'number' || (a.keyedSince !== undefined && (!Number.isInteger(a.keyedSince) || a.keyedSince < 1))
      || (a.mac !== undefined && typeof a.mac !== 'string')) return { status: 'invalid', reason: 'malformed' };
    if (a.mac !== undefined && this.key) {
      const { mac, ...body } = a;
      const want = this.macOf(body)!;
      const got = Buffer.from(mac, 'utf8'), exp = Buffer.from(want, 'utf8');
      if (got.length !== exp.length || !timingSafeEqual(got, exp)) return { status: 'invalid', reason: 'MAC mismatch' };
    }
    return { status: 'ok', a };
  }

  /** Atomically write the anchor (tmp + rename). Never lowers/overwrites an anchor that proved the log was truncated. */
  private flushAnchor(): boolean {
    if (this.frozen) return true;
    try {
      const body: Omit<AuditAnchor, 'mac'> = {
        ...(this.keyedSince !== undefined ? { keyedSince: this.keyedSince } : {}),
        headSeq: this.seq, headHash: this.prev, updatedAt: Date.now(),
      };
      const mac = this.macOf(body);
      const tmp = `${this.anchorFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({ ...body, ...(mac ? { mac } : {}) }), { mode: 0o600 });
      renameSync(tmp, this.anchorFile);
      this.anchorWritten = true;
      return true;
    } catch (e) { this.fail('anchor write failed', e); if (this.failClosed) throw e; return false; }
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
    let force = !this.anchorWritten || e.seq % this.anchorEvery === 0;
    if (e.keyed && this.keyedSince === undefined) { this.keyedSince = e.seq; force = true; }
    if (force) this.flushAnchor();
  }

  /** First entry of a fresh file: anchors the previous head so the chain stays continuous. */
  private writeRotationEntry(): void {
    this.append('audit.rotated', { anchorSeq: this.seq, anchorHash: this.prev });
    this.pendingRotationEntry = false;
    this.flushAnchor();
  }

  /**
   * Archive the full log (<file>.1 ... .20) and start a fresh one. Crash-safe ordering: the anchor is persisted BEFORE any
   * destructive step; if we die after renaming the log the constructor resumes from the newest archive and writes the anchor entry first.
   */
  private rotateIfNeeded(): void {
    if (!this.maxBytes || !existsSync(this.file) || statSync(this.file).size < this.maxBytes) return;
    const now = Date.now();
    if (now < this.nextRotationTry) return;
    if (this.maxRotationsPerHour > 0) {
      this.rotations = this.rotations.filter((t) => now - t < 3_600_000);
      if (this.rotations.length >= this.maxRotationsPerHour) { this.rotationsDeferred++; return; }
    }
    try {
      if (!this.flushAnchor()) throw new Error(this.err ?? 'anchor write failed');
      rmSync(`${this.file}.${AUDIT_KEEP_ARCHIVES}`, { force: true });
      for (let i = AUDIT_KEEP_ARCHIVES - 1; i >= 1; i--) if (existsSync(`${this.file}.${i}`)) renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
      renameSync(this.file, `${this.file}.1`);
      this.rotations.push(now);
      this.pendingRotationEntry = true;
      if (this.err?.startsWith('rotation failed')) this.err = undefined;
    } catch (e) {
      this.nextRotationTry = now + 60_000; // do not hammer a failing rotation; auditing continues on the current file
      this.fail('rotation failed', e);
      if (this.failClosed) throw e;
    }
  }

  record(action: string, detail?: Record<string, unknown> & { profileId?: string }): void {
    try {
      if (this.failClosed && this.frozen) throw new Error(this.frozen);
      const { profileId, ...rest } = detail ?? {};
      const masked = maskSecrets(rest) as Record<string, unknown>;
      this.rotateIfNeeded();
      if (this.pendingRotationEntry) this.writeRotationEntry();
      this.append(action, masked, profileId);
      if (!this.frozen && this.err && !this.err.startsWith('rotation failed')) this.err = undefined;
    } catch (e) {
      this.fail('audit write failed', e);
      if (this.failClosed) throw e; // fail-closed: the audited operation must not proceed unaudited
    }
  }

  /** Hash of the newest entry; store it elsewhere to detect tail truncation. */
  head(): string { return this.prev; }

  read(): AuditEntry[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as AuditEntry);
  }

  /**
   * Streaming verification (constant memory) of the retained archives (.N ... .1) and the current file as one chain.
   * A file starting with an 'audit.rotated' anchor continues the previous file's chain (cross-checked against the archive's last hash).
   * Also checks the persisted anchor: missing log / shorter than anchor / hash mismatch => fail; missing anchor => warning;
   * an unkeyed entry at or after `keyedSince` => fail.
   */
  verifyChain(expectedHead?: string, opts: { archives?: boolean } = {}): ChainResult {
    const warnings: string[] = [];
    const an = this.readAnchor();
    const ah = an.status === 'ok' ? an.a : undefined;
    const files: Array<{ path: string; archive?: number }> = [];
    if (opts.archives !== false) for (let i = AUDIT_KEEP_ARCHIVES; i >= 1; i--) if (isFile(`${this.file}.${i}`)) files.push({ path: `${this.file}.${i}`, archive: i });
    if (existsSync(this.file)) files.push({ path: this.file });

    let prev = AUDIT_GENESIS, seq = 0, started = false, sawKeyed = false, total = 0, nCur = 0;
    let hashAtHead: string | undefined;
    const seen = (s: number, h: string) => { if (ah && s === ah.headSeq) hashAtHead = h; };
    for (const f of files) {
      let n = 0;
      let bad: ChainResult | undefined;
      const isCur = f.archive === undefined;
      const fail = (reason: string): false => {
        bad = isCur ? { ok: false, entries: n, brokenAt: n + 1, reason } : { ok: false, entries: nCur, reason: `archive .${f.archive}: ${reason}` };
        return false;
      };
      forEachLine(f.path, (line) => {
        let e: AuditEntry;
        try { e = JSON.parse(line) as AuditEntry; } catch { return fail('unparseable line'); }
        if (n === 0 && e.action === 'audit.rotated') {
          const d = e.detail as { anchorSeq?: unknown; anchorHash?: unknown } | undefined;
          if (!d || d.anchorHash !== e.prev || d.anchorSeq !== e.seq - 1) return fail('bad rotation anchor');
          if (started && (e.prev !== prev || e.seq - 1 !== seq)) return fail('rotation anchor does not match the previous archive');
          prev = e.prev; seq = e.seq - 1;
          seen(seq, prev);
        }
        if (e.seq !== seq + 1) return fail('sequence gap or reorder');
        if (e.prev !== prev) return fail('previous-hash mismatch');
        const { hash, ...rest } = e;
        if (e.keyed) {
          sawKeyed = true;
          if (!this.key) return fail('keyed entry but no audit key available');
        } else if (sawKeyed) return fail('unkeyed entry after keyed entries (downgrade)');
        else if (ah?.keyedSince !== undefined && e.seq >= ah.keyedSince) return fail('unkeyed entry after the recorded keyed point (downgrade or forged tail)');
        if (entryHash(rest, this.key) !== hash) return fail('entry content was modified');
        prev = hash; seq = e.seq; n++; total++; started = true;
        seen(seq, hash);
      });
      if (bad) return bad;
      if (isCur) nCur = n;
    }
    if (expectedHead !== undefined && expectedHead !== prev) return { ok: false, entries: nCur, reason: 'head mismatch (log truncated or replaced)' };

    if (an.status === 'invalid') return { ok: false, entries: nCur, reason: `audit anchor invalid: ${an.reason}` };
    if (an.status === 'missing') {
      if (total > 0) warnings.push('audit anchor missing: truncation or rollback cannot be ruled out');
    } else {
      const a = an.a;
      if (this.key && a.mac === undefined) {
        if (sawKeyed) return { ok: false, entries: nCur, reason: 'audit anchor is not authenticated (MAC missing)' };
        warnings.push('audit anchor is not authenticated (no MAC)');
      } else if (!this.key && a.mac !== undefined) warnings.push('audit anchor MAC not checked (no key)');
      if (seq < a.headSeq) return { ok: false, entries: nCur, reason: `audit log truncated or rolled back (head seq ${seq} < anchored ${a.headSeq})` };
      if (hashAtHead !== undefined && hashAtHead !== a.headHash) return { ok: false, entries: nCur, reason: 'audit log truncated or rolled back (anchored entry hash mismatch)' };
    }
    return { ok: true, entries: nCur, ...(warnings.length ? { warnings } : {}) };
  }
}
