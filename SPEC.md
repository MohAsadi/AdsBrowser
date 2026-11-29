# Personal Anti-Detect Browser Manager — Scope & Spec (v1)

Requirements source: `antidetect-browsers-research.md` (AdsPower / Dolphin{anty} / Multilogin, Nov 2026).
Decisions (user): personal/internal tool · pluggable engine, starting with an open-source patched Chromium · Windows only for v1.

## 1. Honest scope: "exactly all" is three buckets

| Bucket | Features | v1? |
|---|---|---|
| **A. Buildable locally** | Profile manager, fingerprint generator, proxy layer + checker, cookies import/export, local REST API (CDP endpoint), Selenium/Puppeteer/Playwright, groups/tags/bulk/templates/trash, synchronizer, cookie robot, CLI, MCP server, extensions from local zip/CWS-source | **Yes** |
| **B. Needs hosted backend** | Cloud sync, teams/roles, sharing/transfer, remote 2FA, billing, referral | **No** (personal tool). Local-only equivalents: encrypted export/import of profiles |
| **C. Cannot be built, only bought/integrated** | Proxy networks, real-device cloud phones, iOS/Android apps, SOC 2 / ISO certs, 75-person-team engine maintenance | **No** — integrate third-party proxies via config |

Parity caveat: the three vendors rebase a patched Chromium roughly every 2 weeks. Detection resistance comes from the **engine**, not the shell. We will not match it by writing a shell; we pick the best available open-source engine and keep it swappable.

## 2. Engine strategy
- This machine: 16 GB RAM, i7-1360P, best free disk 144 GB (D:). Too small to comfortably build Chromium. **No local Chromium build.**
- Engine = pluggable interface (`EngineAdapter`): `locate()`, `version()`, `buildLaunchArgs(profile)`, `fingerprintConfigFormat`. v1 adapters evaluated (vet licence, maintenance, binary provenance; claims are self-reported):
  - **CloakBrowser** (MIT; patched Chromium; free build lags Pro) — github.com/CloakHQ/cloakbrowser
  - **fingerprint-chromium** (ungoogled-chromium based, CLI flags, seed-driven) — github.com/adryfish/fingerprint-chromium
  - **BotBrowser** (C++ source patches) — github.com/DwareLab/BotBrowser
  - **Camoufox** (Firefox, experimental 2026 builds, maintenance in flux) — optional second engine
- Task 1 of implementation: download candidates into isolated dirs, hash-verify, run acceptance tests (section 5), pick the first adapter. Downloaded binaries are untrusted: run only after review, never auto-update silently.

## 3. Architecture (mirrors all three products)
- **Manager app**: TypeScript local server + vanilla-JS web UI served on loopback (changed from Electron/React: no heavy deps, same security model).
- **Core service** (same process or sidecar): profile store (SQLite), per-profile isolated `--user-data-dir`, encryption at rest (AES-256-GCM, key from master password via scrypt for now — Argon2id is a later swap behind deriveKey(); lost password = lost data, as Multilogin; note: only profile RECORDS are encrypted, not the engine-written browser data dirs).
- **Fingerprint generator**: produces *coherent* sets (OS ↔ GPU ↔ fonts ↔ screen ↔ cores/RAM ↔ UA ↔ client hints); rejects impossible combos (e.g. macOS + NVIDIA; 2 cores + 64 GB). Per-profile seed → stable hashes. Modes per parameter: Real / Noise / Masked / Custom (from Multilogin + Dolphin + AdsPower).
- **Proxy layer**: HTTP/HTTPS/SOCKS4/SOCKS5(+auth), local forwarding proxy for authenticated upstreams, checker (connectivity, exit IP, geo, ASN, latency), auto-match timezone/language/geolocation/WebRTC to exit IP, change-IP URL, rotation intervals, bulk import/assign.
- **Local REST API** (default `127.0.0.1:50400`, Bearer key, rate-limited, bound to loopback only): `start` returns CDP `wsEndpoint` → Selenium (custom chromedriver), Puppeteer, Playwright work unchanged. Headless flag.
- **CLI** (`abx`) and **MCP server** wrapping the REST API (read-only / read-write / full levels like Dolphin).

