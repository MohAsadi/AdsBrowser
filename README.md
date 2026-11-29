# ABX — personal anti-detect browser manager

Local-only manager for isolated browser profiles (see `SPEC.md`, research in `antidetect-browsers-research.md`).
Windows-first, TypeScript, Node 22+. The browser **engine is pluggable and not bundled**.

## Run
```powershell
npm install
npm test
npm run build
$env:ABX_PASSWORD = "your master password"      # encrypts profile records at rest
$env:ABX_ENGINE_PATH = "C:\path\to\vetted\chrome.exe"   # optional until you have an engine
# optional: $env:ABX_ONE_BY_ONE=1 (queue launches), $env:ABX_TRASH_RETENTION_DAYS=30, $env:ABX_ALLOW_PRIVATE_CHANGE_IP=1 (LAN change-IP URLs; SSRF risk, see below)
node packages/core/dist/main.js                  # prints the UI URL (token in the fragment)
```
API: `http://127.0.0.1:50400/v1` (Bearer key, loopback only). UI: `http://127.0.0.1:50401`.
CLI: `node packages/core/dist/cli/bin.js` (`abx`), MCP (stdio): `node packages/core/dist/mcp/bin.js`.

## Status per spec item
Legend: **Done** = wired into API/CLI/MCP/UI and tested · **Lib** = library only · **Partial** · **Engine** = needs a real patched engine · **No** = not built.

