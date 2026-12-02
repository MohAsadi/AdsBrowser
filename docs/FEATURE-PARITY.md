# Feature parity matrix: AdsBrowser (ABX) vs AdsPower / Dolphin{anty} / Multilogin / Chrome profiles

Audit date: 2026-12-02 (counts refreshed after batches 0-3 landed); every status below was checked against the source,
not against README claims. Inputs: `antidetect-browsers-research.md` (vendor research, itself marked with UNVERIFIED/CONFLICT
items), `SPEC.md`, `README.md`, `packages/core/src/**`, `packages/desktop/src/**`.

## 0. Summary

Status legend (one status per row):

| Code | Meaning |
|---|---|
| **DONE** | Backend exists AND is reachable from the desktop/web UI (or is a pure CLI/API/MCP product feature such as the REST API itself) |
| **BACKEND** | API/CLI/MCP exists (tested) but there is NO control for it in the UI (`ui/public/index.html` + `app.js`) |
| **PARTIAL** | Works in part; the gap is named in the row |
| **MISSING** | Feasible for a local personal tool, not built |
| **NOTFEAS** | Not feasible: needs a vendor cloud/team backend, real devices, a different engine binary, or is a deliberate exclusion |
| **NATIVE** | Section J only: Chrome features that the Chromium engine window already provides; no manager work needed |

Counts are generated from the tables below (rows A1..I*; section J natives are counted separately):

| Section | DONE | BACKEND | PARTIAL | MISSING | NOTFEAS | NATIVE | Rows |
|---|---|---|---|---|---|---|---|
| A-I (vendor features, 162 rows) | 66 | 3 | 23 | 30 | 40 | - | 162 |
| J (Chrome profile features, 22 rows) | 4 | - | 2 | 1 | 1 | 14 | 22 |
| **Total** | **70** | **3** | **25** | **31** | **41** | **14** | **184** |

Feasible build candidates = BACKEND + PARTIAL + MISSING = 78 rows; Part 3 groups them into 7 batches plus a small prerequisite (some rows
are merged into one batch item, a few are parked).

Key honesty notes (read these first):

1. **Fingerprint "modes" (real/noise/masked/custom) are not a stored, user-controllable feature.** `FullFingerprint.modes`, `noiseSeeds`,
   `mediaDevices`, `doNotTrack`, `battery`, `portScanProtection`, `tlsFeatures`, `fonts` are regenerated from `{seed, preset}` on every launch
   (`launcher.ts` ~L255) and are not in the API allow-list `FP_KEYS` (`api/validate.ts` L121). No adapter passes them to the engine
   (`fingerprintChromium.ts`, `stockChromium.ts`, `cdpEmulation.ts` apply only UA/CH/platform/tz/lang/cores/geo/screen/DPR/window). Noise that
   exists today is the patched engine's own seed-driven noise (canvas, client rects, fonts, partly audio) and is not configurable per profile.
2. **Automation features have no UI.** Cookie robot, workflows, synchronizer, window tiling, schedules, headless start, change of
   fingerprint overrides exist only in API/CLI/MCP. The UI calls none of `/robot`, `/workflow`, `/sync/*`, `/layout/tile`, `/schedules`.
3. **The desktop app hides its API.** `packages/desktop/src/backend.cjs` generates a random API key and OS-chosen ports per run and never shows
   them; the only external-automation hook in the UI is the "CDP endpoint" dialog. CLI, MCP and REST therefore cannot reach the desktop backend today.
4. **Duplicate is partly broken**: `app.js` `duplicate()` sends the masked proxy (`password: "***"`) back; `POST /profiles` rejects it
   (`server.ts` L197), so duplicating a profile with an authenticated proxy fails. It also drops start pages, bookmarks, extensions, status.
5. The research file is ambiguous or marks UNVERIFIED: AdsPower port-scan and hardware-acceleration toggles, Dolphin battery spoofing, Multilogin
   ClientRects/battery/DNT/voices, Multilogin trash retention, rate-limit schemes (all three), Dolphin free-profile count. Those rows say "ambiguous".

## 1. Part 1 + 2: matrix

Rows are one line each. "Src" = where the feature is named: A = AdsPower, D = Dolphin{anty}, M = Multilogin, C = Chrome, S = SPEC.md only.

### A. Profile management

