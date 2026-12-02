import { detectDelimiter, parseDelimited, BulkImportError } from '../bulkImport.js';
import { readXlsx, XlsxError } from '../xlsx.js';
import { IMPORT_LIMITS, ImportError } from './types.js';

/**
 * File -> neutral shape. Never evaluates anything; rejects binary data and control characters up front.
 * table   CSV/TSV/TXT with a header row, or the first sheet of an .xlsx (rows keep their file line / sheet row number)
 * json    any JSON document (the vendor parsers know the shapes)
 * blocks  AdsPower TXT template: key=value lines, profiles separated by a line of asterisks
 * cookies a bare cookie file (Netscape cookies.txt or a "name=value; name2=value2" header string)
 */
export type Input =
  | { kind: 'table'; headers: string[]; rows: { line: number; cells: string[] }[]; source: 'csv' | 'xlsx' }
  | { kind: 'json'; value: unknown }
  | { kind: 'blocks'; blocks: { line: number; fields: Record<string, string> }[] }
  | { kind: 'cookies'; text: string; style: 'netscape' | 'header' };

// eslint-disable-next-line no-control-regex
const BAD_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const ZIP_MAGIC = (b: Buffer) => b.length > 3 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5 || b[2] === 7);

export const BLOCK_KEYS = ['name', 'remark', 'tab', 'platform', 'username', 'password', 'fakey', 'cookie', 'proxytype', 'ipchecker', 'proxy', 'proxyurl', 'ip', 'countrycode', 'regioncode', 'citycode', 'proxyid', 'ua', 'resolution'];

function decodeText(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) { const sw = Buffer.from(buf.subarray(2)); sw.swap16(); return sw.toString('utf16le'); }
  return buf.toString('utf8').replace(/^﻿/, '');
}

function parseBlocks(text: string): Input {
  const blocks: { line: number; fields: Record<string, string> }[] = [];
  let cur: { line: number; fields: Record<string, string> } | undefined;
  let lastKey = '';
  const flush = () => { if (cur && Object.keys(cur.fields).length) blocks.push(cur); cur = undefined; lastKey = ''; };
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (/^\*{3,}$/.test(line)) { flush(); return; }
    if (!line) return;
    const m = /^([A-Za-z_][A-Za-z0-9_ ]{0,30}?)\s*=\s*(.*)$/.exec(line);
    if (m && BLOCK_KEYS.includes(m[1]!.toLowerCase().replace(/[^a-z]/g, ''))) {
      if (!cur) cur = { line: i + 1, fields: {} };
      lastKey = m[1]!.toLowerCase().replace(/[^a-z]/g, '');
      cur.fields[lastKey] = m[2]!;
    } else if (cur && lastKey) cur.fields[lastKey] += '\n' + line; // continuation of a long value
    // anything else (instruction paragraph) is ignored
  });
  flush();
  return { kind: 'blocks', blocks };
}

