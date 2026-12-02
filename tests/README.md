# ABX acceptance suite

`tests/acceptance.spec.ts` validates the six acceptance criteria against the **built** server
(`node packages/core/dist/main.js`, temp `ABX_DATA_DIR`, random 64-char API key, API port 50430, UI port 50431)
and real browsers, using the REST API (`/v1`), our CDP bridge, `playwright-core` (`connectOverCDP`),
`puppeteer-core` (`connect`) and, optionally, Selenium. Third-party sites are only visited with `ABX_ACCEPT_ONLINE=1`.

Prerequisite: `npm install` and `npm run build` at the repo root. Ports 50430/50431 must be free.
Cleanup only touches processes the suite spawned or whose command line contains its own temp dir.

## Commands

Local-only (no engine, no proxy, no internet; engine-dependent checks SKIP with a reason):

```powershell
npm run build
npm run acceptance:local
```
```bash
npm run build && npm run acceptance:local
```

With a patched engine (enables criteria 1 and 2 and the WebGL-vs-OS check):

```powershell
$env:ABX_ENGINE_PATH = "C:\engines\fingerprint-chromium\chrome.exe"
npm run acceptance
```
```bash
ABX_ENGINE_PATH=/opt/fingerprint-chromium/chrome npm run acceptance
```

With engine + proxy + third-party sites (full run; headless unless `ABX_ACCEPT_HEADFUL=1`):

```powershell
$env:ABX_ENGINE_PATH = "C:\engines\fingerprint-chromium\chrome.exe"
$env:ABX_ACCEPT_PROXY = "http://user:pass@proxy.example:8080"   # clean residential proxy; never written to evidence
$env:ABX_ACCEPT_ONLINE = "1"
$env:CHROMEDRIVER_PATH = "C:\tools\chromedriver.exe"              # optional; also `npm i --no-save selenium-webdriver`
npm run acceptance
```
```bash
export ABX_ENGINE_PATH=/opt/fingerprint-chromium/chrome
export ABX_ACCEPT_PROXY='http://user:pass@proxy.example:8080'
export ABX_ACCEPT_ONLINE=1
npm run acceptance
```

`npm run acceptance:local` additionally removes `ABX_ACCEPT_ONLINE`, `ABX_ACCEPT_PROXY` and `CHROMEDRIVER_PATH` from the environment.
Extra vitest args go after `--`, e.g. `npm run acceptance -- -t "isolation"`.

| Variable | Effect |
|---|---|
| `ABX_ENGINE_PATH` | patched engine; without it the STOCK engine is used and fingerprint-dependent tests SKIP ("needs a patched engine") |
| `ABX_ACCEPT_PROXY` | proxy URL; enables the proxied WebRTC test and the online consistency test |
| `ABX_ACCEPT_ONLINE=1` | allows visits to browserleaks, CreepJS, Pixelscan, BrowserScan, Iphey |
| `CHROMEDRIVER_PATH` | enables the Selenium test (needs `selenium-webdriver` installed by you; never a dependency, nothing is downloaded) |
| `ABX_ACCEPT_HEADFUL=1` | start browsers headful instead of headless |
| `ABX_DISABLE_SPOOFING` | diagnostics only, passed to the server (engine `--disable-spoofing`): comma list of `font,audio,canvas,clientrects,gpu`; anything else aborts startup. With `canvas`: stability is reported `skipped` ("hardware determinism, not spoof stability") and uniqueness ignores canvas/canvasPixels (collision recorded as expected) |
| `ABX_ACCEPT_OS` | OS the audited profiles claim: `windows` (default), `macos`, `linux` |
| `ABX_ACCEPT_CONCURRENCY` | parallel launches in the 50-profile test (default 1, max 6) |

