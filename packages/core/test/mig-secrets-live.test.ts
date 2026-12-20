import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecretsAdapter, createDpapi, launchHeadless, type BrowserSession } from '../src/migrate/secrets/index.js';
import { inspectLocalState } from '../src/migrate/secrets/oskey.js';
import { collectPasswordsOffline, loginDataPath, writePasswords } from '../src/migrate/secrets/passwords.js';
import { readOsCryptKey } from '../src/migrate/secrets/oskey.js';
import { collectCookiesOffline, cookieDbPath } from '../src/migrate/secrets/cookies.js';
import type { PasswordEntry } from '../src/migrate/secrets-contract.js';

/**
 * LIVE: real browsers, throwaway user-data-dirs. Simulates a NEW DEVICE: a fresh user-data-dir gets its OWN os_crypt key, so
 * collect(source) -> apply(fresh dir) -> start -> read proves a key-change round trip. Skipped for browsers that are not installed.
 */
const STOCK = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const E148 = 'I:/AdsBrowser/engines/fingerprint-chromium-148.0.7778.215/ungoogled-chromium_148.0.7778.215-1.1_windows_x64/chrome.exe';
const E150 = 'I:/AdsBrowser/engines/fingerprint-chromium-150.0.7871.186/ungoogled-chromium_150.0.7871.186-1.1_windows_x64/chrome.exe';
const BROWSERS: Array<[string, string]> = [['stock Chrome', STOCK], ['engine 148', E148], ['engine 150', E150]];
const win = process.platform === 'win32';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const dirs: string[] = [];
const mk = () => { const d = mkdtempSync(join(tmpdir(), 'abx-mslive-')); dirs.push(d); return d; };
let server: Server | undefined;
afterAll(async () => {
  server?.close();
  for (const d of dirs) for (let i = 0; i < 15; i++) { try { rmSync(d, { recursive: true, force: true }); break; } catch { await sleep(400); } }
});

