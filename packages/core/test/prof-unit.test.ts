import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { readXlsx } from '../src/data/xlsx.js';
import { writeXlsx, crc32 } from '../src/data/xlsxWriter.js';
import { safeCell, toCsv, templateRows } from '../src/data/profileExport.js';
import { FolderError, inFolder, listFolders, normalizeFolder, rerootFolder } from '../src/data/folders.js';
import { parseBulkImport } from '../src/data/bulkImport.js';
import { parseLibraryText } from '../src/api/profiles/library.js';
import { lnkBaseName } from '../src/api/profiles/shortcut.js';

const { parseLaunchProfile } = createRequire(import.meta.url)('../../desktop/src/launch-arg.cjs') as { parseLaunchProfile: (a: unknown) => string | null };
const ID = '123e4567-e89b-42d3-a456-426614174000';

describe('desktop --launch-profile argument contract', () => {
  it('parses --launch-profile=<uuid> and the two-token form, lower-cases, last valid wins', () => {
    expect(parseLaunchProfile(['app.exe', `--launch-profile=${ID.toUpperCase()}`])).toBe(ID);
    expect(parseLaunchProfile(['app.exe', '--launch-profile', ID])).toBe(ID);
    expect(parseLaunchProfile([`--launch-profile=${ID}`, '--launch-profile=123e4567-e89b-42d3-a456-426614174001'])).toBe('123e4567-e89b-42d3-a456-426614174001');
  });
  it('rejects everything that is not a UUID', () => {
    for (const bad of ['--launch-profile=', '--launch-profile=../../x', `--launch-profile=${ID}x`, '--launch-profile=abc', '--launch-profile', `--launch-profilee=${ID}`]) expect(parseLaunchProfile(['a', bad])).toBeNull();
    expect(parseLaunchProfile(undefined)).toBeNull();
    expect(parseLaunchProfile([1, null])).toBeNull();
  });
});

describe('folders', () => {
  it('normalizes and limits depth', () => {
    expect(normalizeFolder(' A / B ')).toBe('A/B');
    for (const b of ['', 'A//B', 'A/B/C', '/x', 'x'.repeat(61), 'a\u0000b', 5 as unknown as string]) expect(() => normalizeFolder(b)).toThrow(FolderError);
  });
  it('lists explicit + legacy groups with nested counts and parents', () => {
    const l = listFolders(['A/x', 'A/x', 'A', 'Legacy', undefined], [{ path: 'Empty', color: '#112233' }]);
    expect(l.map((f) => f.path)).toEqual(['A', 'A/x', 'Empty', 'Legacy']);
    expect(l.find((f) => f.path === 'A')).toMatchObject({ count: 3, direct: 1 });
    expect(l.find((f) => f.path === 'Empty')).toMatchObject({ count: 0, explicit: true, color: '#112233' });
    expect(inFolder('A/x', 'A')).toBe(true); expect(inFolder('AB', 'A')).toBe(false);
    expect(rerootFolder('A/x', 'A', 'B')).toBe('B/x');
  });
});

describe('xlsx writer / export', () => {
  it('round-trips through readXlsx (unicode, quotes, newlines, empty cells, > 26 columns)', () => {
    const wide = Array.from({ length: 30 }, (_, i) => (i === 29 ? 'last' : ''));
    const rows = [['name', 'notes'], ['Ünï "q" <x> & y', 'a\nb'], ['', 'only second'], wide];
    const r = readXlsx(writeXlsx(rows));
    expect(r.rows[0]!.cells).toEqual(['name', 'notes']);
    expect(r.rows[1]!.cells).toEqual(['Ünï "q" <x> & y', 'a\nb']);
    expect(r.rows[2]!.cells[1]).toBe('only second');
    expect(r.rows[3]!.cells[29]).toBe('last');
  });
  it('crc32 matches the standard check value', () => { expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926); });
  it('guards formula injection and the importer undoes the guard', () => {
    expect(safeCell('=1+1')).toBe("'=1+1"); expect(safeCell('@x')).toBe("'@x"); expect(safeCell('plain')).toBe('plain');
    const res = parseBulkImport('name,folder\n\'=evil,F\n', { delimiter: ',' });
    expect(res.rows[0]!.data.name).toBe('=evil');
  });
  it('csv quoting and the template parse through the bulk importer', () => {
    const csv = toCsv([['a', 'b'], ['x,y', 'q"r']]);
    expect(csv).toBe('﻿a,b\r\n"x,y","q""r"\r\n');
    const res = parseBulkImport(toCsv(templateRows()), { delimiter: ',' });
    expect(res.errors).toEqual([]);
    expect(res.rows).toHaveLength(2);
    expect(res.rows[0]!.data).toMatchObject({ group: 'Clients/Acme', color: '#3b82f6' });
  });
  it('bulk importer: preset column sets the OS, bad preset / color are row errors', () => {
    const ok = parseBulkImport('name,preset\nA,Linux_Intel_Mesa\n', { delimiter: ',' });
    expect(ok.rows[0]!.data.fingerprint).toMatchObject({ os: 'linux', preset: 'Linux_Intel_Mesa' });
    const bad = parseBulkImport('name,preset,color\nA,nope,\nB,,red\n', { delimiter: ',' });
    expect(bad.errors.map((e) => e.message)).toEqual([expect.stringMatching(/Unknown hardware preset/), expect.stringMatching(/Color/)]);
  });
});

describe('library parsing and shortcut names', () => {
  it('parses plain proxy lines and CSV (proxy column or host/port columns); errors never echo the line', () => {
    const a = parseLibraryText('h1.example.net:80\nftp://u:SECRETLINE@h2.example.net:81\n');
    expect(a.items).toHaveLength(1);
    expect(a.errors).toHaveLength(1);
    expect(JSON.stringify(a.errors)).not.toContain('SECRETLINE');
    const b = parseLibraryText('name,type,host,port,username,password,tags\nOne,socks5,h3.example.net,1080,u,p,a;b\n');
    expect(b.items[0]).toMatchObject({ name: 'One', tags: ['a', 'b'], proxy: { type: 'socks5', host: 'h3.example.net', port: 1080, username: 'u', password: 'p' } });
    const c = parseLibraryText('name,proxy\nTwo,http://u:p@h4.example.net:3128\n');
    expect(c.items[0]!.proxy.host).toBe('h4.example.net');
  });
  it('shortcut file names contain no path characters', () => {
    expect(lnkBaseName('a/b\\c:d*e?"<>|', ID)).toBe('a b c d e - AdsBrowser 123e4567');
    expect(lnkBaseName('...', ID)).toMatch(/^Profile|^\.\.\./);
  });
});
