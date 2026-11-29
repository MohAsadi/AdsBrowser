import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyBookmarks, bookmarksChecksum, BOOKMARK_MARKER, type BmFile, type BmNode } from '../src/features/bookmarks.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'abx-bm-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const read = (): BmFile => JSON.parse(readFileSync(join(dir, 'Default', 'Bookmarks'), 'utf8'));
const bar = () => read().roots.bookmark_bar.children!;

describe('applyBookmarks', () => {
  it('writes nothing when there are no bookmarks and no file', () => {
    expect(applyBookmarks(dir, undefined)).toEqual({ written: false, count: 0 });
    expect(existsSync(join(dir, 'Default', 'Bookmarks'))).toBe(false);
  });

  it('creates a valid Chromium file with folders, unique ids, marker and correct checksum', () => {
    applyBookmarks(dir, [{ title: 'A', url: 'https://a.example/' }, { title: 'B', url: 'https://b.example/', folder: 'Work/Sub' }, { title: 'C', url: 'https://c.example/', folder: 'Work' }]);
    const f = read();
    expect(f.version).toBe(1);
    expect(f.roots.bookmark_bar.id).toBe('1');
    expect(f.checksum).toBe(bookmarksChecksum(f.roots));
    const [a, work] = bar();
    expect(a).toMatchObject({ name: 'A', type: 'url', url: 'https://a.example/' });
    expect(work.type).toBe('folder');
    expect(work.children!.map((n) => n.name).sort()).toEqual(['C', 'Sub']);
    const ids: string[] = [];
    const walk = (n: BmNode) => { ids.push(n.id); n.children?.forEach(walk); };
    walk(f.roots.bookmark_bar); walk(f.roots.other); walk(f.roots.synced);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('is idempotent and replaces only owned entries, preserving user bookmarks and folders', () => {
    applyBookmarks(dir, [{ title: 'Old', url: 'https://old.example/', folder: 'F' }]);
    const f = read();
    f.roots.bookmark_bar.children!.push({ id: '99', guid: 'u1', name: 'Mine', type: 'url', url: 'https://mine.example/' });
    f.roots.bookmark_bar.children!.push({ id: '100', guid: 'u2', name: 'MyFolder', type: 'folder', children: [{ id: '101', guid: 'u3', name: 'X', type: 'url', url: 'https://x.example/' }] });
    f.roots.bookmark_bar.children!.find((n) => n.name === 'F')!.children!.push({ id: '102', guid: 'u4', name: 'MineInF', type: 'url', url: 'https://mif.example/' });
    f.roots.other.children!.push({ id: '103', guid: 'u5', name: 'Other', type: 'url', url: 'https://o.example/' });
    writeFileSync(join(dir, 'Default', 'Bookmarks'), JSON.stringify(f));

    applyBookmarks(dir, [{ title: 'New', url: 'https://new.example/', folder: 'F' }]);
    applyBookmarks(dir, [{ title: 'New', url: 'https://new.example/', folder: 'F' }]);
    const g = read();
    const names = g.roots.bookmark_bar.children!.map((n) => n.name);
    expect(names).toContain('Mine');
    expect(names).toContain('MyFolder');
    const F = g.roots.bookmark_bar.children!.find((n) => n.name === 'F')!;
    expect(F.children!.map((n) => n.name).sort()).toEqual(['MineInF', 'New']);
    expect(g.roots.other.children!.map((n) => n.name)).toEqual(['Other']);
    expect(g.checksum).toBe(bookmarksChecksum(g.roots));
    expect(g.roots.bookmark_bar.children!.find((n) => n.name === 'Mine')!.meta_info?.[BOOKMARK_MARKER]).toBeUndefined();
  });

  it('removes owned entries (and emptied owned folders) when the profile list shrinks', () => {
    applyBookmarks(dir, [{ title: 'A', url: 'https://a.example/', folder: 'F' }, { title: 'B', url: 'https://b.example/' }]);
    applyBookmarks(dir, []);
    expect(bar()).toEqual([]);
  });

  it('survives a corrupt file by keeping a copy and starting fresh', () => {
    mkdirSync(join(dir, 'Default'), { recursive: true });
    writeFileSync(join(dir, 'Default', 'Bookmarks'), '{not json');
    applyBookmarks(dir, [{ title: 'A', url: 'https://a.example/' }]);
    expect(bar().map((n) => n.name)).toEqual(['A']);
    expect(existsSync(join(dir, 'Default', 'Bookmarks.abx-corrupt'))).toBe(true);
  });
});
