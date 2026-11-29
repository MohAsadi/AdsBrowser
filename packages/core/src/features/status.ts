import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Admin-managed list of allowed profile statuses, persisted at `<root>/statuses.json`. */
export class StatusStore {
  private readonly file: string;
  private items: string[] = [];

  constructor(root: string, defaults: string[] = []) {
    mkdirSync(root, { recursive: true });
    this.file = join(root, 'statuses.json');
    if (existsSync(this.file)) {
      try { const j = JSON.parse(readFileSync(this.file, 'utf8')); if (Array.isArray(j)) this.items = j.filter((x) => typeof x === 'string'); } catch { /* start empty */ }
    } else if (defaults.length) { this.items = [...new Set(defaults)]; this.save(); }
  }

  list(): string[] { return [...this.items]; }
  has(s: string): boolean { return this.items.includes(s); }

  add(s: string): void {
    const v = s?.trim();
    if (!v || v.length > 40) throw new Error('Invalid status');
    if (!this.items.includes(v)) { this.items.push(v); this.save(); }
  }
  remove(s: string): boolean {
    const i = this.items.indexOf(s);
    if (i < 0) return false;
    this.items.splice(i, 1); this.save(); return true;
  }
  rename(from: string, to: string): void {
    const i = this.items.indexOf(from);
    if (i < 0) throw new Error('No such status');
    const v = to?.trim();
    if (!v || v.length > 40 || (v !== from && this.items.includes(v))) throw new Error('Invalid status');
    this.items[i] = v; this.save();
  }
  private save() {
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.items)); renameSync(tmp, this.file);
  }
}