| ID | Feature (Src) | Status | Evidence / gap |
|---|---|---|---|
| A1 | Create single profile with OS/preset, proxy, notes, tags, group (A,D,M) | DONE | `dlg-create` in `index.html`; `POST /v1/profiles` (`server.ts` L195); preset picker uses `GET /v1/presets` |
| A2 | Quick / disposable profile, "save as regular" (A,D,M) | DONE | "Temp profile" button -> `POST /profiles/quick`; menu "Keep" -> `save-regular` (`app.js` L421, L852) |
| A3 | Bulk import Excel/TXT/CSV (A,D) | DONE | `dlg-import` accepts .csv/.tsv/.txt/.xlsx, dry-run; `data/bulkImport.ts`, `data/xlsx.ts`; limit 1000 rows |
| A4 | Smart import macros `{{COUNT.ID}}` etc. (D) | DONE | `data/macros.ts` (COUNT.ID, DATE, AUTH.LOGIN, EMAIL.LOGIN, EMAIL.DOMAIN); UI default-name field. Other Dolphin macros not documented in research |
| A5 | Profile templates (D,M) | DONE | Templates tab (`view-templates`) + `from-template` count button; UI form cannot set proxy or fingerprint fields the API allows |
| A6 | Copy / duplicate profile, copy up to 200 (A,D) | DONE | `POST /v1/profiles/:id/duplicate` (count <=100, name template `{{COUNT.ID}}`, copy flags; real proxy login copied server-side, never returned; no cookies/data dir: `copyCookies:true` is a 400). UI: kebab "Duplicate..." dialog (`features/profiles/duplicate.js`), bulk duplicate. Fixes note 4 |# Feature parity matrix: AdsBrowser (ABX) vs AdsPower / Dolphin{anty} / Multilogin / Chrome profiles |
| A7 | Groups / folders (A,D,M) | DONE | Folder = existing `group` path, nested one level (`Parent/Child`); registry in encrypted `profiles-meta.bin` (empty folders, colour, emoji); legacy groups appear automatically. Sidebar tree + All/Favorites/Recent/Unfiled, drag-to-move, rename/colour/clone/delete/export, start/stop all (3 at a time). `api/profiles/organize.ts`. No sharing/permissions (single user) |
| A8 | Tags, unique tag names (A,D,M) | DONE | Tag manager (rename/merge/delete/colour) `POST /v1/tags/*`, coloured chips, bulk add/remove/replace |
| A9 | Remarks / notes (A,D,M) | DONE | Notes textarea in create/edit dialogs |
| A10 | Colored statuses / labels (D) | PARTIAL | Statuses dialog (`dlg-status`) manages name-only labels (`features/status.ts`); no colors; status filter/sort not in UI |
| A11 | Filters (name/ID/notes/tags/browser/OS/storage) and sort (A,D,M) | PARTIAL | UI: search name/notes/tag, group, tag, sort (name/newest/running/group). Missing: OS, status, proxy, engine, ID filters (`organize.ts` has status filter but `GET /profiles` has no filter params) |
| A12 | Column manager / customizable columns (A,M) | MISSING | List table has fixed columns (`#tbl` in `index.html`) |
| A13 | Bulk actions (A: batch ops, D: 12 actions, M: bulk <=100) | DONE | Bulk bar: start/stop (3 at a time), move to folder, tags, status, proxy (library), remove proxy, hardware preset, window mode, notes, star/pin, export, duplicate, trash/restore/purge; one `POST /v1/profiles/bulk` per chunk with per-profile results + progress dialog. Not covered: colour (API only), extensions, fingerprint refresh (other batch) |
| A14 | Bulk update by export-edit-reimport (A) | PARTIAL | Export selected/folder/all to CSV or XLSX (`POST /v1/profiles/export`, same columns the importer reads, template download, formula-injection guard) and import preview with per-row errors. Re-import is CREATE-ONLY (the import route lives in `features.ts`): existing names are rejected, rows never update a profile |
| A15 | Trash / recycle bin with restore and retention (A,D,M) | DONE | Trash tab, restore/purge; `trashRetentionDays` setting (`dlg-settings`); retention length of M trash is ambiguous in research |
| A16 | Per-profile change history with before/after values (D) | DONE | History tab; `data/history.ts` records created/started/stopped/renamed/proxy/status/tags/notes/group/cookies |
| A17 | Start pages / start tabs, up to 10 (A,D) | DONE | `p-startpages` textarea; validated max 10 (`features/validate.ts`) |
| A18 | Tabs restore / continue where you left off (D,S) | PARTIAL | SPEC lists it; manager has no option. Chrome's own "Continue where you left off" setting is native and persists in the profile dir, but `startPages` are always passed on launch and may conflict |
| A19 | Run-one-by-one launch queue (D,S) | DONE | `se-onebyone` setting; enforced in API (`features.startQueued`) |
| A20 | Time-in-browser / last-used column, launch indication (D) | MISSING | No `lastStartedAt` on the profile; data is derivable from `history` `started`/`stopped` events |
| A21 | Hide profile name / icon swap (D,M) | MISSING | Manager colour/avatar is UI-only; nothing is shown in or hidden from the browser window (see J4) |
| A22 | Per-profile password lock (D) | DONE | Menu "Password...", `POST /profiles/:id/password`, 423 handling in `launch()` |
| A23 | Platform accounts per profile (<=10) with auto-login incl. 2FA key (A) | MISSING | No credential/TOTP storage. Only `AUTH.LOGIN`/`EMAIL.*` macros at import time |
| A24 | Profile types FB/Google/TikTok/Crypto/OnlyFans (D) | PARTIAL | Cosmetic in the research; templates + tags + start pages approximate it. No typed profiles |
| A25 | Favorites / pinned profiles (M,D pin) | DONE | `favorite`, `pinned`, `lastUsedAt`, `launchCount` in `ProfileData` (set via `POST /v1/profiles/:id/meta`; launches recorded by a response hook on the start route); star button, pinned-first sort, Favorites/Recent folders |
| A26 | Auto-stop timer (M) | BACKEND | `schedules` task kind `stop` (once/interval/daily) via API/CLI/MCP; no UI, no per-profile "stop after N min" |
| A27 | Export/import profiles between machines (M,A; SPEC replaces cloud sync) | DONE | Sessions dialog: `.abxs` encrypted bundle with optional browser data (`/export-sessions`, `/import-sessions`); plain `export`/`import-bundle` is API/CLI only |
| A28 | Import / migration from competitors (D built-in tool, M6->X, A) | MISSING | No importer for AdsPower/Dolphin/Multilogin export formats (`bulkImport.ts` only maps generic columns) |
| A29 | Share profile by code/link/member; transfer ownership (A,D,M) | NOTFEAS | Needs accounts + hosted backend. Local equivalent = A27 |
| A30 | Cloud vs local storage, cloud sync (A,D,M) | NOTFEAS | Cloud backend. Local equivalent = vault (F9) + A27 |
| A31 | Lock icon / profile open on another device (M) | NOTFEAS | Single machine; launcher already refuses double start ("already running") |
| A32 | Profile-count caps, free-tier limits, per-user creation caps (A,D,M) | NOTFEAS | Pricing/billing concept, not applicable |
| A33 | Chrome-style card + list profile views | DONE | Extra (not in the three vendors): `btn-view-grid`/`btn-view-list` |

### B. Fingerprint parameters and modes

"Modes" = the Real / Noise / Masked / Custom choice per parameter (Multilogin, Dolphin, AdsPower). Engine = fingerprint-chromium 148 (default pin) unless noted.

