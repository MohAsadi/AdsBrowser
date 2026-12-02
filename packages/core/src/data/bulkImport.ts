import { randomInt } from 'node:crypto';
import type { ProfileData } from '../store/profileStore.js';
import type { ProxyConfig } from '../engine/adapter.js';
import { expandMacros, MacroError } from './macros.js';
import { normalizeTags } from './organize.js';
import { getPreset } from '../fingerprint/presets.js';

/** Delimited text (CSV/TSV/TXT) via parseBulkImport, or pre-split rows (e.g. from the .xlsx reader in xlsx.ts) via parseBulkRecords. */
export const MAX_START_TABS = 10;
export const MAX_NAME_LENGTH = 100;

export type BulkField = 'name' | 'group' | 'tags' | 'notes' | 'proxy' | 'startUrls' | 'login' | 'email' | 'os' | 'preset' | 'status' | 'color';
/** Column order used when there is no header row and no columnMap. */
export const DEFAULT_COLUMNS: BulkField[] = ['name', 'group', 'tags', 'notes', 'proxy', 'startUrls', 'login', 'email', 'os'];

const ALIASES: Record<BulkField, string[]> = {
  name: ['name', 'profile', 'profilename', 'title'],
  group: ['group', 'folder'],
  tags: ['tags', 'tag', 'labels'],
  notes: ['notes', 'note', 'comment', 'comments', 'description'],
  proxy: ['proxy'],
  startUrls: ['urls', 'url', 'starturls', 'starturl', 'starttabs', 'tabs', 'startpages'],
  login: ['login', 'authlogin', 'username', 'user'],
  email: ['email', 'mail', 'emailaddress'],
  os: ['os', 'platform'],
  preset: ['preset', 'hardware', 'hardwarepreset'],
  status: ['status'],
  color: ['color', 'colour'],
};

export interface BulkImportOptions {
  /** Auto-detected (tab, comma, semicolon, pipe) when omitted. */
  delimiter?: string;
  /** Field -> header name or 0-based column index. */
  columnMap?: Partial<Record<BulkField, string | number>>;
  /** Force header presence; default: detected from known header names / string columnMap. */
  hasHeader?: boolean;
  /** Used when a row has no name. Macros allowed. */
  defaultName?: string;
  /** First {{COUNT.ID}} value (default 1). Counter advances for every data row, valid or not. */
  startCount?: number;
  now?: Date;
  /** Names already in the store (case-insensitive duplicate detection). */
  existingNames?: Iterable<string>;
  /** Fingerprint seed per data row index; default random. */
  seed?: (index: number) => number;
}

export interface BulkRow { line: number; data: ProfileData; startTabs: string[] }
export interface BulkRowError { line: number; message: string }
export interface BulkImportResult {
  rows: BulkRow[];
  errors: BulkRowError[];
  /** Subset of errors that were duplicate names (also present in `errors`). */
  duplicates: { line: number; name: string }[];
  delimiter: string;
}

export class BulkImportError extends Error {
  constructor(message: string) { super(message); this.name = 'BulkImportError'; }
}

// ---- delimiter + CSV ----

const CANDIDATES = ['\t', ',', ';', '|'];

export function detectDelimiter(text: string): string {
  const first = text.replace(/^﻿/, '').split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
  let best = ',', bestN = 0;
  for (const d of CANDIDATES) {
    let n = 0, q = false;
    for (const ch of first) { if (ch === '"') q = !q; else if (!q && ch === d) n++; }
    if (n > bestN) { best = d; bestN = n; }
  }
  return best;
}

