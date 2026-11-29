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
| Proxy rotation scheduler / change-IP URL | Lib only (not exposed in API/CLI/UI) |
| localStorage import/export, one-by-one launch queue, configurable trash expiry | Lib only / not built (queue option exists in Launcher but is not exposed; trash never auto-expires) |
| Launcher + REST API + CDP endpoint | Done. Verified live (scripts/e2e-live.mjs, 18 checks) with installed Chrome headless: start/stop, cookie import/export via API (browser-level Storage.*), workflow, password lock (423), quick-profile cleanup, Playwright `connectOverCDP` (navigator.webdriver=false). Selenium and Puppeteer not run (same CDP endpoint) |
| Bulk import (CSV/TSV/TXT), templates, history, cookies JSON/Netscape, encrypted export bundle | Done (no .xlsx; bundle carries records, not live sessions) |
| Statuses, start pages, quick profiles, per-profile password | Done |
| Bookmarks | Partial: stored, not yet written into the browser's Bookmarks file |
| Extensions (local zip/dir, hash pin, warnings, no store) | Install/verify done. **Loading does NOT work in installed branded Chrome headless** (live-tested: content script not injected; recent branded Chrome ignores --load-extension). Needs Chromium/patched engine |
| Audit log (hash-chained) | Done (truncation detectable only with an external head hash) |
| CLI, MCP (read/readwrite/full), local web UI | Done (UI is a local web page, not Electron) |
| Cookie robot, synchronizer, workflows, scheduler | Done vs fake CDP; not exercised against real sites |
| Stable hashes across restarts, public checkers (Pixelscan/CreepJS/BrowserScan/Iphey), webdriver leak check | **Engine**: unverified |
| Virtual camera, WebGPU/TLS toggles actually applied | Engine |
| Cloud sync, teams, billing, cloud phones, mobile apps, certifications | No (out of scope) |
| CAPTCHA / SMS-code integrations | No (deliberately excluded) |

## Product surface (API `/v1`, CLI, MCP, UI)
Besides profile CRUD/start/stop the API exposes: `proxies/{parse,check,assign}`, `profiles/import` (CSV/TSV/TXT), `templates` + `profiles/from-template`, `profiles/:id/cookies` (json/netscape/header), `history`, `export` / `import-bundle` (encrypted), `profiles/:id/{robot,workflow,abort}`, `sync/{start,stop}`, `layout/tile`, `schedules`, `statuses`, `extensions` (local zip/dir only, with warnings), `audit?verify=1`, `profiles/quick`, `profiles/:id/{save-regular,password}`.
Every route keeps the loopback/Bearer/Host/Origin/rate-limit front door; proxy passwords are never returned; templates, history and schedules are stored encrypted (`api-state.bin`). MCP: read = history/templates/statuses/extensions/audit; readwrite adds proxy parse/check, import, cookie export, templates, quick profiles; full adds assign, cookie import, bundles, robot, workflow, sync, layout, schedules, extensions. Profile passwords are never accepted or returned through MCP.

## What is NOT here (and why)
- **A real engine.** Detection resistance comes from the engine (patched Chromium), not this shell. Candidates are in `SPEC.md`. Download and vet a binary yourself; the adapter's flag names are provisional until tested against it.
- Cloud sync, teams/roles, billing, cloud phones, mobile apps, certifications (out of scope for a personal tool).
- CAPTCHA-solver / SMS-code integrations (deliberately excluded).
- `.xlsx` import (CSV/TSV/TXT only). Argon2id (scrypt is used; swap behind `deriveKey`).

## Acceptance status
Run with a real engine via `scripts/acceptance.md` checklist. Automated here: store encryption, API security, proxy forwarding, fingerprint coherence/uniqueness, CLI/MCP/UI behaviour. **Not yet verifiable without an engine:** stable hashes across restarts, public checkers (Pixelscan, CreepJS, BrowserScan, Iphey), `navigator.webdriver` leak check.

Use only where multi-account or automation use is permitted by the services' terms.