## Engine preflight (patched engine only)
Before any engine-dependent test, `tests/support/preflight.ts` starts a fresh profile through the same stack and, in a NEW page target per
primitive (6 s `Runtime.evaluate` timeout, hung target closed with `Target.closeTarget`, ~30 s total budget), runs: canvas `fillText`+`toDataURL`/`getImageData`,
then (only if that worked) WebGL parameter read, OfflineAudioContext render and `getBoundingClientRect`. The result (engine path/version/sha256 from
`engines/engine-lock.json`, flags/state, per-primitive `ok|hung|error|not-run` + ms) is written to `tests/evidence/engine-preflight.json`.
If the preflight fails, every test that launches a browser **fails fast** (status `fail`, never pass/skip) with the diagnosis instead of waiting 30 s each.

**Known upstream finding** (fingerprint-chromium 150.0.7871.186, Windows 11): with `--fingerprint=<seed>` (any seed, headless or headful, any platform/brand flags)
the page main thread hangs forever on the first canvas 2D `fillText()` followed by a readback; `--disable-spoofing=canvas` works. Workarounds:
`$env:ABX_DISABLE_SPOOFING='canvas'; npm run acceptance` to test the remaining criteria, or try another engine release (`scripts/setup-engine.mjs --release <tag>`).

## Reading `tests/evidence/report.json`

```json
{ "generatedAt": "...", "environment": {...}, "thisRun": {"pass":0,"fail":0,"skipped":0},
  "results": [ { "criterion": "3-consistency", "name": "...", "status": "pass|fail|skipped", "reason": "...", "details": {...}, "ms": 0, "at": "..." } ] }
```
* `status: skipped` means **not verified** (see `reason`); it is never counted as a pass. `fail` carries the violated assertion and the data in `details`.
* The file is merged across runs by `(criterion, name)`; `thisRun` and each record's `at` tell you what is fresh.
  Delete `tests/evidence/` for a clean slate.
* Per criterion folders `tests/evidence/<criterion>/` hold one JSON per test, hash matrices, raw `netstat`/`ss` lines
  (`6-security/netstat-relevant-lines.txt`), and full-page PNG screenshots + page text of the third-party checkers.
* A summary table is printed at the end of every run. `tests/evidence/` is gitignored.

PowerShell: `Get-Content tests\evidence\report.json | ConvertFrom-Json | Select -Expand results | ft criterion,name,status,reason`
bash: `node -e "for (const r of require('./tests/evidence/report.json').results) console.log(r.status, r.criterion, r.name, '-', r.reason)"`

## Design notes
* Criterion 4: `navigator.webdriver` must be `false` (not `undefined`): real Chrome exposes an accessor on `Navigator.prototype`; deleting it is a detectable deviation.
  The Runtime.enable detector is validated by a positive control; if Chrome neutered the trick the bridge-only leak test SKIPs instead of passing vacuously.
  Playwright/Puppeteer/Selenium leak results are informational.
* Criterion 3 online scanning is heuristic text matching (pages change); the full-page screenshots are the source of truth and must be reviewed by a human.
* Criterion 5 also scans the whole data dir for A's unique marker after the purge.

## Engine management and mobile emulation tests (packages/core/test/eng-*.test.ts)
Run with the rest of the core suite (`npm test`, serial). None of them downloads or installs anything from the network.
- `eng-registry` / `eng-launch`: engine discovery, lock verification, known issues, default config, per-profile engine, pin/drift/re-pin, side-by-side launches (fake engines).
- `eng-install`: the in-app installer against a LOCAL fake release/download server only (pinned vs unpinned, confirmation gates, SHA/size mismatch, redirect allow-list, abort, cleanup). Needs `tar` (bsdtar ships with Windows 10+).
- `eng-mobile` / `eng-ui`: device presets, overlay coherence, CDP commands, API validation, static UI audit.
- `eng-live` (skipped when no browser): mobile presets on installed Chrome (`userAgentData.mobile`, `maxTouchPoints`, `(pointer: coarse)`, viewport/DPR, CDP touch events) and fingerprint-chromium 148 + 150 + stock Chrome running at the same time from `<repo>/engines`. It only RUNS installed engines.
