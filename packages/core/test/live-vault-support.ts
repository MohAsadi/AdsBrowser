/**
 * Helpers for the live vault / session-bundle tests: a stack identical to live-support's startStack, but with the
 * real Vault wired into Launcher + API server (the way main.ts does it). Re-openable on the same dir to simulate a restart.
 */
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { StockChromiumAdapter } from '../src/engine/stockChromium.js';
import { createApiServer } from '../src/api/server.js';
import { Vault } from '../src/vault/vault.js';
import { browserBin, KEY, killPid, processesWith, sleep } from './live-support.js';

export interface VStack {
  dir: string; store: ProfileStore; vault: Vault; launcher: Launcher; base: string;
  call(method: string, path: string, body?: unknown): Promise<{ s: number; j: any }>;
  newProfile(name: string, seed: number, extra?: Record<string, unknown>): Promise<string>;
  start(id: string): Promise<{ wsEndpoint: string; pid: number; port: number }>;
  /** Stop the stack's servers + browsers but keep the data dir. */
  shutdown(): Promise<void>;
  /** shutdown() and remove the dir. */
  destroy(): Promise<void>;
}

export interface VStackOpts {
  dir?: string; password?: string; exportDir?: string;
  /** Wrap the vault handed to the Launcher (e.g. to drop afterStop and simulate a crash). The API/route side keeps the real one. */
  launcherVault?: (v: Vault) => Vault;
  /** Run vault.recover() before returning (what main.ts does at startup). */
  recover?: boolean;
}

export async function startVaultStack(o: VStackOpts = {}): Promise<VStack & { recovered?: Awaited<ReturnType<Vault['recover']>> }> {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'abx-vlive-'));
  const password = o.password ?? 'live-pw';
  const store = new ProfileStore(dir, password);
  const vault = new Vault({ dataDir: dir, key: store.deriveSubKey('vault'), plainDir: (id) => store.userDataDir(id), eligible: (id) => !store.get(id)?.ephemeral });
  const recovered = o.recover ? await vault.recover() : undefined;
  const launcher = new Launcher({ store, adapter: new StockChromiumAdapter(browserBin), startTimeoutMs: 45000, vault: o.launcherVault ? o.launcherVault(vault) : vault });
  const api = createApiServer({ launcher, store, vault, apiKey: KEY, port: 0, rateLimitPerMin: 1_000_000, state: { dir, password }, ...(o.exportDir ? { exportDir: o.exportDir } : {}) });
  const { port } = await api.listen();
  const base = `http://127.0.0.1:${port}/v1`;
  const call: VStack['call'] = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${KEY}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    let j: any; try { j = await r.json(); } catch { /* empty */ }
    return { s: r.status, j };
  };
  const shutdown = async () => {
    try { await launcher.stopAll(); } catch { /* best effort */ }
    try { await api.close(); } catch { /* best effort */ }
    for (const p of await processesWith(dir)) await killPid(p.pid); // only trees that hold OUR temp dir in their command line
    await sleep(300);
    try { store.close(); } catch { /* closed */ }
  };
  return {
    dir, store, vault, launcher, base, call, recovered, shutdown,
    async newProfile(name, seed, extra = {}) {
      const r = await call('POST', '/profiles', { name, tags: [], fingerprint: { seed, os: 'windows' }, ...extra });
      if (r.s !== 201) throw new Error(`create profile failed: ${r.s} ${JSON.stringify(r.j)}`);
      return r.j.id as string;
    },
    async start(id) {
      const r = await call('POST', `/profiles/${id}/start`, { headless: true });
      if (r.s !== 200) throw new Error(`start failed: ${r.s} ${JSON.stringify(r.j)}`);
      return r.j;
    },

    async destroy() {
      await shutdown();
      for (let i = 0; i < 25; i++) { try { rmSync(dir, { recursive: true, force: true }); return; } catch { await sleep(400); } }
      console.warn(`[live] could not remove ${dir}`);
    },
  };
}

/** Every file under `root` (recursive) whose bytes contain any of `needles` (utf8 + utf16le). Returns relative paths. */
export function filesContaining(root: string, needles: string[]): string[] {
  const hits: string[] = [];
  const bufs = needles.flatMap((n) => [Buffer.from(n, 'utf8'), Buffer.from(n, 'utf16le')]);
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      try { if (statSync(p).size > 512 * 1024 * 1024) continue; const b = readFileSync(p); if (bufs.some((x) => b.includes(x))) hits.push(p.slice(root.length + 1)); } catch { /* locked/unreadable */ }
    }
  };
  if (existsSync(root)) walk(root);
  return hits;
}

/** Entries directly in a directory ([] when absent). */
export const entriesOf = (d: string): string[] => { try { return readdirSync(d); } catch { return []; } };
