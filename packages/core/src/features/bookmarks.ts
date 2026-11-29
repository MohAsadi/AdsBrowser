import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ProfileBookmark } from '../store/profileStore.js';

/**
 * Writes ProfileData.bookmarks into the Chromium `<user-data-dir>/Default/Bookmarks` file BEFORE launch.
 *
 * Ownership: every node we create carries `meta_info: { abx_owned: "1" }` (Chromium round-trips meta_info
 * verbatim). On each launch we first remove our previously written URLs (and now-empty owned folders) and then
 * re-add the current list, so editing/removing a profile bookmark is reflected, while bookmarks the user added
 * by hand (no marker), their folders and their order are left untouched. Consequence: a managed bookmark the
 * user deletes inside the browser comes back on next launch (the profile definition is the source of truth).
 *
 * The file is written with the checksum Chromium itself computes (bookmark_codec.cc: MD5 over id, UTF-16 title,
 * type tag [+ url] for every node, depth first, roots in the order bookmark_bar, other, synced).
 * Folders given as "A/B" create nested folders.
 */

export const BOOKMARK_MARKER = 'abx_owned';
const BAR_GUID = '0bc5d13f-2cba-5d74-951f-3f233fe6c908';
const OTHER_GUID = '82b081ec-3dd3-529c-8475-ab6c344590dd';
const SYNCED_GUID = '4cf2e351-0e85-532b-bb37-df045d8f8d0f';

export interface BmNode {
  id: string;
  guid?: string;
  name: string;
  type: 'url' | 'folder';
  url?: string;
  children?: BmNode[];
  date_added?: string;
  date_last_used?: string;
  date_modified?: string;
  meta_info?: Record<string, string>;
  [k: string]: unknown;
}
export interface BmFile { checksum?: string; roots: { bookmark_bar: BmNode; other: BmNode; synced: BmNode; [k: string]: unknown }; version: number; [k: string]: unknown }

const chromeNow = () => String((BigInt(Date.now()) + 11644473600000n) * 1000n);

function emptyFile(): BmFile {
  const t = chromeNow();
  const root = (id: string, guid: string, name: string): BmNode => ({ children: [], date_added: t, date_last_used: '0', date_modified: '0', guid, id, name, type: 'folder' });
  return { roots: { bookmark_bar: root('1', BAR_GUID, 'Bookmarks bar'), other: root('2', OTHER_GUID, 'Other bookmarks'), synced: root('3', SYNCED_GUID, 'Mobile bookmarks') }, version: 1 };
}

/** Chromium's bookmark checksum (hex MD5). */
export function bookmarksChecksum(roots: BmFile['roots']): string {
  const h = createHash('md5');
  const ascii = (s: string) => h.update(Buffer.from(s, 'utf8'));
  const walk = (n: BmNode) => {
    ascii(String(n.id));
    h.update(Buffer.from(String(n.name ?? ''), 'utf16le'));
    if (n.type === 'url') { ascii('url'); ascii(String(n.url ?? '')); }
    else { ascii('folder'); for (const c of n.children ?? []) walk(c); }
  };
  walk(roots.bookmark_bar); walk(roots.other); walk(roots.synced);
  return h.digest('hex');
}

const owned = (n: BmNode) => n.meta_info?.[BOOKMARK_MARKER] === '1';

function stripOwned(n: BmNode): void {
  if (!n.children) return;
  n.children = n.children.filter((c) => {
    if (c.type === 'folder') { stripOwned(c); return !(owned(c) && !(c.children?.length)); }
    return !owned(c);
  });
}

function maxId(n: BmNode): number {
  let m = Number(n.id) || 0;
  for (const c of n.children ?? []) m = Math.max(m, maxId(c));
  return m;
}

function loadExisting(file: string): BmFile {
  if (!existsSync(file)) return emptyFile();
  try {
    const j = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')) as BmFile;
    if (j && typeof j === 'object' && j.roots?.bookmark_bar && j.roots.other && j.roots.synced) {
      j.roots.bookmark_bar.children ??= []; j.roots.other.children ??= []; j.roots.synced.children ??= [];
      return j;
    }
  } catch { /* fall through */ }
  // Unreadable: keep a copy, start fresh rather than leaving the profile without bookmarks forever.
  try { renameSync(file, file + '.abx-corrupt'); } catch { /* ignore */ }
  return emptyFile();
}

/** Pure merge: returns the new file object (does not touch disk). */
export function mergeBookmarks(existing: BmFile, bookmarks: ProfileBookmark[]): BmFile {
  const bar = existing.roots.bookmark_bar;
  for (const r of [existing.roots.bookmark_bar, existing.roots.other, existing.roots.synced]) stripOwned(r);
  let next = Math.max(maxId(existing.roots.bookmark_bar), maxId(existing.roots.other), maxId(existing.roots.synced)) + 1;
  const t = chromeNow();
  const meta = () => ({ [BOOKMARK_MARKER]: '1' });
  const folderFor = (path: string | undefined): BmNode => {
    let cur = bar;
    for (const seg of (path ?? '').split('/').map((s) => s.trim()).filter(Boolean)) {
      let f = cur.children!.find((c) => c.type === 'folder' && c.name === seg && owned(c));
      if (!f) {
        f = { children: [], date_added: t, date_last_used: '0', date_modified: t, guid: randomUUID(), id: String(next++), name: seg, type: 'folder', meta_info: meta() };
        cur.children!.push(f);
      }
      cur = f;
    }
    return cur;
  };
  for (const b of bookmarks) {
    const parent = folderFor(b.folder);
    parent.children!.push({ date_added: t, date_last_used: '0', guid: randomUUID(), id: String(next++), name: b.title, type: 'url', url: b.url, meta_info: meta() });
  }
  existing.checksum = bookmarksChecksum(existing.roots);
  return existing;
}

/**
 * Apply profile bookmarks to `<userDataDir>/Default/Bookmarks`. Must be called while the browser is NOT running
 * for this profile. Skips writing when there is nothing to add and nothing of ours to remove.
 */
export function applyBookmarks(userDataDir: string, bookmarks: ProfileBookmark[] | undefined): { written: boolean; count: number } {
  const file = join(userDataDir, 'Default', 'Bookmarks');
  const list = bookmarks ?? [];
  if (!list.length && !existsSync(file)) return { written: false, count: 0 };
  const merged = mergeBookmarks(loadExisting(file), list);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.abx-tmp';
  writeFileSync(tmp, JSON.stringify(merged, null, 3));
  renameSync(tmp, file);
  // Chrome 158 keeps an encrypted mirror (Default/EncryptedBookmarks2) and prefers it over the plain file on load
  // (live-verified: a stale mirror made Chrome ignore our edit). It is regenerated from Bookmarks, so drop it.
  rmSync(join(dirname(file), 'EncryptedBookmarks2'), { force: true });
  return { written: true, count: list.length };
}