/** RFC4180-style parser. Returns each record with its 1-based starting line. Blank lines skipped. */
export function parseDelimited(text: string, delimiter: string): { line: number; cells: string[] }[] {
  const out: { line: number; cells: string[] }[] = [];
  const s = text.replace(/^﻿/, '');
  let cells: string[] = [], cur = '', inQ = false, line = 1, recLine = 1, touched = false, wasQuoted = false;
  const endCell = () => { cells.push(cur); cur = ''; wasQuoted = false; };
  const endRec = () => {
    endCell();
    if (!(cells.length === 1 && cells[0].trim() === '' && !touched)) out.push({ line: recLine, cells });
    cells = []; touched = false;
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
      else { if (ch === '\n') line++; cur += ch; }
      continue;
    }
    if (ch === '"' && cur === '' && !wasQuoted) { inQ = true; wasQuoted = true; touched = true; }
    else if (ch === delimiter) { endCell(); touched = true; }
    else if (ch === '\r') { /* swallow; \n ends the record */ if (s[i + 1] !== '\n') { line++; endRec(); recLine = line; } }
    else if (ch === '\n') { line++; endRec(); recLine = line; }
    else { cur += ch; if (ch.trim() !== '') touched = true; }
  }
  if (inQ) throw new BulkImportError(`Unterminated quoted field starting near line ${recLine}`);
  if (cur !== '' || cells.length > 0 || touched) endRec();
  return out;
}

// ---- proxy ----

const PROXY_TYPES = new Set(['http', 'https', 'socks4', 'socks5']);

function splitHostPort(hp: string): { host: string; port: number } {
  let host: string, portStr: string;
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(hp);
  if (m) { host = m[1]; portStr = m[2]; }
  else {
    const i = hp.lastIndexOf(':');
    if (i <= 0) throw new Error(`Proxy needs host:port, got ${JSON.stringify(hp)}`);
    host = hp.slice(0, i); portStr = hp.slice(i + 1);
  }
  if (!host || /[\s/@]/.test(host)) throw new Error(`Invalid proxy host ${JSON.stringify(host)}`);
  if (!/^\d+$/.test(portStr)) throw new Error(`Invalid proxy port ${JSON.stringify(portStr)}`);
  const port = Number(portStr);
  if (port < 1 || port > 65535) throw new Error(`Proxy port out of range: ${port}`);
  return { host, port };
}

/** Accepts scheme://user:pass@host:port, user:pass@host:port, host:port, host:port:user:pass. Default type http. */
export function parseProxy(input: string): ProxyConfig {
  let s = input.trim();
  if (!s) throw new Error('Empty proxy');
  let type: ProxyConfig['type'] = 'http';
  const sm = /^([a-z0-9]+):\/\/(.*)$/i.exec(s);
  if (sm) {
    const t = sm[1].toLowerCase();
    if (!PROXY_TYPES.has(t)) throw new Error(`Unsupported proxy scheme ${t}`);
    type = t as ProxyConfig['type']; s = sm[2];
  }
  const dec = (v: string) => { try { return decodeURIComponent(v); } catch { return v; } };
  if (s.includes('@')) {
    const at = s.lastIndexOf('@');
    const auth = s.slice(0, at), colon = auth.indexOf(':');
    const username = dec(colon < 0 ? auth : auth.slice(0, colon));
    const password = colon < 0 ? undefined : dec(auth.slice(colon + 1));
    return { type, ...splitHostPort(s.slice(at + 1)), ...(username ? { username } : {}), ...(password ? { password } : {}) };
  }
  if (s.startsWith('[')) return { type, ...splitHostPort(s) };
  const parts = s.split(':');
  if (parts.length === 2) return { type, ...splitHostPort(s) };
  if (parts.length === 4) {
    return { type, ...splitHostPort(parts[0] + ':' + parts[1]), ...(parts[2] ? { username: parts[2] } : {}), ...(parts[3] ? { password: parts[3] } : {}) };
  }
  throw new Error(`Unrecognised proxy format ${JSON.stringify(input)}`);
}

// ---- main ----

// eslint-disable-next-line no-control-regex
const CTRL_ALL = /[\u0000-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex
const CTRL_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/; // tab/LF/CR allowed in notes

const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, '');

