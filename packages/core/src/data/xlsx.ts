import { DEFAULT_ZIP_LIMITS, ZipError, readZipEntries, readZipEntryData, safeEntryPath, type ZipEntry, type ZipLimits } from '../features/zip.js';

/**
 * Minimal, hostile-input-safe .xlsx reader (no dependencies): zip -> workbook.xml -> sheet cells -> string rows.
 * Cell values are returned as text exactly as stored: numbers and date serials stay raw, booleans become TRUE/FALSE,
 * shared/inline strings are resolved. Formulas are never evaluated (cached <v> only). Merged cells are ignored.
 */
export const XLSX_LIMITS = {
  maxInputBytes: 8 * 1024 * 1024,
  maxRows: 10_000,
  maxCols: 100,
  maxXmlDepth: 64,
  maxSharedStrings: 200_000,
  maxCellChars: 32_768,
  zip: { maxEntries: 500, maxTotalBytes: 64 * 1024 * 1024, maxFileBytes: 32 * 1024 * 1024 } satisfies ZipLimits,
  /** Declared expansion ratio above which a (non-tiny) entry is treated as a zip bomb. */
  maxRatio: 100,
} as const;

export class XlsxError extends Error { constructor(m: string) { super(m); this.name = 'XlsxError'; } }

export interface XlsxRow { /** 1-based sheet row number */ line: number; cells: string[] }
export interface XlsxResult { sheet: string; rows: XlsxRow[] }

// ---------- tiny safe XML tokenizer ----------

interface XmlHandlers {
  open(name: string, attrs: Record<string, string>): void;
  close(name: string): void;
  text(t: string): void;
}

const ENT: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f﷐-﷯￾￿]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/**
 * Reject control characters (C0 except tab/LF/CR, DEL, C1), lone surrogates and noncharacters in decoded text.
 * Applied to every decoded text path: literal text, CDATA, attributes, numeric references and Excel `_xHHHH_` escapes.
 */
export function assertCleanText(s: string): string {
  if (BAD_CHARS.test(s)) throw new XlsxError('Invalid character in text (control character, lone surrogate or noncharacter)');
  if (/[\ud800-\udfff]/.test(s)) for (const ch of s) { const cp = ch.codePointAt(0)!; if (cp > 0xffff && (cp & 0xfffe) === 0xfffe) throw new XlsxError('Invalid character in text (noncharacter)'); }
  return s;
}

function decodeEntities(s: string): string {
  return assertCleanText(decodeEntitiesRaw(s));
}

function decodeEntitiesRaw(s: string): string {
  if (!s.includes('&')) return s;
  if (/&(?![^;&\s]{1,12};)/.test(s)) throw new XlsxError('Malformed XML entity');
  return s.replace(/&([^;&\s]{1,12});/g, (_m, e: string) => {
    if (ENT[e] !== undefined) return ENT[e]!;
    const m = /^#(?:x([0-9a-fA-F]{1,6})|([0-9]{1,7}))$/.exec(e);
    if (m) {
      const cp = m[1] ? parseInt(m[1], 16) : parseInt(m[2]!, 10);
      if (cp > 0x10ffff || (cp < 0x20 && cp !== 9 && cp !== 10 && cp !== 13) || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0xd800 && cp <= 0xdfff)) throw new XlsxError('Invalid character reference');
      return String.fromCodePoint(cp);
    }
    throw new XlsxError('Unknown XML entity (custom entities are not supported)');
  });
}

/** Local name (namespace prefix stripped). */
const local = (n: string) => { const i = n.indexOf(':'); return i < 0 ? n : n.slice(i + 1); };

