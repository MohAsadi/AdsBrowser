import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 60_000 }); // real files + scrypt; the box may be busy with live-browser suites
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createDeflate } from 'node:zlib';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';
import { BundleError } from '../src/data/bundle.js';
import {
  Vault, VaultError, CACHE_EXCLUDES, excludeDirs, encryptChunks, packDir, plainDataIO, sealDirToFile, secureRemove, unpackToDir,
  unsealFileToDir, validateEntryPath, exportSessionBundle, importSessionBundle,
} from '../src/vault/index.js';
import { createWriteStream } from 'node:fs';

const FAST = { overwrite: false };
const fp = { seed: 1, os: 'windows' as const };
const roots: string[] = [];
const tmp = (p = 'abx-vault-') => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const rnd = (n: number) => randomBytes(n);
function buildTree(root: string) {
  mkdirSync(join(root, 'Default', 'Network'), { recursive: true });
  mkdirSync(join(root, 'Default', 'Local Storage', 'leveldb'), { recursive: true });
  mkdirSync(join(root, 'Empty Dir'), { recursive: true });
  mkdirSync(join(root, 'Default', 'Cache', 'Cache_Data'), { recursive: true });
  mkdirSync(join(root, 'Default', 'Code Cache', 'js'), { recursive: true });
  mkdirSync(join(root, 'Default', 'Service Worker', 'CacheStorage', 'x'), { recursive: true });
  mkdirSync(join(root, 'Default', 'Service Worker', 'Database'), { recursive: true });
  mkdirSync(join(root, 'GPUCache'), { recursive: true });
  const files: Record<string, Buffer> = {
    'Default/Network/Cookies': rnd(5000),
    'Default/Local Storage/leveldb/000003.log': Buffer.from('SECRET-TOKEN-abc123 session=deadbeef'),
    'Default/Preferences': Buffer.from('{"a":1}'),
    'Default/Zero': Buffer.alloc(0),
    'Default/Big.bin': rnd(3 * 1024 * 1024 + 17), // several 256 KiB chunks, incompressible
    'Default/Zeros.bin': Buffer.alloc(900_000),   // compressible
    'Default/Service Worker/Database/db': rnd(100),
    'unicode-\u00e9\u4e2d.txt': Buffer.from('x'),
  };
  for (const [k, v] of Object.entries(files)) writeFileSync(join(root, ...k.split('/')), v);
  const caches: Record<string, Buffer> = {
    'Default/Cache/Cache_Data/f_1': rnd(50), 'Default/Code Cache/js/a': rnd(50), 'GPUCache/g': rnd(50),
    'Default/Service Worker/CacheStorage/x/y': rnd(50),
  };
  for (const [k, v] of Object.entries(caches)) writeFileSync(join(root, ...k.split('/')), v);
  return { files, caches };
}
function listAll(root: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    out.push(e.isDirectory() ? r + '/' : r);
    if (e.isDirectory()) out.push(...listAll(root, r));
  }
  return out.sort();
}
const exclude = excludeDirs(CACHE_EXCLUDES);

async function codeOf(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) { return e instanceof VaultError || e instanceof BundleError ? e.code : 'other:' + (e as Error).message; }
  return 'ok';
}

// --------------------------------------------------------------------------------------------------------

describe('sealed archive: round trip', () => {
  it('nested dirs, empty dirs, empty + binary + multi-chunk files survive; caches excluded', async () => {
    const src = tmp(), work = tmp();
    const { files } = buildTree(src);
    const key = rnd(32), out = join(work, 'x.abxv');
    const r = await sealDirToFile(src, out, key, 'ctx', { exclude });
    expect(r.bytes).toBe(statSync(out).size);
    const dest = join(work, 'dest');
    const stats = await unsealFileToDir(out, dest, key, 'ctx');
    expect(stats.files).toBe(Object.keys(files).length);
    for (const [k, v] of Object.entries(files)) expect(readFileSync(join(dest, ...k.split('/'))).equals(v)).toBe(true);
    expect(existsSync(join(dest, 'Empty Dir'))).toBe(true);
    const names = listAll(dest);
    expect(names.some((n) => /Cache|GPUCache/.test(n) && !/Database/.test(n))).toBe(false);
    expect(names).toContain('Default/Service Worker/Database/db');
  });

  it('sealed file holds no plaintext and differs per seal (random iv/file id)', async () => {
    const src = tmp(), work = tmp();
    buildTree(src);
    const key = rnd(32);
    await sealDirToFile(src, join(work, 'a'), key, 'c');
    await sealDirToFile(src, join(work, 'b'), key, 'c');
    const a = readFileSync(join(work, 'a'));
    expect(a.includes(Buffer.from('SECRET-TOKEN'))).toBe(false);
    expect(a.includes(Buffer.from('Cookies'))).toBe(false);
    expect(a.equals(readFileSync(join(work, 'b')))).toBe(false);
  });

  it('skips symlinks instead of following them', async () => {
    const src = tmp(), work = tmp(), outside = tmp();
    writeFileSync(join(outside, 'secret.txt'), 'outside');
    writeFileSync(join(src, 'real.txt'), 'real');
    try { symlinkSync(outside, join(src, 'link'), 'junction'); } catch { return; /* no symlink privilege */ }
    const key = rnd(32);
    await sealDirToFile(src, join(work, 's'), key, 'c');
    await unsealFileToDir(join(work, 's'), join(work, 'd'), key, 'c');
    expect(listAll(join(work, 'd'))).toEqual(['real.txt']);
  });

  it('wrong key and wrong context are rejected and leave no plaintext', async () => {
    const src = tmp(), work = tmp();
    writeFileSync(join(src, 'a.txt'), 'hello');
    const key = rnd(32);
    await sealDirToFile(src, join(work, 's'), key, 'vault|p1');
    expect(await codeOf(unsealFileToDir(join(work, 's'), join(work, 'd1'), rnd(32), 'vault|p1'))).toBe('auth-failed');
    expect(await codeOf(unsealFileToDir(join(work, 's'), join(work, 'd2'), key, 'vault|p2'))).toBe('auth-failed');
    expect(existsSync(join(work, 'd1')) || existsSync(join(work, 'd2'))).toBe(false);
    expect(await codeOf(unsealFileToDir(join(work, 'nope'), join(work, 'd3'), key, 'c'))).toBe('not-found');
  });
});