function normalizeUrl(u: string): string {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(u) ? u : 'https://' + u;
  let url: URL;
  try { url = new URL(withScheme); } catch { throw new Error(`Invalid start URL ${JSON.stringify(u)}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Start URL must be http(s): ${JSON.stringify(u)}`);
  if (!url.hostname) throw new Error(`Invalid start URL ${JSON.stringify(u)}`);
  return url.toString();
}

export function parseBulkImport(text: string, opts: BulkImportOptions = {}): BulkImportResult {
  const delimiter = opts.delimiter ?? detectDelimiter(text);
  return parseBulkRecords(parseDelimited(text, delimiter), delimiter, opts);
}

/** Shared pipeline: header detection, columnMap, macros, validation. `records` may come from CSV text or an .xlsx sheet (line = sheet row). */
export function parseBulkRecords(records: { line: number; cells: string[] }[], delimiter: string, opts: BulkImportOptions = {}): BulkImportResult {
  const result: BulkImportResult = { rows: [], errors: [], duplicates: [], delimiter };
  if (records.length === 0) return result;

  // column resolution
  const stringMap = Object.values(opts.columnMap ?? {}).some((v) => typeof v === 'string');
  const firstNorm = records[0].cells.map(norm);
  const knownHeader = firstNorm.some((c) => Object.values(ALIASES).some((a) => a.includes(c)) && c !== '');
  const hasHeader = opts.hasHeader ?? (stringMap || (knownHeader && !records[0].cells.some((c) => /^https?:\/\//i.test(c) || /^\d+$/.test(c.trim()))));
  if (stringMap && !hasHeader) throw new BulkImportError('columnMap uses header names but hasHeader is false');
  const header = hasHeader ? records[0].cells.map(norm) : null;
  const cols: Partial<Record<BulkField, number>> = {};
  const fields = Object.keys(ALIASES) as BulkField[];
  for (const f of fields) {
    const m = opts.columnMap?.[f];
    if (typeof m === 'number') {
      if (!Number.isInteger(m) || m < 0) throw new BulkImportError(`Invalid column index for ${f}: ${m}`);
      cols[f] = m;
    } else if (typeof m === 'string') {
      const idx = header!.indexOf(norm(m));
      if (idx < 0) throw new BulkImportError(`Column ${JSON.stringify(m)} (for ${f}) not found in header`);
      cols[f] = idx;
    } else if (header) {
      const idx = header.findIndex((h) => ALIASES[f].includes(h));
      if (idx >= 0) cols[f] = idx;
    } else if (!opts.columnMap) {
      const idx = DEFAULT_COLUMNS.indexOf(f);
      if (idx >= 0) cols[f] = idx;
    }
  }
  if (cols.name === undefined && cols.proxy === undefined && cols.startUrls === undefined && !opts.defaultName && opts.columnMap === undefined && !header) {
    throw new BulkImportError('No columns could be mapped');
  }

  const data = hasHeader ? records.slice(1) : records;
  const seen = new Set<string>();
  for (const n of opts.existingNames ?? []) seen.add(n.trim().toLowerCase());
  const start = opts.startCount ?? 1;
  const now = opts.now ?? new Date();

  data.forEach((rec, index) => {
    // A leading apostrophe before = + - @ is the spreadsheet formula-injection guard written by the exporter (profileExport.safeCell): undo it.
    const get = (f: BulkField) => { const i = cols[f]; return i === undefined ? '' : (rec.cells[i] ?? '').trim().replace(/^'(?=[=+\-@])/, ''); };
    const fail = (message: string) => { result.errors.push({ line: rec.line, message }); };
    try {
      const login = get('login') || undefined, email = get('email') || undefined;
      const ctx = { counter: start + index, now, login, email };
      const name = expandMacros(get('name') || opts.defaultName || 'Profile {{COUNT.ID}}', ctx).trim();
      if (!name) return fail('Empty profile name');
      if (name.length > MAX_NAME_LENGTH) return fail(`Name longer than ${MAX_NAME_LENGTH} characters`);
      // eslint-disable-next-line no-control-regex
      if (CTRL_ALL.test(name)) return fail('Name contains control characters');

      const osRaw = get('os').toLowerCase();
      type OS = 'windows' | 'macos' | 'linux';
      let os: OS = 'windows';
      if (osRaw) {
        const map: Record<string, OS> = { windows: 'windows', win: 'windows', win10: 'windows', win11: 'windows', macos: 'macos', mac: 'macos', osx: 'macos', linux: 'linux' };
        if (!map[osRaw]) return fail(`Unknown OS ${JSON.stringify(osRaw)}`);
        os = map[osRaw];
      }

      const urlsRaw = get('startUrls');
      const urls = urlsRaw ? urlsRaw.split(/[\s|]+/).filter(Boolean) : [];
      if (urls.length > MAX_START_TABS) return fail(`Too many start tabs (${urls.length} > ${MAX_START_TABS})`);
      if (urls.some((u) => CTRL_ALL.test(u))) return fail('Start URL contains control characters');
      const startTabs = urls.map(normalizeUrl);

      const proxyRaw = get('proxy');
      if (CTRL_ALL.test(proxyRaw)) return fail('Proxy contains control characters');
      const proxy = proxyRaw ? parseProxy(proxyRaw) : undefined;
      if (proxy && [proxy.host, proxy.username, proxy.password].some((x) => typeof x === 'string' && CTRL_ALL.test(x))) return fail('Proxy contains control characters');

      const key = name.toLowerCase();
      if (seen.has(key)) {
        result.duplicates.push({ line: rec.line, name });
        return fail(`Duplicate profile name ${JSON.stringify(name)}`);
      }
      seen.add(key);

      const tags = normalizeTags(get('tags').split(/[;,|]/));
      const group = get('group') ? expandMacros(get('group'), ctx) : undefined;
      const notes = get('notes') ? expandMacros(get('notes'), ctx) : undefined;
      if (group && CTRL_ALL.test(group)) return fail('Group contains control characters');
      if (notes && CTRL_TEXT.test(notes)) return fail('Notes contain control characters');
      if (tags.some((t) => CTRL_ALL.test(t))) return fail('Tags contain control characters');
      const seed = opts.seed ? opts.seed(index) : randomInt(1, 2 ** 31 - 1);
      // preset / status / color (round-trip columns of the profile export). A preset fixes the OS; an unknown preset is a row error.
      const presetRaw = get('preset');
      let preset: string | undefined;
      if (presetRaw) {
        const pr = getPreset(presetRaw);
        if (!pr) return fail(`Unknown hardware preset ${JSON.stringify(presetRaw.slice(0, 64))}`);
        if (osRaw && pr.os !== os) return fail(`Preset ${pr.id} is for ${pr.os}, not ${os}`);
        preset = pr.id; os = pr.os;
      }
      const status = get('status');
      if (status && (status.length > 40 || CTRL_ALL.test(status))) return fail('Invalid status');
      const colorRaw = get('color');
      if (colorRaw && !/^#[0-9a-fA-F]{6}$/.test(colorRaw)) return fail('Color must be #rrggbb');
      result.rows.push({
        line: rec.line, startTabs,
        data: {
          name, ...(group ? { group } : {}), tags, ...(notes ? { notes } : {}), fingerprint: { seed, os, ...(preset ? { preset } : {}) }, ...(proxy ? { proxy } : {}),
          ...(status ? { status } : {}), ...(colorRaw ? { color: colorRaw.toLowerCase() } : {}),
        },
      });
    } catch (e) {
      fail(e instanceof MacroError || e instanceof Error ? e.message : String(e));
    }
  });
  return result;
}
