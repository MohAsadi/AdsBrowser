/** Unit tests for the desktop shell's pure layers: IPC argument validation, key store, snippets, port check, tray template. */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const req = createRequire(import.meta.url);
const A = req('../../desktop/src/api-access.cjs') as any;
const { trayTemplate } = req('../../desktop/src/tray.cjs') as any;

/** Fake OS keystore: reversible, but NOT plain text on disk. */
const fakeSafe = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (s: string) => Buffer.from('ENC:' + Buffer.from(s, 'utf8').reverse().toString('base64')),
  decryptString: (b: Buffer) => { const t = b.toString(); if (!t.startsWith('ENC:')) throw new Error('bad blob'); return Buffer.from(Buffer.from(t.slice(4), 'base64').reverse()).toString('utf8'); },
});

describe('validatePort', () => {
  it('accepts 1024..65535 integers and digit strings', () => {
    for (const v of [1024, 50400, 65535, '1024', '65535']) expect(A.validatePort(v)).toBe(Number(v));
  });
  it('rejects everything else', () => {
    for (const v of [0, 1023, 65536, -1, 1.5, NaN, Infinity, '', ' 5000', '5e3', '0x1F90', '50400 ', 'abc', null, undefined, {}, [], true, 1e10, '123456']) expect(() => A.validatePort(v), String(v)).toThrow(/Port must be/);
  });
});

describe('IPC argument parsers', () => {
  it('setApiAccess', () => {
    expect(A.parseSetApiAccess({ enabled: true, port: 50400 })).toEqual({ enabled: true, port: 50400 });
    expect(A.parseSetApiAccess({ enabled: false })).toEqual({ enabled: false });
    expect(A.parseSetApiAccess({ enabled: true, port: '51000' })).toEqual({ enabled: true, port: 51000 });
    for (const bad of [undefined, null, 'x', 1, [], { enabled: 'yes' }, {}, { enabled: true, port: 80 }, { enabled: true, port: 'no' }, { enabled: true, extra: 1 }, { enabled: true, key: 'k'.repeat(64) }, { enabled: true, __proto__: { x: 1 } }, Object.create({ enabled: true })])
      expect(() => A.parseSetApiAccess(bad), JSON.stringify(bad)).toThrow();
    try { A.parseSetApiAccess({ enabled: 1 }); } catch (e: any) { expect(e.code).toBe('bad_args'); }
  });
  it('getApiInfo', () => {
    expect(A.parseGetApiInfo()).toEqual({ reveal: false });
    expect(A.parseGetApiInfo(null)).toEqual({ reveal: false });
    expect(A.parseGetApiInfo({ reveal: true })).toEqual({ reveal: true });
    for (const bad of [{ reveal: 'true' }, { reveal: 1 }, { x: 1 }, 'reveal', []]) expect(() => A.parseGetApiInfo(bad)).toThrow();
  });
  it('setShell needs at least one known boolean', () => {
    expect(A.parseSetShell({ keepInTray: true })).toEqual({ keepInTray: true });
    expect(A.parseSetShell({ launchAtStartup: false, keepInTray: false })).toEqual({ launchAtStartup: false, keepInTray: false });
    for (const bad of [{}, { keepInTray: 'x' }, { other: true }, null, 5, { keepInTray: true, path: 'C:\\x.exe' }]) expect(() => A.parseSetShell(bad)).toThrow();
  });
  it('only whitelisted shell commands reach the page', () => {
    expect(A.isCommand('new-profile')).toBe(true);
    for (const c of ['', 'new-profile ', 'eval', '__proto__', null, 7, ['new-profile']]) expect(A.isCommand(c)).toBe(false);
  });
});