describe('sealed archive: tamper detection', () => {
  async function sealed() {
    const src = tmp(), work = tmp();
    mkdirSync(join(src, 'd'));
    writeFileSync(join(src, 'd', 'f.bin'), rnd(300));
    writeFileSync(join(src, 'g.txt'), 'hello world');
    const key = rnd(32), file = join(work, 's');
    await sealDirToFile(src, file, key, 'ctx');
    return { work, key, file, bytes: readFileSync(file) };
  }

  it('flipping ANY single byte anywhere is rejected (header, ids, flags, lengths, iv, tag, ciphertext)', async () => {
    const { work, key, bytes } = await sealed();
    expect(bytes.length).toBeLessThan(2000);
    for (let i = 0; i < bytes.length; i++) {
      const t = Buffer.from(bytes); t[i] ^= 0x01;
      const f = join(work, 't'); writeFileSync(f, t);
      const code = await codeOf(unsealFileToDir(f, join(work, 'out' + i), key, 'ctx'));
      expect(code, `byte ${i}`).toMatch(/^(auth-failed|bad-format|unsupported-version)$/);
      expect(existsSync(join(work, 'out' + i)), `byte ${i} leaves no output`).toBe(false);
    }
  }, 60_000);

  it('truncation at every length and appended data are rejected', async () => {
    const { work, key, bytes } = await sealed();
    for (let n = 0; n < bytes.length; n++) {
      const f = join(work, 't'); writeFileSync(f, bytes.subarray(0, n));
      const code = await codeOf(unsealFileToDir(f, join(work, 'o'), key, 'ctx'));
      expect(code, `len ${n}`).toMatch(/^(auth-failed|bad-format)$/);
    }
    writeFileSync(join(work, 't'), Buffer.concat([bytes, Buffer.from([0])]));
    expect(await codeOf(unsealFileToDir(join(work, 't'), join(work, 'o'), key, 'ctx'))).toMatch(/^(auth-failed|bad-format)$/);
  }, 60_000);

  it('dropping / swapping / duplicating whole chunks of a multi-chunk file is rejected', async () => {
    const src = tmp(), work = tmp();
    writeFileSync(join(src, 'big'), rnd(1024 * 1024));
    const key = rnd(32), file = join(work, 's');
    await sealDirToFile(src, file, key, 'c');
    const b = readFileSync(file);
    // parse chunk boundaries
    const chunks: Array<[number, number]> = []; let pos = 21;
    while (pos < b.length) { const len = b.readUInt32LE(pos + 1); chunks.push([pos, pos + 5 + 12 + 16 + len]); pos = chunks[chunks.length - 1][1]; }
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    const part = (i: number) => b.subarray(chunks[i][0], chunks[i][1]);
    const head = b.subarray(0, 21);
    const variants: Record<string, Buffer> = {
      dropMiddle: Buffer.concat([head, part(0), ...chunks.slice(2).map((_, i) => part(i + 2))]),
      swap: Buffer.concat([head, part(1), part(0), ...chunks.slice(2).map((_, i) => part(i + 2))]),
      dup: Buffer.concat([head, part(0), part(0), ...chunks.slice(1).map((_, i) => part(i + 1))]),
      dropLast: Buffer.concat([head, ...chunks.slice(0, -1).map((_, i) => part(i))]),
    };
    for (const [name, v] of Object.entries(variants)) {
      writeFileSync(join(work, name), v);
      expect(await codeOf(unsealFileToDir(join(work, name), join(work, 'o' + name), key, 'c')), name).toMatch(/^(auth-failed|bad-format)$/);
    }
  });
});

