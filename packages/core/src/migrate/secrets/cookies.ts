import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fromCdpCookies, toCdpCookies, type CdpCookie, type Cookie, type SameSite } from '../../data/cookies.js';
import { decryptV10, schemeOf, zero, type Scheme } from './crypto.js';
import { openTempCopy, tableColumns } from './sqlite.js';
import type { BrowserSession } from './types.js';

export function cookieDbPath(userDataDir: string): string | undefined {
  for (const p of [join(userDataDir, 'Default', 'Network', 'Cookies'), join(userDataDir, 'Default', 'Cookies')]) if (existsSync(p)) return p;
  return undefined;
}

const keyOf = (c: Pick<Cookie, 'domain' | 'path' | 'name'>) => `${c.domain.toLowerCase()}|${c.path}|${c.name}`;

// ---------------------------------------------------------------------------------------------------------------------------------------
// via the browser itself (v10 AND v20/app-bound: the browser decrypts with whatever key scheme it uses)

export async function collectCookiesViaBrowser(s: BrowserSession): Promise<{ cookies: Cookie[]; skipped: number; warnings: string[] }> {
  const r = await s.send<{ cookies: Array<CdpCookie & { partitionKey?: unknown }> }>('Storage.getCookies');
  const all = r.cookies ?? [];
  const plain = all.filter((c) => !c.partitionKey);
  const skipped = all.length - plain.length;
  return {
    cookies: fromCdpCookies(plain),
    skipped,
    warnings: skipped ? [`${skipped} partitioned (CHIPS) cookies were not transferred (the portable cookie format has no partition key)`] : [],
  };
}

export interface ApplyCookiesOptions { persistSession: boolean; ttlSeconds: number; nowMs: number; chunk: number }
export interface ApplyCookiesResult { sent: number; rejected: number; expired: number; sessionSkipped: number; sessionExtended: number }

export async function setCookiesViaBrowser(s: BrowserSession, cookies: Cookie[], o: ApplyCookiesOptions): Promise<{ result: ApplyCookiesResult; sent: Cookie[] }> {
  const nowS = Math.floor(o.nowMs / 1000);
  const res: ApplyCookiesResult = { sent: 0, rejected: 0, expired: 0, sessionSkipped: 0, sessionExtended: 0 };
  const todo: Cookie[] = [];
  for (const c of cookies) {
    if (c.expires === undefined) {
      if (!o.persistSession) { res.sessionSkipped++; continue; }
      todo.push({ ...c, expires: nowS + o.ttlSeconds }); res.sessionExtended++;
    } else if (c.expires <= nowS) { res.expired++; }
    else todo.push(c);
  }
  const sent: Cookie[] = [];
  for (let i = 0; i < todo.length; i += o.chunk) {
    const part = todo.slice(i, i + o.chunk);
    try { await s.send('Storage.setCookies', { cookies: toCdpCookies(part) }); sent.push(...part); res.sent += part.length; }
    catch {
      // one invalid cookie rejects the whole batch: retry one by one so a single bad row costs one cookie
      for (const c of part) {
        try { await s.send('Storage.setCookies', { cookies: toCdpCookies([c]) }); sent.push(c); res.sent++; }
        catch { res.rejected++; }
      }
    }
  }
  return { result: res, sent };
}

export function cookieKeys(cs: Cookie[]): Set<string> { return new Set(cs.map(keyOf)); }

// ---------------------------------------------------------------------------------------------------------------------------------------
// offline (v10 only): fallback when the engine cannot be started

export interface OfflineCookies { cookies: Cookie[]; skippedV20: number; skippedOther: number; total: number }

const SAMESITE: Record<number, SameSite | undefined> = { 0: 'none', 1: 'lax', 2: 'strict' };
const CHROME_EPOCH_S = 11644473600;