| Item | Status |
|---|---|
| Encrypted profile store, isolated data dirs, trash/restore/purge | Done (records encrypted; browser data dirs are plaintext, written by the engine) |
| Fingerprint generator/validator/IP-match | Done in launcher (IP match opt-in: ABX_GEO_MATCH=1, calls ip-api.com). **Spoofing needs a patched engine**; fingerprint-chromium flags verified vs its README: it applies only seed/platform/timezone/languages/cores (not screen, memory, fonts, client hints, geo, WebRTC); GPU flags were removed upstream in Chrome 144 |
| Proxy parse/check/assign, authenticated forwarder | Done (real-browser tested through forwarder) |
| Proxy rotation scheduler / change-IP URL | **Done** (API `GET/POST/DELETE /rotations`, `POST /proxies/change-ip`; CLI `abx rotations …`, `abx proxies change-ip`; MCP `list_rotations`/`add_rotation`/`remove_rotation`/`change_ip`; UI Settings dialog). Per-profile or per-proxy (host:port) URL, optional interval 60..86400 s, runs in-process, persisted encrypted. **SSRF-guarded** (see below). Tested with fake clock + fake caller + real local HTTP; not exercised against a real provider |
| localStorage import/export for a running profile | **Done** (API `GET/POST /profiles/:id/localstorage`, CLI `abx localstorage …`, MCP `export_local_storage` (readwrite) / `import_local_storage` (full), UI "Storage" button). Navigates a tab to each origin; tested against a fake CDP only, not a real browser |
| One-by-one launch queue | **Done**, runtime-togglable (`ABX_ONE_BY_ONE=1` sets the startup default; `PATCH /settings`, `abx settings set --one-by-one on`, MCP `set_settings`, UI Settings). Enforced in the API layer for the start route, quick-start and scheduled starts; direct `Launcher.start()` callers are not queued (the Launcher's own `oneByOne` option is unchanged and unused by `main.ts`) |
| Configurable trash expiry | **Done**: setting `trashRetentionDays` (default 30, 0 = never), `ProfileStore.purgeExpiredTrash(days)` permanently deletes expired trash incl. data dirs (audit-logged), run at startup and hourly in the server process; changing the setting takes effect at the next hourly sweep |
| Launcher + REST API + CDP endpoint | Done. Verified live (scripts/e2e-live.mjs, 18 checks) with installed Chrome headless: start/stop, cookie import/export via API (browser-level Storage.*), workflow, password lock (423), quick-profile cleanup, Playwright `connectOverCDP` (navigator.webdriver=false). Selenium and Puppeteer not run (same CDP endpoint) |
| Bulk import (CSV/TSV/TXT), templates, history, cookies JSON/Netscape, encrypted export bundle | Done (no .xlsx; bundle carries records, not live sessions) |
| Statuses, start pages, quick profiles, per-profile password | Done |
| Bookmarks | Done: written into `Default/Bookmarks` before each launch (nested `folder` as `A/B`; only entries marked `abx_owned` are managed, user-added bookmarks are kept; Chromium-compatible MD5 checksum; stale `EncryptedBookmarks2` mirror dropped). Live-verified in Chrome 158 |
| CDP emulation layer for the STOCK adapter (opt-in via `capabilities.cdpEmulation`, off with `Launcher({emulation:false})`) | Done. Native CDP overrides on every target (pages, new tabs, iframes, workers; applied before page scripts via `Target.setAutoAttach`+`runIfWaitingForDebugger`): user agent + client hints + `navigator.platform`, languages/Accept-Language, locale, timezone, geolocation (+permission), screen/viewport/DPR, `hardwareConcurrency`, touch off; WebRTC `disable_non_proxied_udp` flag when a proxy is used. Live-verified on Chrome. It is CONSISTENCY emulation, NOT detection resistance: it does NOT cover canvas/WebGL/audio/ClientRects noise, WebGL vendor/renderer, fonts, deviceMemory, availScreen/outerWidth, TLS/JA3 or the real Chrome version/feature set. Known quirk: tabs born with a URL are re-navigated once (extra GET) because Chromium applies the timezone override too late for their first document; cross-origin iframes get no geolocation (Permissions-Policy). Needs a patched engine for anything beyond this |
| Extensions (local zip/dir, hash pin, warnings, no store) | Done. Verified dirs are loaded via CDP `Extensions.loadUnpacked` right after start for the stock adapter (installed branded Chrome 158 ignores `--load-extension`; Edge 158 honours the flag and also accepts the CDP call; start pages are opened after loading so content scripts inject). Fingerprint-chromium/Chromium engines keep `--load-extension`. Live-verified on Chrome and Edge |
| Audit log (hash-chained) | Done (truncation detectable only with an external head hash) |
| CLI, MCP (read/readwrite/full), local web UI | Done (UI is a local web page, not Electron) |
| Cookie robot, synchronizer, workflows, scheduler | Done vs fake CDP; not exercised against real sites |
| Stable hashes across restarts, public checkers (Pixelscan/CreepJS/BrowserScan/Iphey), webdriver leak check | **Engine**: unverified |
| Virtual camera, WebGPU/TLS toggles actually applied | Engine |
| Cloud sync, teams, billing, cloud phones, mobile apps, certifications | No (out of scope) |
| CAPTCHA / SMS-code integrations | No (deliberately excluded) |

## Product surface (API `/v1`, CLI, MCP, UI)
Besides profile CRUD/start/stop the API exposes: `proxies/{parse,check,assign}`, `profiles/import` (CSV/TSV/TXT), `templates` + `profiles/from-template`, `profiles/:id/cookies` (json/netscape/header), `history`, `export` / `import-bundle` (encrypted), `profiles/:id/{robot,workflow,abort}`, `sync/{start,stop}`, `layout/tile`, `schedules`, `statuses`, `extensions` (local zip/dir only, with warnings), `audit?verify=1`, `profiles/quick`, `profiles/:id/{save-regular,password}`, `settings` (GET/PATCH), `rotations` (GET/POST/DELETE) + `proxies/change-ip`, `profiles/:id/localstorage` (GET/POST).

### Settings, rotation and the SSRF risk
- **Settings** (`GET/PATCH /v1/settings`, `abx settings get|set`, MCP `get_settings` (read) / `set_settings` (full), UI Settings dialog): `oneByOne` (bool) and `trashRetentionDays` (0..3650). Stored in the encrypted `api-state.bin`; env vars (`ABX_ONE_BY_ONE`, `ABX_TRASH_RETENTION_DAYS`) are only startup defaults. Lowering the retention can permanently delete existing trash within the hour.
- **Change-IP URLs call out to a URL you supply, so they are an SSRF vector.** The server refuses http(s) targets that are private, loopback, link-local (cloud metadata 169.254.169.254), CGNAT, multicast or IPv6 ULA/link-local (including IPv4 hidden in v4-mapped/NAT64/6to4 forms and decimal/hex spellings), single-label and `.local/.internal` names; hostnames are re-checked on every call against the addresses they resolve to and the connection is made to exactly that validated address (DNS-rebinding safe); redirects are not followed; the response body is capped and never returned. Only an operator can relax this: `ABX_ALLOW_PRIVATE_CHANGE_IP=1` at startup (for a provider panel on your LAN). It cannot be changed through the API, CLI, MCP or UI. The URL itself is a secret: stored encrypted, shown as `https://host/***`, never logged or audited. Manual calls are limited to once per 5 s per rotation. A rotation does not restart or re-point a running browser: it only asks the provider for a new exit IP.
- **localStorage**: max 20 origins per call, bare http(s) origins only, import ≤ 1 MB (≤ 5000 keys per origin, string values only), export ≤ 4 MB. Values are secrets (like cookies) and are never recorded in history/audit.
Every route keeps the loopback/Bearer/Host/Origin/rate-limit front door; proxy passwords are never returned; templates, history and schedules are stored encrypted (`api-state.bin`). MCP: read = history/templates/statuses/extensions/audit; readwrite adds proxy parse/check, import, cookie export, templates, quick profiles; full adds assign, cookie import, bundles, robot, workflow, sync, layout, schedules, extensions. Profile passwords are never accepted or returned through MCP.

## What is NOT here (and why)
- **A real engine.** Detection resistance comes from the engine (patched Chromium), not this shell. Candidates are in `SPEC.md`. Download and vet a binary yourself; the adapter's flag names are provisional until tested against it.
- Cloud sync, teams/roles, billing, cloud phones, mobile apps, certifications (out of scope for a personal tool).
- CAPTCHA-solver / SMS-code integrations (deliberately excluded).
- `.xlsx` import (CSV/TSV/TXT only). Argon2id (scrypt is used; swap behind `deriveKey`).

## Acceptance status
Run with a real engine via `scripts/acceptance.md` checklist. Automated here: store encryption, API security, proxy forwarding, fingerprint coherence/uniqueness, CLI/MCP/UI behaviour. **Not yet verifiable without an engine:** stable hashes across restarts, public checkers (Pixelscan, CreepJS, BrowserScan, Iphey), `navigator.webdriver` leak check.

Use only where multi-account or automation use is permitted by the services' terms.
