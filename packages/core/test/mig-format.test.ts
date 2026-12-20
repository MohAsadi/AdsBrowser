import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { createDeflate } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { ProfileStore } from '../src/store/profileStore.js';
import {
  KDF_DEFAULT, MoveError, MoveProgress, buildHeader, deriveMoveKey, encryptStream, exportMoveFile, inspectMove, restoreMoveFile, readMove,
  checkKdf, passphraseStrength, HEADER_LEN, createChannel, MoveWriter,
} from '../src/migrate/index.js';
import { PendingSecrets, PENDING_SECRETS_LABEL } from '../src/migrate/pendingSecrets.js';
import { MARK, MARK_COOKIE, cleanup, makeEnv, put, rnd, tmp } from './mig-support.js';

afterAll(cleanup);
const PASS = 'correct horse battery staple';
const code = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e instanceof MoveError ? e.code : 'other:' + (e as Error).message; } return 'ok'; };

describe('format: round trip, restore, privacy', () => {
  it('exports, inspects, restores into a fresh dir and the ORIGINAL master password opens the store', async () => {
    const env = await makeEnv(2);
    const out = join(tmp(), 'a.abxmove');
    const prog = new MoveProgress(); prog.begin('export');
    const snaps: string[] = [];
    const r = await exportMoveFile(env.deps(), { passphrase: PASS, outFile: out, progress: prog });
    snaps.push(JSON.stringify(prog.snapshot()));
    expect(r.profiles).toBe(2);
    expect(r.secrets).toMatchObject({ cookies: 2, passwords: 2 });
    expect(r.warnings.join('|')).toContain('app-bound');

    // the raw file holds no plaintext of anything
    const raw = readFileSync(out);
    for (const needle of [MARK, MARK_COOKIE, 'Profile 1', 'manifest', 'LS-0']) expect(raw.includes(needle)).toBe(false);
    expect(raw.subarray(0, 4).toString()).toBe('ABXM');

    // no secrets in progress / result summary / leftover scratch files
    for (const s of [...snaps, JSON.stringify(r)]) { expect(s).not.toContain(MARK); expect(s).not.toContain(MARK_COOKIE); }
    const leftovers = existsSync(env.scratch) ? readdirSync(env.scratch) : [];
    expect(leftovers.filter((n) => n.startsWith('.abx-move-'))).toEqual([]);
    expect(readdirSync(join(out, '..')).filter((n) => n.includes('.tmp-'))).toEqual([]);

    // wrong passphrase: generic
    const wrong = await code(inspectMove(out, 'definitely the wrong one'));
    expect(wrong).toBe('auth-failed');
    const { manifest, verified } = await inspectMove(out, PASS);
    expect(verified).toBe('manifest');
    expect(manifest.counts.profiles).toBe(2);
    expect(manifest.secrets.included).toBe(true);
    // manifest carries no personal data / machine paths
    const mj = JSON.stringify(manifest);
    for (const bad of [userInfo().username, homedir(), env.dir, 'AppData']) expect(mj.includes(bad)).toBe(false);
    expect(manifest.engines[0]!.id).toBe('stock-chrome');

    // restore into a fresh dir
    const target = join(tmp(), 'newpc');
    const rr = await restoreMoveFile(out, PASS, target);
    expect(rr.profiles).toBe(2);
    expect(rr.pendingSecrets).toEqual({ profiles: 2, cookies: 2, passwords: 2 });
    expect(JSON.stringify(rr)).not.toContain(MARK);
    env.store.close();
    const st = await ProfileStore.open(target, 'orig-master-pw');
    expect(st.list().map((p) => p.name).sort()).toEqual(['Profile 1', 'Profile 2']);
    const p = st.list()[0]!;
    const u = st.userDataDir(p.id);
    expect(readFileSync(join(u, 'Default/Preferences'), 'utf8')).toMatch(/"p":\d/);
    expect(existsSync(join(u, 'Default/Local Storage/leveldb/000003.log'))).toBe(true);
    for (const gone of ['Default/Network/Cookies', 'Default/Network/Cookies-journal', 'Default/Login Data', 'Default/Cache', 'Default/Code Cache', 'GrShaderCache', 'Default/Service Worker/CacheStorage', 'SingletonLock', 'Default/foo.tmp']) expect(existsSync(join(u, gone)), gone).toBe(false);
    expect(existsSync(join(u, 'Default/Service Worker/Database/000001.log'))).toBe(true);
    const ls = JSON.parse(readFileSync(join(u, 'Local State'), 'utf8'));
    expect(ls.os_crypt).toBeUndefined(); expect(ls.browser.x).toBe(1);
    // pending secrets are encrypted with the subkey that travelled in the envelope; the backend re-derives it after unlock
    const ps = new PendingSecrets({ dir: target, key: st.deriveSubKey(PENDING_SECRETS_LABEL) });
    expect(ps.size()).toBe(2);
    expect(ps.get(p.id)!.passwords[0]!.password).toBe(MARK);
    expect(readFileSync(join(target, 'pending-secrets.bin')).includes(MARK)).toBe(false);
    st.close();

    // refuses a target that already holds a store; replace:true needs the explicit flag and keeps a backup
    expect(await code(restoreMoveFile(out, PASS, target))).toBe('target-not-empty');
    const rep = await restoreMoveFile(out, PASS, target, { replace: true });
    expect(rep.backupDir && existsSync(rep.backupDir)).toBe(true);
  });

  it('includeSecrets=false ships no cookies/passwords and no excluded data', async () => {
    const env = await makeEnv(1);
    const out = join(tmp(), 'b.abxmove');
    const r = await exportMoveFile(env.deps(), { passphrase: PASS, outFile: out, includeSecrets: false });
    expect(r.secrets).toBeNull();
    const { manifest } = await inspectMove(out, PASS);
    expect(manifest.secrets.included).toBe(false);
    const target = join(tmp(), 'n2');
    const rr = await restoreMoveFile(out, PASS, target);
    expect(rr.pendingSecrets.profiles).toBe(0);
    expect(existsSync(join(target, 'pending-secrets.bin'))).toBe(false);
    env.store.close();
  });

  it('refuses busy profiles (409 material), existing outputs, and cleans up', async () => {
    const env = await makeEnv(2);
    const out = join(tmp(), 'c.abxmove');
    try { await exportMoveFile(env.deps({ isBusy: (id) => id === env.profiles[1]!.id }), { passphrase: PASS, outFile: out }); expect.unreachable(); }
    catch (e) { expect((e as MoveError).code).toBe('busy'); expect((e as { ids: string[] }).ids).toEqual([env.profiles[1]!.id]); }
    expect(existsSync(out)).toBe(false);
    expect(await code(exportMoveFile(env.deps(), { passphrase: 'short', outFile: out }))).toBe('bad-input');
    await exportMoveFile(env.deps(), { passphrase: PASS, outFile: out });
    expect(await code(exportMoveFile(env.deps(), { passphrase: PASS, outFile: out }))).toBe('exists');
    expect(await code(exportMoveFile(env.deps(), { passphrase: PASS, outFile: out, overwrite: true }))).toBe('ok');
    env.store.close();
  });

  it('limits: size cap on export and on read', async () => {
    const env = await makeEnv(1);
    put(env.store.userDataDir(env.profiles[0]!.id), 'Default/big.bin', rnd(300_000));
    const out = join(tmp(), 'd.abxmove');
    expect(await code(exportMoveFile(env.deps(), { passphrase: PASS, outFile: out, maxBytes: 100_000 }))).toBe('too-large');
    expect(existsSync(out)).toBe(false);
    await exportMoveFile(env.deps(), { passphrase: PASS, outFile: out });
    const target = join(tmp(), 'n3');
    expect(await code(restoreMoveFile(out, PASS, target, { maxBytes: 100_000 }))).toBe('too-large');
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(join(target, '..')).filter((n) => n.includes('.restore-'))).toEqual([]);
    env.store.close();
  });
});