| ID | Feature (Src) | Status | Evidence / gap |
|---|---|---|---|
| B1 | OS selection: Windows/macOS/Linux (A,D,M) | DONE | Preset/OS picker in create dialog; OS select in edit dialog |
| B2 | Coherent hardware preset: UA + platform + client hints + GPU strings + screen + cores + RAM + fonts + voices + battery (M,D) | DONE | 21 presets (`fingerprint/presets.ts`), validator refuses mixed families (`fingerprint/validate.ts`); UI dropdown. Applied only as far as engine/CDP allow (notes 1) |
| B3 | Android / iOS profile OS, mobile emulation on desktop (A,M legacy) | MISSING | Presets are Win/macOS/Linux; `ClientHints.mobile` is typed `false`. Feasible as CDP emulation (consistency only) |
| B4 | User-Agent auto | DONE | Generated from preset + engine major (`generate.ts`, `launcher.ts` engineMajor) |
| B5 | User-Agent manual/custom (A,D,M) | DONE | `fingerprintOverrides.userAgent` (Identity tab, create knobs): validated against the profile OS/preset (canonical Chrome UA), client hints re-derived. Stock: CDP UA+hints. fingerprint-chromium: UA string/platform over CDP + `--fingerprint-brand-version` for client hints (live-verified 148). The real engine version still shows in feature checks (warning on mismatch) |
| B6 | Fingerprint "refresh" / new random fingerprint / random each launch (A,D) | PARTIAL | `POST /profiles/:id/fingerprint/reroll {surfaces}` (noise seed, preset, seed, all) + UI Randomize / Re-roll buttons. Noise surfaces share ONE engine seed (no per-surface re-roll). No bulk action, no per-launch randomisation |
| B7 | Coherence validation, impossible hardware combos rejected (D,S) | DONE | `validateFingerprint` runs at every launch; API validator on input |
| B8 | WebRTC modes: forward/replace/real/disabled/disabled-UDP (A,D,M) | PARTIAL | Locale tab: auto / real / disabled-udp / disabled (the last two are the SAME Chromium policy switch; always forced with a proxy). Replacing the WebRTC IP (`{ip}`) is applied by no engine |
| B9 | Timezone: auto from IP (A,D,M) | DONE | Geo-sync ON by default for proxied profiles (`proxy/geo.ts`, `matchToIp`), applies `--timezone` |
| B10 | Timezone: manual / custom / real | DONE | `overrides.timezone` auto/real/custom (engine `--timezone`, stock CDP); custom survives exit-IP matching |
| B11 | Geolocation: auto from IP (A,D,M) | DONE | Via geo-sync + CDP geolocation override |
| B12 | Geolocation: manual, accuracy %, block/prompt/allow permission (A,D,M) | DONE | `overrides.geolocation` auto/real (browser prompt)/blocked (CDP `Browser.setPermission denied`, live-verified)/custom lat-lon-accuracy |
| B13 | Language auto from IP / custom (A,D,M) | DONE | `overrides.languages` auto/real/custom; flags + `intl.accept_languages` pref (patched), CDP + pref (stock) |
| B14 | Screen resolution: random/predefined/custom (A,D,M) | DONE | `overrides.screen` custom width/height/DPR, viewport/avail derived, coherence-checked. Applied in emulated window mode and headless only (natural window = real monitor, reported as notApplied) |
| B15 | Hardware concurrency / cores (A,D,M) | DONE | `overrides.hardwareConcurrency` auto/real/custom 1..32 (engine flag / stock CDP); memory re-picked to stay coherent |
| B16 | Device memory / RAM (A,D) | NOTFEAS | No flag/CDP method. Stock reports the real value; fingerprint-chromium 148 derives its own value from the seed (observed live) and takes no input. A custom value is refused (400) unless `force`, then listed in `notApplied` (live-tested) |
| B17 | Fonts: real/masked/custom list (A,D,M) | PARTIAL | auto (engine spoofing) / real (`--disable-spoofing=font`) on the patched engine; custom list not supported by the engine (not applied); stock: real fonts only |
| B18 | Canvas noise: Real/Noise/Off (A,D,M) | DONE | auto (engine noise by seed) / real (`--disable-spoofing=canvas`, live-verified: same canvas output for different noise seeds) on fingerprint-chromium; per-profile noise seed independent of the generation seed. Stock: no noise, control disabled |
| B19 | WebGL image noise (A,D,M) | PARTIAL | Same auto/real switch (`--disable-spoofing=gpu`); not live-verified separately (README: render hash unique 50/50) |
| B20 | WebGL metadata vendor/renderer (A,D,M) | NOTFEAS | Preset has the strings but no engine applies them on Windows (GPU flags removed in Chrome 144; metadata spoof Linux-only per README). Needs another engine |
| B21 | WebGPU: from WebGL / real / off (A,D,M) | MISSING | `FingerprintConfig` has no WebGPU field. Maybe achievable via a Chromium launch flag (unverified) |
| B22 | AudioContext noise (A,D,M) | PARTIAL | auto/real switch (`--disable-spoofing=audio`); engine noise is coarse (7/50 distinct, README) |
| B23 | ClientRects noise (A,D) | PARTIAL | auto/real switch (`--disable-spoofing=clientrects`) |
| B24 | Media devices: counts / real / masked (A,D,M) | NOTFEAS | Control shown greyed out with the reason; no engine/CDP path; `force` stores a value that is reported as not applied |
| B25 | Speech synthesis voices (A,D) | NOTFEAS | Same: greyed out, not applied |
| B26 | Battery spoofing (A review only; D none; M none) | NOTFEAS | Same: greyed out, not applied |
| B27 | Do Not Track (A,D) | DONE | `overrides.doNotTrack` auto (leave browser setting)/unset/on via `Default/Preferences enable_do_not_track` (engine/chromePrefs.ts). Live-verified on stock Chrome 158 and fingerprint-chromium 148: `navigator.doNotTrack` and the `DNT: 1` header; back to unset reverts. Chrome has no "DNT: 0" |
| B28 | Port-scan protection with block list (D,M,A unverified) | NOTFEAS | No engine switch or CDP command found; listed as not applied (no live proof of an effect, so nothing is offered) |
| B29 | Local Network Access blocking (D) | MISSING | Not implemented |
| B30 | TLS/SSL fingerprint, "disable TLS features", GOST TLS (A,D) | NOTFEAS | Property of the binary; shown as not applied |
| B31 | MAC address / device name (A,D) | NOTFEAS | No web-visible surface in Chromium; engine feature in vendors |
| B32 | Camera spoofing / virtual camera image, GIF, video (A,D,M) | MISSING | README says "Engine". Chromium has fake-capture flags (`--use-file-for-fake-video-capture`, y4m/mjpeg only) so a basic version looks feasible (unverified) |
| B33 | Per-profile command-line switches (D) | MISSING | Not exposed; would need an allow-list for safety |
| B34 | Hardware acceleration toggle (A unverified) | MISSING | Chrome setting is native (J15) but the manager can't set it per profile |
| B35 | IP-matched timezone/language/geo/WebRTC consistency (all three) | DONE | `matchToIp`, fail-closed lookup; Pixelscan/BrowserScan/Iphey results still unverified (README) |
| B36 | Browser kernel/version choice per profile (A 153-157, M pinned) | PARTIAL | Engine SHA/version pin per profile + drift warning (`enginePin.ts`); only ONE engine per server run, no per-profile choice (`main.ts`) |
| B37 | Fingerprint DB refresh (WebGL DB Oct 2026 A; M builder Jun 2026) | PARTIAL | Static 21 presets in code; no update mechanism or Android/iOS entries |
| B38 | Writing Chrome preferences from the manager (needed for B27, J2, J7, J17) | PARTIAL | `engine/chromePrefs.ts` `applyChromePrefs(userDataDir, patch)`: atomic, merge-only, creates/recovers missing or corrupt files, refuses while the browser runs (Windows `lockfile`/POSIX `SingletonLock`), refuses hash-protected prefs (homepage, startup urls, search provider...: Chrome resets them). Used for DNT + accept-languages; profile name/theme/downloads (Batch 4) can reuse it |

