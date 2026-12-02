/**
 * Folder paths for profile organisation. A profile belongs to ONE folder: its existing `group` field holds the folder path.
 * Paths nest ONE level ("Parent/Child"); the first "/" separates parent and child, so legacy deeper strings still list sanely.
 * Pure helpers (no I/O): the API layer applies them to the store.
 */
export class FolderError extends Error { constructor(m: string) { super(m); this.name = 'FolderError'; } }

export const MAX_FOLDER_SEGMENT = 60;
export const MAX_FOLDER_PATH = 200;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Trim + validate a NEW folder path (max 2 levels). Throws FolderError. */
export function normalizeFolder(raw: unknown): string {
  if (typeof raw !== 'string') throw new FolderError('folder must be a string');
  const segs = raw.split('/').map((s) => s.trim());
  if (segs.length === 0 || segs.length > 2) throw new FolderError('Folders nest one level only (Parent/Child)');
  for (const s of segs) {
    if (!s) throw new FolderError('Folder names cannot be empty');
    if (s.length > MAX_FOLDER_SEGMENT) throw new FolderError(`Folder names are limited to ${MAX_FOLDER_SEGMENT} characters`);
    if (CONTROL.test(s)) throw new FolderError('Folder name contains control characters');
  }
  const out = segs.join('/');
  if (out.length > MAX_FOLDER_PATH) throw new FolderError('Folder path is too long');
  return out;
}

export const folderParent = (path: string): string | undefined => { const i = path.indexOf('/'); return i < 0 ? undefined : path.slice(0, i); };
export const folderName = (path: string): string => { const i = path.indexOf('/'); return i < 0 ? path : path.slice(i + 1); };
/** True when `path` is `folder` itself or nested inside it. */
export const inFolder = (path: string | undefined, folder: string): boolean => !!path && (path === folder || path.startsWith(folder + '/'));
/** Re-root `path` (which is inside `from`) under `to`. */
export const rerootFolder = (path: string, from: string, to: string): string => (path === from ? to : to + path.slice(from.length));

export interface FolderInfo { path: string; name: string; parent?: string; count: number; direct: number; color?: string; emoji?: string; explicit: boolean }

/**
 * Folder listing = explicit registry entries UNION every distinct profile group (legacy groups migrate cleanly: they simply appear).
 * `count` includes nested folders' profiles for a parent; `direct` counts only profiles filed exactly there. Parents of nested paths always appear.
 */
export function listFolders(groups: Array<string | undefined>, explicit: Array<{ path: string; color?: string; emoji?: string }>): FolderInfo[] {
  const direct = new Map<string, number>();
  for (const g of groups) if (g) direct.set(g, (direct.get(g) ?? 0) + 1);
  const meta = new Map(explicit.map((f) => [f.path, f]));
  const paths = new Set<string>([...meta.keys(), ...direct.keys()]);
  for (const p of [...paths]) { const par = folderParent(p); if (par) paths.add(par); }
  const out: FolderInfo[] = [];
  for (const path of paths) {
    let count = 0;
    for (const [g, n] of direct) if (inFolder(g, path)) count += n;
    const m = meta.get(path);
    out.push({
      path, name: folderName(path), ...(folderParent(path) ? { parent: folderParent(path) } : {}), count, direct: direct.get(path) ?? 0,
      ...(m?.color ? { color: m.color } : {}), ...(m?.emoji ? { emoji: m.emoji } : {}), explicit: !!m,
    });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));
}
