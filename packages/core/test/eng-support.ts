// Shared helpers for the Batch 5 engine tests (test/eng-*.test.ts): fake engine trees, an API stack with an engine registry.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { EngineManager, type EngineEntry, type EngineManagerOptions } from '../src/engine/registry.js';
import type { EngineAdapter, LaunchSpec } from '../src/engine/adapter.js';
import { EnginePinner } from '../src/launcher/enginePin.js';

/** Pins by hashing the ENTRY's fake exe file (the adapter itself "runs" node so Launcher starts really spawn something). */
class FilePinner extends EnginePinner {
  constructor(adapter: EngineAdapter, private readonly file: string) { super(adapter); }
  override infoFor(_binary: string) { return super.infoFor(this.file); }
}

export const KEY = 'eng-test-key-0123456789abcdef0123';
export const fakeEngineScript = fileURLToPath(new URL('./fakeEngine.mjs', import.meta.url));
export const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');

/** Creates `<root>/fingerprint-chromium-<ver>/ungoogled-chromium_<ver>-1.1_windows_x64/chrome.exe` (+ version dir) and returns the exe path. */
export function fakeBuild(root: string, ver: string, body = `fake-chrome-${ver}`, lock?: boolean | { sha256?: string }): { exe: string; dir: string } {
  const dir = join(root, `fingerprint-chromium-${ver}`);
  const inner = join(dir, `ungoogled-chromium_${ver}-1.1_windows_x64`);
  mkdirSync(join(inner, ver), { recursive: true });
  const exe = join(inner, 'chrome.exe');
  writeFileSync(exe, body);
  writeFileSync(join(inner, ver, 'x.dll'), 'd');
  if (lock) {
    const s = typeof lock === 'object' && lock.sha256 ? lock.sha256 : sha(body);
    writeFileSync(join(dir, 'engine-lock.json'), JSON.stringify({ engine: 'fingerprint-chromium', tag: ver, asset: `ungoogled-chromium_${ver}-1.1_windows_x64.zip`, zipSha256: 'a'.repeat(64), chromeExe: `ungoogled-chromium_${ver}-1.1_windows_x64/chrome.exe`, chromeExeSha256: s, version: ver, installedAt: '2026-01-01T00:00:00.000Z', pinned: true }));
  }
  return { exe, dir };
}

/**
 * Manager whose adapters are fakes: every engine "runs" the node-based fake CDP endpoint so Launcher starts really spawn something,
 * and each adapter records the specs it was asked to build (per-engine, to prove the launcher picked the right one).
 */
export class TestManager extends EngineManager {
  built = new Map<string, LaunchSpec[]>();
  private pins = new Map<string, EnginePinner>();
  override pinnerFor(e: EngineEntry, adapter: EngineAdapter = this.adapterFor(e)): EnginePinner {
    const k = e.id + '|' + e.path;
    let p = this.pins.get(k); if (!p) { p = new FilePinner(adapter, e.path); this.pins.set(k, p); }
    return p;
  }
  override adapterFor(e: EngineEntry): EngineAdapter {
    const k = 'a:' + e.id + '|' + e.path;
    const have = (this as any)._ad?.get(k); if (have) return have;
    const specs = this.built.get(e.id) ?? this.built.set(e.id, []).get(e.id)!;
    const ad = {
      id: e.adapterId, locate: async () => process.execPath, version: async () => e.version,
      buildLaunchArgs: (s: LaunchSpec) => { specs.push(s); return [fakeEngineScript, `--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`]; },
    } as EngineAdapter;
    ((this as any)._ad ??= new Map()).set(k, ad);
    return ad;
  }
}

export interface Stack { dir: string; enginesDir: string; store: ProfileStore; launcher: Launcher; mgr: EngineManager; api: ReturnType<typeof createApiServer>; base: string; call: (m: string, p: string, b?: unknown) => Promise<{ s: number; j: any }> }

export async function mkStack(o: { mgr?: (dir: string, enginesDir: string) => EngineManager; mgrOpts?: Partial<EngineManagerOptions>; adapter?: EngineAdapter } = {}): Promise<Stack> {
  const dir = mkdtempSync(join(tmpdir(), 'abx-eng-'));
  const enginesDir = join(dir, 'engines');
  mkdirSync(enginesDir, { recursive: true });
  const store = new ProfileStore(dir, 'pw');
  const mgr = o.mgr ? o.mgr(dir, enginesDir) : new EngineManager({ dataDir: dir, enginesDirs: [enginesDir], installDir: enginesDir, includeStock: false, env: {}, ...(o.mgrOpts ?? {}) });
  const adapter: EngineAdapter = o.adapter ?? {
    id: 'fake', locate: async () => process.execPath, version: async () => '1',
    buildLaunchArgs: (s: LaunchSpec) => [fakeEngineScript, `--remote-debugging-port=${s.remoteDebuggingPort}`, `--user-data-dir=${s.userDataDir}`],
  };
  const launcher = new Launcher({ store, adapter, engines: mgr, gracefulMs: 500, startTimeoutMs: 15000, killSwitch: false });
  const api = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000, state: { dir, password: 'pw' } });
  const base = `http://127.0.0.1:${(await api.listen()).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${KEY}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const t = await r.text();
    return { s: r.status, j: t ? JSON.parse(t) : undefined };
  };
  return { dir, enginesDir, store, launcher, mgr, api, base, call };
}
export async function closeStack(s: Stack): Promise<void> {
  await s.launcher.stopAll(); await s.api.close(); s.store.close();
  for (let i = 0; i < 5; i++) { try { rmSync(s.dir, { recursive: true, force: true }); return; } catch { await new Promise((r) => setTimeout(r, 300)); } }
}
