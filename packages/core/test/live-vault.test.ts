/**
 * LIVE verification (real installed Chrome/Edge, headless) that the vault is wired into the launcher:
 * plaintext only while running, sealed at rest, data survives a stop/start cycle, crash recovery, tamper refusal.
 * Real Launcher + real Vault + real HTTP API in-process. Skipped when no browser is installed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { browserBin, ev, goto, html, openPage, site, until, killPid, processesWith, type Site } from './live-support.js';
import { startVaultStack, filesContaining, entriesOf, type VStack } from './live-vault-support.js';
import { CdpClient } from '../src/automation/cdp.js';
import type { Vault } from '../src/vault/vault.js';

const d = browserBin ? describe : describe.skip;

const COOKIE_VALUE = 'ck-SECRET-9f3a7c1e5b2d4a60';
const LS_VALUE = 'ls-SECRET-77b1d0aa3c9e4f12';

async function seedSession(ws: string, origin: string, cookieValue = COOKIE_VALUE, lsValue = LS_VALUE) {
  const h = await openPage(ws);
  try {
    await goto(h.page, origin + '/');
    await h.page.send('Network.enable');
    const r = await h.page.send('Network.setCookie', { name: 'session', value: cookieValue, url: origin + '/', expires: Math.floor(Date.now() / 1000) + 86400 * 30 });
    expect(r.success).toBe(true);
    await ev(h.page, `localStorage.setItem('tok', ${JSON.stringify(lsValue)}); 1`);
  } finally { await h.close(); }
}
async function readSession(ws: string, origin: string) {
  const h = await openPage(ws);
  try {
    await goto(h.page, origin + '/');
    return await ev<{ cookie: string; ls: string | null }>(h.page, `({ cookie: document.cookie, ls: localStorage.getItem('tok') })`);
  } finally { await h.close(); }
}

d('live: vault wired into the launcher', () => {
  let s: VStack; let A: Site;
  const ids: string[] = [];
  beforeAll(async () => {
    A = await site((_q, r) => html(r, '<html><body>vault</body></html>'));
    s = await startVaultStack();
  }, 60000);
  afterAll(async () => { await s?.destroy(); await A?.close(); }, 90000);

  const runDir = (id: string) => join(s.dir, 'run', id);
  const plain = (id: string) => s.store.userDataDir(id);
  // plaintext removal is rename -> shred -> delete: wait for the renamed "<id>.rm-*" tree to disappear too
  const runGone = (id: string) => !existsSync(runDir(id)) && !readdirSync(join(s.dir, 'run')).some((n) => n.startsWith(id));
  const sealed = (id: string) => join(s.dir, 'vault', `${id}.abxv`);
  const stopAndWait = async (id: string) => {
    const t0 = Date.now();
    const r = await s.call('POST', `/profiles/${id}/stop`, {});
    expect(r.s).toBe(200);
    await until('run dir gone (sealed)', () => runGone(id), 150000, 250);
    return Date.now() - t0;
  };

  it('enable via API -> start -> cookie+localStorage -> stop: nothing in plaintext, sealed file has no secrets; restart decrypts', async () => {
    const id = await s.newProfile('vlt', 31); ids.push(id);
    // some pre-existing plaintext in the plain dir proves migration on enable
    mkdirSync(plain(id), { recursive: true });
    writeFileSync(join(plain(id), 'pre-existing.txt'), 'PRE-EXISTING-PLAINTEXT-MARKER');

    const en = await s.call('POST', `/profiles/${id}/vault`, { enabled: true });
    expect(en.s, JSON.stringify(en.j)).toBe(200);
    expect(en.j.enabled).toBe(true);
    expect(existsSync(sealed(id))).toBe(true);
    expect(entriesOf(plain(id))).toEqual([]);                       // migration removed the plaintext
    expect(filesContaining(s.dir, ['PRE-EXISTING-PLAINTEXT-MARKER'])).toEqual([]);

    const info = await s.start(id);
    // while running: the browser uses run/<id>, NOT profiles-data/<id>
    expect(existsSync(runDir(id))).toBe(true);
    const procs = await processesWith(s.dir);
    const main = procs.find((p) => p.pid === info.pid)!;
    expect(main, 'launcher pid is a live process').toBeTruthy();
    expect(main.cmd).toContain(runDir(id));
    expect(main.cmd).not.toContain(plain(id));
    expect(existsSync(join(runDir(id), 'pre-existing.txt'))).toBe(true); // migrated data was decrypted for this run
    expect((await s.call('GET', '/vault/status')).j.profiles.find((p: any) => p.id === id).open).toBe(true);

    await seedSession(info.wsEndpoint, A.origin);
    const ms = await stopAndWait(id);
    console.log(`[vault] POST /stop -> run dir sealed+removed after ${ms} ms total`);

    // at rest
    expect(existsSync(runDir(id))).toBe(false);
    expect(entriesOf(plain(id))).toEqual([]);
    expect(existsSync(sealed(id))).toBe(true);
    const blob = readFileSync(sealed(id));
    expect(blob.includes(Buffer.from(COOKIE_VALUE))).toBe(false);
    expect(blob.includes(Buffer.from(LS_VALUE))).toBe(false);
    expect(blob.includes(Buffer.from('PRE-EXISTING-PLAINTEXT-MARKER'))).toBe(false);
    // and nowhere else under the data dir either (also catches stray plaintext copies)
    expect(filesContaining(s.dir, [COOKIE_VALUE, LS_VALUE, 'PRE-EXISTING-PLAINTEXT-MARKER'])).toEqual([]);
    const st = (await s.call('GET', '/vault/status')).j;
    expect(st.needsAttention).toEqual([]);
    expect(st.profiles.find((p: any) => p.id === id)).toMatchObject({ enabled: true, sealed: true, open: false });
    expect(await until('no browser left', async () => ((await processesWith(s.dir)).length === 0), 20000, 200)).toBe(true);

    // start again: data decrypted correctly
    const i2 = await s.start(id);
    const got = await readSession(i2.wsEndpoint, A.origin);
    expect(got.cookie).toContain(`session=${COOKIE_VALUE}`);
    expect(got.ls).toBe(LS_VALUE);
    await stopAndWait(id);
    expect(entriesOf(plain(id))).toEqual([]);
  }, 400000);

  it('abrupt kill of the exact browser PID: the launcher exit hook re-seals the plaintext', async () => {
    const id = ids[0]!;
    const info = await s.start(id);
    expect(existsSync(runDir(id))).toBe(true);
    await killPid(info.pid);                                          // terminate the exact PID we got from the launcher (tree)
    await until('launcher noticed exit', () => !s.launcher.status(id).running, 20000, 100);
    await until('run dir re-sealed after abrupt kill', () => runGone(id), 30000, 100);
    expect(entriesOf(plain(id))).toEqual([]);
    expect(filesContaining(s.dir, [COOKIE_VALUE, LS_VALUE])).toEqual([]);
    // still startable afterwards, and the previously sealed session is intact
    const i2 = await s.start(id);
    const got = await readSession(i2.wsEndpoint, A.origin);
    expect(got.ls).toBe(LS_VALUE);
    await stopAndWait(id);
  }, 300000);

  it('crash (launcher never re-seals): leftover run/<id> is re-sealed by recover() on restart with new Vault/store instances', async () => {
    const dir = s.dir;
    await s.shutdown();                                                // release the first stack (keeps dir)
    // stack whose launcher vault drops afterStop == the launcher process died before it could seal
    const noSeal = (v: Vault) => new Proxy(v, { get: (t, k, r) => (k === 'afterStop' ? async () => ({ sealed: false, plaintextRemoved: false, bytes: 0 }) : Reflect.get(t, k, r)) });
    const s2 = await startVaultStack({ dir, launcherVault: noSeal });
    const id = ids[0]!;
    try {
      const info = await s2.start(id);
      const run = join(dir, 'run', id);
      expect(existsSync(run)).toBe(true);
      writeFileSync(join(run, 'crash-marker.txt'), 'CRASH-MARKER-PLAINTEXT');
      await killPid(info.pid);
      await until('process gone', async () => ((await processesWith(dir)).length === 0), 20000, 200);
      await new Promise((r) => setTimeout(r, 500));
      expect(existsSync(run), 'plaintext left behind by the crash').toBe(true);
      expect(filesContaining(run, ['CRASH-MARKER-PLAINTEXT']).length).toBe(1);
    } finally { await s2.shutdown(); }

    // "restart": brand-new store + Vault instances over the same dir
    const s3 = await startVaultStack({ dir, recover: true });
    try {
      expect(s3.recovered!.resealed).toContain(id);
      expect(s3.recovered!.failed).toEqual([]);
      expect(existsSync(join(dir, 'run', id))).toBe(false);
      expect(filesContaining(dir, ['CRASH-MARKER-PLAINTEXT', COOKIE_VALUE, LS_VALUE])).toEqual([]);
      expect((await s3.call('GET', '/vault/status')).j.needsAttention).toEqual([]);
      const info = await s3.start(id);
      expect(readFileSync(join(dir, 'run', id, 'crash-marker.txt'), 'utf8')).toBe('CRASH-MARKER-PLAINTEXT'); // recovered content decrypts
      const got = await readSession(info.wsEndpoint, A.origin);
      expect(got.ls).toBe(LS_VALUE);
      await s3.call('POST', `/profiles/${id}/stop`, {});
      await until('sealed', () => !existsSync(join(dir, 'run', id)), 30000, 100);
    } finally { await s3.shutdown(); }
  }, 400000);

  it('a tampered sealed file makes start fail: no browser, no empty profile, ciphertext untouched; restoring it works', async () => {
    const dir = s.dir;
    const s4 = await startVaultStack({ dir, recover: true });
    try {
      const id = ids[0]!;
      const file = join(dir, 'vault', `${id}.abxv`);
      const orig = readFileSync(file);
      const bad = Buffer.from(orig); bad[Math.floor(bad.length / 2)] ^= 0xff;
      writeFileSync(file, bad);
      const r = await s4.call('POST', `/profiles/${id}/start`, { headless: true });
      expect(r.s, JSON.stringify(r.j)).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(r.j)).not.toContain(dir);                 // no path leak
      expect(s4.launcher.status(id).running).toBe(false);
      expect(await processesWith(dir)).toEqual([]);                   // nothing was spawned
      expect(existsSync(join(dir, 'run', id))).toBe(false);           // no half-opened / empty plaintext profile
      expect(existsSync(join(dir, 'run', `${id}.opening`))).toBe(false);
      expect(entriesOf(s4.store.userDataDir(id))).toEqual([]);
      expect(readFileSync(file).equals(bad)).toBe(true);              // the (tampered) sealed file was not replaced by an empty one
      // truncated file too
      writeFileSync(file, orig.subarray(0, Math.floor(orig.length / 2)));
      const r2 = await s4.call('POST', `/profiles/${id}/start`, { headless: true });
      expect(r2.s).toBeGreaterThanOrEqual(400);
      expect(await processesWith(dir)).toEqual([]);
      // restore: starts again with the original data
      writeFileSync(file, orig);
      const info = await s4.start(id);
      expect((await readSession(info.wsEndpoint, A.origin)).ls).toBe(LS_VALUE);
      await s4.call('POST', `/profiles/${id}/stop`, {});
      await until('sealed', () => !existsSync(join(dir, 'run', id)), 30000, 100);
    } finally { await s4.shutdown(); }
  }, 400000);

  it('disable via API restores plaintext into profiles-data and removes the sealed file; data still there', async () => {
    const dir = s.dir;
    const s5 = await startVaultStack({ dir, recover: true });
    try {
      const id = ids[0]!;
      const off = await s5.call('POST', `/profiles/${id}/vault`, { enabled: false });
      expect(off.s, JSON.stringify(off.j)).toBe(200);
      expect(existsSync(join(dir, 'vault', `${id}.abxv`))).toBe(false);
      expect(entriesOf(s5.store.userDataDir(id)).length).toBeGreaterThan(0);
      const info = await s5.start(id);
      expect(existsSync(join(dir, 'run', id))).toBe(false);          // plain profile again: no run dir
      expect((await readSession(info.wsEndpoint, A.origin)).ls).toBe(LS_VALUE);
      await s5.call('POST', `/profiles/${id}/stop`, {});
    } finally { await s5.shutdown(); }
  }, 300000);
});

d('live: control - does a plain (non-vault) profile keep a fresh cookie across API stop/start?', () => {
  let s: VStack; let A: Site;
  beforeAll(async () => { A = await site((_q, r) => html(r, '<html><body>c</body></html>')); s = await startVaultStack(); }, 60000);
  afterAll(async () => { await s?.destroy(); await A?.close(); }, 90000);
  it('cookie + localStorage set over CDP survive POST /stop then /start', async () => {
    const id = await s.newProfile('plain', 51);
    const info = await s.start(id);
    await seedSession(info.wsEndpoint, A.origin);
    const t0 = Date.now();
    expect((await s.call('POST', `/profiles/${id}/stop`, {})).s).toBe(200);
    console.log(`[plain] stop took ${Date.now() - t0} ms`);
    const i2 = await s.start(id);
    const got = await readSession(i2.wsEndpoint, A.origin);
    expect(got.ls).toBe(LS_VALUE);
    expect(got.cookie, 'fresh cookie lost across stop (browser force-killed before the cookie DB flushed?)').toContain(COOKIE_VALUE);
    await s.call('POST', `/profiles/${id}/stop`, {});
  }, 120000);
  it('(diagnostic) with a graceful CDP Browser.close first, the same cookie survives -> root cause is the forced kill', async () => {
    const id = await s.newProfile('plain-graceful', 52);
    const info = await s.start(id);
    await seedSession(info.wsEndpoint, A.origin);
    const c = await CdpClient.connect(info.wsEndpoint);
    await c.send('Browser.close').catch(() => undefined);
    await until('browser exited', () => !s.launcher.status(id).running, 30000, 100);
    const i2 = await s.start(id);
    const got = await readSession(i2.wsEndpoint, A.origin);
    expect(got.cookie).toContain(COOKIE_VALUE);
    expect(got.ls).toBe(LS_VALUE);
    await s.call('POST', `/profiles/${id}/stop`, {});
  }, 120000);
});
