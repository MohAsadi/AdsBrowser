import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { exportBundle, exportBundleAsync, importBundle, importBundleAsync } from '../src/data/bundle.js';
import { checkPassword, checkPasswordAsync, hashPassword, hashPasswordAsync } from '../src/features/password.js';
import { deriveKey, deriveKeyScryptAsync } from '../src/store/crypto.js';
import { ProfileStore } from '../src/store/profileStore.js';

const profile: any = { id: 'p1', name: 'One', tags: ['a'], fingerprint: { seed: 1, os: 'windows' }, createdAt: 1 };

/** Run fn while a 10ms ticker records the largest gap between ticks. */
async function maxTickGap(fn: () => Promise<unknown> | unknown): Promise<number> {
  let last = Date.now(); let max = 0;
  const t = setInterval(() => { const n = Date.now(); max = Math.max(max, n - last); last = n; }, 10);
  await new Promise((r) => setTimeout(r, 40)); // let the ticker warm up
  last = Date.now();
  try { await fn(); } finally { clearInterval(t); }
  return Math.max(max, Date.now() - last);
}

describe('async KDF byte-compatibility', () => {
  it('deriveKeyScryptAsync equals deriveKey', async () => {
    const salt = randomBytes(16);
    expect((await deriveKeyScryptAsync('pw-1234567', salt)).equals(deriveKey('pw-1234567', salt))).toBe(true);
  });

  it('bundles cross-verify between sync and async paths', async () => {
    const a = exportBundle([profile], 'correct horse');
    const b = await exportBundleAsync([profile], 'correct horse');
    expect(importBundle(b, 'correct horse').profiles[0]!.id).toBe('p1');
    expect((await importBundleAsync(a, 'correct horse')).profiles[0]!.id).toBe('p1');
    expect((await importBundleAsync(b, 'correct horse')).profiles[0]!.name).toBe('One');
    await expect(importBundleAsync(a, 'wrong')).rejects.toMatchObject({ code: 'auth-failed' });
    await expect(importBundleAsync(Buffer.from('nope-nope-nope-nope-nope-nope-nope-nope-nope'), 'x')).rejects.toMatchObject({ code: 'bad-format' });
    await expect(exportBundleAsync([profile], '')).rejects.toMatchObject({ code: 'bad-password' });
  });

  it('profile passwords cross-verify between sync and async paths', async () => {
    const s = hashPassword('hunter22');
    const a = await hashPasswordAsync('hunter22');
    expect(await checkPasswordAsync(s, 'hunter22')).toBe(true);
    expect(checkPassword(a, 'hunter22')).toBe(true);
    expect(await checkPasswordAsync(s, 'nope')).toBe(false);
    expect(await checkPasswordAsync(s, undefined)).toBe(false);
  });

  it('ProfileStore async password methods interoperate with sync ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'abx-akdf-'));
    const store = new ProfileStore(dir, 'master', { kdf: 'scrypt' } as any);
    try {
      const p = store.create({ name: 'x', tags: [], fingerprint: { seed: 1, os: 'windows' } } as any);
      await store.setPasswordAsync(p.id, 'asyncpass1');
      expect(store.verifyPassword(p.id, 'asyncpass1')).toBe(true);
      expect(await store.verifyPasswordAsync(p.id, 'asyncpass1')).toBe(true);
      expect(await store.verifyPasswordAsync(p.id, 'bad')).toBe(false);
      store.setPassword(p.id, 'syncpass22', 'asyncpass1');
      expect(await store.verifyPasswordAsync(p.id, 'syncpass22')).toBe(true);
      await expect(store.removePasswordAsync(p.id, 'bad')).rejects.toThrow();
      await store.removePasswordAsync(p.id, 'syncpass22');
      expect(store.isPasswordProtected(p.id)).toBe(false);
      expect(await store.verifyPasswordAsync(p.id)).toBe(true);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('event-loop lag', () => {
  it('async bundle export keeps the loop responsive; sync export does not', async () => {
    const asyncGap = await maxTickGap(() => exportBundleAsync([profile], 'lag-test-password'));
    expect(asyncGap).toBeLessThan(200);
    const syncGap = await maxTickGap(() => exportBundle([profile], 'lag-test-password'));
    // scrypt N=2^15 takes well over the 10ms tick; the synchronous path starves the ticker for its whole duration.
    expect(syncGap).toBeGreaterThan(asyncGap);
  });

  it('async import and password check keep the loop responsive', async () => {
    const buf = await exportBundleAsync([profile], 'lag-test-password');
    expect(await maxTickGap(() => importBundleAsync(buf, 'lag-test-password'))).toBeLessThan(200);
    const lock = await hashPasswordAsync('lockpass1');
    expect(await maxTickGap(() => checkPasswordAsync(lock, 'lockpass1'))).toBeLessThan(200);
  });
});