/** Single-pass, non-validating parser. Rejects DOCTYPE/ENTITY/unknown `<!`, never expands custom entities, bounds depth. */
export function parseXml(xml: string, h: XmlHandlers, maxDepth: number = XLSX_LIMITS.maxXmlDepth): void {
  let i = 0, depth = 0, sawRoot = false;
  const n = xml.length;
  if (xml.charCodeAt(0) === 0xfeff) i = 1;
  const stack: string[] = [];
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) { if (xml.slice(i).trim() !== '') throw new XlsxError('Malformed XML (trailing text)'); break; }
    if (lt > i) {
      const t = xml.slice(i, lt);
      if (depth === 0) { if (t.trim() !== '') throw new XlsxError('Malformed XML (text outside root)'); }
      else h.text(decodeEntities(t));
    }
    if (xml.startsWith('<!--', lt)) {
      const e = xml.indexOf('-->', lt + 4); if (e < 0) throw new XlsxError('Malformed XML (unterminated comment)');
      i = e + 3; continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const e = xml.indexOf(']]>', lt + 9); if (e < 0) throw new XlsxError('Malformed XML (unterminated CDATA)');
      if (depth === 0) throw new XlsxError('Malformed XML (CDATA outside root)');
      h.text(assertCleanText(xml.slice(lt + 9, e))); i = e + 3; continue;
    }
    if (xml.startsWith('<!', lt)) throw new XlsxError('DOCTYPE / entity declarations are not allowed');
    if (xml.startsWith('<?', lt)) {
      const e = xml.indexOf('?>', lt + 2); if (e < 0) throw new XlsxError('Malformed XML (unterminated processing instruction)');
      i = e + 2; continue;
    }
    // element tag; find end honoring quotes
    let j = lt + 1, q = '';
    for (; j < n; j++) {
      const c = xml[j]!;
      if (q) { if (c === q) q = ''; } else if (c === '"' || c === "'") q = c; else if (c === '>') break;
    }
    if (j >= n) throw new XlsxError('Malformed XML (unterminated tag)');
    let body = xml.slice(lt + 1, j);
    i = j + 1;
    if (body.startsWith('/')) {
      const name = local(body.slice(1).trim());
      if (depth === 0 || stack.pop() !== name) throw new XlsxError('Malformed XML (mismatched closing tag)');
      depth--; h.close(name); continue;
    }
    const selfClose = body.endsWith('/');
    if (selfClose) body = body.slice(0, -1);
    const m = /^([^\s/>=]+)([\s\S]*)$/.exec(body);
    if (!m) throw new XlsxError('Malformed XML (bad tag)');
    const name = local(m[1]!);
    const attrs: Record<string, string> = {};
    const re = /\s*([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/y;
    let rest = m[2]!, pos = 0, count = 0;
    while (pos < rest.length) {
      if (/^\s*$/.test(rest.slice(pos))) break;
      re.lastIndex = pos;
      const a = re.exec(rest);
      if (!a) throw new XlsxError('Malformed XML (bad attribute)');
      if (++count > 64) throw new XlsxError('Too many attributes');
      const an = a[1]!;
      if (!an.startsWith('xmlns')) attrs[an] = decodeEntities(a[3] ?? a[4] ?? '');
      pos = re.lastIndex;
    }
    if (depth === 0) { if (sawRoot) throw new XlsxError('Malformed XML (multiple roots)'); sawRoot = true; }
    if (!selfClose && ++depth > maxDepth) throw new XlsxError('XML nesting too deep');
    h.open(name, attrs);
    if (selfClose) h.close(name); else stack.push(name);
  }
  if (depth !== 0) throw new XlsxError('Malformed XML (unclosed elements)');
  if (!sawRoot) throw new XlsxError('Malformed XML (empty)');
}

/** Attribute by local name (so `r:id` is found as `id`). */
const attr = (a: Record<string, string>, k: string): string | undefined => {
  if (a[k] !== undefined) return a[k];
  for (const key of Object.keys(a)) if (local(key) === k) return a[key];
  return undefined;
};

/** Excel escapes control chars as _xHHHH_. */
const unescapeX = (s: string) => assertCleanText(s.includes('_x') ? s.replace(/_x([0-9A-Fa-f]{4})_/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))) : s);

// ---------- parts ----------

