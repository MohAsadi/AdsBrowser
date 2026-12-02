/**
 * Bulk import: one account per line, `platform|login|password|totpSecret|loginUrl` (the last two optional; the totp column may be a base32
 * secret or an otpauth:// link). Blank lines and lines starting with # are skipped. A password may not contain "|".
 * Errors are per line: {line, reason} with a FIXED reason - the line itself (it holds the password) is never echoed.
 */
import { checkLoginUrl } from './validate.js';
import { findPreset } from './presets.js';
import { parseTotpInput, TotpError } from './totp.js';
import type { AccountFields } from './validate.js';
import { HttpError } from '../http.js';

export const IMPORT_MAX_LINES = 500;
export const IMPORT_MAX_LINE = 4096;
export interface ImportError { line: number; reason: string }

export function parseImport(text: string): { accounts: AccountFields[]; errors: ImportError[]; lines: number } {
  const accounts: AccountFields[] = [];
  const errors: ImportError[] = [];
  const rows = text.split(/\r?\n/);
  let lines = 0;
  rows.forEach((raw, i) => {
    const line = i + 1;
    const s = raw.trim();
    if (!s || s.startsWith('#')) return;
    if (++lines > IMPORT_MAX_LINES) { if (lines === IMPORT_MAX_LINES + 1) errors.push({ line, reason: `too many lines (max ${IMPORT_MAX_LINES}); the rest was ignored` }); return; }
    if (s.length > IMPORT_MAX_LINE) { errors.push({ line, reason: 'line too long' }); return; }
    const f = s.split('|').map((x) => x.trim());
    if (f.length < 2) { errors.push({ line, reason: 'expected platform|login|password|totpSecret' }); return; }
    if (f.length > 5) { errors.push({ line, reason: 'too many columns (a password may not contain "|")' }); return; }
    const [platform, username, password = '', totpRaw = '', urlRaw = ''] = f as [string, string, string?, string?, string?];
    if (!platform) { errors.push({ line, reason: 'platform is empty' }); return; }
    if (platform.length > 100) { errors.push({ line, reason: 'platform is too long' }); return; }
    if (!username) { errors.push({ line, reason: 'login is empty' }); return; }
    if (username.length > 320) { errors.push({ line, reason: 'login is too long' }); return; }
    if (password.length > 1024) { errors.push({ line, reason: 'password is too long' }); return; }
    let totp: AccountFields['totp'];
    if (totpRaw) {
      try { totp = parseTotpInput(totpRaw); }
      catch (e) { errors.push({ line, reason: e instanceof TotpError ? e.message : 'invalid authenticator secret' }); return; }
    }
    let loginUrl: string | undefined;
    try { loginUrl = checkLoginUrl(urlRaw || findPreset(platform)?.loginUrl); }
    catch (e) { errors.push({ line, reason: e instanceof HttpError ? e.message : 'invalid login URL' }); return; }
    accounts.push({ platform, username, password, tags: [], ...(loginUrl ? { loginUrl } : {}), ...(totp ? { totp } : {}) });
  });
  return { accounts, errors, lines };
}