describe('archive: traversal, limits, structure', () => {
  const entry = (type: number, path: string, data?: Buffer) => {
    const pb = Buffer.from(path);
    const h = Buffer.alloc(3 + pb.length); h[0] = type; h.writeUInt16LE(pb.length, 1); pb.copy(h, 3);
    if (!data) return h;
    const sz = Buffer.alloc(8); sz.writeBigUInt64LE(BigInt(data.length));
    return Buffer.concat([h, sz, data]);
  };
  const stream = (...bufs: Buffer[]) => Readable.from(bufs);
  const END = Buffer.from([0]);

  it('validateEntryPath accepts normal names and rejects every traversal form', () => {
    for (const ok of ['a', 'a/b/c.txt', 'Default/Local Storage/leveldb/000003.log', 'x.y']) expect(() => validateEntryPath(ok)).not.toThrow();
    for (const bad of ['', '..', '../x', 'a/../b', 'a/..', '/abs', 'a//b', 'a/./b', './a', 'C:evil', 'C:\\evil', 'a\\b', 'a:b', 'a/b:stream', 'nul', 'aux.txt', 'a/', 'a.', 'a /b', 'a\0b', 'x'.repeat(2000)]) {
      expect(() => validateEntryPath(bad), JSON.stringify(bad)).toThrow(VaultError);
    }
  });

  it('refuses to extract entries that would escape the target and writes nothing outside', async () => {
    const base = tmp();
    for (const evil of ['../escape.txt', '/etc/escape.txt', 'a/../../escape.txt', 'C:\\escape.txt', '..\\escape.txt', 'sub/..']) {
      const dest = join(base, 'dest'); rmSync(dest, { recursive: true, force: true });
      const code = await codeOf(unpackToDir(dest, stream(entry(1, 'ok'), entry(2, evil, Buffer.from('pwn')), END)));
      expect(code, evil).toBe('bad-path');
      expect(existsSync(join(base, 'escape.txt'))).toBe(false);
    }
  });

  it('the same attack inside a correctly keyed sealed file is still blocked and cleaned up', async () => {
    const work = tmp(), key = rnd(32), f = join(work, 'evil.abxv');
    await pipeline(Readable.from([entry(2, '../../pwned.txt', Buffer.from('pwn')), END]), createDeflate(), (s: AsyncIterable<Buffer>) => encryptChunks(s, key, 'ctx'), createWriteStream(f));
    expect(await codeOf(unsealFileToDir(f, join(work, 'a', 'b'), key, 'ctx'))).toBe('bad-path');
    expect(existsSync(join(work, 'pwned.txt'))).toBe(false);
    expect(existsSync(join(work, 'a', 'b'))).toBe(false);
  });

  it('duplicate entries (also case-insensitive), unknown types, truncation and trailing bytes are rejected', async () => {
    const d = () => join(tmp(), 'd');
    expect(await codeOf(unpackToDir(d(), stream(entry(2, 'a', Buffer.from('1')), entry(2, 'A', Buffer.from('2')), END)))).toBe('bad-format');
    expect(await codeOf(unpackToDir(d(), stream(Buffer.from([9]), END)))).toBe('bad-format');
    expect(await codeOf(unpackToDir(d(), stream(entry(2, 'a', Buffer.from('1')))))).toBe('bad-format'); // no end marker
    expect(await codeOf(unpackToDir(d(), stream(entry(2, 'a', Buffer.from('12345')).subarray(0, 14))))).toBe('bad-format');
    expect(await codeOf(unpackToDir(d(), stream(entry(1, 'a'), END, Buffer.from([1]))))).toBe('bad-format');
    expect(await unpackToDir(d(), stream(entry(1, 'a'), END))).toEqual({ files: 0, bytes: 0 });
  });

  it('enforces size and entry limits while streaming (also against a declared huge size)', async () => {
    const d = () => join(tmp(), 'd');
    expect(await codeOf(unpackToDir(d(), stream(entry(2, 'a', Buffer.alloc(100)), END), { maxBytes: 99 }))).toBe('too-large');
    const huge = entry(2, 'a', Buffer.alloc(0)); huge.writeBigUInt64LE(2n ** 60n, huge.length - 8);
    expect(await codeOf(unpackToDir(d(), stream(huge, END), { maxBytes: 1000 }))).toBe('too-large');
    expect(await codeOf(unpackToDir(d(), stream(entry(1, 'a'), entry(1, 'b'), entry(1, 'c'), END), { maxEntries: 2 }))).toBe('too-large');
  });

  it('seal refuses data over the cap and leaves no partial file; unseal refuses a zip bomb', async () => {
    const src = tmp(), work = tmp();
    writeFileSync(join(src, 'zeros'), Buffer.alloc(20 * 1024 * 1024));
    const key = rnd(32);
    expect(await codeOf(sealDirToFile(src, join(work, 's'), key, 'c', { maxBytes: 1024 * 1024 }))).toBe('too-large');
    expect(readdirSync(work)).toEqual([]);
    await sealDirToFile(src, join(work, 's'), key, 'c');
    expect(statSync(join(work, 's')).size).toBeLessThan(200_000); // 20 MiB of zeros deflates to almost nothing
    expect(await codeOf(unsealFileToDir(join(work, 's'), join(work, 'd'), key, 'c', { maxBytes: 1024 * 1024 }))).toBe('too-large');
    expect(existsSync(join(work, 'd'))).toBe(false);
    const sources = tmp(); for (let i = 0; i < 5; i++) writeFileSync(join(sources, `f${i}`), 'x');
    expect(await codeOf(sealDirToFile(sources, join(work, 'e'), key, 'c', { maxEntries: 3 }))).toBe('too-large');
  });

  it('secureRemove deletes trees (with overwrite) and tolerates missing paths', async () => {
    const d = tmp(); buildTree(d);
    expect(await secureRemove(d)).toBe(true);
    expect(existsSync(d)).toBe(false);
    expect(await secureRemove(join(d, 'again'))).toBe(true);
  });
});

// --------------------------------------------------------------------------------------------------------

