import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isBrowserRunning } from '../../engine/chromePrefs.js';
import type { PasswordEntry, SecretsAdapter, SecretsContext, SecretsPayload } from '../secrets-contract.js';
import { launchHeadless } from './browser.js';
import {
  collectCookiesOffline, collectCookiesViaBrowser, cookieDbPath, cookieKeys, cookieSchemes, setCookiesViaBrowser,
} from './cookies.js';
import { zero } from './crypto.js';
import { createDpapi } from './dpapi.js';
import { inspectLocalState, readOsCryptKey } from './oskey.js';
import { collectPasswordsOffline, hasLoginData, loginDataPath, passwordSchemes, writePasswords } from './passwords.js';
import { SecretsError, type BrowserSession, type Cookie, type SecretsAdapterDeps } from './types.js';

export * from './types.js';
export { createDpapi, DPAPI_ARGS, DPAPI_SCRIPT, dpapiChildEnv } from './dpapi.js';
export { decryptV10, encryptV10, schemeOf, chromeUsToUnixMs, unixMsToChromeUs } from './crypto.js';
export { launchHeadless } from './browser.js';

const DAY = 86400;

export function createSecretsAdapter(deps: SecretsAdapterDeps = {}): SecretsAdapter {
  const dpapi = deps.dpapi ?? createDpapi();
  const platform = deps.platform ?? process.platform;
  const launch = deps.launchBrowser ?? launchHeadless;
  const isRunning = deps.isRunning ?? isBrowserRunning;
  const tmpRoot = deps.tmpRoot ?? tmpdir();
  const now = deps.now ?? Date.now;
  const timeouts = { startTimeoutMs: deps.startTimeoutMs, closeTimeoutMs: deps.closeTimeoutMs };

  const guard = (ctx: Pick<SecretsContext, 'userDataDir'>) => {
    if (isRunning(ctx.userDataDir)) throw new SecretsError('browser_running', 'The profile is running: stop it before moving its cookies and passwords');
  };
  const say = (ctx: Pick<SecretsContext, 'onProgress'>, msg: string) => { try { ctx.onProgress?.(msg); } catch { /* progress sinks must not break the transfer */ } };

  /** Run `fn` against a headless engine and always close it (graceful). A failed close is reported, not thrown, once `fn` succeeded. */
  async function withBrowser<T>(ctx: Pick<SecretsContext, 'userDataDir' | 'engineBinary'>, fn: (s: BrowserSession) => Promise<T>): Promise<{ value: T; closeError?: string }> {
    const s = await launch({ binary: ctx.engineBinary, userDataDir: ctx.userDataDir, ...timeouts });
    let value: T;
    try { value = await fn(s); }
    catch (e) { await s.close().catch(() => undefined); throw e; }
    try { await s.close(); return { value }; }
    catch (e) { return { value, closeError: (e as Error).message }; }
  }

  async function keyFor(userDataDir: string): Promise<Buffer | undefined> {
    if (platform !== 'win32') return undefined;
    return readOsCryptKey(userDataDir, dpapi);
  }

  return {
    async collect(ctx) {
      guard(ctx);
      const warnings: string[] = [];
      const stats = { cookies: 0, passwords: 0, skippedCookies: 0, skippedPasswords: 0 };
      let cookies: Cookie[] = [];
      let passwords: PasswordEntry[] = [];

      // ---- cookies: the browser decrypts them itself (v10 and v20); offline v10 decryption is the fallback
      say(ctx, 'Reading cookies');
      let viaBrowser = false;
      try {
        const r = await withBrowser(ctx, (s) => collectCookiesViaBrowser(s));
        cookies = r.value.cookies; stats.skippedCookies += r.value.skipped; warnings.push(...r.value.warnings);
        if (r.closeError) warnings.push('The engine did not close cleanly after reading cookies');
        viaBrowser = true;
      } catch (e) {
        if (e instanceof SecretsError && e.code === 'browser_running') throw e;
        warnings.push('The engine could not be started to read cookies; falling back to offline decryption (v10 only)');
      }
      if (!viaBrowser) {
        const db = cookieDbPath(ctx.userDataDir);
        if (db) {
          let key: Buffer | undefined;
          try {
            key = await keyFor(ctx.userDataDir);
            const off = collectCookiesOffline(db, key, tmpRoot);
            cookies = off.cookies; stats.skippedCookies += off.skippedV20 + off.skippedOther;
            if (off.skippedV20) warnings.push(`${off.skippedV20} cookies use app-bound encryption (v20) and could not be read offline`);
            if (off.skippedOther) warnings.push(`${off.skippedOther} cookies could not be read offline (partitioned, corrupt or key unavailable)`);
          } catch (e) {
            warnings.push(`Offline cookie read failed (${e instanceof SecretsError ? e.message : 'unexpected error'})`);
          } finally { zero(key); }
        } else warnings.push('No cookie database found');
      }
      stats.cookies = cookies.length;

      // ---- passwords: Login Data + the os_crypt key (DPAPI); v20 rows are skipped and counted
      say(ctx, 'Reading saved passwords');
      if (platform !== 'win32') {
        if (hasLoginData(ctx.userDataDir)) warnings.push('Saved passwords are only transferred on Windows (this platform keeps the key in a keyring)');
      } else if (hasLoginData(ctx.userDataDir)) {
        let key: Buffer | undefined;
        try {
          try { key = await keyFor(ctx.userDataDir); } catch (e) { warnings.push(`The password key could not be unlocked (${e instanceof SecretsError ? e.code : 'error'})`); }
          const r = collectPasswordsOffline(loginDataPath(ctx.userDataDir), key, tmpRoot);
          passwords = r.entries; stats.skippedPasswords = r.skippedV20 + r.skippedOther; warnings.push(...r.warnings);
        } catch (e) {
          warnings.push(`Reading saved passwords failed (${e instanceof SecretsError ? e.message : 'unexpected error'})`);
        } finally { zero(key); }
      }
      stats.passwords = passwords.length;
      say(ctx, `Collected ${stats.cookies} cookies and ${stats.passwords} passwords`);
      return { cookies, passwords, warnings, stats };
    },

    async apply(ctx, payload: SecretsPayload) {
      guard(ctx);
      const warnings: string[] = [];
      let appliedCookies = 0;
      let appliedPasswords = 0;

      if (payload.cookies.length) {
        say(ctx, 'Writing cookies');
        const o = { persist: deps.persistSessionCookies !== false, ttl: deps.sessionCookieTtlSeconds ?? 30 * DAY, chunk: Math.max(1, deps.cookieChunkSize ?? 200) };
        const w = await withBrowser(ctx, (s) => setCookiesViaBrowser(s, payload.cookies, { persistSession: o.persist, ttlSeconds: o.ttl, nowMs: now(), chunk: o.chunk }));
        const { result, sent } = w.value;
        if (w.closeError) warnings.push('The engine did not close cleanly after writing cookies');
        if (result.expired) warnings.push(`${result.expired} expired cookies were skipped`);
        if (result.sessionSkipped) warnings.push(`${result.sessionSkipped} session cookies were skipped (persistSessionCookies is off)`);
        if (result.sessionExtended) warnings.push(`${result.sessionExtended} session cookies were given an expiry of ${Math.round(o.ttl / DAY)} days so they survive the browser closing`);
        if (result.rejected) warnings.push(`${result.rejected} cookies were rejected by the browser`);
        appliedCookies = sent.length;
        if (deps.verifyCookies !== false && sent.length) {
          say(ctx, 'Verifying cookies');
          const v = await withBrowser(ctx, (s) => collectCookiesViaBrowser(s));
          const present = cookieKeys(v.value.cookies);
          const missing = sent.filter((c) => !present.has(`${c.domain.toLowerCase()}|${c.path}|${c.name}`)).length;
          if (missing) { appliedCookies = sent.length - missing; warnings.push(`${missing} cookies were not found after re-reading the profile`); }
        }
      }

      if (payload.passwords.length) {
        if (platform !== 'win32') warnings.push('Saved passwords can only be written on Windows; they were skipped');
        else {
          say(ctx, 'Writing saved passwords');
          // the destination must own an os_crypt key + Login Data: let its own engine create them if it never ran
          if (!inspectLocalState(ctx.userDataDir).hasKey || !hasLoginData(ctx.userDataDir)) {
            const b = await withBrowser(ctx, async () => undefined);
            if (b.closeError) warnings.push('The engine did not close cleanly while creating its password store');
          }
          let key: Buffer | undefined;
          try {
            key = await keyFor(ctx.userDataDir);
            if (!key) throw new SecretsError('io', 'The destination has no usable os_crypt key');
            if (!hasLoginData(ctx.userDataDir)) throw new SecretsError('io', 'The destination has no Login Data database');
            const n = writePasswords(loginDataPath(ctx.userDataDir), payload.passwords, key, now());
            say(ctx, 'Verifying saved passwords');
            const back = collectPasswordsOffline(loginDataPath(ctx.userDataDir), key, tmpRoot);
            const have = new Map(back.entries.map((e) => [`${e.signonRealm}\u0000${e.usernameElement ?? ''}\u0000${e.usernameValue}\u0000${e.passwordElement ?? ''}\u0000${e.originUrl}`, e.password]));
            let ok = 0;
            for (const e of payload.passwords) {
              const k = `${e.signonRealm}\u0000${e.usernameElement ?? ''}\u0000${e.usernameValue}\u0000${e.passwordElement ?? ''}\u0000${e.originUrl}`;
              if (have.get(k) === (e.blocked ? '' : e.password)) ok++;
            }
            if (ok < n) warnings.push(`${n - ok} saved passwords did not read back identically after writing`);
            appliedPasswords = ok;
          } finally { zero(key); }
        }
      }
      say(ctx, `Applied ${appliedCookies} cookies and ${appliedPasswords} passwords`);
      return { cookies: appliedCookies, passwords: appliedPasswords, warnings };
    },

    async describe(ctx) {
      const engineOk = !!ctx.engineBinary && existsSync(ctx.engineBinary);
      const ls = inspectLocalState(ctx.userDataDir);
      const cdb = cookieDbPath(ctx.userDataDir);
      const ldb = hasLoginData(ctx.userDataDir) ? loginDataPath(ctx.userDataDir) : undefined;
      const safe = <T>(fn: () => T): T | undefined => { try { return fn(); } catch { return undefined; } };
      const ch = cdb ? safe(() => cookieSchemes(cdb, tmpRoot)) : undefined;
      const ph = ldb ? safe(() => passwordSchemes(ldb, tmpRoot)) : undefined;
      const fmt = (h?: Record<string, number>) => Object.entries(h ?? {}).filter(([k]) => k !== 'empty').map(([k, n]) => `${k}:${n}`).join(', ');
      const schemeName = (h: Record<string, number> | undefined, fresh: string) => {
        const ks = Object.keys(h ?? {}).filter((k) => k !== 'empty');
        return ks.length ? ks.sort().join('+') : fresh;
      };

      const cookies = {
        supported: engineOk,
        scheme: schemeName(ch, ls.hasAppBoundKey ? 'v10+v20 (app-bound)' : 'v10 (os_crypt/DPAPI)'),
        note: !engineOk
          ? 'The engine binary was not found, so its cookies can only be read offline (v10 only).'
          : `Read and written through the engine itself (headless, browser-level CDP), so any scheme works${ch ? ` (found ${fmt(ch) || 'no encrypted values'})` : ''}${ls.hasAppBoundKey ? '; app-bound key present' : ''}.`,
      };
      const v20 = (ph?.v20 ?? 0) > 0;
      const passwords = platform !== 'win32'
        ? { supported: false, scheme: 'v11 (OS keyring)', note: 'Saved passwords are only transferred on Windows (DPAPI).' }
        : {
          supported: true,
          scheme: schemeName(ph, 'v10 (os_crypt/DPAPI)'),
          note: v20
            ? `${ph!.v20} saved passwords use app-bound encryption (v20) and cannot be exported; the others (v10) transfer.`
            : `Decrypted with the profile's DPAPI-protected os_crypt key (Windows user account of this PC) and re-encrypted with the destination's own key${ldb ? ` (found ${fmt(ph) || 'no saved passwords'})` : ''}.`,
        };
      return { cookies, passwords };
    },
  };
}
