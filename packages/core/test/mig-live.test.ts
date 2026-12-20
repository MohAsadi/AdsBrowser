/**
 * LIVE (real installed Chrome/Edge, headless; skipped without one): a persistent cookie + localStorage + a saved password travel through
 * a real .abxmove (REAL secrets adapter loaded by the default loader) into a SECOND throwaway data dir via merge import, and are present
 * when the imported profile is started there.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { browserBin, ev, goto, html, openPage, site, type Site } from './live-support.js';
import { startVaultStack, type VStack } from './live-vault-support.js';
import { createSecretsAdapter } from '../src/migrate/secrets/index.js';
import { setSecretsAdapterLoader } from '../src/api/ext-migrate.js';

const d = browserBin ? describe : describe.skip;
const PASS = 'live move passphrase 2026';
const COOKIE = 'ck-LIVE-9f3a7c1e5b2d';
const LS = 'ls-LIVE-77b1d0aa3c9e';
const PW = 'pw-LIVE-secret-4411';

d('live: move file round trip on stock Chrome', () => {
  let A: VStack, B: VStack; let site_: Site; let idA: string;
  const exportA = () => join(A.dir, 'exports');
  beforeAll(async () => {
    setSecretsAdapterLoader(undefined); // the real default loader (dynamic import of migrate/secrets)
    site_ = await site((_q, r) => html(r, '<html><body>move</body></html>'));
    A = await startVaultStack();
    B = await startVaultStack();
  }, 90000);
  afterAll(async () => { await A?.destroy(); await B?.destroy(); await site_?.close(); }, 120000);

  it('adapter loads and reports support', async () => {
    const info = await A.call('GET', '/migrate/info');
    expect(info.j.secrets.available).toBe(true);
  });

  it('cookie + localStorage (CDP) and a saved password survive export -> merge import -> start', async () => {
    idA = await A.newProfile('LiveMove', 21);
    const { wsEndpoint } = await A.start(idA);
    const h = await openPage(wsEndpoint);
    try {
      await goto(h.page, site_.origin + '/');
      await h.page.send('Network.enable');
      const r = await h.page.send('Network.setCookie', { name: 'session', value: COOKIE, url: site_.origin + '/', expires: Math.floor(Date.now() / 1000) + 86400 * 30 });
      expect(r.success).toBe(true);
      await ev(h.page, `localStorage.setItem('tok', ${JSON.stringify(LS)}); 1`);
    } finally { await h.close(); }
    expect((await A.call('POST', `/profiles/${idA}/stop`, {})).s).toBe(200);
    // seed a saved password with the real adapter (profile stopped), as if the user had saved it in Chrome
    const ad = createSecretsAdapter();
    const ctx = { profileId: idA, userDataDir: A.store.userDataDir(idA), engineBinary: browserBin! };
    await ad.apply(ctx, { cookies: [], passwords: [{ originUrl: site_.origin + '/', signonRealm: site_.origin + '/', usernameValue: 'alice', password: PW, dateCreated: Date.now() }], warnings: [], stats: { cookies: 0, passwords: 1, skippedCookies: 0, skippedPasswords: 0 } });

    const ex = await A.call('POST', '/migrate/export', { ids: [idA], path: 'live.abxmove', password: PASS, wait: true });
    expect(ex.s, JSON.stringify(ex.j)).toBe(200);
    expect(ex.j.secrets.cookies).toBeGreaterThanOrEqual(1);
    expect(ex.j.secrets.passwords).toBe(1);
    expect(JSON.stringify(ex.j)).not.toContain(PW);

    mkdirSync(join(B.dir, 'exports'), { recursive: true });
    copyFileSync(join(exportA(), 'live.abxmove'), join(B.dir, 'exports', 'in.abxmove'));
    const im = await B.call('POST', '/migrate/import', { path: 'in.abxmove', password: PASS, mode: 'merge', wait: true, options: { profiles: 'all' } });
    expect(im.s, JSON.stringify(im.j)).toBe(200);
    const rep = im.j.profiles[0];
    expect(rep.status, JSON.stringify(rep)).toBe('ok');
    expect(rep.secrets?.applied).toBe(true);
    const idB = rep.newId as string;
    expect(idB).not.toBe(idA);

    const st = await B.start(idB);
    const hb = await openPage(st.wsEndpoint);
    try {
      await goto(hb.page, site_.origin + '/');
      const seen = await ev<{ cookie: string; ls: string | null }>(hb.page, `({ cookie: document.cookie, ls: localStorage.getItem('tok') })`);
      expect(seen.cookie).toContain(`session=${COOKIE}`);
      expect(seen.ls).toBe(LS);
    } finally { await hb.close(); }
    expect((await B.call('POST', `/profiles/${idB}/stop`, {})).s).toBe(200);
    // the password is readable again on the "new PC" through the adapter
    const got = await ad.collect({ profileId: idB, userDataDir: B.store.userDataDir(idB), engineBinary: browserBin! });
    expect(got.passwords.some((p) => p.usernameValue === 'alice' && p.password === PW)).toBe(true);
    expect(existsSync(join(B.store.userDataDir(idB), 'Local State'))).toBe(true);
  }, 240000);
});