### C. Proxy

| ID | Feature (Src) | Status | Evidence / gap |
|---|---|---|---|
| C1 | HTTP / HTTPS / SOCKS5 (A,D,M) | DONE | `proxy/parse.ts`, local forwarder; real-browser tested (README) |
| C2 | SOCKS4 (D) | PARTIAL | Parsed and typed; no live test cited in the README for SOCKS4 |
| C3 | SSH proxy (A, D site) | MISSING | Not supported. Low value |
| C4 | Direct connection (A) | DONE | Profile without proxy |
| C5 | IPv6 proxies (A) | PARTIAL | Parser handles `[::1]:port`; no IPv6-exit test |
| C6 | Flexible input formats (D) | DONE | host:port, host:port:user:pass, user:pass@host:port, scheme prefix (`parse.ts`); UI parse button |
| C7 | Proxy check: connectivity, exit IP, geo, latency, bulk (A,D,M) | DONE | `dlg-proxy` Check; per-profile "proxy-check" updates `proxyCheck` summary shown on cards |
| C8 | Bulk assign: random / every-N / working-only (A,D) | DONE | `px-assign` UI; `manual` mode is API/CLI only. Cap vs Dolphin 500/op: ours is up to 50 per check |
| C9 | Proxy list as a managed entity: saved proxies, tags, notes, columns, reuse (A,D,M) | DONE | `/v1/proxy-library`: encrypted credentials (never returned; export without passwords by default), tags/country/ISP/notes, guarded bulk check with latency, usage count, free/in-use filter, paste/CSV import, assign (one-to-one, round-robin, random, every-N) to selected profiles, inline change-IP via the existing `/v1/rotations`. Scheduled rotation is the existing scheduler (not a new one) |
| C10 | Change-IP URL for mobile/rotating proxies (A,D) | DONE | Settings dialog rotations (`/rotations`, `/proxies/change-ip`), SSRF-guarded |
| C11 | Rotation intervals (A 30-120 min, M 60-86400 s) | DONE | Rotation interval 60..86400 s in UI |
| C12 | Proxy check on launch + auto-refresh retry / "Update IP" (A,M) | PARTIAL | Launch does a geo lookup through the proxy and fails closed; no automatic IP refresh/retry on failure |
| C13 | Kill-switch / no-leak behaviour | DONE | Extra: forwarder-only, WebRTC UDP off, monitor stops profile (`launcher.ts killSwitch`) |
| C14 | Disable image/video loading to save proxy traffic (D) | MISSING | `blockMedia` exists only inside a cookie-robot run, not browsing-wide |
| C15 | Provider integrations by API key (D: NodeMaven, ASocks...) | MISSING | Feasible but vendor-specific; low priority |
| C16 | Built-in proxy store / vendor networks / rotating traffic API (A FlashID, M residential/mobile/ISP) | NOTFEAS | Resold vendor product (spec bucket C); third-party proxies are used instead |
| C17 | Proxy sharing / transfer (D) | NOTFEAS | Team feature |
| C18 | Recommended provider list with promo codes (A) | NOTFEAS | Marketing |

### D. Cookies, data, storage

| ID | Feature (Src) | Status | Evidence / gap |
|---|---|---|---|
| D1 | Cookies import/export JSON / Netscape / Name=Value (A,D,M) | DONE | `dlg-cookies`; `data/cookies.ts`; needs the profile running |
| D2 | Cookie JSON paste size, bulk cookie export across profiles (M 100k chars, D bulk) | PARTIAL | Single-profile only in UI; no bulk export |
| D3 | localStorage import/export (D) | DONE | `dlg-ls`; limits 20 origins / 1 MB |
| D4 | Cookie Robot (A,D,M) | DONE | Automation > Cookie robot: site list + presets (news/shopping/general/tech from `/automation/catalog`), fraction, dwell, scroll, block media, accept consent, shuffle, multi-profile with parallel limit, per-profile progress + result table (`POST /runs` kind robot; legacy `POST /profiles/:id/robot` kept). Live-tested on 2 profiles in parallel. Dolphin "<=100 links" cap not mirrored (max 50 sites) |
| D5 | Smart Paste / human typing of pasted text, Ctrl+Shift+B (D, A "type as human") | MISSING | `typeHuman` exists (workflow `type` with `humanize`, sync followers) but no global paste hotkey or UI action |
| D6 | Pre-made cookies (M) | NOTFEAS | Vendor-supplied data |
| D7 | Data Sync (cookies/extensions/passkeys across devices) (A,D,M) | NOTFEAS | Cloud. Local equivalent: D9 |
| D8 | Per-profile Passkeys (A) | MISSING | Possibly via CDP WebAuthn virtual authenticator (unverified); niche |
| D9 | Encrypted export of sessions with browser data (S) | DONE | Sessions dialog (`.abxs`, HMAC, optional data). Caveat unverified: Chromium cookie/password encryption is bound to the Windows user, so moving a bundle to another PC may not decrypt cookies |
| D10 | At-rest encryption of browser data (A "E2E sync", M "zero-knowledge" claims) | DONE | Vault toggle per profile/global in UI (`dlg-vault`), live-verified per README |
| D11 | Profile isolation of cookies/localStorage/IndexedDB (all) | DONE | Per-profile `--user-data-dir`; acceptance suite criterion 5 |
| D12 | Clear cache / cookies of a profile from the manager (A CLI cache clear) | MISSING | Only quick-profile wipe; Chrome's own Clear data is native (J12) |

### E. Extensions and bookmarks

