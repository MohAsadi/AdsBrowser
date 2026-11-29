#!/usr/bin/env node
/**
 * ABX server entry: opens the encrypted store, wires launcher + REST API + web UI.
 *
 * Env:
 *   ABX_PASSWORD     master password (required; never logged)
 *   ABX_DATA_DIR     data directory (default: ./abx-data)
 *   ABX_ENGINE_PATH  path to a patched-Chromium binary you have vetted yourself
 *   ABX_API_KEY      API key (default: random, printed once)
 *   ABX_API_PORT / ABX_UI_PORT  (defaults 50400 / 50401)
 */
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { ProfileStore } from './store/profileStore.js';
import { FingerprintChromiumAdapter } from './engine/fingerprintChromium.js';
import { Launcher } from './launcher/launcher.js';
import { AuditLog } from './features/audit.js';
import { StatusStore } from './features/status.js';
import { ExtensionManager } from './features/extensions.js';
import { createApiServer } from './api/server.js';
import { createUiServer } from './ui/index.js';

async function main() {
  const password = process.env.ABX_PASSWORD;
  if (!password) { console.error('Set ABX_PASSWORD (master password for the encrypted store).'); process.exit(2); }
  const dataDir = resolve(process.env.ABX_DATA_DIR ?? './abx-data');
  const enginePath = process.env.ABX_ENGINE_PATH ?? '';
  const apiKey = process.env.ABX_API_KEY ?? randomBytes(24).toString('hex');
  const apiPort = Number(process.env.ABX_API_PORT ?? 50400);
  const uiPort = Number(process.env.ABX_UI_PORT ?? 50401);

  const audit = new AuditLog(dataDir);
  const statuses = new StatusStore(dataDir);
  const extensions = new ExtensionManager(dataDir, audit);
  const store = new ProfileStore(dataDir, password, { audit, statuses });
  const adapter = new FingerprintChromiumAdapter(enginePath);
  const launcher = new Launcher({ store, adapter, audit, extensions });
  const purged = launcher.purgeStaleQuick(); // leftovers of quick profiles from a crashed session
  if (purged.length) console.warn(`[abx] Removed ${purged.length} stale quick profile(s).`);
  if (!(await adapter.locate())) console.warn('[abx] No engine found at ABX_ENGINE_PATH: profiles can be managed but not started.');

  const api = createApiServer({ launcher, store, apiKey, port: apiPort, statuses, extensions, audit, state: { dir: dataDir, password } });
  await api.listen();
  const ui = createUiServer({ apiUrl: `http://127.0.0.1:${apiPort}`, apiKey, port: uiPort });
  const uiUrl = (await ui.listen()).url;

  console.log(`[abx] API  http://127.0.0.1:${apiPort}  (key: ${process.env.ABX_API_KEY ? '<from ABX_API_KEY>' : apiKey})`);
  console.log(`[abx] UI   ${uiUrl}`);

  const shutdown = async () => {
    await launcher.stopAll();
    await ui.close(); await api.close(); store.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => { console.error('[abx] fatal:', e instanceof Error ? e.message : e); process.exit(1); });
