import { describe, it, expect } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { crc32 } from '../src/features/zip.js';
import { readXlsx, parseXml, XlsxError } from '../src/data/xlsx.js';
import { parseBulkRecords } from '../src/data/bulkImport.js';

/** Minimal zip writer (stored or deflate). `lieSize` overrides the declared uncompressed size. */
function zip(files: Record<string, string | Buffer>, opts: { stored?: boolean; lieSize?: number } = {}): Buffer {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let off = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = opts.stored ? data : deflateRawSync(data);
    const nb = Buffer.from(name, 'utf8');
    const size = opts.lieSize ?? data.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(opts.stored ? 0 : 8, 8);
    lh.writeUInt32LE(crc32(data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(size, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(opts.stored ? 0 : 8, 10);
    ch.writeUInt32LE(crc32(data), 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(size, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, comp); central.push(ch, nb);
    off += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

const WB = (sheets: string) => `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets}</sheets></workbook>`;
const RELS = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="x" Target="/xl/worksheets/data.xml"/></Relationships>`;
const sheetXml = (rows: string) => `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData><mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells></worksheet>`;
const inl = (ref: string, t: string) => `<c r="${ref}" t="inlineStr"><is><t>${t}</t></is></c>`;

function book(sheet1: string, extra: Record<string, string | Buffer> = {}, ss?: string) {
  return zip({
    '[Content_Types].xml': '<Types/>',
    'xl/workbook.xml': WB('<sheet name="Profiles" sheetId="1" r:id="rId1"/><sheet name="Other" sheetId="2" r:id="rId2"/>'),
    'xl/_rels/workbook.xml.rels': RELS,
    ...(ss ? { 'xl/sharedStrings.xml': ss } : {}),
    'xl/worksheets/sheet1.xml': sheet1,
    'xl/worksheets/data.xml': sheetXml(`<row r="1">${inl('A1', 'other-sheet')}</row>`),
    ...extra,
  });
}

const SS = `<?xml version="1.0"?><sst count="4" uniqueCount="4"><si><t>name</t></si><si><t>proxy</t></si><si><r><t>Rich </t></r><r><t>Text &amp; more</t></r></si><si><t xml:space="preserve"> spaced </t><rPh sb="0" eb="1"><t>PHONETIC</t></rPh></si></sst>`;
const noop = { open() {}, close() {}, text() {} };

describe('readXlsx', () => {
  it('reads shared strings, inline strings, numbers, booleans, sparse + empty cells, ignores merges', () => {
    const rows =
      `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c>${inl('D1', 'notes')}</row>` +
      '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"/><c r="C2"><v>45123</v></c><c r="D2" t="b"><v>1</v></c></row>' +
      '<row r="4"><c r="B4" t="s"><v>3</v></c><c r="C4"><f>1+1</f><v>2</v></c><c r="E4" t="str"><v>fx</v></c><c r="F4" t="e"><v>#N/A</v></c></row>' +
      '<row r="6"><c r="A6"><v/></c></row>';
    const r = readXlsx(book(sheetXml(rows), {}, SS));
    expect(r.sheet).toBe('Profiles');
    expect(r.rows).toEqual([
      { line: 1, cells: ['name', 'proxy', '', 'notes'] },
      { line: 2, cells: ['Rich Text & more', '', '45123', 'TRUE'] },
      { line: 4, cells: ['', ' spaced ', '2', '', 'fx', '#N/A'] },
    ]);
  });

  it('selects a named sheet (absolute rel target) and rejects unknown names', () => {
    const b = book(sheetXml(''));
    expect(readXlsx(b, { sheet: 'other' }).rows[0]!.cells).toEqual(['other-sheet']);
    expect(() => readXlsx(b, { sheet: 'nope' })).toThrow(XlsxError);
  });

  it('falls back to sheet1.xml without rels and handles stored entries', () => {
    const b = zip({ 'xl/workbook.xml': WB('<sheet name="S" sheetId="1"/>'), 'xl/worksheets/sheet1.xml': sheetXml(`<row r="1">${inl('A1', 'x')}</row>`) }, { stored: true });
    expect(readXlsx(b).rows).toEqual([{ line: 1, cells: ['x'] }]);
  });

  it('feeds the bulk-import pipeline with header row and columnMap', () => {
    const rows =
      `<row r="1">${inl('A1', 'Profile')}${inl('B1', 'Proxy')}${inl('C1', 'Tags')}</row>` +
      `<row r="2">${inl('A2', 'alpha')}${inl('B2', '1.2.3.4:8080')}${inl('C2', 'a;b')}</row>` +
      `<row r="3">${inl('A3', 'beta')}</row>`;
    const wb = readXlsx(book(sheetXml(rows)));
    const res = parseBulkRecords(wb.rows, ',', { seed: () => 1 });
    expect(res.errors).toEqual([]);
    expect(res.rows.map((x) => x.data.name)).toEqual(['alpha', 'beta']);
    expect(res.rows[0]!.data.proxy).toMatchObject({ host: '1.2.3.4', port: 8080 });
    expect(res.rows[0]!.line).toBe(2);
    const mapped = parseBulkRecords(wb.rows, ',', { columnMap: { name: 'Profile', notes: 'Tags' }, seed: () => 1 });
    expect(mapped.rows[0]!.data.notes).toBe('a;b');
  });

  it('enforces row and column limits', () => {
    const many = Array.from({ length: 10_001 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>1</v></c></row>`).join('');
    expect(() => readXlsx(book(sheetXml(many)))).toThrow(/10000 rows/);
    expect(() => readXlsx(book(sheetXml('<row r="1"><c r="CW1"><v>1</v></c></row>')))).toThrow(/100 columns/); // CW = column 101
    expect(readXlsx(book(sheetXml('<row r="1"><c r="CV1"><v>1</v></c></row>'))).rows[0]!.cells.length).toBe(100);
  });

  it('rejects bad shared-string indexes / mismatched refs', () => {
    expect(() => readXlsx(book(sheetXml('<row r="1"><c r="A1" t="s"><v>9</v></c></row>'), {}, SS))).toThrow(/out of range/);
    expect(() => readXlsx(book(sheetXml('<row r="1"><c r="A2"><v>1</v></c></row>')))).toThrow(XlsxError);
  });
});

