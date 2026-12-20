/** Consistent store.db copy for a move file: VACUUM INTO (by the live store) -> keep only the selected rows -> VACUUM again (deleted rows leave no free-page remnants). */
import { createRequire } from 'node:module';
import type { DatabaseSync as DB } from 'node:sqlite';
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export function filterSnapshot(file: string, keepIds: string[]): void {
  const db: DB = new DatabaseSync(file);
  try {
    db.exec('BEGIN');
    const keep = new Set(keepIds);
    const rows = db.prepare('SELECT id FROM profiles').all() as Array<{ id: string }>;
    const del = db.prepare('DELETE FROM profiles WHERE id=?');
    for (const r of rows) if (!keep.has(r.id)) del.run(r.id);
    db.exec('COMMIT');
    db.exec('VACUUM');
  } finally { db.close(); }
}
