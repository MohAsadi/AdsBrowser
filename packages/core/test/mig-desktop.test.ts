import { afterAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const M = createRequire(import.meta.url)('../../desktop/src/move.cjs');
const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'abx-mdesk-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const code = async (p: Promise<unknown>) => { try { await p; } catch (e) { return (e as { code?: string }).code ?? 'other'; } return 'ok'; };

describe('token store', () => {
  it('opaque tokens expire and are single-use with take()', () => {
    let t = 0; const s = new M.TokenStore(1000, () => t);
    const a = s.put({ p: 1 });
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(s.peek(a)).toEqual({ p: 1 });
    expect(s.take(a)).toEqual({ p: 1 }); expect(s.peek(a)).toBeUndefined();
    const b = s.put('x'); t = 1001; expect(s.peek(b)).toBeUndefined(); expect(s.size).toBe(0);
    expect(s.peek('../etc')).toBeUndefined(); expect(s.peek(undefined)).toBeUndefined(); expect(s.peek('0'.repeat(32))).toBeUndefined();
  });
  it('is bounded', () => { const s = new M.TokenStore(); const first = s.put(0); for (let i = 1; i < 40; i++) s.put(i); expect(s.size).toBe(16); expect(s.peek(first)).toBeUndefined(); });
});

describe('names', () => {
  it('export names: strict pattern; cleanup only incoming-/outgoing-', () => {
    for (const ok of ['a.abxmove', 'AdsBrowser-move-2026-01-02.abxmove', 'outgoing-ab12.abxmove']) expect(M.validExportName(ok), ok).toBe(true);
    for (const bad of ['', 'a.zip', '../a.abxmove', 'a/b.abxmove', 'a\\b.abxmove', 'a b.abxmove', 'x'.repeat(101) + '.abxmove', 'a.abxmove\0', 5, null]) expect(M.validExportName(bad), String(bad)).toBe(false);
    expect(M.validCleanupName('incoming-1.abxmove')).toBe(true);
    expect(M.validCleanupName('outgoing-1.abxmove')).toBe(true);
    expect(M.validCleanupName('mine.abxmove')).toBe(false);
    expect(M.defaultSaveName(new Date('2026-03-04T10:00:00Z'))).toBe('AdsBrowser-move-2026-03-04.abxmove');
  });
});

describe('restore handler (first run only)', () => {
  const PASS = 'p@ss-S3CRET-marker';
  const mk = (dataDir: string, over: Record<string, unknown> = {}) => {
    const tokens = new M.TokenStore();
    const calls: unknown[][] = [];
    const h = M.makeRestoreHandler({
      dataDir, backendRunning: () => false, tokens,
      loadRestore: async () => ({ restoreMoveFile: async (...a: unknown[]) => { calls.push(a); return { profiles: 2, files: 3, bytes: 4, pendingSecrets: { profiles: 1, cookies: 2, passwords: 3 }, warnings: ['w'], notCarried: ['n'], manifest: { profiles: [{ name: 'A' }, { name: 'B' }] } }; } }),
      ...over,
    });
    return { h, tokens, calls };
  };
  it('detects first run and refuses a non-fresh data dir / running backend (never trusts the renderer)', async () => {
    const d = tmp();
    const a = mk(d); const tok = a.tokens.put(join(d, 'f.abxmove'));
    expect(a.h.canRestore()).toBe(true);
    writeFileSync(join(d, 'store.db'), 'x');
    expect(a.h.canRestore()).toBe(false);
    expect(await code(a.h.run({ token: tok, passphrase: PASS }))).toBe('target-not-empty');
    expect(a.calls.length).toBe(0);
    const d2 = tmp(); const b = mk(d2, { backendRunning: () => true });
    expect(b.h.canRestore()).toBe(false);
    expect(await code(b.h.run({ token: b.tokens.put('f'), passphrase: PASS }))).toBe('target-not-empty');
  });
  it('needs a token chosen in the main process; passes the passphrase only to restoreMoveFile; returns a summary', async () => {
    const d = tmp(); const a = mk(d);
    expect(await code(a.h.run({ token: 'a'.repeat(32), passphrase: PASS }))).toBe('no_file');
    const tok = a.tokens.put(join(d, 'f.abxmove'));
    expect(await code(a.h.run({ token: tok, passphrase: '' }))).toBe('auth-failed');
    const prog: unknown[] = [];
    const r = await a.h.run({ token: tok, passphrase: PASS, onProgress: (p: unknown) => prog.push(p) });
    expect(a.calls[0]![0]).toBe(join(d, 'f.abxmove')); expect(a.calls[0]![1]).toBe(PASS); expect(a.calls[0]![2]).toBe(d);
    expect(r).toMatchObject({ profiles: 2, pendingSecrets: { cookies: 2, passwords: 3 }, names: ['A', 'B'] });
    expect(JSON.stringify(r)).not.toContain(PASS);
    expect(a.tokens.peek(tok)).toBeUndefined(); // consumed
  });
  it('every failure collapses to a fixed message without paths or secrets', async () => {
    const d = tmp(); const logs: string[] = [];
    const boom = (e: unknown) => mk(d, { log: (l: string) => logs.push(l), loadRestore: async () => ({ restoreMoveFile: async () => { throw e; } }) });
    for (const e of [new Error('ENOENT C:\\Users\\bob\\secret.abxmove S3CRET'), Object.assign(new Error('cannot decrypt ' + PASS), { name: 'MoveError', code: 'auth-failed' }), 'string']) {
      const a = boom(e);
      try { await a.h.run({ token: a.tokens.put('f'), passphrase: PASS }); expect.unreachable(); }
      catch (x) { const m = (x as Error).message; expect(m).toBe(M.GENERIC); expect(m).not.toMatch(/bob|S3CRET|ENOENT/); }
    }
    const a = boom(Object.assign(new Error('The data exceeds the size limit.'), { name: 'MoveError', code: 'too-large' }));
    await expect(a.h.run({ token: a.tokens.put('f'), passphrase: PASS })).rejects.toMatchObject({ code: 'too-large', message: 'The data exceeds the size limit.' });
    expect(logs.join('\n')).not.toContain(PASS);
    const bad = mk(d, { loadRestore: async () => { throw new Error('Cannot find module C:\\x'); } });
    await expect(bad.h.run({ token: bad.tokens.put('f'), passphrase: PASS })).rejects.toMatchObject({ code: 'unavailable', message: 'The restore module could not be loaded.' });
  });
});

describe('Settings bridge file operations', () => {
  function bridge(over: Record<string, unknown> = {}) {
    const exp = tmp(); const out = tmp();
    const tokens = new M.TokenStore();
    const b = M.makeMoveBridge({
      tokens, backendInfo: () => ({ api: 'http://127.0.0.1:1/', apiKey: 'K' }),
      fetchImpl: async (_u: unknown, o: { headers: { authorization: string } }) => { expect(o.headers.authorization).toBe('Bearer K'); return { ok: true, json: async () => ({ exportDir: exp }) }; },
      showSave: async () => ({ canceled: false, filePath: join(out, 'mine') }),
      showOpen: async () => ({ canceled: false, filePaths: [join(out, 'src.abxmove')] }),
      rand: () => 'abcd1234abcd1234',
      ...over,
    });
    return { b, exp, out, tokens };
  }
  it('unavailable while the backend is not running', async () => {
    const { b } = bridge({ backendInfo: () => null });
    for (const f of [() => b.chooseSave(), () => b.chooseOpen(), () => b.finishExport({ token: 'a', exportName: 'a.abxmove' }), () => b.stageImport({ token: 'a' }), () => b.cleanup({ exportName: 'incoming-1.abxmove' })]) expect(await code(f())).toMatch(/unavailable|no_|bad_/);
    expect(await code(b.chooseSave())).toBe('unavailable');
  });
  it('export: save dialog -> token -> copy via temp sibling -> temp in exportDir deleted', async () => {
    const { b, exp, out } = bridge();
    const c = await b.chooseSave();
    expect(c).toMatchObject({ chosen: true, name: 'mine.abxmove' });
    writeFileSync(join(exp, 'outgoing-1.abxmove'), 'DATA'); writeFileSync(join(out, 'mine.abxmove'), 'OLD');
    expect(await code(b.finishExport({ token: c.token, exportName: '../x.abxmove' }))).toBe('bad_name');
    expect(await code(b.finishExport({ token: 'f'.repeat(32), exportName: 'outgoing-1.abxmove' }))).toBe('no_target');
    expect(await code(b.finishExport({ token: c.token, exportName: 'outgoing-1.abxmove', extra: 1 }))).toBe('bad_args');
    expect(await code(b.finishExport({ token: c.token, exportName: 'missing.abxmove' }))).toBe('not_found');
    expect(await b.finishExport({ token: c.token, exportName: 'outgoing-1.abxmove' })).toEqual({ name: 'mine.abxmove' });
    expect(readFileSync(join(out, 'mine.abxmove'), 'utf8')).toBe('DATA');
    expect(readdirSync(exp)).toEqual([]); expect(readdirSync(out).filter((n) => n.includes('.tmp-'))).toEqual([]);
    expect(await code(b.finishExport({ token: c.token, exportName: 'outgoing-1.abxmove' }))).toBe('no_target'); // token consumed
  });
  it('cancelled dialogs choose nothing', async () => {
    const { b } = bridge({ showSave: async () => ({ canceled: true }), showOpen: async () => ({ canceled: true, filePaths: [] }) });
    expect(await b.chooseSave()).toEqual({ chosen: false }); expect(await b.chooseOpen()).toEqual({ chosen: false });
  });
  it('import: open -> stage as incoming-<hex> (exclusive) -> cleanup only incoming-/outgoing-', async () => {
    const { b, exp, out } = bridge();
    writeFileSync(join(out, 'src.abxmove'), 'ENC');
    const o = await b.chooseOpen();
    expect(o).toMatchObject({ chosen: true, name: 'src.abxmove', size: 3 });
    const s = await b.stageImport({ token: o.token });
    expect(s.exportName).toBe('incoming-abcd1234abcd1234.abxmove');
    expect(readFileSync(join(exp, s.exportName), 'utf8')).toBe('ENC');
    expect(await code(b.stageImport({ token: o.token }))).toBe('io'); // exclusive create: same random name refused
    writeFileSync(join(exp, 'keep.abxmove'), 'K');
    expect(await code(b.cleanup({ exportName: 'keep.abxmove' }))).toBe('bad_name');
    expect(await code(b.cleanup({ exportName: '..\\incoming-1.abxmove' }))).toBe('bad_name');
    expect(await b.cleanup({ exportName: s.exportName })).toEqual({ removed: true });
    expect(existsSync(join(exp, s.exportName))).toBe(false); expect(existsSync(join(exp, 'keep.abxmove'))).toBe(true);
    expect(await b.cleanup({ exportName: s.exportName })).toEqual({ removed: true }); // already gone: fine
    mkdirSync(join(exp, 'x'), { recursive: true });
  });
  it('a hostile backend answer cannot redirect file operations', async () => {
    const { b } = bridge({ fetchImpl: async () => ({ ok: true, json: async () => ({ exportDir: 'relative/dir' }) }) });
    expect(await code(b.cleanup({ exportName: 'incoming-1.abxmove' }))).toBe('error');
  });
});