describe('readXlsx hostile input', () => {
  it('rejects DOCTYPE / entity bombs and custom entities', () => {
    const bomb = '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;">]><sst><si><t>&b;</t></si></sst>';
    expect(() => readXlsx(book(sheetXml(''), {}, bomb))).toThrow(/DOCTYPE/);
    expect(() => readXlsx(book(sheetXml(''), {}, '<sst><si><t>&xxe;</t></si></sst>'))).toThrow(/entit/i);
    expect(() => parseXml('<a>&amp</a>', noop)).toThrow(XlsxError);
    expect(() => parseXml('<a>&#0;</a>', noop)).toThrow(XlsxError);
    let t = ''; parseXml('<a>&lt;&#65;&#x42;&amp;</a>', { open() {}, close() {}, text(x) { t += x; } });
    expect(t).toBe('<AB&');
  });

  it('rejects deeply nested XML', () => {
    expect(() => parseXml('<a>'.repeat(200) + '</a>'.repeat(200), noop)).toThrow(/deep/);
  });

  it('rejects path traversal / absolute entry names even if unused', () => {
    for (const evil of ['../evil.txt', 'xl/../../evil.txt', '/etc/passwd', 'C:\\x.txt', 'xl\\..\\..\\y']) {
      expect(() => readXlsx(book(sheetXml(''), { [evil]: 'x' }))).toThrow(XlsxError);
    }
  });

  it('rejects duplicate entry names (case-insensitive)', () => {
    const b = zip({ 'xl/workbook.xml': WB('<sheet name="S" sheetId="1"/>'), 'XL/Workbook.xml': WB('<sheet name="Evil" sheetId="1"/>') });
    expect(() => readXlsx(b)).toThrow(/Duplicate/);
  });

  it('rejects zip bombs (ratio, lying sizes, total size, input size)', () => {
    const big = Buffer.alloc(5 * 1024 * 1024, 0x41);
    expect(() => readXlsx(book(sheetXml(''), { 'xl/junk.bin': big }))).toThrow(/zip bomb/);
    const lying = zip({ 'xl/workbook.xml': WB('<sheet name="S" sheetId="1"/>'), 'xl/worksheets/sheet1.xml': sheetXml('') + ' '.repeat(5000) }, { lieSize: 10 });
    expect(() => readXlsx(lying)).toThrow(XlsxError);
    expect(() => readXlsx(zip({ 'a.bin': 'x', 'b.bin': 'y' }, { lieSize: 40 * 1024 * 1024 }))).toThrow(XlsxError);
    expect(() => readXlsx(Buffer.alloc(9 * 1024 * 1024))).toThrow(/too large/);
  });

  it('rejects too many entries, non-zips and truncated files', () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 600; i++) files[`f${i}.txt`] = 'x';
    expect(() => readXlsx(zip(files))).toThrow(XlsxError);
    expect(() => readXlsx(Buffer.from('not a zip at all'))).toThrow(XlsxError);
    expect(() => readXlsx(Buffer.alloc(0))).toThrow(XlsxError);
    const good = book(sheetXml(''));
    expect(() => readXlsx(good.subarray(0, good.length - 30))).toThrow(XlsxError);
  });

  it('rejects a zip without xl/workbook.xml', () => {
    expect(() => readXlsx(zip({ 'readme.txt': 'hi' }))).toThrow(/workbook/);
  });
});
