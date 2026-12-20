import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { PasswordEntry } from '../secrets-contract.js';
import { chromeUsToUnixMs, decryptV10, encryptV10, schemeOf, unixMsToChromeUs, zero, type Scheme } from './crypto.js';
import { openTempCopy, openWritable, tableColumns } from './sqlite.js';
import { SecretsError } from './types.js';

export function loginDataPath(userDataDir: string): string { return join(userDataDir, 'Default', 'Login Data'); }
export const hasLoginData = (userDataDir: string) => existsSync(loginDataPath(userDataDir));

export interface OfflinePasswords { entries: PasswordEntry[]; skippedV20: number; skippedOther: number; total: number; warnings: string[] }

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

/**
 * Read + decrypt Default/Login Data. Dates are converted from Chrome microseconds (since 1601) to Unix MILLISECONDS in PasswordEntry.
 * v20 / legacy / corrupt rows are skipped and counted (the warnings carry counts only).
 */
export function collectPasswordsOffline(file: string, key: Buffer | undefined, tmpRoot: string): OfflinePasswords {
  const res: OfflinePasswords = { entries: [], skippedV20: 0, skippedOther: 0, total: 0, warnings: [] };
  const tc = openTempCopy(file, tmpRoot);
  try {
    const cols = tableColumns(tc.db, 'logins');
    if (!cols) { res.warnings.push('Login Data has no "logins" table (nothing to transfer)'); return res; }
    for (const need of ['origin_url', 'signon_realm', 'password_value']) {
      if (!cols.includes(need)) { res.warnings.push(`Login Data has an unexpected schema (missing column ${need}); passwords were not read`); return res; }
    }
    const opt = (c: string, dflt: string) => (cols.includes(c) ? c : `${dflt} as ${c}`);
    const sel = ['origin_url', 'signon_realm', 'password_value', opt('action_url', "''"), opt('username_element', "''"), opt('username_value', "''"),
      opt('password_element', "''"), opt('date_created', '0'), opt('blacklisted_by_user', '0'), opt('times_used', '0'), opt('date_last_used', '0')].join(', ');
    const st = tc.db.prepare(`select ${sel} from logins`);
    st.setReadBigInts(true);
    for (const r of st.iterate() as Iterable<Record<string, any>>) {
      res.total++;
      const blocked = Number(r.blacklisted_by_user) === 1;
      const enc = r.password_value as Uint8Array | null;
      const sch: Scheme = schemeOf(enc);
      let password = '';
      if (sch === 'empty') { if (!blocked) password = ''; }
      else if (sch === 'v20') { res.skippedV20++; continue; }
      else if ((sch === 'v10' || sch === 'v11') && key) {
        let plain: Buffer | undefined;
        try { plain = decryptV10(enc!, key); password = plain.toString('utf8'); }
        catch { res.skippedOther++; continue; } finally { zero(plain); }
      } else { res.skippedOther++; continue; }
      if (blocked) password = '';
      const created = chromeUsToUnixMs(r.date_created);
      const used = chromeUsToUnixMs(r.date_last_used);
      const e: PasswordEntry = {
        originUrl: str(r.origin_url), signonRealm: str(r.signon_realm), usernameValue: str(r.username_value), password,
        ...(str(r.action_url) ? { actionUrl: str(r.action_url) } : {}),
        ...(str(r.username_element) ? { usernameElement: str(r.username_element) } : {}),
        ...(str(r.password_element) ? { passwordElement: str(r.password_element) } : {}),
        ...(created !== undefined ? { dateCreated: created } : {}), ...(used !== undefined ? { dateLastUsed: used } : {}),
        ...(Number(r.times_used) > 0 ? { timesUsed: Number(r.times_used) } : {}),
        ...(blocked ? { blocked: true } : {}),
      };
      res.entries.push(e);
    }
    if (res.skippedV20) res.warnings.push(`${res.skippedV20} saved passwords use app-bound encryption (v20) and could not be read`);
    if (res.skippedOther) res.warnings.push(`${res.skippedOther} saved passwords could not be decrypted (corrupt, legacy or key unavailable)`);
    return res;
  } finally { tc.dispose(); }
}

/** Scheme histogram of password_value (3-byte prefixes only). */
export function passwordSchemes(file: string, tmpRoot: string): Record<string, number> {
  const tc = openTempCopy(file, tmpRoot);
  try {
    const hist: Record<string, number> = {};
    const cols = tableColumns(tc.db, 'logins');
    if (!cols?.includes('password_value')) return hist;
    for (const r of tc.db.prepare('select substr(hex(password_value),1,8) as p from logins').iterate() as Iterable<{ p: string }>) {
      const s = schemeOf(Buffer.from(r.p, 'hex'));
      hist[s] = (hist[s] ?? 0) + 1;
    }
    return hist;
  } finally { tc.dispose(); }
}

/** HTML-form logins have signon_realm == "<origin>/"; HTTP-auth (Basic) logins carry the realm after the origin and use scheme 1. */
function schemeFor(e: PasswordEntry): number {
  return /^https?:\/\/[^/]+\/$/i.test(e.signonRealm) || !/^https?:\/\//i.test(e.signonRealm) ? 0 : 1;
}

/**
 * Insert entries into <userDataDir>/Default/Login Data (which Chrome itself created: the schema is whatever that version uses; only columns
 * that exist are written) encrypted with the DESTINATION's key. Existing rows with the same unique key are replaced. One transaction.
 */
export function writePasswords(file: string, entries: PasswordEntry[], key: Buffer, nowMs: number): number {
  const db = openWritable(file);
  try {
    const cols = tableColumns(db, 'logins');
    if (!cols) throw new SecretsError('io', 'Login Data has no "logins" table');
    for (const need of ['origin_url', 'signon_realm', 'password_value']) if (!cols.includes(need)) throw new SecretsError('io', `Login Data has an unexpected schema (missing column ${need})`);
    const nowUs = unixMsToChromeUs(nowMs);
    let n = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const e of entries) {
        const created = e.dateCreated ? unixMsToChromeUs(e.dateCreated) : nowUs;
        const pw = Buffer.from(e.password, 'utf8');
        let blob: Buffer;
        try { blob = e.blocked ? Buffer.alloc(0) : encryptV10(pw, key); } finally { zero(pw); }
        const row: Record<string, unknown> = {
          origin_url: e.originUrl, action_url: e.actionUrl ?? '', username_element: e.usernameElement ?? '', username_value: e.usernameValue,
          password_element: e.passwordElement ?? '', password_value: blob, submit_element: '', signon_realm: e.signonRealm, date_created: created,
          blacklisted_by_user: e.blocked ? 1 : 0, scheme: schemeFor(e), password_type: 0, times_used: e.timesUsed ?? 0,
          date_last_used: e.dateLastUsed ? unixMsToChromeUs(e.dateLastUsed) : 0n, date_password_modified: created,
          skip_zero_click: 0, generation_upload_status: 0, sharing_notification_displayed: 0, date_last_filled: 0n, actor_login_approved: 0,
        };
        const names = Object.keys(row).filter((c) => cols.includes(c));
        const sql = `INSERT OR REPLACE INTO logins (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`;
        db.prepare(sql).run(...names.map((c) => row[c] as never));
        zero(blob);
        n++;
      }
      db.exec('COMMIT');
    } catch (err) { try { db.exec('ROLLBACK'); } catch { /* none open */ } throw err; }
    return n;
  } finally { try { db.close(); } catch { /* closed */ } }
}
