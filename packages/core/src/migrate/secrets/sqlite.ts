import { closeSync, copyFileSync, existsSync, fstatSync, mkdtempSync, openSync, rmSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const { DatabaseSync: Sqlite } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
export type Db = DatabaseSync;

/** Overwrite a file with zeros, then delete it. Best effort (never throws). */
export function shred(file: string): void {
  try {
    const fd = openSync(file, 'r+');
    try {
      const size = fstatSync(fd).size;
      const z = Buffer.alloc(Math.min(size, 1 << 20));
      for (let off = 0; off < size; off += z.length) writeSync(fd, z, 0, Math.min(z.length, size - off), off);
    } finally { closeSync(fd); }
  } catch { /* ignore */ }
  try { unlinkSync(file); } catch { /* ignore */ }
}

export interface TempCopy { db: Db; dir: string; dispose(): void }

/**
 * Copy a SQLite file (+ -wal / -journal) into a fresh random-named folder under tmpRoot and open the COPY read-only, so the live database
 * is never touched. dispose() closes it, zero-overwrites and deletes every copied file and the folder.
 */
export function openTempCopy(src: string, tmpRoot: string = tmpdir()): TempCopy {
  const dir = mkdtempSync(join(tmpRoot, 'abx-sec-'));
  const files: string[] = [];
  let db: Db | undefined;
  const dispose = () => {
    try { db?.close(); } catch { /* closed */ }
    for (const f of [...files, ...['-wal', '-shm', '-journal'].map((s) => join(dir, 'db' + s))]) if (existsSync(f)) shred(f);
    try { rmdirSync(dir); } catch { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  };
  try {
    const main = join(dir, 'db');
    copyFileSync(src, main); files.push(main);
    for (const s of ['-wal', '-journal']) if (existsSync(src + s)) { copyFileSync(src + s, main + s); files.push(main + s); }
    db = new Sqlite(main, { readOnly: true });
    return { db, dir, dispose };
  } catch (e) { dispose(); throw e; }
}

export function tableColumns(db: Db, table: string): string[] | undefined {
  if (!/^[a-z_]+$/.test(table)) throw new Error('bad table name');
  const exists = db.prepare("select 1 from sqlite_master where type='table' and name=?").get(table);
  if (!exists) return undefined;
  return (db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

export function openWritable(file: string): Db { return new Sqlite(file); }
