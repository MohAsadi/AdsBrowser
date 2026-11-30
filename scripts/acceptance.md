# Acceptance

The six acceptance criteria are automated in **`tests/acceptance.spec.ts`** (vitest, real server + real browser).
See `tests/README.md` for the exact commands, environment variables and how to read `tests/evidence/report.json`.

```
npm run build
npm run acceptance:local     # no env needed; engine/proxy/online-dependent checks SKIP with a reason
npm run acceptance           # honours ABX_ENGINE_PATH, ABX_ACCEPT_PROXY, ABX_ACCEPT_ONLINE=1, CHROMEDRIVER_PATH
```

| # | Criterion | Needs |
|---|---|---|
| 1 | Stability: same profile x10 launches, identical Canvas/WebGL/Audio/ClientRects hashes (local probe; browserleaks/CreepJS when online) | patched engine (skipped on stock); online optional |
| 2 | Uniqueness (50 seeds pairwise unique) and anti-tamper (local native-API probe, CreepJS lies == 0) | patched engine; CreepJS part needs online |
| 3 | Consistency: local in-page audit (UA/platform/client hints, timezone+DST, languages vs Accept-Language, WebGL vs OS, screen, hardware, WebRTC); Pixelscan/CreepJS/BrowserScan/Iphey full-page screenshots + flag scan | local audit: nothing (WebGL-vs-OS needs patched engine); checkers: ABX_ACCEPT_PROXY + ABX_ACCEPT_ONLINE=1 |
| 4 | Automation stealth: navigator.webdriver, automation globals, Runtime.enable leak (bridge only, Playwright, Puppeteer, Selenium) | nothing; Selenium needs `selenium-webdriver` + CHROMEDRIVER_PATH |
| 5 | Isolation and purge (cookie/localStorage isolation, user-data-dir and vault sealed file removed from disk) | nothing |
| 6 | Security (401/403, loopback-only listeners via netstat/ss) | nothing |

Skipped is never passed: a SKIP in the summary means that criterion is **not verified** on this machine.
The manual steps that remain (reviewing screenshots of the third-party checkers) are listed in `tests/README.md`.