describe('keys, masking, snippets', () => {
  it('generateKey: 64 hex chars from 32 random bytes, unique', () => {
    const a = A.generateKey(), b = A.generateKey();
    expect(a).toMatch(/^[0-9a-f]{64}$/); expect(a).not.toBe(b); expect(A.isKey(a)).toBe(true);
    for (const bad of ['', 'g'.repeat(64), 'a'.repeat(63), 'A'.repeat(64), null]) expect(A.isKey(bad)).toBe(false);
  });
  it('maskKey keeps at most the last 4 characters', () => {
    const k = 'ab'.repeat(32);
    const m = A.maskKey(k);
    expect(m.endsWith(k.slice(-4))).toBe(true);
    expect(m).not.toContain(k.slice(0, 40));
    expect(A.maskKey('short')).toBe('');
  });
  it('snippets carry URL + key for CLI, MCP JSON and curl', () => {
    const s = A.buildSnippets({ url: 'http://127.0.0.1:50400', key: 'K'.repeat(64), cliPath: 'C:\\Program Files\\A B\\cli\\bin.js', mcpPath: 'C:\\x\\mcp\\bin.js' });
    expect(s.cli).toBe(`$env:ABX_API_URL='http://127.0.0.1:50400'; $env:ABX_API_KEY='${'K'.repeat(64)}'; node 'C:\\Program Files\\A B\\cli\\bin.js' status`);
    const j = JSON.parse(s.mcp);
    expect(j.mcpServers.adsbrowser).toEqual({ command: 'node', args: ['C:\\x\\mcp\\bin.js'], env: { ABX_API_URL: 'http://127.0.0.1:50400', ABX_API_KEY: 'K'.repeat(64) } });
    expect(s.curl).toBe(`curl.exe -H "Authorization: Bearer ${'K'.repeat(64)}" http://127.0.0.1:50400/v1/status`);
  });
  it("snippet quoting survives a single quote in a path", () => {
    expect(A.buildSnippets({ url: 'u', key: 'k', cliPath: "C:\\it's\\bin.js", mcpPath: 'm' }).cli).toContain("'C:\\it''s\\bin.js'");
  });
});

describe('KeyStore (encrypted at rest)', () => {
  const dirs: string[] = [];
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'abx-keystore-')); dirs.push(d); return d; };
  const cleanup = () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); };
  it('creates once, reuses, rotates; never writes the key in plain text', () => {
    try {
      const dir = tmp();
      const ks = new A.KeyStore({ dir, safeStorage: fakeSafe() });
      expect(ks.exists).toBe(false); expect(ks.get()).toBeNull();
      const k1 = ks.ensure();
      expect(A.isKey(k1)).toBe(true);
      expect(ks.ensure()).toBe(k1);
      expect(new A.KeyStore({ dir, safeStorage: fakeSafe() }).get()).toBe(k1); // survives a restart
      const raw = readFileSync(join(dir, 'api-key.enc'));
      expect(raw.toString('latin1')).not.toContain(k1);
      expect(raw.toString('latin1')).not.toContain(Buffer.from(k1).toString('base64'));
      const k2 = ks.create();
      expect(k2).not.toBe(k1); expect(ks.get()).toBe(k2);
      ks.remove(); expect(ks.exists).toBe(false);
    } finally { cleanup(); }
  });
  it('is unusable (not silently plain) when encryption is unavailable', () => {
    try {
      const dir = tmp();
      const ks = new A.KeyStore({ dir, safeStorage: fakeSafe(false) });
      expect(ks.available).toBe(false);
      expect(() => ks.create()).toThrow(/not available/);
      expect(() => ks.ensure()).toThrow();
      expect(existsSync(join(dir, 'api-key.enc'))).toBe(false);
    } finally { cleanup(); }
  });
  it('a corrupt or foreign blob yields null (caller regenerates), never a throw or a partial key', () => {
    try {
      const dir = tmp();
      writeFileSync(join(dir, 'api-key.enc'), 'garbage');
      const ks = new A.KeyStore({ dir, safeStorage: fakeSafe() });
      expect(ks.get()).toBeNull();
      writeFileSync(join(dir, 'api-key.enc'), fakeSafe().encryptString('not-a-64-hex-key'));
      expect(ks.get()).toBeNull();
    } finally { cleanup(); }
  });
});

describe('checkPortFree', () => {
  it('is false while something listens, true after it closes', async () => {
    const hog = createServer(); await new Promise<void>((ok) => hog.listen(0, '127.0.0.1', ok));
    const port = (hog.address() as { port: number }).port;
    expect(await A.checkPortFree(port)).toBe(false);
    await new Promise((ok) => hog.close(ok));
    expect(await A.checkPortFree(port)).toBe(true);
  });
});

describe('tray template', () => {
  const calls: string[] = [];
  const handlers = { show: () => calls.push('show'), newProfile: () => calls.push('new'), lock: () => calls.push('lock'), quit: () => calls.push('quit') };
  it('has the agreed entries and refreshes the running count label', () => {
    const ids = (t: any[]) => t.filter((i) => i.id).map((i) => i.id);
    expect(ids(trayTemplate({ running: 0, handlers }))).toEqual(['show', 'running', 'newProfile', 'lock', 'quit']);
    const label = (n: number) => trayTemplate({ running: n, handlers }).find((i: any) => i.id === 'running');
    expect(label(0).label).toBe('No running profiles'); expect(label(1).label).toBe('1 running profile'); expect(label(7).label).toBe('7 running profiles'); expect(label(-1).label).toMatch(/unknown/);
    expect(label(3).enabled).toBe(false);
    for (const i of trayTemplate({ running: 1, handlers })) i.click?.();
    expect(calls).toEqual(['show', 'new', 'lock', 'quit']);
  });
});
