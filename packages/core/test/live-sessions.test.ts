/**
 * LIVE session bundles: export-sessions (includeData) from a profile holding a logged-in-like cookie + localStorage,
 * import into a completely fresh store/data dir (different master password), start the imported profile on the real
 * browser and confirm the session is there. Covers a vaulted and a plain source profile. Skipped without a browser.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserBin, ev, goto, html, openPage, site, until, type Site } from './live-support.js';
import { startVaultStack, filesContaining, type VStack } from './live-vault-support.js';

const d = browserBin ? describe : describe.skip;
const PW = 'bundle-password-1';

async function seed(ws: string, origin: string, cookie: string, ls: string) {
  const h = await openPage(ws);
  try {
    await goto(h.page, origin + '/');
    await h.page.send('Network.enable');
    const r = await h.page.send('Network.setCookie', { name: 'sid', value: cookie, url: origin + '/', expires: Math.floor(Date.now() / 1000) + 86400 * 30 });
    expect(r.success).toBe(true);
    await ev(h.page, `localStorage.setItem('auth', ${JSON.stringify(ls)}); 1`);
  } finally { await h.close(); }
}
async function read(ws: string, origin: string) {
  const h = await openPage(ws);
  try { await goto(h.page, origin + '/'); return await ev<{ cookie: string; ls: string | null }>(h.page, `({ cookie: document.cookie, ls: localStorage.getItem('auth') })`); }
  finally { await h.close(); }
}

d('live: session bundles (export includeData -> import into a fresh store -> start)', () => {
  let A: Site; let tmp: string;
  const stacks: VStack[] = [];
  beforeAll(async () => { A = await site((_q, r) => html(r, '<html><body>s</body></html>')); tmp = mkdtempSync(join(tmpdir(), 'abx-bundle-')); }, 30000);
  afterAll(async () => { for (const s of stacks) await s.destroy(); await A?.close(); try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } }, 120000);

  for (const vaulted of [true, false]) {
    it(`${vaulted ? 'vaulted' : 'plain'} source profile: cookie + localStorage travel through the bundle`, async () => {
      const COOKIE = `SID-${vaulted ? 'v' : 'p'}-0a1b2c3d4e5f6071`, LS = `AUTH-${vaulted ? 'v' : 'p'}-9988776655aa`;
      const src = await startVaultStack({ exportDir: tmp }); stacks.push(src);
      const id = await src.newProfile('sess-src', 41, { notes: 'n' });
      if (vaulted) expect((await src.call('POST', `/profiles/${id}/vault`, { enabled: true })).s).toBe(200);
      const info = await src.start(id);
      await seed(info.wsEndpoint, A.origin, COOKIE, LS);
      expect((await src.call('POST', `/profiles/${id}/stop`, {})).s).toBe(200);
      await until('stopped + sealed', () => !src.launcher.status(id).running && !existsSync(join(src.dir, 'run', id)), 40000, 200);

      const out = join(tmp, `sess-${vaulted ? 'v' : 'p'}.abxs`);
      const ex = await src.call('POST', '/export-sessions', { ids: [id], password: PW, path: out, includeData: true });
      expect(ex.s, JSON.stringify(ex.j)).toBe(200);
      expect(ex.j.withData).toContain(id);
      const blob = readFileSync(out);
      expect(blob.includes(Buffer.from(COOKIE))).toBe(false);          // bundle is encrypted
      expect(blob.includes(Buffer.from(LS))).toBe(false);
      expect((await src.call('POST', '/export-sessions', { ids: [id], password: PW, path: out, includeData: true })).s).toBe(409); // no silent overwrite

      // fresh store, fresh data dir, different master password
      const dst = await startVaultStack({ exportDir: tmp, password: 'another-master-pw' }); stacks.push(dst);
      const bad = await dst.call('POST', '/import-sessions', { path: out, password: 'wrong-password-x' });
      expect(bad.s).toBeGreaterThanOrEqual(400);
      expect(dst.store.list().length).toBe(0);                         // wrong password imports nothing
      const imp = await dst.call('POST', '/import-sessions', { path: out, password: PW });
      expect(imp.s, JSON.stringify(imp.j)).toBe(200);
      expect(imp.j.created.length).toBe(1);
      const nid = imp.j.created[0].id as string;
      expect(imp.j.errors).toEqual([]);

      const i2 = await dst.start(nid);
      const got = await read(i2.wsEndpoint, A.origin);
      expect(got.cookie).toContain(`sid=${COOKIE}`);
      expect(got.ls).toBe(LS);
      expect((await dst.call('POST', `/profiles/${nid}/stop`, {})).s).toBe(200);
      await until('stopped', () => !dst.launcher.status(nid).running, 30000, 200);
      if (vaulted) expect(filesContaining(src.dir, [COOKIE, LS])).toEqual([]);
    }, 240000);
  }
});
