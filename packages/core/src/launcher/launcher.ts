import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import type { EngineAdapter, ProxyConfig } from '../engine/adapter.js';
import { generateFingerprint, validateFingerprint, matchToIp } from '../fingerprint/index.js';
import type { FullFingerprint, IpInfo } from '../fingerprint/index.js';
import { LocalForwarder } from '../proxy/index.js';
import type { ProfileStore, ProfileData, Profile } from '../store/profileStore.js';
import type { AuditSink } from '../features/audit.js';
import type { ExtensionResolver } from '../features/extensions.js';
import { applyBookmarks } from '../features/bookmarks.js';
import { CdpClient } from '../automation/cdp.js';

export interface LauncherOptions {
  store: ProfileStore;
  adapter: EngineAdapter;
  /** Args placed before the adapter's args (e.g. a script path when the "binary" is node). */
  spawnPrefixArgs?: string[];
  /** Serialize start() calls one at a time. */
  oneByOne?: boolean;
  /** Max time to wait for the CDP endpoint (default 30000). */
  startTimeoutMs?: number;
  /** Time to wait after a graceful kill before forcing (default 5000). */
  gracefulMs?: number;
  /** Optional exit-IP lookup (opt-in: it contacts a third-party service). Enables tz/lang/geo/WebRTC matching. */
  /** Optional audit sink (store/launcher events). */
  audit?: AuditSink;
  /** Resolves profile.extensions ids to verified unpacked dirs (ExtensionManager). Without it, extensions are not loaded. */
  extensions?: ExtensionResolver;
  ipLookup?: (proxy: ProxyConfig) => Promise<IpInfo | undefined>;
}

export interface RunningInfo { profileId: string; pid: number; port: number; wsEndpoint: string; startedAt: number }

export class LauncherError extends Error {
  constructor(readonly code: 'not_found' | 'already_running' | 'trashed' | 'no_engine' | 'start_failed' | 'locked', msg: string) {
    super(msg);
  }
}

