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
| Encrypted profile store, isolated data dirs, trash/restore/purge | Done. Records: AES-256-GCM per row, row id bound as AAD, **Argon2id** master KDF for new stores (legacy scrypt stores open and can be upgraded via `POST /v1/store/upgrade-kdf`). Browser data dirs are plaintext **unless the opt-in Vault is on** (next row) |
| At-rest Vault for browser data (opt-in per profile or `ABX_VAULT=1`) | **Done, live-verified** on Chrome: the user-data-dir (cookies, localStorage, sessions) is sealed (chunked AES-256-GCM, tamper/reorder/truncation/wrong-profile detected) when the profile stops and decrypted into `<data>/run/<id>` on start; crash recovery re-seals leftovers; tampered file refuses to start. Plaintext deletion is best-effort overwrite (not guaranteed on SSDs) |
| Fingerprint generator/validator/IP-match | Done in launcher (IP match is ON by default for proxied profiles, see "Geo-sync, kill-switch, engine pinning" below; opt out with ABX_GEO_MATCH=0). **Spoofing needs a patched engine**; fingerprint-chromium flags verified vs its README: it applies only seed/platform/timezone/languages/cores (not screen, memory, fonts, client hints, geo, WebRTC); GPU flags were removed upstream in Chrome 144 |
| Proxy parse/check/assign, authenticated forwarder | Done (real-browser tested through forwarder) |
| Proxy rotation scheduler / change-IP URL | **Done** (API `GET/POST/DELETE /rotations`, `POST /proxies/change-ip`; CLI `abx rotations …`, `abx proxies change-ip`; MCP `list_rotations`/`add_rotation`/`remove_rotation`/`change_ip`; UI Settings dialog). Per-profile or per-proxy (host:port) URL, optional interval 60..86400 s, runs in-process, persisted encrypted. **SSRF-guarded** (see below). Tested with fake clock + fake caller + real local HTTP; not exercised against a real provider |
| localStorage import/export for a running profile | **Done** (API `GET/POST /profiles/:id/localstorage`, CLI `abx localstorage …`, MCP `export_local_storage` (full + `ABX_MCP_ALLOW_SECRETS=1`) / `import_local_storage` (full), UI "Storage" button). Navigates a tab to each origin; verified live on Chrome (round trip across origins) |
| One-by-one launch queue | **Done**, runtime-togglable (`ABX_ONE_BY_ONE=1` sets the startup default; `PATCH /settings`, `abx settings set --one-by-one on`, MCP `set_settings`, UI Settings). Enforced in the API layer for the start route, quick-start and scheduled starts; direct `Launcher.start()` callers are not queued (the Launcher's own `oneByOne` option is unchanged and unused by `main.ts`) |
| Configurable trash expiry | **Done**: setting `trashRetentionDays` (default 30, 0 = never), `ProfileStore.purgeExpiredTrash(days)` permanently deletes expired trash incl. data dirs (audit-logged), run at startup and hourly in the server process; changing the setting takes effect at the next hourly sweep |
| Launcher + REST API + CDP endpoint | Done. Verified live (scripts/e2e-live.mjs, 18 checks) with installed Chrome headless: start/stop, cookie import/export via API (browser-level Storage.*), workflow, password lock (423), quick-profile cleanup, Playwright `connectOverCDP` (navigator.webdriver=false). Puppeteer `connect` verified live too; Selenium not run (needs a chromedriver download). `stop` now closes the browser gracefully over CDP first (flushes cookies/localStorage; a bare process kill lost fresh cookies — found by the live vault tests) |
| Bulk import (CSV/TSV/TXT/**.xlsx**), templates, history, cookies JSON/Netscape, encrypted export bundle | Done (.xlsx via a hand-written safe reader with zip/XML-bomb limits). Plain bundles carry records only; **session bundles** (`POST /v1/export-sessions`, `/import-sessions`, `.abxs`) optionally carry sealed browser data (logged-in sessions), HMAC-checked |
| Statuses, start pages, quick profiles, per-profile password | Done |
| Bookmarks | Done: written into `Default/Bookmarks` before each launch (nested `folder` as `A/B`; only entries marked `abx_owned` are managed, user-added bookmarks are kept; Chromium-compatible MD5 checksum; stale `EncryptedBookmarks2` mirror dropped). Live-verified in Chrome 158 |
| CDP emulation layer for the STOCK adapter (opt-in via `capabilities.cdpEmulation`, off with `Launcher({emulation:false})`) | Done. Native CDP overrides on every target (pages, new tabs, iframes, workers; applied before page scripts via `Target.setAutoAttach`+`runIfWaitingForDebugger`): user agent + client hints + `navigator.platform`, languages/Accept-Language, locale, timezone, geolocation (+permission), screen/viewport/DPR, `hardwareConcurrency`, touch off; WebRTC `disable_non_proxied_udp` flag when a proxy is used. Live-verified on Chrome. It is CONSISTENCY emulation, NOT detection resistance (known gaps found live: cross-site iframes report the REAL screen size, and `screen.availWidth/availHeight` equal width/height): it does NOT cover canvas/WebGL/audio/ClientRects noise, WebGL vendor/renderer, fonts, deviceMemory, availScreen/outerWidth, TLS/JA3 or the real Chrome version/feature set. Known quirk: tabs born with a URL are re-navigated once (extra GET) because Chromium applies the timezone override too late for their first document; cross-origin iframes get no geolocation (Permissions-Policy). Needs a patched engine for anything beyond this |
| Extensions (local zip/dir, hash pin, warnings, no store) | Done. Verified dirs are loaded via CDP `Extensions.loadUnpacked` right after start for the stock adapter (installed branded Chrome 158 ignores `--load-extension`; Edge 158 honours the flag and also accepts the CDP call; start pages are opened after loading so content scripts inject). Fingerprint-chromium/Chromium engines keep `--load-extension`. Live-verified on Chrome and Edge |
| Audit log (hash-chained) | Done (truncation detectable only with an external head hash) |
| CLI, MCP (read/readwrite/full), local web UI | Done (UI is a local web page, not Electron) |
| Cookie robot, synchronizer, workflows, scheduler | Done and verified live against local test sites on real Chrome (consent click, scroll, media blocking, mirrored input in followers, humanized typing, interval job). Not exercised against real third-party sites. Known: synchronizer clicks resolve the element by CSS path in followers (fallback to scaled coordinates) |
| Stable hashes across restarts, public checkers (Pixelscan/CreepJS/BrowserScan/Iphey), webdriver leak check | **Engine**: unverified |
| Virtual camera, WebGPU/TLS toggles actually applied | Engine |
| Cloud sync, teams, billing, cloud phones, mobile apps, certifications | No (out of scope) |
| Bulk profiles by country (`docs/BULK-COUNTRY.md`) | **Done** (unit, API, CLI and UI tests; fake proxies + injected geo lookup). One own library proxy per profile (share-proxies off by default), country locale defaults with geo-sync on, typed personas, `Verify exit country` incl. duplicate-IP detection (a snapshot; a proxy's real country is only known from the exit lookup) |
| CAPTCHA / SMS-code integrations | No (deliberately excluded) |

## Product surface (API `/v1`, CLI, MCP, UI)
Besides profile CRUD/start/stop the API exposes: `proxies/{parse,check,assign}`, `profiles/import` (CSV/TSV/TXT), `templates` + `profiles/from-template`, `profiles/:id/cookies` (json/netscape/header), `history`, `export` / `import-bundle` (encrypted), `profiles/:id/{robot,workflow,abort}`, `sync/{start,stop}`, `layout/tile`, `schedules`, `statuses`, `extensions` (local zip/dir only, with warnings), `audit?verify=1`, `profiles/quick`, `profiles/:id/{save-regular,password}`, `settings` (GET/PATCH), `rotations` (GET/POST/DELETE) + `proxies/change-ip`, `profiles/:id/localstorage` (GET/POST).

### Settings, rotation and the SSRF risk
- **Settings** (`GET/PATCH /v1/settings`, `abx settings get|set`, MCP `get_settings` (read) / `set_settings` (full), UI Settings dialog): `oneByOne` (bool) and `trashRetentionDays` (0..3650). Stored in the encrypted `api-state.bin`; env vars (`ABX_ONE_BY_ONE`, `ABX_TRASH_RETENTION_DAYS`) are only startup defaults. Lowering the retention can permanently delete existing trash within the hour.
- **Change-IP URLs call out to a URL you supply, so they are an SSRF vector.** The server refuses http(s) targets that are private, loopback, link-local (cloud metadata 169.254.169.254), CGNAT, multicast or IPv6 ULA/link-local (including IPv4 hidden in v4-mapped/NAT64/6to4 forms and decimal/hex spellings), single-label and `.local/.internal` names; hostnames are re-checked on every call against the addresses they resolve to and the connection is made to exactly that validated address (DNS-rebinding safe); redirects are not followed; the response body is capped and never returned. Only an operator can relax this: `ABX_ALLOW_PRIVATE_CHANGE_IP=1` at startup (for a provider panel on your LAN). It cannot be changed through the API, CLI, MCP or UI. The URL itself is a secret: stored encrypted, shown as `https://host/***`, never logged or audited. Manual calls are limited to once per 5 s per rotation. A rotation does not restart or re-point a running browser: it only asks the provider for a new exit IP.
- **localStorage**: max 20 origins per call, bare http(s) origins only, import ≤ 1 MB (≤ 5000 keys per origin, string values only), export ≤ 4 MB. Values are secrets (like cookies) and are never recorded in history/audit.
Every route keeps the loopback/Bearer/Host/Origin/rate-limit front door; proxy passwords are never returned; templates, history and schedules are stored encrypted (`api-state.bin`). MCP: read = history/templates/statuses/extensions/audit; readwrite (the default) adds proxy parse, import, templates, quick profiles and exposes no session secrets and no network probing; full adds `check_proxies` (the API server connects to the listed proxies), assign, cookie import, bundles, robot, workflow, sync, layout, schedules, extensions. `export_cookies`, `export_local_storage` and `export_bundle` return session secrets into the LLM context, so they additionally need the operator opt-in `ABX_MCP_ALLOW_SECRETS=1` together with `ABX_MCP_ACCESS=full`; tools not allowed are neither listed nor callable. Profile passwords are never accepted or returned through MCP.

## Security hardening (independent review, all findings addressed)
An independent read-only review found 3 high / 6 medium / 16 low issues; all were fixed with regression tests: sync master binding reachable from web content (now per-session random binding, main-frame-only, strict event schema), `file://` read through workflow variables (rendered URL re-validated, http(s) only), unbounded workflow loops (capped, abortable), masked proxy password replayed to another host, proxy-check SSRF, API-key brute force/min length/stderr-only secrets, MCP secret-export exposure (opt-in), CLI secrets via argv (file/env/stdin), launcher start/stop/purge races, forwarder leaks, row AAD, keyed audit chain with rotation, zip ADS/size limits. Residual (documented): any same-user local process can use the loopback proxy forwarder and CDP ports; browser-level data is plaintext unless the Vault is on.

## Acceptance suite (`npm run acceptance`, `npm run acceptance:local`)
`tests/acceptance.spec.ts` covers six criteria and writes screenshots + `tests/evidence/report.json` (see `tests/README.md`). Local run on stock Chrome: **16 pass, 0 fail, 10 skipped**. Skipped (not verified): stability/uniqueness/WebGL-vs-OS (need a patched engine via `ABX_ENGINE_PATH`), proxy/online checkers (`ABX_ACCEPT_PROXY`, `ABX_ACCEPT_ONLINE=1`), Selenium (`CHROMEDRIVER_PATH`), and a bridge-only `Runtime.enable` probe (insensitive on this Chrome; a CDP-traffic spy asserts it is never sent instead).

### Design decisions worth knowing
- **navigator.webdriver stays `false` (accessor present), not `undefined`.** Real non-automated Chrome returns `false` with the accessor on `Navigator.prototype`; deleting it is itself a detectable deviation and would need JS injection. No `--enable-automation`, no `AutomationControlled` switch.
- **Runtime.enable:** our own bridge (launcher, workflows, robot, synchronizer) never sends it (enforced by a static test). Playwright/Puppeteer/Selenium call it themselves when attached; that cannot be prevented from here and is reported per client.
- **Hardware presets** (21: Win10/11 NVIDIA/Intel/AMD, macOS M1-M3, Linux): UA, platform, client hints, ANGLE WebGL strings, screen/DPR, cores, memory, fonts, voices and battery are chosen together; the validator rejects mixed families. Needs a patched engine to be *applied* beyond what CDP emulation can do.
- **Engine pinning:** each profile stores `engine.sha256/version`; launch verifies the binary and audits `engine.drift` (strict mode `ABX_ENGINE_STRICT=1` refuses, 409).
- **Geo-sync is ON by default for proxied profiles** (`ABX_GEO_MATCH=0` to disable): the proxy's exit IP is sent to two third-party HTTPS lookup services through the proxy (cross-checked); a failed lookup refuses the launch (fail closed). Privacy trade-off, chosen deliberately.
- **Network kill-switch:** WebRTC `disable_non_proxied_udp` is always forced with a proxy; no direct fallback; a monitor stops the profile after repeated upstream failures (`ABX_KILLSWITCH_INTERVAL_MS`, `ABX_KILLSWITCH_THRESHOLD`).
- **Stock-engine emulation gaps** (listed in `emulationLimitations` on start): `deviceMemory`, `screen.avail*`, screen size inside cross-site iframes.

## Patched engine: adryfish/fingerprint-chromium (recommended) and how to install it
Chosen because its CLI is the mechanism our adapter already uses (flag-driven: `--fingerprint`, `--fingerprint-platform`, `--timezone`, `--lang/--accept-lang`, `--fingerprint-hardware-concurrency`, `--fingerprint-brand`, `--fingerprint-platform-version`, `--disable-non-proxied-udp`), BSD-3, Windows x64 ZIP with GitHub-published SHA-256. Not chosen: CloakBrowser (binary needs a license key), BotBrowser (needs encrypted profile files whose key is not public), rebrowser-patches/patchright (patch the Playwright/Puppeteer *drivers*, not a browser: complementary for the client-side Runtime.enable leak). The engine is unaudited third-party software: **you** run the setup script and own that decision.
```powershell
node scripts/setup-engine.mjs --dry-run        # reads release metadata only; shows tag, size, sha256, pin check
node scripts/setup-engine.mjs                   # downloads the pinned ZIP, verifies size+SHA-256, safe-extracts, launch-checks on 127.0.0.1, writes .env
node scripts/setup-engine.mjs --verify-only --path C:pathchrome.exe   # check an existing binary
npm run acceptance                              # now runs the engine-dependent criteria too
```
The pinned release (150.0.7871.186) is embedded with its size and digest; a mismatch with GitHub's metadata aborts. Other releases need `--accept-unpinned` plus confirmation. The engine's UA is its real Chromium major (150); the launcher reads that from the install folder (no execution) and generates the fingerprint at that major. With this engine `cdpEmulation: 'partial'` applies only geolocation, screen/DPR and window bounds; everything the engine spoofs itself is not double-spoofed. **Unverified until a live run with the real engine:** `--fingerprint-brand=Chrome` effect on client hints, `--fingerprint-platform-version` format, whether the ZIP ships a version-named folder, full-build-number agreement, CDP/engine coexistence, `--disable-non-proxied-udp` acceptance. Known engine limits per its README: WebGL metadata spoofing is Linux-only, headless only fixes the UA token.

### Live result with the real engine (fingerprint-chromium 150.0.7871.186, Windows 11) — 2026-11-30
- **Engine bug:** with `--fingerprint=<any seed>` canvas 2D `fillText` followed by `toDataURL/getImageData` hangs the page forever (headless or headful, any seed/GPU flags; `--disable-spoofing=canvas` or no `--fingerprint` works). Repro: `node scripts/engine-canvas-repro.mjs`. Compare other releases with `node scripts/setup-engine.mjs --release 148.0.7778.215` (148 and 144 are pinned) and re-run the repro. The acceptance suite has an engine preflight that fails engine-dependent tests immediately with this diagnosis; `ABX_DISABLE_SPOOFING=canvas` lets the remaining criteria run (canvas stability is then reported as skipped/vacuous).
- With canvas spoofing off: consistency (UA/platform/client hints, timezone+DST, languages, WebGL string from the preset, screen, cores, WebRTC), stealth (bridge, Playwright, Puppeteer), isolation and security all **pass**. **Uniqueness of 50 seeds fails**: WebGL render hash 1/50 distinct, audio 7/50, rects 50/50 — the engine adds no WebGL readPixels noise and little audio noise (README: WebGL spoofing is Linux-only). Stability and public-checker criteria remain unverified.

### Live result with engine 148.0.7778.215 (now the default pinned release) — 2026-12-01
- **No canvas freeze** (`node scripts/engine-canvas-repro.mjs`: every case returns in ~300-400 ms). The auto-disable workaround applies only to 150.0.7871.186. `scripts/setup-engine.mjs` now installs 148 by default.
- Online acceptance (`ABX_ACCEPT_ONLINE=1 npm run acceptance`, no proxy): **21 pass, 1 fail, 4 skipped**. **Stability passes with canvas spoofing ON** (10 launches identical locally; 16 labelled browserleaks/CreepJS hashes identical online). **CreepJS: 0 lies on 5/5 sampled profiles and 3/3 extra seeds, no red flags** (Screen/screen-query flags fixed by launch-time geometry). Consistency, stealth, isolation, security and the 19-API anti-tamper probe pass.
- **Uniqueness across 50 seeds:** canvas 50, canvasPixels 50, WebGL render 50, client rects 50, **audio 7 (FAILS: the engine's audio noise is too coarse)**; webglParams 2 / vendor-renderer 10 are informational (shared GPU preset pool). No audio patch is enabled: page-level `getChannelData` patching is the detectable approach; build it opt-in only if CreepJS stays at 0 lies and the anti-tamper probe stays green.
- Still unverified: Pixelscan / BrowserScan / Iphey and WebRTC through a proxy (need `ABX_ACCEPT_PROXY`), Selenium (`CHROMEDRIVER_PATH`).
- Start the manager with `npm start` (asks for the master password, hidden).

## Desktop app: build, install, uninstall (Windows)
```powershell
npm install
npm run build
npm run desktop:build      # packages dist-desktopAdsBrowser-win32-x64 (Electron; unsigned, so SmartScreen may warn once)
npm run desktop:install    # per-user install to %LOCALAPPDATA%ProgramsAdsBrowser + Desktop and Start Menu shortcuts
```
- First launch asks you to **create a master password** (encrypts the profile store; it cannot be recovered). "Remember on this PC" is optional and uses Windows account encryption.
- Your data lives in `%APPDATA%AdsBrowser`; installing or updating never touches it. The installer refuses to run while the app is open.
- The patched browser engine is NOT bundled: install it yourself with `node scripts/setup-engine.mjs` (see the engine section) or pick a chrome.exe in File > Choose engine. Without one the app falls back to stock Chrome/Edge (no fingerprint spoofing).
- Uninstall: `& "$env:LOCALAPPDATAProgramsAdsBrowserUninstall-AdsBrowser.ps1"` (keeps your data; add `-RemoveData` to delete it after typing DELETE).

## What is NOT here (and why)
- **A real engine.** Detection resistance comes from the engine (patched Chromium), not this shell. Candidates are in `SPEC.md`. Download and vet a binary yourself; the adapter's flag names are provisional until tested against it.
- Cloud sync, teams/roles, billing, cloud phones, mobile apps, certifications (out of scope for a personal tool).
- CAPTCHA-solver / SMS-code integrations (deliberately excluded).
- Selenium (needs a chromedriver download; same CDP endpoint as Playwright/Puppeteer, which were verified).
- Master-KDF for bundles/API state still uses scrypt (versioned); bundle export/import briefly blocks the event loop (rate-limited instead).

## Acceptance status
Run with a real engine via `scripts/acceptance.md` checklist. Automated here: store encryption, API security, proxy forwarding, fingerprint coherence/uniqueness, CLI/MCP/UI behaviour. **Not yet verifiable without an engine:** stable hashes across restarts, public checkers (Pixelscan, CreepJS, BrowserScan, Iphey), `navigator.webdriver` leak check.

Use only where multi-account or automation use is permitted by the services' terms.


## Geo-sync, kill-switch, engine pinning

**Geo-sync (default ON for proxied profiles; privacy trade-off).** Before launching a profile that has a proxy, the launcher looks up the
proxy's exit IP THROUGH the proxy over HTTPS (ipwho.is, cross-checked with ipapi.co) and matches timezone (validated IANA id, DST aware),
languages (country table merged with the profile's preferences), approximate geolocation and WebRTC IP. This sends the proxy exit IP to
those third-party services, which is the trade-off chosen for consistent profiles. Opt out with `ABX_GEO_MATCH=0`. The lookup fails
closed: if it fails (or the two providers disagree on country/timezone) the launch is refused (`geo_lookup_failed`) unless the profile or
settings allow `geoFailOpen`; `ABX_GEO_TRUST_SINGLE=1` accepts one provider's answer on disagreement. Results are cached 10 minutes per proxy.

**Network kill-switch.** With a proxy the browser only ever talks to a loopback forwarder (no direct fallback), WebRTC non-proxied UDP is
always disabled, and a monitor probes the upstream every 15 s (`ABX_KILLSWITCH_INTERVAL_MS`); after 2 consecutive failures
(`ABX_KILLSWITCH_THRESHOLD`) the profile is stopped and `killswitch.triggered` is audited. Chrome itself never proxies loopback addresses.

**Engine pinning.** Each profile records the SHA-256 and version of the engine binary it was created with (legacy profiles are pinned on
their first successful launch). On a mismatch the launcher audits `engine.drift` and returns `warnings` on the start result;
`ABX_ENGINE_STRICT=1` refuses the launch (`engine_drift`) until the profile is deliberately re-pinned (`store.repinEngine`).
#   A d s B r o w s e r  
 
## Fingerprint overrides (per profile) and what each engine really applies
`ProfileData.fingerprintOverrides` stores only non-auto parameters (schema: `packages/core/src/fingerprint/overrides.ts`). `GET /v1/fingerprint/capabilities` classifies every parameter for the ACTIVE engine as `engine-flag`, `cdp`, `chrome-pref`, `preset-only` or `not-applied`; `GET/PATCH /v1/profiles/:id/fingerprint`, `POST .../fingerprint/{reroll,validate}` read, validate (coherence errors come back as `problems[{param,message,hint}]`, `force:true` overrides) and edit them; the UI is the "Fingerprint..." item of the profile menu. `RunningInfo` (`GET /v1/profiles/:id/state`) lists `appliedOverrides` and `notApplied`. Live-verified (`test/fp-live.test.ts`) on stock Chrome 158 and fingerprint-chromium 148: Do Not Track (Chrome preference), custom UA / screen+DPR / languages / timezone / geolocation / cores, geolocation "blocked", canvas "real". Not applied by any engine: deviceMemory (fingerprint-chromium 148 derives its own value from the seed), media devices, speech voices, battery, port-scan protection, TLS. Chrome preferences are written by `engine/chromePrefs.ts` only while the browser is closed.

## Platform accounts, in-window identity, launch at start

- **Accounts** (kebab menu `Accounts...` of a profile): logins per site with password, authenticator (TOTP) secret and recovery notes. Stored in one encrypted file (`accounts.bin`, AES-256-GCM) next to the API state, never in the profile record, history, audit or any error; the API masks them as `***` and only `POST /v1/profiles/:id/accounts/:aid/reveal {"confirm":true}` returns them (audited without the secret). `GET .../accounts/:aid/totp` returns the current RFC 6238 code. Bulk import: `platform|login|password|totpSecret|loginUrl` per line. The workflow steps `fillAccount` / `typeTotp` and the button "Open login page & fill" type into the running profile; they never submit unless you give a submit selector.
- **Profile name and colour in the browser**: written before every launch (name of the toolbar profile button, window theme colour). See docs/FEATURE-PARITY.md J2/J4 for what was verified.
- **Launch at app start**: `POST /v1/profiles/:id/auto-launch {"enabled":true}`; the desktop shell reads `GET /v1/profiles?autoLaunch=1`.


## Engines and mobile emulation (Tools > Engines)
- **Registry.** `GET /v1/engines` lists every engine ABX can run: `fingerprint-chromium-*` folders under the engines folders (`<data dir>/engines`, `ABX_ENGINES_DIR`, the repo's `engines/`, `./engines`), `ABX_ENGINE_PATH`, and installed Chrome/Edge. Each shows version, Chromium major, SHA-256 of the executable against its `engine-lock.json` (`verified` / `mismatch` / `no-lock` = unverifiable / vendor-managed), known issues (fingerprint-chromium 150.0.7871.186 hangs on canvas text: canvas spoofing is switched off automatically for that build only; `ABX_ENGINE_KNOWN_ISSUES=0` opts out) and which profiles use it. Nothing is executed to read a version or hash.
- **Per-profile engine.** Profile menu > "Engine..." (or the bulk "Set engine...") pins a profile to a registry engine; it is re-pinned to that engine (no false drift). Profiles on different engines run side by side. Drift of the same engine is reported as before (`engine_drift`, strict mode `ABX_ENGINE_STRICT=1`) and can be accepted with "Accept and re-pin". The **default engine** chosen in the Engines dialog is saved in `<data dir>/engine-config.json` and applies at the **next backend start**; it overrides `ABX_ENGINE`/`ABX_ENGINE_PATH` until reset.
- **Install / update (user-initiated only).** "Check for updates" is the only network call besides Install and never runs in the background. Install shows tag, size, SHA-256, source URL and the unaudited-third-party warning and needs two explicit confirmations for unpinned releases; the download is verified (pinned table or GitHub's digest), extracted with the system `tar`, validated and locked per build; the binary is never executed. Remove deletes only an installed `fingerprint-chromium-*` folder and refuses engines that are running, default, or pinned by profiles.
- **Mobile devices** (`GET /v1/presets/mobile`, or `?mobile=1` on `/v1/presets`): Android (Pixel 8/7, Galaxy S23/A54) and iOS (iPhone 15/14/SE, iPad Air) as an overlay on the desktop fingerprint: UA (Chrome reduced format; Chrome-for-iOS `CriOS` UA for iOS), client hints `mobile:true`/platform/model, `navigator.platform`, touch, viewport/DPR/screen, orientation, via CDP. **Consistency only**: no sensors, camera, SMS or app store; iOS is emulation (no WebKit); GPU/canvas/fonts/TLS come from the desktop engine. Applied only in "emulated" window mode (or headless). Known limits: `navigator.platform` is a per-DevTools-session override (another attached CDP client can shadow it for documents it creates) and fingerprint-chromium keeps its own `navigator.platform`/`userAgentData.platform` (the launch reports `mobile_partial`).