export function loadInput(src: { text?: string; buffer?: Buffer; filename?: string }): Input {
  const filename = src.filename ?? '';
  let buf = src.buffer;
  if (buf) {
    if (buf.length === 0) throw new ImportError('The file is empty', 'empty');
    if (ZIP_MAGIC(buf)) {
      if (buf.length > IMPORT_LIMITS.maxXlsxBytes) throw new ImportError('The workbook is larger than 8 MB: split it into several files', 'too_large');
      try {
        const wb = readXlsx(buf);
        const rows = wb.rows.filter((r) => r.cells.some((c) => c.trim() !== ''));
        if (!rows.length) throw new ImportError('The workbook has no rows', 'empty');
        if (rows.length - 1 > IMPORT_LIMITS.maxRows) throw new ImportError(`Too many rows (max ${IMPORT_LIMITS.maxRows})`, 'too_many_rows');
        return { kind: 'table', source: 'xlsx', headers: rows[0]!.cells.map((c) => c.trim()), rows: rows.slice(1) };
      } catch (e) {
        if (e instanceof ImportError) throw e;
        if (e instanceof XlsxError) {
          if (/\.zip$/i.test(filename) || /workbook|\[Content_Types\]|not an? (xlsx|zip)|worksheet/i.test(e.message)) {
            throw new ImportError('This is a ZIP archive, not an Excel workbook. Multilogin X profile exports are encrypted .zip files that only Multilogin itself can import, so they cannot be read here. Export the cookies as JSON, or paste the profile JSON from the Multilogin API instead.', 'not_importable');
          }
          throw new ImportError('Could not read the workbook: ' + e.message.slice(0, 160), 'unreadable');
        }
        throw e;
      }
    }
    if (buf.length > IMPORT_LIMITS.maxTextBytes) throw new ImportError('The file is larger than 6 MB: split it into several files', 'too_large');
    if (buf.subarray(0, 4096).includes(0) && !(buf[0] === 0xff && buf[1] === 0xfe) && !(buf[0] === 0xfe && buf[1] === 0xff)) throw new ImportError('The file looks binary, not text or Excel', 'unreadable');
  }
  const text = src.text ?? (buf ? decodeText(buf) : undefined);
  if (text === undefined) throw new ImportError('No content', 'empty');
  if (text.length > IMPORT_LIMITS.maxTextBytes) throw new ImportError('The text is larger than 6 MB: split it into several files', 'too_large');
  if (!text.trim()) throw new ImportError('The file is empty', 'empty');
  if (BAD_TEXT.test(text)) throw new ImportError('The file contains control characters', 'unreadable');
  buf = undefined;

  const trimmed = text.replace(/^﻿/, '').trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return { kind: 'json', value: JSON.parse(trimmed) }; }
    catch { throw new ImportError('The file looks like JSON but is not valid JSON', 'unreadable'); }
  }
  const lines = trimmed.split(/\r?\n/);
  const first = lines.find((l) => l.trim() !== '') ?? '';
  // Netscape cookies.txt
  if (/^#\s*(Netscape )?HTTP Cookie File/i.test(first) || /^#HttpOnly_/.test(first) || (first.split('\t').length >= 7 && /^(TRUE|FALSE)$/i.test(first.split('\t')[1] ?? '') && /^-?\d+$/.test(first.split('\t')[4] ?? ''))) {
    return { kind: 'cookies', text: trimmed, style: 'netscape' };
  }
  // AdsPower TXT template
  const km = /^([A-Za-z_][A-Za-z0-9_ ]{0,30}?)\s*=/.exec(first.trim());
  if (km && BLOCK_KEYS.includes(km[1]!.toLowerCase().replace(/[^a-z]/g, '')) && !first.includes('\t')) return parseBlocks(trimmed);
  if (lines.some((l) => /^\*{3,}$/.test(l.trim())) && lines.some((l) => /^\s*(name|proxytype|proxy)\s*=/i.test(l))) return parseBlocks(trimmed);
  // "name=value; name2=value2" cookie header string
  if (!trimmed.includes('\t') && /^[^\s=;,"]+=[^;\r\n]*(;\s*[^\s=;,"]+=[^;\r\n]*)*;?\s*$/.test(trimmed) && (trimmed.includes(';') || !trimmed.includes(','))) {
    return { kind: 'cookies', text: trimmed, style: 'header' };
  }
  try {
    const delimiter = detectDelimiter(trimmed);
    const recs = parseDelimited(trimmed, delimiter);
    if (!recs.length) throw new ImportError('The file is empty', 'empty');
    if (recs.length - 1 > IMPORT_LIMITS.maxRows) throw new ImportError(`Too many rows (max ${IMPORT_LIMITS.maxRows})`, 'too_many_rows');
    if (recs.some((r) => r.cells.some((c) => c.length > IMPORT_LIMITS.maxCellChars))) throw new ImportError('A cell is longer than 32768 characters', 'unreadable');
    return { kind: 'table', source: 'csv', headers: recs[0]!.cells.map((c) => c.trim()), rows: recs.slice(1) };
  } catch (e) {
    if (e instanceof BulkImportError) throw new ImportError(e.message, 'unreadable');
    throw e;
  }
}
