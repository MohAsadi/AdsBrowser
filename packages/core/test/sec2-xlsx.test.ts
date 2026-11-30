import { describe, it, expect } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { crc32 } from '../src/features/zip.js';
import { readXlsx, XlsxError } from '../src/data/xlsx.js';
import { parseBulkRecords } from '../src/data/bulkImport.js';

function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let off = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    const comp = deflateRawSync(data);
    const nb = Buffer.from(name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc32(data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc32(data), 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, comp); central.push(ch, nb);
    off += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

const WB = '<?xml version="1.0"?><workbook xmlns="x" xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>';
const RELS = '<?xml version="1.0"?><Relationships xmlns="x"><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/></Relationships>';
const book = (cellXml: string, ss?: string) => zip({
  'xl/workbook.xml': WB, 'xl/_rels/workbook.xml.rels': RELS,
  ...(ss ? { 'xl/sharedStrings.xml': ss } : {}),
  'xl/worksheets/sheet1.xml': `<worksheet xmlns="x"><sheetData><row r="1">${cellXml}</row></sheetData></worksheet>`,
});
const inl = (t: string) => `<c r="A1" t="inlineStr"><is><t>${t}</t></is></c>`;

describe('L7 xlsx control-character filtering', () => {
  it('rejects _xHHHH_ escapes producing NUL, control chars, DEL/C1 and lone surrogates (inline, str, shared)', () => {
    for (const esc of ['_x0000_', '_x0001_', '_x001B_', '_x007F_', '_x0085_', '_xD800_', '_xDC00_', '_xFFFE_', '_xFFFF_', '_xFDD0_']) {
      expect(() => readXlsx(book(inl(`a${esc}b`))), esc).toThrow(XlsxError);
      expect(() => readXlsx(book(`<c r="A1" t="str"><v>a${esc}b</v></c>`)), esc).toThrow(XlsxError);
      expect(() => readXlsx(book('<c r="A1" t="s"><v>0</v></c>', `<sst><si><t>a${esc}b</t></si></sst>`)), esc).toThrow(XlsxError);
    }
  });

  it('still accepts tab/LF/CR escapes, valid surrogate pairs, literal underscores and normal text', () => {
    const r = readXlsx(book(inl('a_x0009_b_x000A_c_x000D_d_xD83D__xDE00_e_x005F_x0041_ f')));
    expect(r.rows[0]!.cells[0]).toBe('a\tb\nc\rd\u{1F600}e_x0041_ f'.replace('_x0041_', '_x0041_'));
  });

  it('rejects numeric references and literal/CDATA control chars, DEL/C1 and noncharacters', () => {
    for (const bad of ['&#x0;', '&#1;', '&#x7F;', '&#x85;', '&#x9F;', '&#xD800;', '&#xFFFE;', '&#xFDD0;', '&#x1FFFF;']) {
      expect(() => readXlsx(book(inl(`a${bad}b`))), bad).toThrow(XlsxError);
    }
    expect(() => readXlsx(book(inl('a\u0001b')))).toThrow(XlsxError);
    expect(() => readXlsx(book(inl('a\u0085b')))).toThrow(XlsxError);
    expect(() => readXlsx(book(inl('<![CDATA[a\u0000b]]>')))).toThrow(XlsxError);
    expect(readXlsx(book(inl('ok&#x9;&#xA;&#x1F600;'))).rows[0]!.cells[0]).toBe('ok\t\n\u{1F600}');
  });
});

describe('L7 bulkImport control-character rejection', () => {
  const run = (cells: string[]) => parseBulkRecords([{ line: 1, cells }], ',', { hasHeader: false, seed: () => 1 });
  // columns: name, group, tags, notes, proxy, startUrls
  it('accepts clean rows', () => {
    const r = run(['n', 'g', 't', 'line1\nline2\tx', 'h.example:8080', 'https://example.com']);
    expect(r.errors).toEqual([]);
    expect(r.rows).toHaveLength(1);
  });
  it('rejects control chars in group, notes, proxy host/user and URL', () => {
    expect(run(['n', 'g\u0000', '', '', '', '']).errors[0]!.message).toMatch(/Group/);
    expect(run(['n', 'g\u0085', '', '', '', '']).errors[0]!.message).toMatch(/Group/);
    expect(run(['n', '', '', 'a\u0001b', '', '']).errors[0]!.message).toMatch(/Notes/);
    expect(run(['n', '', '', '', 'ho\u0000st:80', '']).errors[0]!.message).toMatch(/Proxy/);
    expect(run(['n', '', '', '', 'us\u0007er:pw@host:80', '']).errors[0]!.message).toMatch(/Proxy/);
    expect(run(['n', '', '', '', 'host:80:u\u0001:pw', '']).errors[0]!.message).toMatch(/Proxy/);
    expect(run(['n', '', '', '', '', 'https://exa\u0000mple.com']).errors[0]!.message).toMatch(/URL/);
    expect(run(['n', '', '', '', '', 'https://example.com/\u009f']).errors[0]!.message).toMatch(/URL/);
  });
});
