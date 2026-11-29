# Acceptance checklist (needs a real, vetted engine)

Set ABX_ENGINE_PATH, start `node packages/core/dist/main.js`, create profiles via UI/CLI.

1. **Stability** — start the same profile 10 times; on https://browserleaks.com/canvas and /webgl (and CreepJS) record
   Canvas/WebGL/Audio/ClientRects hashes. Expect identical hashes every run.
2. **Uniqueness** — create 50 profiles with different seeds; hashes must all differ.
3. **Consistency** — with a clean residential proxy, check Pixelscan, CreepJS, BrowserScan, Iphey:
   no proxy/timezone/language/WebRTC/geolocation mismatch. Save screenshots to tests/evidence/.
4. **Automation** — connect Playwright (`chromium.connectOverCDP(wsEndpoint)`), Puppeteer, Selenium; confirm
   `navigator.webdriver` is not true and no CDP-specific leaks on the checkers.
5. **Isolation** — set a cookie/localStorage in profile A; profile B must not see it; purge A removes its data dir.
6. **Security** — missing/invalid API key -> 401; API unreachable from another machine/interface (netstat shows 127.0.0.1 only).
   (Items 5-6 partially covered by automated tests.)