function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  let inSi = false, inT = false, skip = 0, cur = '';
  parseXml(xml, {
    open(name) {
      if (name === 'si') { inSi = true; cur = ''; }
      else if (inSi && (name === 'rPh' || name === 'phoneticPr')) skip++;
      else if (inSi && name === 't' && !skip) inT = true;
    },
    close(name) {
      if (name === 't') inT = false;
      else if (name === 'rPh' || name === 'phoneticPr') { if (skip) skip--; }
      else if (name === 'si') {
        if (out.length >= XLSX_LIMITS.maxSharedStrings) throw new XlsxError('Too many shared strings');
        out.push(unescapeX(cur).slice(0, XLSX_LIMITS.maxCellChars)); inSi = false;
      }
    },
    text(t) { if (inT) { cur += t; if (cur.length > XLSX_LIMITS.maxCellChars * 4) throw new XlsxError('Shared string too long'); } },
  });
  return out;
}

/** "AB12" -> { col: 27 (0-based), row: 12 } */
function parseRef(ref: string): { col: number; row: number } | undefined {
  const m = /^([A-Za-z]{1,3})(\d{1,7})$/.exec(ref);
  if (!m) return undefined;
  let c = 0;
  for (const ch of m[1]!.toUpperCase()) c = c * 26 + (ch.charCodeAt(0) - 64);
  return { col: c - 1, row: Number(m[2]) };
}

function parseSheet(xml: string, shared: string[]): XlsxRow[] {
  const rows = new Map<number, string[]>();
  let rowNum = 0, nextCol = 0, colIdx = -1, ctype = '', inRow = false, inC = false, inV = false, inIs = false, inT = false, skip = 0;
  let v = '', isText = '';
  const L = XLSX_LIMITS;
  const put = (val: string) => {
    if (val === '') return;
    if (colIdx >= L.maxCols) throw new XlsxError(`Sheet has more than ${L.maxCols} columns`);
    let r = rows.get(rowNum);
    if (!r) {
      if (rows.size >= L.maxRows) throw new XlsxError(`Sheet has more than ${L.maxRows} rows`);
      r = []; rows.set(rowNum, r);
    }
    while (r.length < colIdx) r.push('');
    r[colIdx] = val.length > L.maxCellChars ? val.slice(0, L.maxCellChars) : val;
  };
  parseXml(xml, {
    open(name, a) {
      if (name === 'row') {
        inRow = true; nextCol = 0;
        const r = a.r !== undefined ? Number(a.r) : rowNum + 1;
        if (!Number.isInteger(r) || r < 1 || r > 1_048_576) throw new XlsxError('Invalid row number');
        rowNum = r;
      } else if (name === 'c' && inRow) {
        inC = true; v = ''; isText = ''; ctype = a.t ?? 'n';
        const ref = a.r ? parseRef(a.r) : undefined;
        if (a.r && !ref) throw new XlsxError('Invalid cell reference');
        if (ref) { colIdx = ref.col; if (ref.row !== rowNum) throw new XlsxError('Cell reference does not match its row'); }
        else colIdx = nextCol;
        nextCol = colIdx + 1;
      } else if (inC && name === 'v') inV = true;
      else if (inC && name === 'is') inIs = true;
      else if (inIs && (name === 'rPh' || name === 'phoneticPr')) skip++;
      else if (inIs && name === 't' && !skip) inT = true;
    },
    close(name) {
      if (name === 'v') inV = false;
      else if (name === 't') inT = false;
      else if (name === 'rPh' || name === 'phoneticPr') { if (skip) skip--; }
      else if (name === 'is') inIs = false;
      else if (name === 'c' && inC) {
        inC = false;
        let val: string;
        switch (ctype) {
          case 's': {
            if (v.trim() === '') { val = ''; break; }
            const idx = Number(v);
            if (!Number.isInteger(idx) || idx < 0 || idx >= shared.length) throw new XlsxError('Shared string index out of range');
            val = shared[idx]!; break;
          }
          case 'inlineStr': val = unescapeX(isText); break;
          case 'b': val = v.trim() === '1' || v.trim().toLowerCase() === 'true' ? 'TRUE' : v.trim() === '' ? '' : 'FALSE'; break;
          case 'str': val = unescapeX(v); break;
          default: val = v.trim(); // n, d, e: raw (dates stay serial numbers / ISO text)
        }
        put(val);
      } else if (name === 'row') inRow = false;
    },
    text(t) {
      if (inV) { v += t; if (v.length > L.maxCellChars * 4) throw new XlsxError('Cell value too long'); }
      else if (inT) { isText += t; if (isText.length > L.maxCellChars * 4) throw new XlsxError('Cell value too long'); }
    },
  });
  return [...rows.entries()].sort((x, y) => x[0] - y[0]).map(([line, cells]) => ({ line, cells }));
}