| ID | Feature (Src) | Status | Evidence / gap |
|---|---|---|---|
| E1 | Install extension from local zip / unpacked dir, hash pin, permission warnings (A,D,S) | DONE | `dlg-ext`; `features/extensions.ts`; verify route |
| E2 | Install from Chrome Web Store link (A,D) | MISSING | Deliberately not built (README "no store"); feasible with CRX fetch + hash pin. Needs an explicit design decision |
| E3 | Per-profile extension enablement (A,D,S) | DONE | `p-ext` checklist in the edit dialog |
| E4 | Bulk / per-group extension assignment, auto-install by category (A,D) | MISSING | Per-profile only |
| E5 | Extension store / App Center (A) | NOTFEAS | Deliberate exclusion: AdsPower Jan 2025 supply-chain theft (SPEC) |
| E6 | Extension updates warn instead of auto-updating (S) | DONE | Verify route re-checks pinned hashes; no auto-update |
| E7 | Bundled helper extensions: Assistant, Cookie Export (A) | MISSING | Not applicable beyond Cookie export which the UI covers (D1) |
| E8 | Bookmarks per profile with folders (D,A) | DONE | `p-bookmarks` textarea `title | url | folder`; written to `Default/Bookmarks` |
| E9 | Bookmark bulk import from Chrome HTML (A) | MISSING | Not built |
| E10 | Shared bookmarks / "Arbitrage Perks" folder, team sync (A,D) | NOTFEAS | Team/vendor content |
| E11 | Extensions on Firefox core (A FlowerBrowser) | NOTFEAS | No Firefox engine (spec: Camoufox optional) |

### F. Team and security

| ID | Feature (Src) | Status | Evidence / gap |
|---|---|---|---|
| F1 | Roles: Admin/Manager/Employee, Owner/Operator, Admin/Teamlead/User (A,D,M) | NOTFEAS | Single-user local tool (spec bucket B) |
| F2 | Members, invites, seats, per-member limits, permission transfer (A,D,M) | NOTFEAS | Same |
| F3 | App login 2FA + backup codes, social sign-in (A,D,M) | NOTFEAS | No accounts. Local equivalent: master password (Argon2id) shown in Security dialog |
| F4 | Login IP allowlist, suspicious-login alerts, remote logout of sessions (A,D) | NOTFEAS | Loopback-only API + Bearer + Origin/Host checks instead |
| F5 | Action / audit log (A 8 types, D history; M none) | DONE | Hash-chained `features/audit.ts`; Audit tab with verify; History tab for profile events |
| F6 | Launch indication: who/device is running (D) | NOTFEAS | Single user |
| F7 | Workspaces (M) | NOTFEAS | Team feature |
| F8 | SOC2 / ISO / insurance, bug bounty (A,D) | NOTFEAS | Organisational |
| F9 | Encrypted store: AES-256-GCM rows, Argon2id master KDF, lost password = lost data (M, S) | DONE | `store/*`, Security dialog upgrades scrypt->Argon2id; desktop unlock window with DPAPI "remember" |
| F10 | Engine integrity: pinned release, SHA-256, drift detection | DONE | Extra: `scripts/setup-engine.mjs`, `launcher/enginePin.ts`, `ABX_ENGINE_STRICT` |
| F11 | Strict password policy / password change logs out everywhere (D) | NOTFEAS | No server accounts; master password change has no UI (only KDF upgrade) |

### G. Automation, API, RPA, synchronizer, AI

| ID | Feature (Src) | Status | Evidence / gap |
|---|---|---|---|
| G1 | Local REST API with key, rate limit (A 50325, D 3001, M 45001) | DONE | `api/server.ts` 127.0.0.1:50400 `/v1`, Bearer, rate limit. NOT reachable from the desktop app (note 3) |
| G2 | Start returns CDP endpoint; Puppeteer / Playwright (all) | DONE | `POST /start` -> `wsEndpoint`; UI "CDP endpoint" dialog; live-verified |
| G3 | Selenium support (A,D,M) | PARTIAL | Same CDP endpoint, but needs a chromedriver; README: not run (`CHROMEDRIVER_PATH` skipped in acceptance) |
| G4 | Headless mode (A,D,M) | BACKEND | `start {headless:true}`, CLI/MCP; UI `launch()` always sends `headless:false` |
| G5 | Synchronizer: mirror clicks/typing/scroll across windows (A,D) | PARTIAL | Automation > Synchronizer: master/followers from running profiles, start/stop/pause/resume, per-window designated text + "type designated text", broadcast, window tiling (grid/overlap, screen size, apply), status. Live-tested (designated text). Missing: global hotkeys (Ctrl+Alt+S), multi-screen custom layouts |
| G6 | Window tile / custom layouts (A) | BACKEND | `POST /layout/tile` (grid/overlap); no UI |
| G7 | RPA with JSON workflow runner (A RPA, D scenarios) | DONE | 26 step types from one schema table (`automation/steps.ts`): navigate/back/forward/reload, click/hover/type/pressKey/selectOption/scroll, wait/randomDelay/waitLoad/waitUrl, extract/setVar/screenshot/elementScreenshot/setCookie/clearCookies, openTab/switchTab/closeTab, loop/if, evaluate (advanced). Saved library `/v1/workflows`, async runs `/v1/runs`, CLI `abx workflows`, MCP tools. Upload / HTTP / file steps not built |
| G8 | Visual / no-code scenario builder with step-through debug (A RPA Plus, D) | PARTIAL | Visual step editor (palette, reorder/duplicate/delete, typed forms generated from the catalog, nested loop/if, JSON view/import/export, per-step validation, templates, live step log). No breakpoint / step-through debugger |
| G9 | Scenario step coverage: HTTP, file read/write, spintax, extension/popup blocks, 500/3000 node caps (A,D) | PARTIAL | Only the 9 step types in G7; no HTTP/file/data/spintax steps |
| G10 | Scheduled tasks (A RPA schedule, A AI) (D none documented) | DONE | Automation > Schedules: once/interval/daily, tasks workflow (saved or inline)/robot/start/stop, auto-start/headless/stop-after, pause/resume, run now, next run + last run (derived from persisted history). Live-tested firing. Schedules only fire while the app is running |
| G11 | Run logs / history of automation runs (A) | DONE | Every run (workflow/robot/sync/schedule/legacy API) is persisted encrypted: status, duration, capped step log, robot results, screenshots (served by index through an authenticated route); variable values, typed text, URL queries and robot-site queries are never stored, and extracted values are shown from memory only (not written to disk). `GET/DELETE /v1/runs`, retention (default 200 runs / 30 days) |
| G12 | Abort a running automation (A) | DONE | Abort button per run and per batch (cancels queued items too), `POST /v1/runs/:id/abort`, `POST /v1/runs/abort`; `POST /profiles/:id/abort` kept. Per-profile busy lock surfaces as 409 per run |
| G13 | CLI (A `ads`, M `xcli`) | DONE | `abx` (`cli/cli.ts`) covers nearly all routes; secrets via env/file |
| G14 | MCP server with access levels (A, D) | DONE | stdio `abx-mcp`, read/readwrite/full + secret opt-in; reaching a desktop backend is the same gap as note 3 |
| G15 | AI Agent: natural-language tasks, skills, credits, chat control (A) | NOTFEAS | Vendor LLM product. Equivalent: drive the MCP server from any MCP client |
| G16 | Random fingerprint / disposable launch via API (A,D) | DONE | `profiles/quick`, create with random seed |
| G17 | Public/remote cloud API (D public API, M cloud API) | NOTFEAS | Needs hosted backend |
| G18 | API docs / Postman collection / OpenAPI (M,A,D) | MISSING | Route list only in README and `cli HELP`; no OpenAPI or examples |
| G19 | Headless Linux agent / Docker (A,M) | NOTFEAS | v1 is Windows-only by decision (SPEC) |
| G20 | CAPTCHA and SMS-code integrations (D scenarios) | NOTFEAS | Deliberately excluded (SPEC, README) |
| G21 | Human-like typing and cursor in automation (M,A,D) | PARTIAL | `automation/human.ts` + workflow `humanize`; no mouse-path humanisation |
| G22 | Scenario / template sharing by email or marketplace (A,D) | NOTFEAS | Cloud/marketplace; JSON files can be exchanged manually |

