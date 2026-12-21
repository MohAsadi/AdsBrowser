#!/usr/bin/env node
/**
 * ABX server entry: opens the encrypted store, wires launcher + REST API + web UI.
 *
 * Env:
 *   ABX_PASSWORD     master password (required; never logged)
 *   ABX_DATA_DIR     data directory (default: ./abx-data)
 *   ABX_ENGINE_PATH  path to a patched-Chromium binary you have vetted yourself
 *   ABX_DISABLE_SPOOFING  diagnostics: comma list of font,audio,canvas,clientrects,gpu passed as --disable-spoofing (real hardware leaks)
 *   ABX_ENGINE       fingerprint-chromium | stock (default: stock when no ABX_ENGINE_PATH)
 *   ABX_GEO_MATCH=0  opt OUT of the default exit-IP lookup (ipwho.is/ipapi.co through the proxy, cross-checked) used to match
 *                        tz/lang/geo/WebRTC for proxied profiles. Default ON; a failed lookup refuses the launch (fail closed).
 *   ABX_GEO_TRUST_SINGLE=1  accept one geo provider's answer even if the two providers disagree on country/timezone
 *   ABX_ENGINE_STRICT=1  refuse to launch a profile whose engine binary SHA-256 differs from its pin (default: warn + audit only)
 *   ABX_KILLSWITCH_INTERVAL_MS / ABX_KILLSWITCH_THRESHOLD  proxy kill-switch probe interval (15000) and consecutive failures (2)
 *   ABX_API_KEY      API key, at least 32 characters (default: random 64 hex chars, printed ONCE to stderr)
 *   ABX_API_PORT / ABX_UI_PORT  (defaults 50400 / 50401)
 *   ABX_ONE_BY_ONE=1     start profiles one at a time (queue); default for the runtime setting "oneByOne"
 *   ABX_TRASH_RETENTION_DAYS  default for the "trashRetentionDays" setting (default 30; 0 = never auto-delete)
 *   ABX_ALLOW_PRIVATE_CHANGE_IP=1  let change-IP URLs target private/loopback/LAN addresses (e.g. a provider panel on
 *                        your LAN). Off by default (SSRF protection); can only be enabled here, never via API/CLI/MCP/UI.
 *   ABX_ALLOW_PRIVATE_PROXY_CHECK=1  let /v1/proxies/check and assign(onlyWorking) test proxies on private/LAN/loopback
 *                        addresses. Off by default (SSRF / internal port scan protection); operator-only.
 *   ABX_RESET_STATE=1    start with empty api-state when it cannot be decrypted/read (default: refuse to start).
 *
 * DESKTOP MODE (ABX_DESKTOP=1, used by the Electron shell; non-desktop behaviour and output are unchanged):
 *   ABX_API_KEY     REQUIRED, >= 32 characters (the shell generates it; it is never printed)
 *   ABX_UI_TOKEN    REQUIRED, >= 32 characters of [A-Za-z0-9_.~-]: the UI session token (instead of a random one; never printed)
 *   ABX_API_PORT / ABX_UI_PORT  0 = let the OS pick a free port (default in desktop mode when unset)
 *   NOTHING secret is printed. Exactly one machine-readable stdout line once BOTH servers listen:
 *       ABX_READY {"api":"http://127.0.0.1:<p>","ui":"http://127.0.0.1:<q>/"}
 *   A fatal problem prints exactly one line and exits non-zero:
 *       ABX_ERROR {"code":"wrong_password|bad_config|port_in_use|unknown","message":"..."}
 *   (exit codes: bad_config 2, wrong_password 3, port_in_use 4, unknown 1). A missing engine is NOT fatal (profiles can be managed, not started).
 *   Graceful stop (stop profiles, close servers + store, exit 0): SIGTERM, SIGINT, the line `shutdown` on stdin, or stdin closing
 *   (the shell died: the backend must not outlive it).
 */
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { ProfileStore } from './store/profileStore.js';
import { EngineManager } from './engine/registry.js';
import { createGeoLookup } from './proxy/index.js';
import { EnginePinner } from './launcher/enginePin.js';
import { Launcher } from './launcher/launcher.js';
import { AuditLog } from './features/audit.js';
import { StatusStore } from './features/status.js';
import { ExtensionManager } from './features/extensions.js';
import { createApiServer } from './api/server.js';
import { Vault } from './vault/vault.js';
import { processUsesPath } from './vault/liveProbe.js';
import { createUiServer } from './ui/index.js';

/** Desktop mode (ABX_DESKTOP=1): machine-readable lines for the Electron shell, nothing secret on stdout/stderr. */
let desktopMode = false;
type DesktopCode = 'wrong_password' | 'bad_config' | 'port_in_use' | 'unknown';
const DESKTOP_EXIT: Record<DesktopCode, number> = { unknown: 1, bad_config: 2, wrong_password: 3, port_in_use: 4 };
/** Thrown after the exit has been scheduled so the caller's code stops; ignored by the top-level handler. */
class FatalExit extends Error {}

