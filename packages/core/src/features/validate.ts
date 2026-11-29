import type { ProfileBookmark } from '../store/profileStore.js';

export const MAX_START_PAGES = 10;

function checkUrl(u: unknown, what: string): string {
  if (typeof u !== 'string' || u.length > 2048) throw new Error(`${what}: invalid URL`);
  if (u === 'about:blank') return u;
  let p: URL;
  try { p = new URL(u); } catch { throw new Error(`${what}: invalid URL`); }
  if (p.protocol !== 'http:' && p.protocol !== 'https:') throw new Error(`${what}: only http, https and about:blank are allowed`);
  return u;
}

export function validateStartPages(v: unknown): string[] {
  if (!Array.isArray(v)) throw new Error('startPages must be an array');
  if (v.length > MAX_START_PAGES) throw new Error(`startPages: at most ${MAX_START_PAGES} allowed`);
  return v.map((u) => checkUrl(u, 'startPages'));
}

export function validateBookmarks(v: unknown): ProfileBookmark[] {
  if (!Array.isArray(v)) throw new Error('bookmarks must be an array');
  if (v.length > 5000) throw new Error('bookmarks: too many');
  return v.map((b) => {
    if (!b || typeof b !== 'object' || typeof (b as ProfileBookmark).title !== 'string') throw new Error('bookmarks: title required');
    const { title, url, folder } = b as ProfileBookmark;
    if (folder !== undefined && typeof folder !== 'string') throw new Error('bookmarks: folder must be a string');
    return { title, url: checkUrl(url, 'bookmarks'), ...(folder !== undefined ? { folder } : {}) };
  });
}

export function validateExtensionIds(v: unknown): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !/^[a-p]{32}$/.test(x))) throw new Error('extensions must be an array of extension ids');
  return [...new Set(v as string[])];
}
