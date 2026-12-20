/** Confinement of move-file paths to the export directory (same rules as the session-bundle routes in api/vault.ts). */
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { MOVE_EXT, MoveError } from './format.js';

const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
const inside = (root: string, p: string) => fold(p) === fold(root) || fold(p).startsWith(fold(root.endsWith(sep) ? root : root + sep));

/** Resolve `p` inside `exportDir` (relative paths resolve there). Rejects UNC/device paths, traversal, symlink escapes. */
export function confine(exportDir: string, p: string, o: { create: boolean; requireExt: boolean }): string {
  const fail = (): never => { throw new MoveError('bad-input', o.create ? 'The path must be inside the export folder.' : 'Cannot read the move file.'); };
  if (typeof p !== 'string' || !p || p.length > 1024 || p.includes('\0') || /^[\\/]{2}/.test(p) || /(^|[\\/])\.\.([\\/]|$)/.test(p)) fail();
  let root: string;
  try { mkdirSync(exportDir, { recursive: true }); root = realpathSync(exportDir); } catch { return fail(); }
  const r = resolve(root, p);
  if (!inside(root, r) || fold(r) === fold(root)) fail();
  if (o.requireExt && !r.toLowerCase().endsWith(MOVE_EXT)) throw new MoveError('bad-input', `The file name must end with ${MOVE_EXT}.`);
  try {
    if (o.create) mkdirSync(dirname(r), { recursive: true });
    const real = existsSync(r) ? realpathSync(r) : resolve(realpathSync(dirname(r)), r.slice(dirname(r).length + 1));
    if (!inside(root, real)) fail();
  } catch (e) { if (e instanceof MoveError) throw e; fail(); }
  return r;
}
