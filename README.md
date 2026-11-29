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

## What is implemented
Encrypted profile store · coherent fingerprint generator + validator + IP matching · proxy parsing/forwarder (auth stays off the command line)/checker/rotation/assignment · launcher + REST API (CDP endpoint for Selenium/Puppeteer/Playwright) · bulk import, cookies (JSON/Netscape), templates, history, encrypted export bundle · CLI · MCP server (read/readwrite/full) · local web UI · automation layer (CDP client, cookie robot, synchronizer, workflows, scheduler).

## What is NOT here (and why)
- **A real engine.** Detection resistance comes from the engine (patched Chromium), not this shell. Candidates are in `SPEC.md`. Download and vet a binary yourself; the adapter's flag names are provisional until tested against it.
- Cloud sync, teams/roles, billing, cloud phones, mobile apps, certifications (out of scope for a personal tool).
- CAPTCHA-solver / SMS-code integrations (deliberately excluded).
- `.xlsx` import (CSV/TSV/TXT only). Argon2id (scrypt is used; swap behind `deriveKey`).

## Acceptance status
Run with a real engine via `scripts/acceptance.md` checklist. Automated here: store encryption, API security, proxy forwarding, fingerprint coherence/uniqueness, CLI/MCP/UI behaviour. **Not yet verifiable without an engine:** stable hashes across restarts, public checkers (Pixelscan, CreepJS, BrowserScan, Iphey), `navigator.webdriver` leak check.

Use only where multi-account or automation use is permitted by the services' terms.