/** Deep (shadow-piercing) text of a page, via browser-level CDP on a new tab; never Runtime.enable. */
async function pageText(s: BrowserSession, url: string, waitMs = 4000): Promise<string> {
  const t = await s.send<{ targetId: string }>('Target.createTarget', { url });
  const a = await s.send<{ sessionId: string }>('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  await sleep(waitMs);
  const expr = `(() => { const out = []; const walk = (r) => { const tw = document.createTreeWalker(r, NodeFilter.SHOW_TEXT); for (let n = tw.nextNode(); n; n = tw.nextNode()) { const t = n.parentElement && n.parentElement.tagName; if (t !== 'STYLE' && t !== 'SCRIPT') out.push(n.nodeValue); } for (const el of r.querySelectorAll('*')) { if (el.shadowRoot) walk(el.shadowRoot); } }; walk(document); return out.join(' ').replace(/\\s+/g, ' '); })()`;
  const r = await s.send<{ result: { value: string } }>('Runtime.evaluate', { expression: expr, returnByValue: true }, a.sessionId);
  await s.send('Target.closeTarget', { targetId: t.targetId });
  return r.result.value;
}

async function evalOn(s: BrowserSession, url: string, expression: string, waitMs = 3000): Promise<unknown> {
  const t = await s.send<{ targetId: string }>('Target.createTarget', { url });
  const a = await s.send<{ sessionId: string }>('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  await sleep(waitMs);
  const r = await s.send<{ result: { value: unknown } }>('Runtime.evaluate', { expression, returnByValue: true }, a.sessionId);
  await s.send('Target.closeTarget', { targetId: t.targetId });
  return r.result.value;
}

/** Chrome drops rows it cannot decrypt: its list shows the sites, its Password Checkup counts the 2 non-blocked passwords, the blocked one is "declined". */
function expectChromeSees(text: string, origin: string): void {
  expect(text).toContain(origin.replace('http://', ''));
  expect(text).toContain('example.test');
  expect(text).toContain('never.example.test');
  expect(/\b2 passwords checked\b/.test(text)).toBe(true);
}

async function startSite(): Promise<{ origin: string }> {
  server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><form action="/login" method="post"><input id="u" name="user" autocomplete="username"><input id="p" type="password" name="pw" autocomplete="current-password"></form></body></html>');
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

describe.skipIf(!win)('secrets adapter: new-device round trip on real browsers', () => {
  for (const [label, bin] of BROWSERS) {
    it.skipIf(!existsSync(bin))(`${label}: cookies + passwords survive a key change (collect -> apply on a fresh dir)`, async () => {
      const adapter = createSecretsAdapter();
      const dpapi = createDpapi();
      const site = await startSite();
      const src = mk();
      const dst = mk();
      const nowS = Math.floor(Date.now() / 1000);

      // --- build the SOURCE profile the way a browser would: cookies through CDP, flushed by a graceful close
      const s1 = await launchHeadless({ binary: bin, userDataDir: src });
      await s1.send('Storage.setCookies', { cookies: [
        { name: 'sess', value: 'FAKE-cookie-value-1', domain: 'example.test', path: '/', expires: nowS + 86400 * 40, httpOnly: true, secure: true, sameSite: 'Lax' },
        { name: 'dom', value: 'FAKE-cookie-value-2', domain: '.example.test', path: '/a', expires: nowS + 86400 * 40, httpOnly: false, secure: false },
      ] });
      await s1.close();
      // passwords: Chrome's own import UI needs a native file dialog (not automatable), so rows are written with our v10 writer into the
      // browser-created Login Data and then PROVEN readable by Chrome itself below.
      const srcKey = (await readOsCryptKey(src, dpapi))!;
      const pw: PasswordEntry[] = [
        { originUrl: `${site.origin}/login`, signonRealm: `${site.origin}/`, usernameElement: 'user', passwordElement: 'pw', usernameValue: 'alice', password: 'FAKE-pass-alpha', timesUsed: 3, dateCreated: Date.now() - 86400000 },
        { originUrl: 'https://shop.example.test/signin', signonRealm: 'https://shop.example.test/', usernameValue: 'bob@example.test', password: 'FAKE-pässwörd-✓-beta' },
        { originUrl: 'https://never.example.test/', signonRealm: 'https://never.example.test/', usernameValue: '', password: '', blocked: true },
      ];
      expect(writePasswords(loginDataPath(src), pw, srcKey, Date.now())).toBe(3);
      srcKey.fill(0);

      // Chrome itself reads the source rows (a row it cannot decrypt is dropped from its list)
      const s2 = await launchHeadless({ binary: bin, userDataDir: src });
      const listSrc = await pageText(s2, 'chrome://password-manager/passwords');
      await s2.close();
      expectChromeSees(listSrc, site.origin);

      // --- collect from the source
      const progress: string[] = [];
      const payload = await adapter.collect({ profileId: 'p', userDataDir: src, engineBinary: bin, onProgress: (m) => progress.push(m) });
      expect(payload.stats.cookies).toBe(2);
      expect(payload.cookies.find((c) => c.name === 'sess')).toMatchObject({ value: 'FAKE-cookie-value-1', domain: 'example.test', httpOnly: true, secure: true, sameSite: 'lax' });
      expect(payload.cookies.find((c) => c.name === 'dom')).toMatchObject({ domain: '.example.test', path: '/a' });
      expect(payload.passwords.map((p) => p.usernameValue).sort()).toEqual(['', 'alice', 'bob@example.test']);
      expect(payload.passwords.find((p) => p.usernameValue === 'bob@example.test')?.password).toBe('FAKE-pässwörd-✓-beta');
      expect(payload.passwords.find((p) => p.blocked)).toMatchObject({ password: '', blocked: true });
      expect(payload.stats).toMatchObject({ cookies: 2, passwords: 3, skippedPasswords: 0 });
      // a session cookie cannot exist on disk (it dies with the browser): add one to the payload to exercise the persistSessionCookies path
      payload.cookies.push({ name: 'tmp', value: 'FAKE-session-cookie', domain: 'session.example.test', path: '/', httpOnly: false, secure: false });

      // offline v10 fallback agrees with the browser route (cookie DB v24 hash prefix stripped)
      const k = (await readOsCryptKey(src, dpapi))!;
      const off = collectCookiesOffline(cookieDbPath(src)!, k, tmpdir());
      k.fill(0);
      expect(off.cookies.find((c) => c.name === 'sess')?.value).toBe('FAKE-cookie-value-1');
      expect(off.cookies.find((c) => c.name === 'dom')?.value).toBe('FAKE-cookie-value-2');

      // --- apply into a FRESH user-data-dir: a different os_crypt key (the "new PC")
      const res = await adapter.apply({ profileId: 'p', userDataDir: dst, engineBinary: bin, onProgress: (m) => progress.push(m) }, payload);
      expect(res.cookies).toBe(3);
      expect(res.passwords).toBe(3);
      const keyOf = (d: string) => JSON.parse(readFileSync(join(d, 'Local State'), 'utf8')).os_crypt.encrypted_key as string;
      expect(inspectLocalState(dst).hasKey).toBe(true);
      expect(keyOf(dst)).not.toBe(keyOf(src));

      // --- start the destination and read it back with the browser
      const s3 = await launchHeadless({ binary: bin, userDataDir: dst });
      const got = (await s3.send<{ cookies: Array<{ name: string; value: string; expires: number; session: boolean }> }>('Storage.getCookies')).cookies;
      expect(got.find((c) => c.name === 'sess')?.value).toBe('FAKE-cookie-value-1');
      expect(got.find((c) => c.name === 'dom')?.value).toBe('FAKE-cookie-value-2');
      const tmp = got.find((c) => c.name === 'tmp');
      expect(tmp?.value).toBe('FAKE-session-cookie');
      expect(tmp!.expires).toBeGreaterThan(nowS + 29 * 86400); // session cookie got the configured long expiry
      const listDst = await pageText(s3, 'chrome://password-manager/passwords');
      expectChromeSees(listDst, site.origin);
      // autofill is a bonus proof (headless may not run the password manager's autofill): record it, do not require it
      const filled = await evalOn(s3, `${site.origin}/login`, '[document.getElementById("u").value, document.getElementById("p").value]', 4000) as string[];
      console.log(`[mig-secrets-live] ${label}: autofill on the destination ->`, filled[0] ? `username filled (${filled[0].length} chars), password ${filled[1] ? 'filled' : 'not exposed'}` : 'not filled in headless');
      await s3.close();

      // the destination's Login Data is encrypted with ITS key, not the source's
      const dk = (await readOsCryptKey(dst, dpapi))!;
      const back = collectPasswordsOffline(loginDataPath(dst), dk, tmpdir());
      dk.fill(0);
      expect(back.entries.find((p) => p.usernameValue === 'alice')?.password).toBe('FAKE-pass-alpha');
      const wrong = (await readOsCryptKey(src, dpapi))!;
      expect(collectPasswordsOffline(loginDataPath(dst), wrong, tmpdir()).skippedOther).toBeGreaterThanOrEqual(2);
      wrong.fill(0);

      // no secret in any progress message / warning
      const all = JSON.stringify([progress, payload.warnings, res.warnings]);
      for (const secret of ['FAKE-', 'alice', 'bob@']) expect(all).not.toContain(secret);

      // describe() on a real data dir: no secrets, per-type scheme
      const d = await adapter.describe({ userDataDir: dst, engineBinary: bin });
      console.log(`[mig-secrets-live] ${label}: describe cookies=${d.cookies.scheme} passwords=${d.passwords.scheme}`);
      expect(d.cookies.supported && d.passwords.supported).toBe(true);
      expect(JSON.stringify(d)).not.toContain('FAKE-');
    }, 240_000);
  }
});