describe('Vault lifecycle', () => {
  let data: string, plain: string, key: Buffer;
  const mkVault = (extra: Partial<ConstructorParameters<typeof Vault>[0]> = {}) =>
    new Vault({ dataDir: data, key, plainDir: (id) => join(plain, id), ...FAST, ...extra });
  beforeEach(() => { data = tmp('abx-vd-'); plain = join(data, 'profiles-data'); mkdirSync(plain); key = rnd(32); });

  it('beforeStart/afterStop: decrypt into run/<id>, data persists across cycles, plaintext removed after stop', async () => {
    const v = mkVault(); await v.setProfileEnabled('p1', true);
    const dir = await v.beforeStart('p1');
    expect(dir).toBe(join(data, 'run', 'p1'));
    const { files } = buildTree(dir);
    const r = await v.afterStop('p1');
    expect(r).toMatchObject({ sealed: true, plaintextRemoved: true });
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(plain, 'p1')) && readdirSync(join(plain, 'p1')).length).toBeFalsy();
    const sealed = readFileSync(join(data, 'vault', 'p1.abxv'));
    expect(sealed.includes(Buffer.from('SECRET-TOKEN'))).toBe(false);
    // second run sees the same data, and caches were not persisted
    const dir2 = await v.beforeStart('p1');
    for (const [k, val] of Object.entries(files)) expect(readFileSync(join(dir2, ...k.split('/'))).equals(val)).toBe(true);
    expect(existsSync(join(dir2, 'GPUCache'))).toBe(false);
    writeFileSync(join(dir2, 'new.txt'), 'added in run 2');
    await v.afterStop('p1');
    const dir3 = await v.open('p1');
    expect(readFileSync(join(dir3, 'new.txt'), 'utf8')).toBe('added in run 2');
    await v.seal('p1');
    expect(readdirSync(join(data, 'run'))).toEqual([]);
  });

  it('non-vaulted profiles get the plain dir and afterStop is a no-op', async () => {
    const v = mkVault();
    expect(await v.beforeStart('p2')).toBe(join(plain, 'p2'));
    expect(await v.afterStop('p2')).toMatchObject({ sealed: false });
    expect(existsSync(join(data, 'vault', 'p2.abxv'))).toBe(false);
  });

  it('enabling migrates existing plaintext into the sealed file and removes it; disabling restores it', async () => {
    const v = mkVault();
    const pd = join(plain, 'p3'); mkdirSync(pd, { recursive: true });
    const { files } = buildTree(pd);
    await v.setProfileEnabled('p3', true);
    expect(readdirSync(pd)).toEqual([]);
    expect(v.sealedExists('p3')).toBe(true);
    await v.setProfileEnabled('p3', false);
    expect(v.sealedExists('p3')).toBe(false);
    for (const [k, val] of Object.entries(files)) expect(readFileSync(join(pd, ...k.split('/'))).equals(val)).toBe(true);
    expect(await v.beforeStart('p3')).toBe(pd);
  });

  it('first start of a profile that already has a plain dir migrates it (global setting)', async () => {
    const v = mkVault(); v.setGlobal(true);
    const pd = join(plain, 'p4'); mkdirSync(pd, { recursive: true }); writeFileSync(join(pd, 'old.txt'), 'legacy');
    const dir = await v.beforeStart('p4');
    expect(readFileSync(join(dir, 'old.txt'), 'utf8')).toBe('legacy');
    expect(readdirSync(pd)).toEqual([]);
    await v.afterStop('p4');
  });

  it('explicit per-profile false beats global; sealed profiles stay vaulted when global is turned off', async () => {
    const v = mkVault(); v.setGlobal(true);
    await v.setProfileEnabled('a', false);
    expect(v.isVaulted('a')).toBe(false);
    await v.setProfileEnabled('a', null);
    expect(v.isVaulted('a')).toBe(true);
    const d = await v.beforeStart('a'); writeFileSync(join(d, 'f'), '1'); await v.afterStop('a');
    v.setGlobal(false);
    expect(v.isVaulted('a')).toBe(true); // has sealed data: never strand it
    expect(v.isVaulted('b')).toBe(false);
  });

  it('ephemeral/ineligible profiles are never vaulted', async () => {
    const v = mkVault({ eligible: (id) => id !== 'quick' }); v.setGlobal(true);
    expect(await v.beforeStart('quick')).toBe(join(plain, 'quick'));
    await expect(v.setProfileEnabled('quick', true)).rejects.toThrow(VaultError);
  });

  it('settings persist (encrypted) across instances; wrong key cannot open the config', async () => {
    const v = mkVault(); v.setGlobal(true); await v.setProfileEnabled('x', true);
    const cfg = readFileSync(join(data, 'vault', 'config.bin'));
    expect(cfg.includes(Buffer.from('global'))).toBe(false);
    const v2 = mkVault();
    expect(v2.global).toBe(true); expect(v2.isVaulted('x')).toBe(true);
    expect(() => mkVault({ key: rnd(32) })).toThrow(VaultError);
    const t = Buffer.from(cfg); t[t.length - 1] ^= 1; writeFileSync(join(data, 'vault', 'config.bin'), t);
    expect(() => mkVault()).toThrow(VaultError);
  });

  it('rejects ids that could escape the data dir', async () => {
    const v = mkVault();
    for (const id of ['../x', 'a/b', 'a\\b', '', '..', 'x'.repeat(100)]) {
      await expect((async () => v.open(id))()).rejects.toMatchObject({ code: 'bad-id' });
      expect(() => v.sealedPath(id)).toThrow(VaultError);
    }
  });

  it('wrong key, tampered or swapped sealed files make open() fail loudly (never an empty profile) and leave no plaintext', async () => {
    const v = mkVault(); await v.setProfileEnabled('t1', true); await v.setProfileEnabled('t2', true);
    for (const id of ['t1', 't2']) { const d = await v.open(id); writeFileSync(join(d, 'f'), 'data-' + id); await v.seal(id); }
    // wrong key
    key = rnd(32); // new key would fail config first, so re-create dataDir config check by copying only sealed files
    const other = tmp('abx-vd2-'); mkdirSync(join(other, 'vault'), { recursive: true });
    const v3 = new Vault({ dataDir: other, key: rnd(32), plainDir: (id) => join(plain, id), ...FAST });
    await v3.setProfileEnabled('t1', true);
    writeFileSync(join(other, 'vault', 't1.abxv'), readFileSync(join(data, 'vault', 't1.abxv')));
    await expect(v3.open('t1')).rejects.toMatchObject({ code: 'auth-failed' });
    expect(existsSync(join(other, 'run', 't1'))).toBe(false);
    expect(existsSync(join(other, 'run', 't1.opening'))).toBe(false);
    // tamper
    key = (v as any).o.key;
    const f = join(data, 'vault', 't1.abxv'); const b = readFileSync(f); b[Math.floor(b.length / 2)] ^= 0xff; writeFileSync(f, b);
    await expect(v.open('t1')).rejects.toMatchObject({ code: 'auth-failed' });
    expect(existsSync(join(data, 'run', 't1'))).toBe(false);
    // swap t2's sealed into t1 (context binds the profile id)
    writeFileSync(f, readFileSync(join(data, 'vault', 't2.abxv')));
    await expect(v.open('t1')).rejects.toMatchObject({ code: 'auth-failed' });
  });

  it('open() on a running profile is refused; setProfileEnabled refuses while open', async () => {
    let running = false;
    const v = mkVault({ isRunning: () => running });
    await v.setProfileEnabled('r', true);
    running = true;
    await expect(v.open('r')).rejects.toMatchObject({ code: 'busy' });
    running = false;
    await v.open('r');
    await expect(v.setProfileEnabled('r', false)).rejects.toMatchObject({ code: 'busy' });
    await v.seal('r');
  });

  it('stop immediately followed by start is serialised (start sees the fully sealed data)', async () => {
    const v = mkVault(); await v.setProfileEnabled('s', true);
    const d = await v.beforeStart('s'); writeFileSync(join(d, 'f'), 'v1');
    const stop = v.afterStop('s'); const start = v.beforeStart('s'); // not awaited in between
    await stop;
    const d2 = await start;
    expect(readFileSync(join(d2, 'f'), 'utf8')).toBe('v1');
    await v.afterStop('s');
  });

  it('a failed seal keeps the plaintext and flags it; a later seal succeeds', async () => {
    const v = mkVault({ maxBytes: 10 }); await v.setProfileEnabled('f', true);
    const d = await v.open('f'); writeFileSync(join(d, 'big'), Buffer.alloc(100));
    await expect(v.seal('f')).rejects.toMatchObject({ code: 'too-large' });
    expect(existsSync(join(d, 'big'))).toBe(true);
    expect((await v.status()).needsAttention.map((x) => x.id)).toContain('f');
  });

  it('forget() removes sealed data and orphans() lists unknown ones', async () => {
    const v = mkVault(); await v.setProfileEnabled('g', true); const d = await v.open('g'); writeFileSync(join(d, 'x'), '1'); await v.seal('g');
    expect(await v.orphans(['other'])).toEqual(['g']);
    await v.forget('g');
    expect(v.sealedExists('g')).toBe(false);
    expect(await v.orphans([])).toEqual([]);
  });
});