### H. Mobile and cloud phone

| ID | Feature (Src) | Status | Evidence / gap |
|---|---|---|---|
| H1 | Real-device Android cloud phones, ADB/Appium (M, A via DuoPlus) | NOTFEAS | Needs a vendor device farm (SPEC bucket C) |
| H2 | iOS / Android companion apps (A) | NOTFEAS | Out of scope |
| H3 | Mobile browser-profile emulation (desktop Chromium as Android/iOS) (A) | MISSING | Same as B3 |

### I. Extras, support, localization, platform helpers, distribution

| ID | Feature (Src) | Status | Evidence / gap |
|---|---|---|---|
| I1 | UI localization: EN, RU, UK, ES, PT, VI, ZH (D); EN/PT/RU/VI/ZH (M); many (A) | MISSING | English-only strings hard-coded in `index.html`/`app.js`; no i18n layer |
| I2 | In-app help / docs / onboarding / tips | MISSING | Only a "Show README location" menu item (`main.cjs`) |
| I3 | Live chat, Telegram bot, 24/7 support (A,D,M) | NOTFEAS | Vendor service |
| I4 | Engine and app auto-update (A weekly, D forced, M 2-3 weeks) | MISSING | Engine installed manually by `scripts/setup-engine.mjs`; app has no updater; manual-only is a deliberate trust model |
| I5 | Kernel list / switch / rollback UI (A kernels, D none, M none) | MISSING | Desktop menu "Choose engine (chrome.exe)" picks ONE global path; no list or per-profile engine |
| I6 | Second engine families: Firefox (A FlowerBrowser, M Stealthfox), light mode (A Flash) | NOTFEAS | Needs other binaries; not available/vetted |
| I7 | Diagnostics: built-in "check my fingerprint" / connectivity test / leak test (A,D vendor self-tests, A Android connectivity test) | MISSING | Test logic lives in `tests/acceptance.spec.ts` only; no user-facing check. Per-profile proxy check exists (C7) |
| I8 | Desktop shell: own window, hidden backend, in-app master password, DPAPI remember, single instance, graceful close | DONE | `packages/desktop/src/*` (Electron), `requestSingleInstanceLock` |
| I9 | Minimise to tray / start with Windows / notifications | MISSING | No `Tray`/auto-launch/notification code in `main.cjs` |
| I10 | Platform/OS support: Windows, macOS, Linux (A,D,M) | MISSING | Windows-only by v1 decision; Electron and the engine could target others (untested). Parked |
| I11 | Pricing, plans, payments, referral, affiliate, trials (all) | NOTFEAS | Commercial products |
| I12 | Per-platform solution pages (FB, TikTok, Amazon...) (A) | NOTFEAS | Marketing content |
| I13 | Dolphin{cloud}, {parser}, FB-ads autoloader; DuoPlus (D,A) | NOTFEAS | Separate vendor products; parser-like conversion is covered by importers (A28) |
| I14 | Light/dark theme | DONE | `prefers-color-scheme` in `style.css` |

### J. Chrome's own profile-manager features

NATIVE = comes from the Chromium window itself, no manager work. Manager = would have to be built by us. "Window" = Chromium UI running with the profile's user-data-dir.

