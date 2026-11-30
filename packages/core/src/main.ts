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
 */
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { ProfileStore } from './store/profileStore.js';
import { FingerprintChromiumAdapter, engineVersionFromPath } from './engine/fingerprintChromium.js';
import { StockChromiumAdapter } from './engine/stockChromium.js';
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
  const password = process.env.ABX_PASSWORD;
  if (!password) { console.error('Set ABX_PASSWORD (master password for the encrypted store).'); process.exit(2); }
  const dataDir = resolve(process.env.ABX_DATA_DIR ?? './abx-data');
  const enginePath = process.env.ABX_ENGINE_PATH ?? '';
  const envKey = process.env.ABX_API_KEY;
  if (envKey !== undefined && envKey.length < 32) { console.error('ABX_API_KEY must be at least 32 characters (e.g. `openssl rand -hex 32`). Unset it to get a random 64-character key.'); process.exit(2); }
  const apiKey = envKey ?? randomBytes(32).toString('hex');
  const apiPort = Number(process.env.ABX_API_PORT ?? 50400);
  const uiPort = Number(process.env.ABX_UI_PORT ?? 50401);

  const audit = new AuditLog(dataDir);
  const statuses = new StatusStore(dataDir);
  const extensions = new ExtensionManager(dataDir, audit);
  const store = await ProfileStore.open(dataDir, password, { audit, statuses });
  audit.setKey(store.deriveSubKey("audit")); // keyed (HMAC) audit chain from here on
  // ABX_ENGINE=fingerprint-chromium (needs ABX_ENGINE_PATH) | stock (installed Chrome/Edge, or ABX_ENGINE_PATH).
  // Default: fingerprint-chromium if ABX_ENGINE_PATH is set, otherwise stock.
  const engineName = process.env.ABX_ENGINE ?? (enginePath ? 'fingerprint-chromium' : 'stock');
  // Diagnostics only: ABX_DISABLE_SPOOFING=<comma list of font,audio,canvas,clientrects,gpu> maps to the engine's --disable-spoofing.
  const spoofAllowed = new Set(['font', 'audio', 'canvas', 'clientrects', 'gpu']);
  const disableSpoofing = (process.env.ABX_DISABLE_SPOOFING ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const badSpoof = disableSpoofing.filter((x) => !spoofAllowed.has(x));
  if (badSpoof.length) { console.error(`ABX_DISABLE_SPOOFING: unknown value(s) ${badSpoof.join(',')}; allowed: ${[...spoofAllowed].join(',')}`); process.exit(2); }
  // KNOWN ENGINE BUG (verified live 2026-11-30, scripts/engine-canvas-repro.mjs): fingerprint-chromium 150.0.7871.186 freezes the page
  // forever on canvas fillText + toDataURL/getImageData whenever --fingerprint is set, which would hang any real site that draws canvas
  // text. Until another release is adopted, canvas spoofing is turned OFF for exactly that build (the real canvas fingerprint is then
  // exposed). Opt out of this workaround with ABX_ENGINE_KNOWN_ISSUES=0 (pages drawing canvas text will then freeze).
  if (engineName !== 'stock' && process.env.ABX_ENGINE_KNOWN_ISSUES !== '0' && enginePath && engineVersionFromPath(enginePath) === '150.0.7871.186' && !disableSpoofing.includes('canvas')) {
    disableSpoofing.push('canvas');
    console.warn('[abx] KNOWN ENGINE BUG in fingerprint-chromium 150.0.7871.186: canvas spoofing auto-DISABLED (it hangs pages on canvas text readback). Canvas exposes the real hardware. ABX_ENGINE_KNOWN_ISSUES=0 forces it back on.');
  } else if (disableSpoofing.length) console.warn(`[abx] engine spoofing DISABLED for: ${disableSpoofing.join(',')} (diagnostics only; these surfaces expose the real hardware)`);
  const adapter = engineName === 'stock' ? new StockChromiumAdapter(enginePath || undefined) : new FingerprintChromiumAdapter(enginePath, { disableSpoofing });
  if (engineName === 'stock') console.warn('[abx] STOCK engine: isolation, proxy and automation only. NO fingerprint spoofing (stock Chrome ignores it).');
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
    store, adapter, audit, extensions, vault, enginePinner: pinner,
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
  });
  await api.listen();
  const ui = createUiServer({ apiUrl: `http://127.0.0.1:${apiPort}`, apiKey, port: uiPort });
  const uiUrl = (await ui.listen()).url;

  console.log(`[abx] API  http://127.0.0.1:${apiPort}`);
  // Secrets go to stderr only (stdout is commonly captured into logs). The UI URL embeds a session token.
  if (!envKey) console.error(`[abx] API key (SECRET, shown once, do not share or log): ${apiKey}`);
  console.error(`[abx] UI   ${uiUrl}  (SECRET: contains an access token)`);
  const st = api.settings();
  console.log(`[abx] settings: oneByOne=${st.oneByOne} trashRetentionDays=${st.trashRetentionDays}${process.env.ABX_ALLOW_PRIVATE_CHANGE_IP === '1' ? ' (private change-IP targets ALLOWED)' : ''}`);

  const shutdown = async () => {
    await launcher.stopAll();
    await ui.close(); await api.close(); store.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => { console.error('[abx] fatal:', e instanceof Error ? e.message : e); process.exit(1); });