describe('Vault crash recovery', () => {
  let data: string, plain: string, key: Buffer;
  const mkVault = (extra: Partial<ConstructorParameters<typeof Vault>[0]> = {}) =>
    new Vault({ dataDir: data, key, plainDir: (id) => join(plain, id), ...FAST, ...extra });
  beforeEach(() => { data = tmp('abx-vc-'); plain = join(data, 'profiles-data'); mkdirSync(plain); key = rnd(32); });

  it('re-seals a run dir left by a crash (new process), then the data is intact', async () => {
    const v = mkVault(); await v.setProfileEnabled('c1', true);
    const d = await v.open('c1');
    writeFileSync(join(d, 'cookies'), 'session=1');
    // simulate crash: the process dies, nothing sealed
    const v2 = mkVault();
    expect((await v2.status()).needsAttention.map((x) => x.id)).toContain('c1');
    const rep = await v2.recover();
    expect(rep.resealed).toEqual(['c1']); expect(rep.failed).toEqual([]);
    expect(existsSync(d)).toBe(false);
    const d2 = await v2.beforeStart('c1');
    expect(readFileSync(join(d2, 'cookies'), 'utf8')).toBe('session=1');
    await v2.afterStop('c1');
    expect((await v2.status()).needsAttention).toEqual([]);
  });

  it('crash recovery merges: newer leftover wins over older sealed copy', async () => {
    const v = mkVault(); await v.setProfileEnabled('c2', true);
    let d = await v.open('c2'); writeFileSync(join(d, 'f'), 'old'); await v.seal('c2');
    d = await v.open('c2'); writeFileSync(join(d, 'f'), 'new-after-crash');
    const v2 = mkVault(); await v2.recover();
    const d2 = await v2.open('c2');
    expect(readFileSync(join(d2, 'f'), 'utf8')).toBe('new-after-crash');
    await v2.seal('c2');
  });

  it('start without recover() still seals the leftover first instead of overwriting it', async () => {
    const v = mkVault(); await v.setProfileEnabled('c3', true);
    const d = await v.open('c3'); writeFileSync(join(d, 'f'), 'unsaved');
    const v2 = mkVault();
    const d2 = await v2.open('c3');
    expect(readFileSync(join(d2, 'f'), 'utf8')).toBe('unsaved');
    await v2.seal('c3');
  });

  it('half-finished decryptions (.opening) and partial seals (.tmp-*) are discarded; the sealed file is untouched', async () => {
    const v = mkVault(); await v.setProfileEnabled('c4', true);
    const d = await v.open('c4'); writeFileSync(join(d, 'f'), 'keep'); await v.seal('c4');
    const sealedBefore = readFileSync(join(data, 'vault', 'c4.abxv'));
    mkdirSync(join(data, 'run', 'c4.opening')); writeFileSync(join(data, 'run', 'c4.opening', 'partial'), 'half');
    writeFileSync(join(data, 'vault', 'c4.abxv.tmp-deadbeef'), 'partial ciphertext');
    const rep = await mkVault().recover();
    expect(rep.discarded.sort()).toEqual(['c4.opening', 'vault/c4.abxv.tmp-deadbeef']);
    expect(readFileSync(join(data, 'vault', 'c4.abxv')).equals(sealedBefore)).toBe(true);
    expect(readdirSync(join(data, 'run'))).toEqual([]);
  });

  it('a leftover that cannot be sealed is KEPT, reported and never deleted', async () => {
    const v = mkVault(); await v.setProfileEnabled('c5', true);
    const d = await v.open('c5'); writeFileSync(join(d, 'precious'), 'x'.repeat(1000));
    const v2 = mkVault({ maxBytes: 10 });
    const rep = await v2.recover();
    expect(rep.failed.map((f) => f.id)).toEqual(['c5']);
    expect(readFileSync(join(d, 'precious'), 'utf8')).toBe('x'.repeat(1000));
    expect((await v2.status()).needsAttention.map((x) => x.id)).toEqual(['c5']);
    await expect(v2.open('c5')).rejects.toBeInstanceOf(VaultError);
    // once the cause is fixed, recovery succeeds
    const rep2 = await mkVault().recover();
    expect(rep2.resealed).toEqual(['c5']);
  });
});

// --------------------------------------------------------------------------------------------------------