| ID | Chrome feature | Owner | Status | Evidence / note |
|---|---|---|---|---|
| J1 | Profile picker / chooser at startup | Manager | DONE | The manager's card/list screen is the picker; Chrome's own picker is not used (each launch has its own user-data-dir) |
| J2 | Add person with avatar and theme colour | Manager | PARTIAL | Colour swatches + initials avatar exist in create/edit (`cr-swatches`, `p-color`) but are manager-only; nothing is written to the browser (no theme/`Preferences`, B38) |
| J3 | Guest / temporary profile | Manager+Window | DONE | "Temp profile" = quick profile wiped on stop. Chrome's native Guest/Incognito menu is also present (see J14); a guest window created inside Chrome bypasses the manager |
| J4 | Profile name shown in the browser window | Manager | MISSING | Window title shows only the page title; no profile name/theme injected (needs B38 or a window-title helper) |
| J5 | Per-profile desktop shortcut that opens that profile | Manager | PARTIAL | `POST /v1/profiles/:id/shortcut` `{location}` (`desktop` or `startmenu`) writes a .lnk (`AdsBrowser.exe --launch-profile=<uuid>`, fixed PowerShell script, values via env); 409 unless running in the packaged desktop app. `main.cjs` parses the arg (`launch-arg.cjs`, also on second-instance) and starts the profile after unlock. Verified: .lnk creation into a temp dir + arg parser unit test; the shortcut -> running packaged exe path is NOT verified end to end |
| J6 | Sign in to Chrome / sync | Window | NOTFEAS | Stock adapter passes `--disable-sync`; patched engine has no Google sync; signing in would also leak an identity |
| J7a | Startup pages | Manager | DONE | `startPages` |
| J7b | Default search engine, homepage, "continue where you left off" | Window | NATIVE | `chrome://settings` persists inside the profile dir (but manager cannot preset them: see B38) |
| J8a | Extensions per profile (manager-controlled) | Manager | DONE | See E1/E3 |
| J8b | chrome://extensions manual management | Window | NATIVE | Persists in the profile dir; Web Store access depends on the engine build |
| J9 | Password manager / autofill | Window | NATIVE | Stored in the profile dir; encrypted to the Windows user (portability caveat in D9) |
| J10 | Bookmarks manager and bar | Window | NATIVE | Manager-injected bookmarks (E8) are merged with user ones |
| J11 | Browsing history (chrome://history) | Window | NATIVE | Not to be confused with the manager's History tab (action log) |
| J12 | Clear browsing data | Window | NATIVE | Manager-level "clear cache" is D12 |
| J13 | DevTools, task manager, chrome://flags, zoom, print, translate, PDF, tab groups, reading list, cast | Window | NATIVE | Engine window |
| J14 | Incognito window | Window | NATIVE | Runs inside the same process/flags; manager vault and cookie export do not see it |
| J15 | Hardware acceleration toggle | Window | NATIVE | `chrome://settings/system`; affects GPU/WebGL fingerprint consistency; manager cannot lock or preset it (B34) |
| J16 | Languages and spellcheck settings | Window | NATIVE | Risk: user-changed UI language can contradict the spoofed `--lang`/Accept-Language |
| J17 | Downloads location / ask where to save | Window | NATIVE | Default folder is the real Windows Downloads dir, shared by every profile (isolation leak); per-profile download folder is MISSING (feasible via B38 or CDP `Browser.setDownloadBehavior`) |
| J18 | Notifications and site permissions | Window | NATIVE | Per-profile site settings in the profile dir; geolocation permission is overridden by the manager's CDP emulation |
| J19 | Accessibility settings | Window | NATIVE | Chromium + OS |
| J20 | Chrome profile switcher/"Add person" inside the window | Window | NATIVE | Present in the engine window; creates profiles outside the manager (consider disabling by policy: MISSING, low priority) |

## 2. Honest gaps worth restating

- Detection-resistance parity is engine-bound and, per README live results, still fails AudioContext uniqueness (7/50) and has unverified
  Pixelscan/BrowserScan/Iphey results. No UI work changes that.
- "Modes" would be paperwork unless an engine consumes them: B1 batch must either map a mode to a real engine flag/CDP action or
  label it as consistency-only. Do not add toggles that do nothing.
- Every UI addition below must keep the CSP/static-asset whitelist in `ui/index.ts` (`ASSETS`) in sync; new files are not served otherwise.

## 3. Part 3: prioritised BUILD LIST (feasible items only)

Priority = value to the stated use (running many consistent profiles + automation) divided by effort. Batches own disjoint code areas.
Because the whole UI is one `app.js` (1443 lines) + one `index.html`, parallel batches would collide there. Batch 0 is a small prerequisite
that gives every other batch its own UI module file.

### Batch 0 (prerequisite, size S): UI module scaffold
- Scope: split into ES modules under `ui/public/mod/*.js`; a registry (`registerView`, `registerDialog`, `registerMenuItem`, `registerBulkAction`) that
  `app.js` reads; export the shared helpers (`api`, `el`, `toast`, `say`, `state`); add every new file to `ASSETS` in `ui/index.ts` and to any CSP.
- Files: `ui/public/app.js`, `index.html`, `style.css`, `ui/index.ts`, `test/ui.test.ts`, `test/ui-desktop.test.ts`.
- Depends on: nothing. Blocks: batches 1-4, 6, 7 UI parts.
- Acceptance: all existing ui tests pass; each id referenced by the UI script still exists; no behaviour change (visual diff of cards/list/dialogs).

### Batch 1 (size L): Fingerprint editor and honest modes
- Scope: (a) persist per-profile overrides beyond `FP_KEYS`: `modes`, `doNotTrack`, `webrtc` mode, custom UA/timezone/geo/lang/screen/cores; (b) "Fingerprint" tab in the edit dialog with
  Auto/Custom per field, a live coherence check against `validateFingerprint` and the preset; (c) "Re-roll fingerprint" button (new seed, keeps preset) and bulk action;
  (d) each control labelled with what the active engine actually applies (read from the adapter capabilities) and hidden or disabled when it does nothing (B16, B20, B24-B26, B30);
  (e) apply DNT, port-scan/LNA blocking (B27-B29) and optional WebGPU/virtual-camera flags only if a live test proves an effect; document the rest as not feasible.
- Files: `api/validate.ts`, `api/server.ts` (PATCH), `fingerprint/types.ts|generate.ts|validate.ts`, `engine/*.ts` (flag mapping), `launcher/launcher.ts` (fp merge, small), `ui/public/mod/fingerprint.js`, `test/fingerprint.test.ts`, `test/api.test.ts`.
- Dependencies: Batch 0; B38 prefs writer from Batch 4 for DNT (else defer DNT).
- Acceptance: edit a custom timezone/UA/screen in the UI, launch on the patched engine and read the values back in the page (extend `live-emulation` tests); incoherent input is rejected with a readable message; unchanged profiles keep identical hashes across restarts.

### Batch 2 (size L): Automation UI
- Scope: UI for the whole BACKEND automation set: Cookie Robot dialog (sites list, fraction, dwell, block media, accept consent) with progress; Workflow editor (step list builder for the 9 step types + raw JSON tab + run + step log); Synchronizer panel (pick master/followers, start/stop, tile layout button); Scheduler view (list/add/remove, once/interval/daily, task kinds including auto-stop timer); Headless toggle on start; Abort button; persisted run history (small new store + `GET /runs`); add HTTP/file/data steps and spintax only after the editor ships.
- Files: `ui/public/mod/automation.js` (new), `api/features.ts` (run-history route only), `automation/workflow.ts` (new step types), `automation/robot.ts`, `automation/sync.ts` (optional hotkeys), tests.
- Dependencies: Batch 0.
- Acceptance: from the UI only: run a robot on a local test page and see visited/failed; build a workflow with a loop and an if, run, see per-step status; start sync with 1 master + 2 followers and watch a typed text mirror (existing `live-sync` fixture); a scheduled interval job fires and shows in run history; Abort stops a long workflow.

### Batch 3 (size L): Profile management UX
- Scope: real folders (entity with name/emoji/pin, move profiles), favorites/pinned, last-used + run-time columns, status colours, extended filters (OS/status/proxy/engine/ID), column picker, richer bulk bar (group/status/notes/color/refresh fingerprint/extensions), server-side "duplicate" (`POST /profiles/:id/duplicate`: copies proxy with password, start pages, bookmarks, extensions, optional N copies, optional data dir) which also fixes note 4, profile list export to CSV/XLSX and re-import for bulk update (A14), saved-proxy library (C9: named proxies with tags, reuse, bulk assign by selection).
- Files: `store/profileStore.ts` (schema: folder, favorite, lastStartedAt), `data/organize.ts`, `data/xlsx.ts` (writer), `features/status.ts`, `api/validate.ts`, `api/server.ts`, new `api/proxyLibrary` (or in `features.ts` if split first), `ui/public/mod/profiles.js`, `proxies.js`.
- Dependencies: Batch 0. Schema change must stay backward compatible with encrypted stores (versioned migration test as in `store.test.ts`).
- Acceptance: duplicate an authenticated-proxy profile and launch the copy; export 20 profiles to XLSX, edit a column, re-import and see the diff in History; filter by OS+status and sort by last-used; folders survive restart and vault toggles.

### Batch 4 (size M-L): Accounts and in-browser identity
- Scope: platform accounts per profile (<=10: site, login, password, TOTP secret) stored encrypted in the profile record, "Copy code" and an auto-login workflow generator (uses Batch 2 workflow runner); `features/chromePrefs.ts` (B38) writing `Preferences`/`Local State` before launch for profile name + theme colour (J2, J4), DNT, downloads folder per profile (J17), optional default search/homepage, hardware-acceleration pin; per-profile desktop shortcut + deep link (`abx://profile/<id>` or `--open-profile=<id>`, handled by the single-instance lock in `main.cjs`) (J5); optionally disable native add-person/guest by policy flag.
- Files: new `features/accounts.ts`, `features/chromePrefs.ts`, `store/profileStore.ts` (accounts field, small), `launcher/launcher.ts` (single hook call), `packages/desktop/src/main.cjs|preload.cjs`, new `scripts/shortcut` helper, `ui/public/mod/accounts.js`.
- Dependencies: Batch 0; auto-login needs Batch 2 workflow; confirm live (headful Chrome 158 and engine 148) that Preferences edits are honoured and survive Chrome's own rewrite.
- Acceptance: TOTP code matches RFC 6238 test vectors and an authenticator; shortcut on the desktop opens the right profile in the running app (single-instance path) and starts it; profile name/colour visible in the Chromium window; two profiles download into separate folders; secrets never appear in history/audit/MCP output.

### Batch 5 (size L): Engine management and mobile emulation
- Scope: engine registry (list installed engines in `engines/`, version, SHA, pin status; add by path; verify; "install pinned release" wrapper around `scripts/lib/engine-setup.mjs` with explicit user confirmation and hash check, never silent), per-profile engine choice and server support for several adapters at once (launcher picks per profile), update-available notice (check only), engine drift UI (re-pin); mobile profile emulation presets (Android/iOS UA, client hints `mobile:true`, touch, small screens, DPR) via the CDP emulation layer, labelled consistency-only.
- Files: `engine/adapter.ts|stockChromium.ts|fingerprintChromium.ts|cdpEmulation.ts`, `launcher/enginePin.ts|launcher.ts`, `main.ts`, `fingerprint/presets.ts|types.ts|generate.ts` (mobile only), `api/features.ts` (`/engines` routes, small), `packages/desktop/src/config.cjs|main.cjs|backend.cjs`, `ui/public/mod/engines.js`.
- Dependencies: Batch 0. Touches `launcher.ts` and `presets.ts` like Batch 1: split ownership (Batch 1 owns override merge, Batch 5 owns adapter selection and preset data).
- Acceptance: two engine versions listed; profile A pinned to 148 and profile B to the stock Chrome run side by side; drift warning visible; an Android preset reports mobile UA, touch events and viewport in a live page test; install flow aborts on hash mismatch.

### Batch 6 (size M): Localization, help, and external API access from the desktop app
- Scope: i18n layer (`t()` + JSON catalogs; EN base + RU, ES, PT, ZH, VI, UK as machine-draft needing review), language selector, RTL-safe CSS; in-app Help (first-run tour, shortcuts, link to docs); Settings panel "API & automation": show API URL, copy key, choose fixed port (setting), copy ready-made CLI/MCP config (fixes note 3); tray/minimise-to-tray, optional start with Windows; OpenAPI/Markdown API reference generated from the route table (G18).
- Files: `ui/public/i18n/*.json` + `mod/i18n.js`, string extraction across `index.html`/`app.js`, `packages/desktop/src/main.cjs|backend.cjs|preload.cjs`, `api/server.ts` (status), new `docs/api.md` (or generated).
- Dependencies: run string extraction LAST (after batches 1-4 merge) to avoid conflicts; the API-access panel can start right after Batch 0. Key exposure needs a design decision (the key is a loopback secret: show only on user action, never log).
- Acceptance: switching language changes every visible string with no mixed-language screens (script that greps untranslated ids); desktop app lets `abx status` succeed against the running backend; MCP client connects using the copied snippet; tray restore works with the single-instance lock.

### Batch 7 (size M): Importers and diagnostics
- Scope: importers for competitor exports (AdsPower export xlsx/JSON, Dolphin xlsx/JSON, Multilogin profile export / Netscape + JSON cookies), mapping proxy/cookies/notes/tags/group, with dry-run diff; CSV/XLSX template download; diagnostics view: per-profile "Check this profile" (launch, then read navigator/screen/timezone/WebRTC/WebGL from the page and compare to the stored fingerprint, show the same checks as `tests/acceptance.spec.ts` consistency criterion), IP/DNS/WebRTC leak page (local, no third party by default), one-click open of public checkers (Pixelscan, CreepJS, BrowserScan, Iphey) in the chosen profile, saved result per profile in History.
- Files: new `data/importers/*.ts`, `data/bulkImport.ts` (extend mapping), new `api/diagnostics` route (small), `ui/public/mod/import.js|diagnostics.js`, local check page under `ui/public/`, `test/data.test.ts`, new importer fixtures.
- Dependencies: Batch 0; real competitor export samples are required for fixtures (none exist in the repo, research file does not document the column layouts: formats are UNVERIFIED and must be sample-driven).
- Acceptance: import a sample from each product with a dry-run report listing unmapped columns; the diagnostics view flags a deliberately mismatched profile (timezone override differing from proxy geo) and passes a clean one.

### Parked / consciously not planned
macOS/Linux support (I10), Chrome Web Store install (E2, needs a trust decision), provider-API proxy integrations (C15), SSH proxies (C3), WebAuthn passkeys (D8), per-profile command-line switches (B33), Smart-Paste global hotkey (D5, small; can ride with Batch 2 or 4), bookmark HTML import (E9, small; rides with Batch 3 or 7), auto-update (I4).

### Suggested order
0 -> (1, 2, 3 in parallel) -> (4, 5 in parallel; 4 needs 2) -> 7 -> 6 (string extraction last; API-access panel can ship earlier as a separate PR).