/** Fatal startup problem. Desktop: ONE `ABX_ERROR {...}` stdout line, then a non-zero exit. Otherwise the legacy stderr text + the legacy exit code. */
function die(code: DesktopCode, message: string, legacy: { text: string; exit: number }): never {
  if (!desktopMode) { console.error(legacy.text); process.exit(legacy.exit); }
  process.stdout.write('ABX_ERROR ' + JSON.stringify({ code, message: message.slice(0, 300) }) + '\n', () => process.exit(DESKTOP_EXIT[code]));
  throw new FatalExit(code);
}

function listenFailure(what: string, e: unknown): never {
  if (desktopMode && (e as NodeJS.ErrnoException)?.code === 'EADDRINUSE') return die('port_in_use', `The ${what} port is already in use`, { text: `[abx] fatal: ${what} port in use`, exit: 1 });
  throw e;
}

async function main() {
  // Tiny dependency-free .env loader: <cwd>/.env, ABX_* keys only, never overrides variables already set, values never logged.
  try {
    const { readFileSync } = await import('node:fs');
    for (const line of readFileSync(resolve('.env'), 'utf8').split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?(ABX_[A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m || line.trimStart().startsWith('#')) continue;
      let v = m[2];
      if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.endsWith(v[0])) v = v.slice(1, -1);
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  } catch { /* no .env */ }
  desktopMode = process.env.ABX_DESKTOP === '1';
  const password = process.env.ABX_PASSWORD;
  if (!password) die('bad_config', 'ABX_PASSWORD is not set', { text: 'Set ABX_PASSWORD (master password for the encrypted store).', exit: 2 });
  const dataDir = resolve(process.env.ABX_DATA_DIR ?? './abx-data');
  const enginePath = process.env.ABX_ENGINE_PATH ?? '';
  const envKey = process.env.ABX_API_KEY;
  if (envKey !== undefined && envKey.length < 32) die('bad_config', 'ABX_API_KEY must be at least 32 characters', { text: 'ABX_API_KEY must be at least 32 characters (e.g. `openssl rand -hex 32`). Unset it to get a random 64-character key.', exit: 2 });
  if (desktopMode && envKey === undefined) die('bad_config', 'ABX_API_KEY is required in desktop mode', { text: '', exit: 2 });
  const apiKey = envKey ?? randomBytes(32).toString('hex');
  // Desktop: the shell supplies the UI session token (so it can open the UI itself) and usually asks for OS-chosen ports (0).
  const uiToken = process.env.ABX_UI_TOKEN;
  if (desktopMode && (uiToken === undefined || uiToken.length < 32 || uiToken.length > 256 || !/^[A-Za-z0-9_.~-]+$/.test(uiToken))) {
    die('bad_config', 'ABX_UI_TOKEN is required in desktop mode: 32-256 characters of [A-Za-z0-9_.~-]', { text: '', exit: 2 });
  }
  const portEnv = (name: string, dflt: number): number => {
    const raw = process.env[name];
    if (desktopMode && raw !== undefined && (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535)) die('bad_config', `${name} must be an integer 0..65535`, { text: '', exit: 2 });
    return raw === undefined ? dflt : Number(raw);
  };
  const apiPort = portEnv('ABX_API_PORT', desktopMode ? 0 : 50400);
  const uiPort = portEnv('ABX_UI_PORT', desktopMode ? 0 : 50401);

  const audit = new AuditLog(dataDir);
  const statuses = new StatusStore(dataDir);
  const extensions = new ExtensionManager(dataDir, audit);
  const store = await ProfileStore.open(dataDir, password, { audit, statuses });
  audit.setKey(store.deriveSubKey("audit")); // keyed (HMAC) audit chain from here on
  // ABX_ENGINE=fingerprint-chromium (needs ABX_ENGINE_PATH) | stock (installed Chrome/Edge, or ABX_ENGINE_PATH).
  // Default: fingerprint-chromium if ABX_ENGINE_PATH is set, otherwise stock.
  // Diagnostics only: ABX_DISABLE_SPOOFING=<comma list of font,audio,canvas,clientrects,gpu> maps to the engine's --disable-spoofing.
  const spoofAllowed = new Set(['font', 'audio', 'canvas', 'clientrects', 'gpu']);
  const disableSpoofing = (process.env.ABX_DISABLE_SPOOFING ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const badSpoof = disableSpoofing.filter((x) => !spoofAllowed.has(x));
  if (badSpoof.length) { const m = `ABX_DISABLE_SPOOFING: unknown value(s) ${badSpoof.join(',')}; allowed: ${[...spoofAllowed].join(',')}`; die('bad_config', m, { text: m, exit: 2 }); }
  // Engine registry (Batch 5): discovers installed engines (engines folders, ABX_ENGINE_PATH, stock Chrome/Edge), applies the known-issue
  // workarounds PER BUILD (e.g. canvas spoofing OFF for fingerprint-chromium 150.0.7871.186, which hangs pages on canvas text readback;
  // opt out with ABX_ENGINE_KNOWN_ISSUES=0) and resolves each profile's own engine. The DEFAULT engine is the one chosen in the Engines
  // dialog (<data dir>/engine-config.json, applied at start) else ABX_ENGINE / ABX_ENGINE_PATH as before.
  const engines = new EngineManager({ dataDir });
  const boot = await engines.startup({ disableSpoofing });
  const adapter = boot.adapter;
  if (boot.autoDisabled.length) console.warn(`[abx] KNOWN ENGINE BUG in ${boot.entry?.label ?? 'the engine'}: ${boot.autoDisabled.join(',')} spoofing auto-DISABLED (it hangs pages on canvas text readback). Canvas exposes the real hardware. ABX_ENGINE_KNOWN_ISSUES=0 forces it back on.`);
  else if (disableSpoofing.length) console.warn(`[abx] engine spoofing DISABLED for: ${disableSpoofing.join(',')} (diagnostics only; these surfaces expose the real hardware)`);
  if (boot.source === 'config') console.warn(`[abx] default engine: ${boot.entry?.id} (chosen in the Engines dialog; remove it there to go back to ABX_ENGINE/ABX_ENGINE_PATH)`);
  if (boot.stock) console.warn('[abx] STOCK engine: isolation, proxy and automation only. NO fingerprint spoofing (stock Chrome ignores it).');
  // Geo-sync is ON by default for proxied profiles: the exit IP is looked up THROUGH the proxy (ipwho.is + ipapi.co over HTTPS,
  // cross-checked) before launch to match timezone/language/geolocation/WebRTC. PRIVACY TRADE-OFF: this sends the proxy's exit IP
  // to those third-party services. Opt out with ABX_GEO_MATCH=0. Fail closed: no lookup result -> the profile does not launch.
  const geoOn = process.env.ABX_GEO_MATCH !== '0';
  const geoLookup = geoOn ? createGeoLookup() : undefined;
  // Engine pinning: SHA-256 + version of the located binary, recorded in each new profile and checked before every launch.
  const pinner = new EnginePinner(adapter);
  const provider = pinner.provider();
  await Promise.resolve(provider()).catch(() => undefined); // warm the hash cache so profile creation pins synchronously
  store.setEngineInfoProvider(provider);
  // Profile-data vault (opt-in per profile, or globally with ABX_VAULT=1): browser data dirs encrypted at rest.
  let launcherRef: Launcher | undefined;
  const vault = new Vault({
    dataDir, key: store.deriveSubKey('vault'), plainDir: (id) => store.userDataDir(id), defaultGlobal: process.env.ABX_VAULT === '1',
    eligible: (id) => !store.get(id)?.ephemeral, audit,
    // running OR starting: blocks migrations / data swaps (the launcher's own start goes through beforeStart, which ignores this)
    isBusy: (id) => launcherRef?.busy(id) === true,
    // a browser that survived a server restart still uses its run dir: never seal/shred under it (fails closed)
    isLive: (runPath) => processUsesPath(runPath),
  });
  // Permanent deletion (purge, trash expiry, quick-profile wipe) also deletes the sealed file.
  store.setOnPurge((id) => vault.forget(id));
  const rec = await vault.recover(); // re-seal plaintext left by a crash BEFORE any profile can start
  if (rec.resealed.length || rec.failed.length || rec.live.length) console.warn(`[abx] vault recovery: resealed ${rec.resealed.length}, FAILED ${rec.failed.length}, still in use by a live process ${rec.live.length} (see GET /v1/vault/status)`);
  // Sealed files of profiles that no longer exist (e.g. purged by an older version) are removed.
  for (const id of await vault.orphans([...store.list(), ...store.list({ trash: true })].map((p) => p.id))) await vault.forget(id).catch(() => undefined);
  const launcher = new Launcher({
    store, adapter, audit, extensions, vault, enginePinner: pinner, engines,
    ipLookup: geoLookup,
    // Kill-switch probe: through the forwarder to the lookup host when geo-sync is on (already consented), else upstream liveness only.
    killSwitch: { intervalMs: Number(process.env.ABX_KILLSWITCH_INTERVAL_MS) || 15000, threshold: Number(process.env.ABX_KILLSWITCH_THRESHOLD) || 2, ...(geoOn ? { target: { host: 'ipwho.is', port: 443 } } : {}) },
  });
  launcherRef = launcher;
  const purged = launcher.purgeStaleQuick(); // leftovers of quick profiles from a crashed session
  if (purged.length) console.warn(`[abx] Removed ${purged.length} stale quick profile(s).`);
  if (!(await adapter.locate())) console.warn('[abx] No engine found at ABX_ENGINE_PATH: profiles can be managed but not started.');

  // Runtime settings live in the encrypted api-state; env vars only provide the startup defaults.
  // Expired trash (setting trashRetentionDays) is purged at startup and then hourly.
  const days = process.env.ABX_TRASH_RETENTION_DAYS;
  const api = createApiServer({
    launcher, store, vault, apiKey, port: apiPort, statuses, extensions, audit, state: { dir: dataDir, password },
    settingsDefaults: { oneByOne: process.env.ABX_ONE_BY_ONE === '1', ...(days !== undefined && /^\d+$/.test(days) ? { trashRetentionDays: Number(days) } : {}) },
    changeIp: { allowPrivate: process.env.ABX_ALLOW_PRIVATE_CHANGE_IP === '1' },
    allowPrivateProxyCheck: process.env.ABX_ALLOW_PRIVATE_PROXY_CHECK === '1',
    trashSweep: {},
    tasks: { allowLocal: process.env.ABX_TASKS_ALLOW_LOCAL === '1' },
    ...(geoLookup ? { bulkCountry: { geoLookup } } : {}),
  });
  let boundApi: number, boundUi: number, uiUrl = '';
  let ui: ReturnType<typeof createUiServer> | undefined;
  try {
    boundApi = (await api.listen().catch((e) => listenFailure('API', e))).port;
    ui = createUiServer({ apiUrl: `http://127.0.0.1:${boundApi}`, apiKey, port: uiPort, ...(desktopMode ? { token: uiToken } : {}) });
    const l = await ui.listen().catch((e) => listenFailure('UI', e));
    boundUi = l.port; uiUrl = l.url;
  } catch (e) {
    await ui?.close().catch(() => undefined);
    await api.close().catch(() => undefined);
    store.close();
    throw e;
  }
  const uiServer = ui;

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await launcher.stopAll(); if (desktopMode) console.error('[abx] shutdown: profiles stopped');
      await uiServer.close(); if (desktopMode) console.error('[abx] shutdown: ui closed');
      await api.close(); if (desktopMode) console.error('[abx] shutdown: api closed');
      store.close(); if (desktopMode) console.error('[abx] shutdown: store closed');
    } catch (e) { if (desktopMode) console.error('[abx] shutdown error: ' + (e instanceof Error ? e.message : String(e))); }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (desktopMode) {
    // The shell cannot reliably send SIGTERM on Windows: a `shutdown` line on stdin does the same graceful stop.
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (l) => { if (l.trim() === 'shutdown') void shutdown(); });
    // Lifecycle: the shell owns this process through the stdin pipe. When the pipe closes (the shell crashed or was killed) nobody can
    // stop the backend any more, so it shuts down gracefully by itself instead of running (and holding profiles/ports) forever.
    rl.on('close', () => { void shutdown(); });
    process.stdin.on('error', () => { void shutdown(); });
    // The only stdout line: no key, no token.
    console.log('ABX_READY ' + JSON.stringify({ api: `http://127.0.0.1:${boundApi}`, ui: `http://127.0.0.1:${boundUi}/` }));
    return;
  }

  console.log(`[abx] API  http://127.0.0.1:${apiPort}`);
  // Secrets go to stderr only (stdout is commonly captured into logs). The UI URL embeds a session token.
  if (!envKey) console.error(`[abx] API key (SECRET, shown once, do not share or log): ${apiKey}`);
  console.error(`[abx] UI   ${uiUrl}  (SECRET: contains an access token)`);
  const st = api.settings();
  console.log(`[abx] settings: oneByOne=${st.oneByOne} trashRetentionDays=${st.trashRetentionDays}${process.env.ABX_ALLOW_PRIVATE_CHANGE_IP === '1' ? ' (private change-IP targets ALLOWED)' : ''}`);
}

main().catch((e) => {
  if (e instanceof FatalExit) return;
  const msg = e instanceof Error ? e.message : String(e);
  if (!desktopMode) { console.error('[abx] fatal:', msg); process.exit(1); }
  // Desktop: wrong password and unknown failures; the message is the error text only (no env values are ever included in them).
  try {
    if (/wrong master password/i.test(msg)) die('wrong_password', 'Wrong master password', { text: '', exit: 3 });
    die('unknown', msg, { text: '', exit: 1 });
  } catch { /* FatalExit: exit already scheduled */ }
});