interface Entry { forwarder?: LocalForwarder; child: ChildProcess; info?: RunningInfo; exited: boolean; exitWaiters: Array<() => void> }

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Launcher {
  private entries = new Map<string, Entry>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: LauncherOptions) {}

  get engineId() { return this.opts.adapter.id; }

  start(profileId: string, o: { headless?: boolean; password?: string } = {}): Promise<RunningInfo> {
    if (this.entries.has(profileId)) return Promise.reject(new LauncherError('already_running', 'Profile already running'));
    // Reserve synchronously so concurrent starts are rejected even when queued.
    const reservation: Entry = { child: undefined as unknown as ChildProcess, exited: false, exitWaiters: [] };
    this.entries.set(profileId, reservation);
    const run = () => this.doStart(profileId, o, reservation).catch((e) => {
      if (this.entries.get(profileId) === reservation) this.entries.delete(profileId);
      throw e;
    });
    if (!this.opts.oneByOne) return run();
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  private async doStart(profileId: string, o: { headless?: boolean; password?: string }, entry: Entry): Promise<RunningInfo> {
    const profile = this.opts.store.get(profileId);
    if (!profile) throw new LauncherError('not_found', 'No such profile');
    if (profile.deletedAt) throw new LauncherError('trashed', 'Profile is in trash');
    if (profile.passwordProtected && !this.opts.store.verifyPassword(profileId, o.password)) {
      this.opts.audit?.record('launch.locked', { profileId });
      throw new LauncherError('locked', 'Profile is password protected: wrong or missing password');
    }
    const binary = await this.opts.adapter.locate();
    if (!binary) throw new LauncherError('no_engine', 'Browser engine is not installed');
    const port = await freePort();

    // Fingerprint: expand the stored {seed, os} into a full coherent fingerprint, apply explicit
    // overrides, validate, and (if an IP lookup is configured) match tz/lang/geo/WebRTC to the exit IP.
    const stored = profile.fingerprint as unknown as Record<string, unknown>;
    let fp = { ...generateFingerprint({ seed: profile.fingerprint.seed, os: profile.fingerprint.os }) } as FullFingerprint;
    for (const [k, v] of Object.entries(stored)) if (v !== undefined) (fp as unknown as Record<string, unknown>)[k] = v;
    const problems = validateFingerprint(fp);
    if (problems.length) throw new LauncherError('start_failed', 'Incoherent fingerprint: ' + problems.join('; '));

    // Proxy: credentials never reach the command line; a loopback forwarder holds them.
    let proxy = profile.proxy;
    if (proxy) {
      if (this.opts.ipLookup) {
        const info = await this.opts.ipLookup(proxy).catch(() => undefined);
        if (info) fp = matchToIp(info, fp);
      }
      const fwd = new LocalForwarder(proxy);
      const { port: fport } = await fwd.start();
      entry.forwarder = fwd;
      proxy = { type: 'http', host: '127.0.0.1', port: fport };
    }

    let extensionDirs: string[] | undefined;
    if (profile.extensions?.length && this.opts.extensions) {
      try { extensionDirs = this.opts.extensions.resolveForLaunch(profile.extensions); }
      catch (e) { await entry.forwarder?.stop(); throw new LauncherError('start_failed', (e as Error).message); }
    }

    // Bookmarks: written into Default/Bookmarks before the browser starts (never fatal).
    try { applyBookmarks(this.opts.store.userDataDir(profileId), profile.bookmarks); }
    catch (e) { this.opts.audit?.record('launch.bookmarks_failed', { profileId, error: (e as Error).message }); }

    // CDP extension loading: start on about:blank, load, then open the start pages so content scripts apply.
    const cdpExt = !!extensionDirs?.length && this.opts.adapter.extensionLoading === 'cdp';
    const args = [
      ...(this.opts.spawnPrefixArgs ?? []),
      ...this.opts.adapter.buildLaunchArgs({
        profileId,
        userDataDir: this.opts.store.userDataDir(profileId),
        fingerprint: fp,
        proxy,
        headless: o.headless,
        remoteDebuggingPort: port,
        startUrls: cdpExt ? undefined : profile.startPages,
        extensionDirs,
      }),
    ];
    const child = spawn(binary, args, { stdio: 'ignore', windowsHide: true });
    entry.child = child;
    let spawnErr: Error | undefined;
    child.once('error', (e) => { spawnErr = e; });
    child.once('exit', () => {
      entry.exited = true;
      void entry.forwarder?.stop();
      if (this.entries.get(profileId) === entry) this.entries.delete(profileId);
      this.afterExit(profileId);
      for (const w of entry.exitWaiters.splice(0)) w();
    });
    const deadline = Date.now() + (this.opts.startTimeoutMs ?? 30000);
    let ws: string | undefined;
    while (Date.now() < deadline) {
      if (spawnErr || entry.exited) break;
      ws = await this.probe(port);
      if (ws) break;
      await sleep(100);
    }
    if (!ws) {
      await this.kill(entry);
      await entry.forwarder?.stop();
      this.entries.delete(profileId);
      this.opts.audit?.record('launch.fail', { profileId, error: spawnErr?.message ?? 'no debugging endpoint' });
      throw new LauncherError('start_failed', spawnErr ? `Failed to spawn engine: ${spawnErr.message}` : 'Engine did not expose a debugging endpoint');
    }
    if (cdpExt) {
      try { await this.loadExtensionsViaCdp(ws, extensionDirs!, profile.startPages); }
      catch (e) {
        await this.kill(entry);
        await entry.forwarder?.stop();
        this.entries.delete(profileId);
        this.opts.audit?.record('launch.fail', { profileId, error: 'extension load failed: ' + (e as Error).message });
        throw new LauncherError('start_failed', 'Could not load extensions: ' + (e as Error).message);
      }
    }
    this.opts.audit?.record('launch.start', { profileId, pid: child.pid, port, headless: !!o.headless, extensions: extensionDirs?.length ?? 0 });
    entry.info = { profileId, pid: child.pid!, port, wsEndpoint: ws, startedAt: Date.now() };
    return entry.info;
  }

  /** Extensions.loadUnpacked per verified dir, then open the start pages (so content scripts inject into them). */
  private async loadExtensionsViaCdp(ws: string, dirs: string[], startPages: string[] | undefined): Promise<void> {
    const c = await CdpClient.connect(ws, { timeoutMs: 15000 });
    try {
      for (const path of dirs) await c.send('Extensions.loadUnpacked', { path });
      const urls = (startPages ?? []).filter((u) => u && u !== 'about:blank');
      if (urls.length) {
        const blanks = (await c.getTargets()).filter((t) => t.type === 'page' && t.url === 'about:blank');
        for (const u of urls) await c.send('Target.createTarget', { url: u });
        for (const t of blanks) await c.send('Target.closeTarget', { targetId: t.targetId }).catch(() => undefined);
      }
    } finally { await c.close(); }
  }

  private async probe(port: number): Promise<string | undefined> {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (!r.ok) return undefined;
      const j = (await r.json()) as { webSocketDebuggerUrl?: string };
      return typeof j.webSocketDebuggerUrl === 'string' ? j.webSocketDebuggerUrl : undefined;
    } catch { return undefined; }
  }

  /** Graceful tree kill, then forced. Resolves when the process has exited. */
  private async kill(entry: Entry): Promise<void> {
    const child = entry.child;
    if (!child || entry.exited || child.pid === undefined) return;
    const pid = child.pid;
    const waitExit = (ms: number) => new Promise<boolean>((resolve) => {
      if (entry.exited) return resolve(true);
      const t = setTimeout(() => resolve(false), ms);
      entry.exitWaiters.push(() => { clearTimeout(t); resolve(true); });
    });
    const win = process.platform === 'win32';
    const taskkill = (force: boolean) => new Promise<void>((resolve) => {
      const k = spawn('taskkill', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], { stdio: 'ignore', windowsHide: true });
      k.once('error', () => resolve());
      k.once('exit', () => resolve());
    });
    if (win) await taskkill(false); else { try { child.kill('SIGTERM'); } catch { /* gone */ } }
    if (await waitExit(this.opts.gracefulMs ?? 5000)) return;
    if (win) await taskkill(true); else { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    if (!(await waitExit(3000))) { try { child.kill('SIGKILL'); } catch { /* gone */ } await waitExit(2000); }
  }

  async stop(profileId: string): Promise<boolean> {
    const e = this.entries.get(profileId);
    if (!e || !e.child) return false;
    await this.kill(e);
    this.entries.delete(profileId);
    this.opts.audit?.record('launch.stop', { profileId });
    this.afterExit(profileId);
    return true;
  }

  /** Quick/disposable profile (not started). Wiped and purged when it stops. */
  createQuick(data: Partial<ProfileData> = {}): Profile { return this.opts.store.createQuick(data); }

  /** Create a quick profile and start it. */
  async startQuick(data: Partial<ProfileData> = {}, o: { headless?: boolean } = {}): Promise<{ profile: Profile; info: RunningInfo }> {
    const profile = this.createQuick(data);
    try { return { profile, info: await this.start(profile.id, o) }; }
    catch (e) { this.opts.store.purge(profile.id); throw e; }
  }

  /** Keep a quick profile permanently (works while it is running). */
  saveAsRegular(profileId: string, name?: string): Profile { return this.opts.store.saveAsRegular(profileId, name); }

  /** Purge leftover quick profiles (e.g. after a crash) except currently running ones. */
  purgeStaleQuick(): string[] { return this.opts.store.purgeEphemeral(this.list().map((r) => r.profileId)); }

  /** Called once a profile's browser has exited: wipe ephemeral profiles. */
  private afterExit(profileId: string) {
    try {
      const p = this.opts.store.get(profileId);
      if (p?.ephemeral) this.opts.store.purge(profileId);
    } catch { /* store closed or dir busy; purgeStaleQuick() will catch it */ }
  }

  status(profileId: string): { running: boolean } & Partial<RunningInfo> {
    const info = this.entries.get(profileId)?.info;
    return info ? { running: true, ...info } : { running: false };
  }

  list(): RunningInfo[] {
    return [...this.entries.values()].flatMap((e) => (e.info ? [e.info] : []));
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
  }
}