// ---------- entry point ----------

export interface XlsxOptions { /** Sheet name; default: first sheet. */ sheet?: string }

export function readXlsx(input: Buffer, opts: XlsxOptions = {}): XlsxResult {
  const L = XLSX_LIMITS;
  if (input.length > L.maxInputBytes) throw new XlsxError('Workbook is too large');
  try {
    const entries = readZipEntries(input, L.zip);
    const byName = new Map<string, ZipEntry>();
    for (const e of entries) {
      const safe = safeEntryPath(e.name); // rejects traversal/absolute names for the whole archive
      const key = safe.toLowerCase();
      if (byName.has(key)) throw new XlsxError('Duplicate zip entry names');
      if (e.size > 1024 * 1024 && e.size / Math.max(1, e.compSize) > L.maxRatio) throw new XlsxError('Suspicious compression ratio (zip bomb)');
      byName.set(key, e);
    }
    const read = (name: string): string | undefined => {
      const e = byName.get(name.toLowerCase());
      return e && !e.isDir ? readZipEntryData(input, e).toString('utf8') : undefined;
    };
    const wbXml = read('xl/workbook.xml');
    if (wbXml === undefined) throw new XlsxError('Not an .xlsx workbook (xl/workbook.xml missing)');

    const sheets: Array<{ name: string; rid?: string }> = [];
    parseXml(wbXml, { open(n, a) { if (n === 'sheet') sheets.push({ name: a.name ?? '', rid: attr(a, 'id') }); }, close() {}, text() {} });
    if (!sheets.length) throw new XlsxError('Workbook has no sheets');
    let sheet = sheets[0]!;
    if (opts.sheet !== undefined) {
      const f = sheets.find((s) => s.name === opts.sheet) ?? sheets.find((s) => s.name.toLowerCase() === opts.sheet!.toLowerCase());
      if (!f) throw new XlsxError(`Sheet ${JSON.stringify(opts.sheet.slice(0, 60))} not found`);
      sheet = f;
    }

    let target: string | undefined;
    const relsXml = read('xl/_rels/workbook.xml.rels');
    if (relsXml !== undefined && sheet.rid) {
      parseXml(relsXml, { open(n, a) { if (n === 'Relationship' && a.Id === sheet.rid) target = a.Target; }, close() {}, text() {} });
    }
    let sheetPath: string;
    if (target) sheetPath = target.startsWith('/') ? target.slice(1) : 'xl/' + target;
    else if (opts.sheet === undefined) sheetPath = 'xl/worksheets/sheet1.xml';
    else throw new XlsxError('Cannot locate the requested sheet part');
    sheetPath = safeEntryPath(sheetPath);

    const ssXml = read('xl/sharedStrings.xml');
    const shared = ssXml === undefined ? [] : parseSharedStrings(ssXml);
    const sheetXml = read(sheetPath);
    if (sheetXml === undefined) throw new XlsxError('Sheet data not found in workbook');
    return { sheet: sheet.name, rows: parseSheet(sheetXml, shared) };
  } catch (e) {
    if (e instanceof XlsxError) throw e;
    if (e instanceof ZipError) throw new XlsxError(e.message);
    throw new XlsxError('Corrupt or unsupported .xlsx file');
  }
}