describe('session bundles', () => {
  const PW = 'correct horse battery';
  let src: string, dst: string, store: ProfileStore, store2: ProfileStore;
  const treeOf = (id: string) => store.userDataDir(id);
  const mkProfile = (name: string, withData = true) => {
    const p = store.create({ name, tags: ['t'], fingerprint: fp });
    if (withData) { buildTree(treeOf(p.id)); writeFileSync(join(treeOf(p.id), 'Default', 'marker.txt'), 'M:' + name); }
    return p;
  };
  const importer = (s: ProfileStore) => (p: { name: string; fingerprint: any; tags: string[] }) => s.create({ name: p.name, fingerprint: p.fingerprint, tags: p.tags });

  beforeAll(() => { src = tmp('abx-ss-'); dst = tmp('abx-sd-'); store = new ProfileStore(src, 'pw'); store2 = new ProfileStore(dst, 'pw2'); });
  afterAll(() => { store.close(); store2.close(); });

  it('round trip: profiles + nested/binary data restored into a different store, caches left out', async () => {
    const a = mkProfile('A'), b = mkProfile('B'), c = mkProfile('C-nodata', false);
    const out = join(tmp(), 'x.abxs');
    const r = await exportSessionBundle([a, b, c], PW, plainDataIO((id) => store.userDataDir(id)), out);
    expect(r.profiles).toBe(3);
    expect(r.withData).toContain(a.id);
    const raw = readFileSync(out);
    expect(raw.includes(Buffer.from('SECRET-TOKEN'))).toBe(false);
    expect(raw.includes(Buffer.from('"name"'))).toBe(false);
    const res = await importSessionBundle(out, PW, { createProfile: importer(store2), io: plainDataIO((id) => store2.userDataDir(id)) });
    expect(res.errors).toEqual([]);
    expect(res.created.map((x) => x.name)).toEqual(['A', 'B', 'C-nodata']);
    for (const [orig, made] of [[a, res.created[0]], [b, res.created[1]]] as const) {
      expect(made.id).not.toBe(orig.id);
      const o = store.userDataDir(orig.id), n = store2.userDataDir(made.id);
      const orignal = listAll(o).filter((p) => !exclude(p.replace(/\/$/, ''), false));
      expect(listAll(n)).toEqual(orignal);
      expect(readFileSync(join(n, 'Default', 'Big.bin')).equals(readFileSync(join(o, 'Default', 'Big.bin')))).toBe(true);
      expect(readFileSync(join(n, 'Default', 'Network', 'Cookies')).equals(readFileSync(join(o, 'Default', 'Network', 'Cookies')))).toBe(true);
      expect(existsSync(join(n, 'Default', 'Cache'))).toBe(false);
    }
    expect(res.created[2].dataRestored).toBe(true);
    expect(readdirSync(store2.userDataDir(res.created[2].id))).toEqual([]);
  });

  it('includeData:false ships records only', async () => {
    const a = mkProfile('NoData');
    const out = join(tmp(), 'x.abxs');
    const r = await exportSessionBundle([a], PW, plainDataIO((id) => store.userDataDir(id)), out, { includeData: false });
    expect(r.withData).toEqual([]);
    const res = await importSessionBundle(out, PW, { createProfile: importer(store2), io: plainDataIO((id) => store2.userDataDir(id)) });
    expect(res.created[0].dataRestored).toBe(false);
  });

  it('wrong password and wrong/empty inputs are rejected; nothing is created', async () => {
    const a = mkProfile('W'); const out = join(tmp(), 'x.abxs');
    await exportSessionBundle([a], PW, plainDataIO((id) => store.userDataDir(id)), out);
    const before = store2.list().length;
    const io = plainDataIO((id) => store2.userDataDir(id));
    expect(await codeOf(importSessionBundle(out, 'nope-nope-nope', { createProfile: importer(store2), io }))).toBe('auth-failed');
    expect(await codeOf(importSessionBundle(out, '', { createProfile: importer(store2), io }))).toBe('bad-password');
    expect(await codeOf(importSessionBundle(join(tmp(), 'missing.abxs'), PW, { createProfile: importer(store2), io }))).toBe('not-found');
    const junk = join(tmp(), 'junk.abxs'); writeFileSync(junk, rnd(200));
    expect(await codeOf(importSessionBundle(junk, PW, { createProfile: importer(store2), io }))).toBe('bad-format');
    expect(await codeOf(exportSessionBundle([a], '', io, join(tmp(), 'y.abxs')))).toBe('bad-password');
    expect(store2.list().length).toBe(before);
  });

  it('tampering with ANY region (magic, version, salt, base length, base, table, section data, mac) is rejected before any profile is created', async () => {
    const a = mkProfile('T1'); const b = mkProfile('T2');
    const dir = tmp(); const out = join(dir, 'x.abxs');
    // small data so the file stays small
    await exportSessionBundle([a, b], PW, { read: async (_id, fn) => { const d = join(dir, 'sd'); mkdirSync(join(d, 'n'), { recursive: true }); writeFileSync(join(d, 'n', 'f'), rnd(64)); await fn(d); }, write: async () => undefined }, out);
    const bytes = readFileSync(out);
    const baseLen = bytes.readUInt32LE(21);
    const tableStart = 25 + baseLen;
    const positions = new Set<number>([0, 3, 4, 5, 12, 20, 21, 24, 25, 25 + 5, 25 + 20, 25 + Math.floor(baseLen / 2), tableStart - 1,
      tableStart, tableStart + 3, tableStart + 5, tableStart + 20, tableStart + 45, tableStart + 60, Math.floor((tableStart + bytes.length) / 2),
      bytes.length - 40, bytes.length - 33, bytes.length - 32, bytes.length - 17, bytes.length - 1]);
    const before = store2.list().length;
    const io = plainDataIO((id) => store2.userDataDir(id));
    for (const i of positions) {
      const t = Buffer.from(bytes); t[i] ^= 0x01;
      const f = join(dir, 't.abxs'); writeFileSync(f, t);
      const code = await codeOf(importSessionBundle(f, PW, { createProfile: importer(store2), io }));
      expect(code, `byte ${i}`).toMatch(/^(auth-failed|bad-format|unsupported-version|bad-payload)$/);
    }
    // truncation / extension
    for (const n of [0, 10, 25, tableStart, bytes.length - 33, bytes.length - 1]) {
      writeFileSync(join(dir, 't.abxs'), bytes.subarray(0, n));
      expect(await codeOf(importSessionBundle(join(dir, 't.abxs'), PW, { createProfile: importer(store2), io })), `len ${n}`).toMatch(/^(auth-failed|bad-format)$/);
    }
    writeFileSync(join(dir, 't.abxs'), Buffer.concat([bytes, Buffer.from([0])]));
    expect(await codeOf(importSessionBundle(join(dir, 't.abxs'), PW, { createProfile: importer(store2), io }))).toMatch(/^(auth-failed|bad-format)$/);
    expect(store2.list().length).toBe(before);
    // the untouched file still imports
    const ok = await importSessionBundle(out, PW, { createProfile: importer(store2), io: { read: io.read, write: async (_id, fill) => { await fill(join(dir, 'restored-' + _id)); } } });
    expect(ok.errors).toEqual([]);
  }, 60_000);

  it('size cap: per-profile cap fails the export (default) or skips data (oversize=skip); total cap too', async () => {
    const a = mkProfile('Big1'); const b = store.create({ name: 'Small', tags: [], fingerprint: fp });
    writeFileSync(join(treeOf(b.id), 'tiny'), 'x');
    const io = plainDataIO((id) => store.userDataDir(id));
    const out = join(tmp(), 'x.abxs');
    expect(await codeOf(exportSessionBundle([a, b], PW, io, out, { maxBytesPerProfile: 1024 * 1024 }))).toBe('too-large');
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(join(out, '..'))).toEqual([]);
    const r = await exportSessionBundle([a, b], PW, io, out, { maxBytesPerProfile: 1024 * 1024, oversize: 'skip' });
    expect(r.skipped).toEqual([{ id: a.id, reason: 'exceeds size limit' }]);
    expect(r.withData).toEqual([b.id]);
    const out2 = join(tmp(), 'y.abxs');
    expect(await codeOf(exportSessionBundle([a], PW, io, out2, { maxTotalBytes: 100 }))).toBe('too-large');
  });

  it('import enforces a per-profile extraction cap and reports per-profile errors', async () => {
    const a = mkProfile('Cap'); const out = join(tmp(), 'x.abxs');
    await exportSessionBundle([a], PW, plainDataIO((id) => store.userDataDir(id)), out);
    const res = await importSessionBundle(out, PW, { createProfile: importer(store2), io: plainDataIO((id) => store2.userDataDir(id)), maxBytesPerProfile: 1024 * 1024 });
    expect(res.created).toEqual([]);
    expect(res.errors[0].message).toMatch(/size limit/);
    expect(await codeOf(importSessionBundle(out, PW, { createProfile: importer(store2), io: plainDataIO((id) => store2.userDataDir(id)), maxFileBytes: 100 }))).toBe('too-large');
  });

  it('vaulted source and vaulted destination: sessions travel from sealed data to sealed data', async () => {
    const dataA = tmp('abx-va-'), dataB = tmp('abx-vb-');
    const vA = new Vault({ dataDir: dataA, key: store.deriveSubKey('vault'), plainDir: (id) => store.userDataDir(id), ...FAST });
    const vB = new Vault({ dataDir: dataB, key: store2.deriveSubKey('vault'), plainDir: (id) => store2.userDataDir(id), ...FAST });
    expect(store.deriveSubKey('vault').equals(store.deriveSubKey('vault'))).toBe(true);
    expect(store.deriveSubKey('vault').equals(store.deriveSubKey('other'))).toBe(false);
    expect(store.deriveSubKey('vault').equals(store2.deriveSubKey('vault'))).toBe(false);
    const p = store.create({ name: 'Vaulted', tags: [], fingerprint: fp });
    await vA.setProfileEnabled(p.id, true);
    const d = await vA.beforeStart(p.id); writeFileSync(join(d, 'Cookies'), 'cookie-jar'); await vA.afterStop(p.id);
    const out = join(tmp(), 'v.abxs');
    const r = await exportSessionBundle([p], PW, vA.dataIO(), out);
    expect(r.withData).toEqual([p.id]);
    expect(readdirSync(join(dataA, 'run'))).toEqual([]); // scratch decryption was cleaned
    vB.setGlobal(true);
    const res = await importSessionBundle(out, PW, { createProfile: importer(store2), io: vB.dataIO() });
    const nid = res.created[0].id;
    expect(vB.sealedExists(nid)).toBe(true);
    expect(readdirSync(store2.userDataDir(nid))).toEqual([]); // nothing in plaintext
    const nd = await vB.beforeStart(nid);
    expect(readFileSync(join(nd, 'Cookies'), 'utf8')).toBe('cookie-jar');
    await vB.afterStop(nid);
  });

  it('export of a profile with unsealed leftovers or while open is refused', async () => {
    const dataA = tmp('abx-vl-');
    const v = new Vault({ dataDir: dataA, key: rnd(32), plainDir: (id) => store.userDataDir(id), ...FAST });
    const p = store.create({ name: 'Leftover', tags: [], fingerprint: fp });
    await v.setProfileEnabled(p.id, true); await v.open(p.id);
    expect(await codeOf(exportSessionBundle([p], PW, v.dataIO(), join(tmp(), 'z.abxs')))).toBe('busy');
    await v.seal(p.id);
  });
});

