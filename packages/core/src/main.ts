#!/usr/bin/env node
/**
 * ABX server entry: opens the encrypted store, wires launcher + REST API + web UI.
 *
 * Env:
 *   ABX_PASSWORD     master password (required; never logged)
 *   ABX_DATA_DIR     data directory (default: ./abx-data)
 *   ABX_ENGINE_PATH  path to a patched-Chromium binary you have vetted yourself
 *   ABX_ENGINE       fingerprint-chromium | stock (default: stock when no ABX_ENGINE_PATH)
 *   ABX_GEO_MATCH=1  opt in to exit-IP lookup (third-party call) for tz/lang/geo matching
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
import { FingerprintChromiumAdapter } from './engine/fingerprintChromium.js';
import { StockChromiumAdapter } from './engine/stockChromium.js';
import { checkProxy, defaultFetchIpInfo } from './proxy/index.js';
import { Launcher } from './launcher/launcher.js';
import { AuditLog } from './features/audit.js';
import { StatusStore } from './features/status.js';
import { ExtensionManager } from './features/extensions.js';
import { createApiServer } from './api/server.js';
import { Vault } from './vault/vault.js';
import { processUsesPath } from './vault/liveProbe.js';
import { createUiServer } from './ui/index.js';

async function main() {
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
  const adapter = engineName === 'stock' ? new StockChromiumAdapter(enginePath || undefined) : new FingerprintChromiumAdapter(enginePath);
  if (engineName === 'stock') console.warn('[abx] STOCK engine: isolation, proxy and automation only. NO fingerprint spoofing (stock Chrome ignores it).');
  // Opt-in (ABX_GEO_MATCH=1): look up each proxy's exit IP via ip-api.com to match timezone/language/geo/WebRTC.
  // This sends the proxy's exit IP to a third-party service, so it is off by default.
  const ipLookup = process.env.ABX_GEO_MATCH === '1'
    ? async (p: Parameters<typeof checkProxy>[0]) => {
        const r = await checkProxy(p, { fetchIpInfo: defaultFetchIpInfo() });
        return r.ok && r.exitIp && r.timezone && r.country && r.lat !== undefined && r.lon !== undefined
          ? { ip: r.exitIp, timezone: r.timezone, country: r.country, lat: r.lat, lon: r.lon, languages: ['en-US', 'en'] }
          : undefined;
      }
    : undefined;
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
  const launcher = new Launcher({ store, adapter, audit, extensions, ipLookup, vault });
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