## 4. Feature checklist (from research)
**Profiles**: create/quick/bulk-import (xlsx/csv/txt with name macros), templates, copy, groups/folders, tags, statuses, notes, filters, bulk actions, trash (48 h–30 d configurable), per-profile history log, start pages, bookmarks, password-protected profiles, run-one-by-one queue, tab restore, quick (disposable) profiles with "save as regular".
**Fingerprint**: UA, WebRTC (5 modes), timezone, geolocation, language, screen, fonts, Canvas/WebGL/Audio/ClientRects/SpeechVoices noise, WebGL vendor/renderer DB, WebGPU, media devices, hardware concurrency, device memory, battery, port-scan protection, DNT, TLS-feature toggle, Local-Network-Access blocking, hide profile name, virtual camera (image/video).
**Cookies/data**: JSON + Netscape import/export, localStorage import/export, Cookie Robot (visit list, consent accept, block images/video, headless), human-typing paste.
**Extensions**: install from local zip or Chrome Web Store link, per-profile/per-group enabling. **No re-hosted extension store** (AdsPower's Jan 2025 theft vector). Pin extension IDs + hash; warn on update.
**Automation**: Local API, headless, Synchronizer (master/follower mirroring, tile layouts), visual scenario builder (later), RPA-lite via JSON workflows, scheduled tasks, CLI, MCP.
**Security**: loopback-only API + key, profile encryption, no plaintext tokens in logs, signed engine downloads (hash pinned), audit log of local actions, encrypted export bundle for moving profiles between machines (replaces cloud sync/transfer).
**Explicitly out of scope**: CAPTCHA-solver and SMS-code-provider integrations (Dolphin scenario blocks), cloud phones, mobile apps, accounts/billing/teams/referral, proxy resale.

## 5. Acceptance criteria ("works" and "safe" must be measurable)
1. **Stability**: same profile → identical Canvas/WebGL/Audio/ClientRects/font hashes across 10 restarts.
2. **Uniqueness**: 50 different profiles → distinct hashes, no collisions in a seeded run.
3. **Consistency**: no proxy/timezone/language/WebRTC/geolocation mismatch on **Pixelscan, CreepJS, BrowserScan, Iphey** with a clean residential proxy (manual verification, screenshots saved to `/tests/evidence`).
4. **Automation**: Playwright + Puppeteer + Selenium each connect via returned endpoint and run a script with no `navigator.webdriver` leak.
5. **Isolation**: cookies/localStorage/IndexedDB never shared between profiles; deleting a profile removes its data dir.
6. **Security**: API rejects missing/invalid key; not reachable from non-loopback interfaces; encrypted-at-rest verified by opening the data store without the key.

## 6. Build order (serial skeleton first, then parallel per module)
1. `git init`, repo layout, TypeScript monorepo, `EngineAdapter` interface, CI lint/test. (Serial — me)
2. Profile store + encryption + isolated user-data-dirs. (Serial)
3. Engine spike: vet adapters, pick one, wire launch. (Serial)
4. Fingerprint generator + coherence rules + tests.
5. Proxy layer + checker + geo matching.
6. Local REST API + CDP endpoint + automation tests.
   — after 1–3 exist, 4/5/6 can run as parallel agents on separate modules/folders —
7. Manager UI (groups, tags, bulk, templates, trash).
8. Cookie robot, synchronizer, CLI, MCP, workflows/scheduler.
9. Acceptance run (section 5) and hardening.

## 7. Risks
- Engine detection-resistance is only as good as the chosen open-source build; its claims are self-reported and unaudited.
- Upstream Chromium security patches: engine must be updatable; stale engine = security risk.
- Anti-detect tools are dual-use; use only on accounts/services where multi-account or automation is permitted by their terms.