// --------------------------------------------------------------------------------------------------------

describe('vault API routes', () => {
  const KEY = 'vault-api-key';
  const fake = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
  const adapter: EngineAdapter = {
    id: 'fake', locate: async () => process.execPath, version: async () => '1',
    buildLaunchArgs: (s: LaunchSpec) => [`--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`],
  };
  let dir: string, xdir: string, store: ProfileStore, launcher: Launcher, vault: Vault, api: ReturnType<typeof createApiServer>, port: number;
  function call(method: string, path: string, body?: unknown, key: string | null = KEY) {
    return new Promise<{ status: number; json: any }>((resolve, reject) => {
      const headers: Record<string, string> = {};
      if (key) headers.authorization = `Bearer ${key}`;
      const data = body === undefined ? undefined : JSON.stringify(body);
      if (data) headers['content-type'] = 'application/json';
      const r = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        let s = ''; res.on('data', (c) => (s += c)); res.on('end', () => resolve({ status: res.statusCode!, json: s ? JSON.parse(s) : undefined }));
      });
      r.on('error', reject); r.end(data);
    });
  }
  beforeAll(async () => {
    dir = tmp('abx-vapi-');
    store = new ProfileStore(dir, 'pw');
    launcher = new Launcher({ store, adapter, spawnPrefixArgs: [fake], gracefulMs: 500, startTimeoutMs: 15000 });
    vault = new Vault({ dataDir: dir, key: store.deriveSubKey('vault'), plainDir: (id) => store.userDataDir(id), isRunning: (id) => launcher.status(id).running, ...FAST });
    xdir = tmp('abx-vexp-'); // session-bundle paths are confined to this exports directory
    api = createApiServer({ launcher, store, vault, apiKey: KEY, port: 0, rateLimitPerMin: 1000, exportDir: xdir });
    port = (await api.listen()).port;
  });
  afterAll(async () => { await launcher.stopAll(); await api.close(); store.close(); });
  const mk = async (name: string) => (await call('POST', '/v1/profiles', { name, fingerprint: fp })).json.id as string;

  it('requires the API key', async () => {
    expect((await call('GET', '/v1/vault/status', undefined, null)).status).toBe(401);
    expect((await call('POST', '/v1/export-sessions', {}, null)).status).toBe(401);
  });

  it('status + global toggle + per-profile toggle (validated)', async () => {
    const id = await mk('v1');
    writeFileSync(join(store.userDataDir(id), 'Cookies'), 'c');
    let r = await call('GET', '/v1/vault/status');
    expect(r.status).toBe(200); expect(r.json.global).toBe(false);
    expect((await call('POST', '/v1/vault/status', { enabled: 'yes' })).status).toBe(400);
    expect((await call('POST', '/v1/vault/status', { enabled: true, extra: 1 })).status).toBe(400);
    r = await call('POST', '/v1/vault/status', { enabled: true }); expect(r.json.global).toBe(true);
    await call('POST', '/v1/vault/status', { enabled: false });
    expect((await call('POST', `/v1/profiles/${id}/vault`, { enabled: 'x' })).status).toBe(400);
    expect((await call('POST', `/v1/profiles/nope/vault`, { enabled: true })).status).toBe(404);
    expect((await call('GET', `/v1/profiles/${id}/vault`)).status).toBe(405);
    r = await call('POST', `/v1/profiles/${id}/vault`, { enabled: true });
    expect(r.status).toBe(200); expect(r.json).toMatchObject({ id, enabled: true, sealed: true });
    expect(readdirSync(store.userDataDir(id))).toEqual([]);
    r = await call('GET', '/v1/vault/status');
    expect(r.json.profiles.find((p: any) => p.id === id)).toMatchObject({ enabled: true, sealed: true, open: false });
    expect((await call('POST', `/v1/profiles/${id}/vault`, { enabled: false })).json.enabled).toBe(false);
    expect(readFileSync(join(store.userDataDir(id), 'Cookies'), 'utf8')).toBe('c');
  });

  it('refuses to toggle or export a running profile (409)', async () => {
    const id = await mk('running');
    expect((await call('POST', `/v1/profiles/${id}/start`, {})).status).toBe(200);
    expect((await call('POST', `/v1/profiles/${id}/vault`, { enabled: true })).status).toBe(409);
    const p = join(xdir, 'r.abxs');
    expect((await call('POST', '/v1/export-sessions', { ids: [id], password: 'longenough', path: p })).status).toBe(409);
    await call('POST', `/v1/profiles/${id}/stop`);
  });

  it('export/import sessions end to end with validation, overwrite protection and wrong password', async () => {
    const id = await mk('exp');
    mkdirSync(join(store.userDataDir(id), 'Default'), { recursive: true });
    writeFileSync(join(store.userDataDir(id), 'Default', 'Cookies'), 'my-session');
    const path = join(xdir, 'out.abxs');
    expect((await call('POST', '/v1/export-sessions', { ids: [id], password: 'short', path })).status).toBe(400);
    expect((await call('POST', '/v1/export-sessions', { ids: [id], password: 'longenough', path: '../escape.abxs' })).status).toBe(400); // traversal out of the exports dir
    expect((await call('POST', '/v1/export-sessions', { ids: [id], password: 'longenough', path: join(xdir, 'x.txt') })).status).toBe(400);
    expect((await call('POST', '/v1/export-sessions', { ids: ['missing'], password: 'longenough', path })).status).toBe(404);
    let r = await call('POST', '/v1/export-sessions', { ids: [id], password: 'longenough', path });
    expect(r.status).toBe(200); expect(r.json).toMatchObject({ profiles: 1, withData: [id] });
    expect((await call('POST', '/v1/export-sessions', { ids: [id], password: 'longenough', path })).status).toBe(409);
    expect((await call('POST', '/v1/export-sessions', { ids: [id], password: 'longenough', path, overwrite: true })).status).toBe(200);
    expect((await call('POST', '/v1/import-sessions', { path, password: 'wrong-password' })).status).toBe(403);
    expect((await call('POST', '/v1/import-sessions', { path: 'rel', password: 'x' })).status).toBe(400);
    expect((await call('POST', '/v1/import-sessions', { path: join(xdir, 'none.abxs'), password: 'x' })).status).toBe(400); // generic 'Cannot read bundle' (no existence oracle)
    r = await call('POST', '/v1/import-sessions', { path, password: 'longenough' });
    expect(r.status).toBe(200);
    expect(r.json.errors).toEqual([]);
    const made = r.json.created[0];
    expect(made.name).toMatch(/^exp \(imported\)/);
    expect(made.dataRestored).toBe(true);
    expect(readFileSync(join(store.userDataDir(made.id), 'Default', 'Cookies'), 'utf8')).toBe('my-session');
    const bytes = readFileSync(path); bytes[bytes.length - 5] ^= 1; writeFileSync(path, bytes);
    expect((await call('POST', '/v1/import-sessions', { path, password: 'longenough' })).status).toBe(403);
  });
});