export function collectCookiesOffline(file: string, key: Buffer | undefined, tmpRoot: string): OfflineCookies {
  const tc = openTempCopy(file, tmpRoot);
  try {
    const cols = tableColumns(tc.db, 'cookies');
    const out: OfflineCookies = { cookies: [], skippedV20: 0, skippedOther: 0, total: 0 };
    if (!cols) return out;
    const has = (c: string) => cols.includes(c);
    for (const need of ['host_key', 'name', 'path', 'encrypted_value']) if (!has(need)) return out;
    let metaVersion = 0;
    try { metaVersion = Number((tc.db.prepare("select value from meta where key='version'").get() as { value?: string } | undefined)?.value ?? 0); } catch { /* no meta */ }
    const sel = ['host_key', 'name', 'path', 'encrypted_value', has('value') ? 'value' : "'' as value", has('expires_utc') ? 'expires_utc' : '0 as expires_utc',
      has('is_secure') ? 'is_secure' : '0 as is_secure', has('is_httponly') ? 'is_httponly' : '0 as is_httponly', has('samesite') ? 'samesite' : '-1 as samesite',
      has('has_expires') ? 'has_expires' : '1 as has_expires', has('top_frame_site_key') ? 'top_frame_site_key' : "'' as top_frame_site_key"].join(', ');
    const st = tc.db.prepare(`select ${sel} from cookies`);
    st.setReadBigInts(true); // Chrome-epoch microseconds exceed 2^53
    for (const r of st.iterate() as Iterable<Record<string, any>>) {
      out.total++;
      if (r.top_frame_site_key) { out.skippedOther++; continue; } // partitioned
      const enc = r.encrypted_value as Uint8Array | null;
      let value: string;
      const sch: Scheme = schemeOf(enc);
      if (sch === 'empty') value = String(r.value ?? '');
      else if (sch === 'v20') { out.skippedV20++; continue; }
      else if ((sch === 'v10' || sch === 'v11') && key) {
        let plain: Buffer | undefined;
        try {
          plain = decryptV10(enc!, key);
          let body: Buffer = plain;
          if (metaVersion >= 24) {
            // DB v24+: the plaintext starts with SHA-256(host_key); only strip it when it really is that hash
            const h = createHash('sha256').update(String(r.host_key)).digest();
            if (plain.length >= 32 && plain.subarray(0, 32).equals(h)) body = plain.subarray(32);
          }
          value = body.toString('utf8');
        } catch { out.skippedOther++; continue; } finally { zero(plain); }
      } else { out.skippedOther++; continue; }
      const persistent = Number(r.has_expires) === 1 && Number(r.expires_utc) > 0;
      const exp = persistent ? Math.floor(Number(r.expires_utc) / 1e6) - CHROME_EPOCH_S : undefined;
      const ss = SAMESITE[Number(r.samesite)];
      out.cookies.push({
        name: String(r.name), value, domain: String(r.host_key).toLowerCase(), path: String(r.path || '/'),
        ...(exp !== undefined ? { expires: exp } : {}), httpOnly: Number(r.is_httponly) === 1, secure: Number(r.is_secure) === 1, ...(ss ? { sameSite: ss } : {}),
      });
    }
    return out;
  } finally { tc.dispose(); }
}

/** Scheme histogram of the encrypted_value column (3-byte prefixes only). */
export function cookieSchemes(file: string, tmpRoot: string): Record<string, number> {
  const tc = openTempCopy(file, tmpRoot);
  try {
    const hist: Record<string, number> = {};
    const cols = tableColumns(tc.db, 'cookies');
    if (!cols?.includes('encrypted_value')) return hist;
    for (const r of tc.db.prepare('select substr(hex(encrypted_value),1,8) as p from cookies').iterate() as Iterable<{ p: string }>) {
      const s = schemeOf(Buffer.from(r.p, 'hex'));
      hist[s] = (hist[s] ?? 0) + 1;
    }
    return hist;
  } finally { tc.dispose(); }
}