describe('format: tamper / truncation / KDF', () => {
  async function smallFile() {
    const env = await makeEnv(1);
    // incompressible data -> several chunks (reordering is then possible)
    put(env.store.userDataDir(env.profiles[0]!.id), 'Default/big.bin', rnd(1_300_000));
    const out = join(tmp(), 'e.abxmove');
    const header = buildHeader();
    const key = rnd(32);
    await exportMoveFile(env.deps(), { passphrase: PASS, outFile: out, key });
    env.store.close();
    return { out, key };
  }
  const opens = async (file: string, key: Buffer) => code(readMove(file, PASS, { key, route: () => ({ to: 'skip' }) }).then(() => undefined));

  it('every region: any flipped byte or truncation is rejected (single generic error after magic+version)', async () => {
    const { out, key } = await smallFile();
    const good = readFileSync(out);
    expect(await opens(out, key)).toBe('ok');
    const bad = join(tmp(), 'bad.abxmove');
    const probe = async (buf: Buffer) => { writeFileSync(bad, buf); return opens(bad, key); };
    // header regions
    for (const [off, name] of [[4, 'version'], [5, 'kdf id'], [6, 'm'], [10, 't'], [11, 'p'], [12, 'salt'], [28, 'fileId']] as const) {
      const b = Buffer.from(good); b[off] ^= 0x01;
      const c = await probe(b);
      expect(c === 'unsupported-version' && off === 4 ? true : c === 'auth-failed' || c === 'bad-format', `${name}: ${c}`).toBe(true);
      expect(c).not.toBe('ok');
    }
    { const b = Buffer.from(good); b[0] ^= 1; expect(await probe(b)).toBe('bad-format'); }
    // body: first chunk header/iv/tag/ciphertext + a few random positions + the final chunk
    const positions = [HEADER_LEN, HEADER_LEN + 3, HEADER_LEN + 5, HEADER_LEN + 20, HEADER_LEN + 40, HEADER_LEN + 1000, Math.floor(good.length / 2), good.length - 1, good.length - 20, good.length - 40];
    for (const off of positions) { const b = Buffer.from(good); b[off] ^= 0x80; expect(await probe(b), `flip @${off}`).toBe('auth-failed'); }
    // truncation at many points (header cut -> bad-format, otherwise generic)
    for (const cut of [10, HEADER_LEN, HEADER_LEN + 1, HEADER_LEN + 30, 70000, 262144 + 80, Math.floor(good.length / 2), good.length - 1]) {
      const c = await probe(good.subarray(0, cut));
      expect(['auth-failed', 'bad-format']).toContain(c);
    }
    // trailing data
    expect(await probe(Buffer.concat([good, Buffer.from('x')]))).toBe('auth-failed');
    // chunk reordering: swap two full chunks (sizes: 5+12+16+ctLen each)
    const chunks: Array<[number, number]> = []; let pos = HEADER_LEN;
    while (pos < good.length) { const len = 33 + good.readUInt32LE(pos + 1); chunks.push([pos, pos + len]); pos += len; }
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    const [a, b2] = [chunks[0]!, chunks[1]!];
    const swapped = Buffer.concat([good.subarray(0, a[0]), good.subarray(b2[0], b2[1]), good.subarray(a[0], a[1]), good.subarray(b2[1])]);
    expect(await probe(swapped)).toBe('auth-failed');
    // dropping a middle chunk
    const dropped = Buffer.concat([good.subarray(0, chunks[1]![0]), good.subarray(chunks[2]![0])]);
    expect(await probe(dropped)).toBe('auth-failed');
    // duplicating a chunk
    const dup = Buffer.concat([good.subarray(0, chunks[1]![1]), good.subarray(chunks[1]![0], chunks[1]![1]), good.subarray(chunks[1]![1])]);
    expect(await probe(dup)).toBe('auth-failed');
  });

  it('wrong passphrase and a damaged file give the same message', async () => {
    const { out } = await smallFile();
    const e1 = await readMove(out, 'wrong passphrase here', { route: () => ({ to: 'skip' }) }).catch((e) => e as MoveError);
    const bad = join(tmp(), 'z.abxmove'); const g = readFileSync(out); g[g.length - 5]! ^= 1; writeFileSync(bad, g);
    const e2 = await readMove(bad, PASS, { route: () => ({ to: 'skip' }) }).catch((e) => e as MoveError);
    expect(e1).toBeInstanceOf(MoveError); expect(e2).toBeInstanceOf(MoveError);
    expect((e1 as MoveError).message).toBe((e2 as MoveError).message);
    expect((e1 as MoveError).code).toBe('auth-failed');
  });

  it('KDF downgrade/ceiling are rejected before any key derivation', async () => {
    const { out } = await smallFile();
    const good = readFileSync(out);
    const t0 = Date.now();
    for (const mut of [(b: Buffer) => b.writeUInt32LE(64 * 1024, 6), (b: Buffer) => { b[10] = 1; }, (b: Buffer) => { b[11] = 0; }, (b: Buffer) => b.writeUInt32LE(8 * 1024 * 1024, 6)]) {
      const b = Buffer.from(good); mut(b);
      const f = join(tmp(), 'k.abxmove'); writeFileSync(f, b);
      const c = await code(readMove(f, PASS, { route: () => ({ to: 'skip' }) }));
      expect(['auth-failed', 'bad-format']).toContain(c);
    }
    expect(Date.now() - t0).toBeLessThan(5000); // no Argon2 ran
    expect(() => checkKdf({ m: 1024, t: 3, p: 1 })).toThrow();
    expect(() => buildHeader({ m: 64 * 1024, t: 3, p: 1 })).toThrow();
    expect(checkKdf(KDF_DEFAULT)).toEqual(KDF_DEFAULT);
  });

  it('path traversal / hostile archives are refused and leave nothing behind', async () => {
    for (const evil of ['../evil.txt', 'data/../../evil.txt', '/abs.txt', 'C:/x.txt', 'profiles\\x']) {
      const bytes = (() => {
        const man = Buffer.from(JSON.stringify({ format: 'abx-move', formatVersion: 1, appVersion: '0', createdAt: 'x', options: {}, counts: {}, profiles: [], secrets: { included: false } }));
        const ent = (type: number, p: string, data?: Buffer) => { const pb = Buffer.from(p); const h = Buffer.alloc(3 + pb.length + (data ? 8 : 0)); h[0] = type; h.writeUInt16LE(pb.length, 1); pb.copy(h, 3); if (data) h.writeBigUInt64LE(BigInt(data.length), 3 + pb.length); return Buffer.concat([h, data ?? Buffer.alloc(0)]); };
        return Buffer.concat([ent(2, 'manifest.json', man), ent(2, evil, Buffer.from('pwn')), Buffer.from([0])]);
      })();
      const header = buildHeader(); const key = rnd(32);
      const file = join(tmp(), 'evil.abxmove');
      await pipeline(Readable.from([bytes]), createDeflate(), (s: AsyncIterable<Buffer>) => encryptStream(s, key, header), createWriteStream(file));
      const target = join(tmp(), 'tgt');
      const c = await code(restoreMoveFile(file, PASS, target, { key }));
      expect(['bad-path', 'bad-format'], evil).toContain(c);
      expect(existsSync(target)).toBe(false);
    }
  });

  it('inspect(deep) authenticates the whole file; manifest-only inspect stays cheap', async () => {
    const { out, key } = await smallFile();
    const r = await inspectMove(out, PASS, { key, deep: true });
    expect(r.verified).toBe('full');
    const g = readFileSync(out); g[g.length - 3]! ^= 1; const bad = join(tmp(), 'q.abxmove'); writeFileSync(bad, g);
    expect(await code(inspectMove(bad, PASS, { key, deep: true }))).toBe('auth-failed');
  });
});

describe('format: helpers', () => {
  it('passphrase strength hint is monotone and short ones are weak', () => {
    expect(passphraseStrength('short').score).toBe(0);
    expect(passphraseStrength('aaaaaaaaaaaaaaaa').score).toBeLessThanOrEqual(1);
    expect(passphraseStrength('correct horse battery staple 42!').score).toBeGreaterThanOrEqual(3);
  });
  it('channel applies backpressure and propagates failure', async () => {
    const ch = createChannel(10);
    let pushed = 0;
    const p = (async () => { for (let i = 0; i < 5; i++) { await ch.push(Buffer.alloc(8)); pushed++; } ch.end(); })();
    await new Promise((r) => setTimeout(r, 30));
    expect(pushed).toBeLessThan(5);
    let n = 0; for await (const b of ch.iterable) n += b.length;
    await p; expect(n).toBe(40);
    const ch2 = createChannel(); ch2.fail(new Error('x'));
    await expect(ch2.push(Buffer.alloc(1))).rejects.toThrow('x');
    void MoveWriter; void deriveMoveKey; void statSync;
  });
});
