# AdsPower vs Dolphin{anty} vs Multilogin — Deep Research (as of 29 Nov 2026)

Compiled from 6 research passes (official sites, help centers, release notes, API docs, Telegram changelogs, reviews).
Items marked **[UNVERIFIED]** could not be confirmed; **[CONFLICT]** means sources disagree. Check live pricing before buying.

---

## 0. Quick comparison

| | AdsPower | Dolphin{anty} | Multilogin |
|---|---|---|---|
| Latest version | Desktop **8.11.17** (27 Nov 2026), iOS 2.1.5, Android on Google Play (version unverified) | **Anty 1-5-8** (25 Nov 2026, Chromium 158; from Telegram only) | App **12.17** (5 Nov 2026), Mimic core **157** (17 Nov) |
| Cores | SunBrowser (Chromium 153–157), SunBrowser Flash (light, Chrome 152, Win/Mac), FlowerBrowser (Firefox 156) | Own Chromium core "Anty" (158). NOT Orbita (that is GoLogin) | Mimic (Chromium), Stealthfox (Firefox, frozen at 146, legacy) |
| Host OS | Win 10+, macOS 11+ (Chrome 151+ needs 13+), Ubuntu 22.04+; iOS/Android apps | Win 10+, macOS 13+, Linux (AppImage/deb/rpm); no mobile app | Win 10+ x64 (no ARM), macOS 14+ (Apple Silicon), Ubuntu 22+; headless agent + Docker |
| Free tier | 2 profiles, no Local API | 3 profiles (official; some sources say 5), no API/sync/trash | 5 cloud profiles + 1 cloud phone, no API |
| Entry paid | Pro 10 profiles ≈ $9/mo | Starter 20 profiles $10/mo | Pro 10 = $11/mo ($92/yr) |
| ~100 profiles | ~$36/mo | $89/mo (Base) | $40/mo (Business 100) |
| Local API port | 50325 | 3001 | 45001 |
| API rate limit | 120/300/600 per min by plan (or per-sec by profile count) [CONFLICT] | 1500/min local, 500/min cloud | 50–100/min by plan |
| Built-in automation | RPA / RPA Plus, Synchronizer, AI Agent | Scenario Builder (no-code), Synchronizer | Script runner (Postman), CookieRobot; no RPA |
| MCP / AI | MCP server + CLI + AI Agent | Built-in MCP (port 28771) | No official MCP found; cloud-phone AI-agent examples |
| Mobile | iOS app, Android app, DuoPlus cloud phone | None (iOS/Android fingerprints "soon") | Real-device Android cloud phones (Android 10–16), per-minute billing |
| Payments | Cards, PayPal, Alipay, WeChat, UnionPay, Pix, etc. (no crypto found) | Cards, crypto (stablecoins), Capitalist, Alipay, PIX | Cards, USDT + 10+ cryptos |
| Trustpilot | Score suppressed (fake reviews removed) | 2.2 (43 reviews) | Score suppressed |
| Best for | Budget, API/RPA scale, e-commerce | FB/affiliate arbitrage, cheap | Fingerprint quality, teams, cloud phones |

---

## 1. AdsPower

### 1.1 Versions and cadence
- Desktop 8.11.17 (2026-11-27); iOS 2.1.5 (2026-11-14, iPhone only); Android on Google Play since 2026-11-24 (version unverified). Weekly releases; Chrome kernel bump every 1–2 weeks. Release-note version labels (v8.9.23/v8.7.23) conflict with the download page — trust download page.
- Highlights: 11/24 Android app, FlowerBrowser virtual camera + multi-hop proxy, lifetime team-member slots, AI Agent can call RPA API. 11/18 Chrome 157, SunBrowser Flash, rotating mobile proxies, AI Skills Marketplace, share-code profile sharing, unique tag names. 11/11 Firefox 156, per-profile Passkeys, Admin→Manager→Employee hierarchy. 11/04 Chrome 156, rotating proxy traffic API. 10/27 Chrome 155, AI Agent via Feishu/Telegram, member + recycle-bin APIs. 10/21 customizable proxy columns, 72h auto-renew window, virtual camera hot-swap. 9/30 AI Agent scheduled tasks. 9/23 higher API limits, random fingerprints via API, lifetime env limit 10→20. Aug: Chrome 151 (drops macOS 12), random RAM up to 32 GB, "Update IP" for dynamic proxies, profile copy limit 200.

### 1.2 Cores & OS
- SunBrowser (Chromium 153–157; Win 10+/Server 2016+, macOS 11+ [13+ for Chrome 151+]); SunBrowser Flash (lightweight many-profile mode, Win/Mac only, no benchmarks found); FlowerBrowser (Firefox 156, Win/Mac/Linux; not supported by Cookie Robot, Synchronizer, Extensions).
- Min hardware: 2 GB RAM, 2 GB disk, dual core. Linux: Ubuntu 22.04+ desktop. (Download-page FAQ says Win 7/8, macOS 10.13 — contradicts help center.)

### 1.3 Fingerprint
UA (Win/Mac/Linux/Android/iOS), WebRTC (Forward/Replace/Real/Disabled/Disabled UDP), timezone, geolocation (IP/manual/block), language, screen resolution (random/predefined/custom), fonts, noise for Canvas/WebGL image/AudioContext/Media Devices/ClientRects/SpeechVoices, WebGL vendor/renderer DB (updated Oct 2026), WebGPU (from WebGL/real/off), MAC address, Do Not Track, hardware concurrency (cores up to 64) and device memory (RAM options 16/32/64/128 GB; Chrome reports max 8 GB), TLS/SSL fingerprint (+ "Disable TLS Features" toggle, Chrome only), battery (listed in vendor review only). **Random Fingerprint** (paid): randomizes UA/WebGL/CPU/RAM each launch. Port-scan protection and hardware-acceleration toggle: **[UNVERIFIED]**. Mobile emulation for Android/iOS on desktop. Vendor's own Pixelscan/BrowserScan tests are marketing; AdsPower states it cannot guarantee no bans.

### 1.4 Proxies
HTTP/HTTPS, SOCKS5, SSH, direct; IPv4/IPv6; Change-IP URL for mobile proxies; proxy check (bulk, ip-api default); proxy tags and random assignment; customizable list columns. Built-in store (FlashID): static SOCKS5 from $4.99/IP (≤100 per order), rotating from $1.6/GB, rotating mobile (new), rotation intervals 30/60/90/120 min, location by country/state/city, auto-renew 72h before expiry with price lock, promo codes. Recommended providers page lists 18: IPFoxy, IPRoyal, Bright Data, Oxylabs, SX.ORG, NodeMaven, Proxy-Seller, IPIPGO, Kookeey, Webshare, LightningProxies, IPcook, Proxidize, Node Proxy, QuarkIP, Proxies.sx, Byteful, Thordata (with promo codes).

### 1.5 Profile management
Sections: General/Proxy/Platform/Fingerprint/Advanced. Up to 10 platform accounts per profile with auto-login (incl. 2FA key), up to 10 start tabs, cookies as JSON/Netscape/Name=Value. Quick create ("+" or Quick Create N), bulk import (Excel/TXT), bulk update via export-edit-reimport (200 selected / latest 2,000), copy up to 200, groups, tags, remarks (name ≤100 chars), OS filter. Share by code/claim link or by member/role. Recycle bin (not on Free). Data Sync (paid; extensions >60 MB fail) + per-profile Passkeys; bookmarks bulk-import (Chrome HTML) and team sync; saved passwords/bookmarks can be shared with profiles. Cookie Robot (SunBrowser only; scroll speed, block images/video, headless, auto-close). Extensions center (SunBrowser only; zip <60 MB or CWS link; auto-install by category; AdsPower Assistant, Cookie Export). Cloud Browser profile feature and App Center (60 MB uploads): **[UNVERIFIED]**.

### 1.6 Team & security
Roles Admin/Manager/Employee; per-group function + profile permissions; per-member profile limit; internal accounts or email invite (72h expiry); authenticator 2FA with admin reset; login IP allowlist and alerts; one login device in GUI (API key allows multi-device); permanent member delete with permission transfer; seats $5/member/mo (or lifetime slots); 8 action-log types (Login, IP, Open, Profiles, Groups, Proxies, RPA processes, Tags). Official security page: SOC 2 Type II, ISO 27001, ISO 27701, up to $1M insurance; cloud sync "end-to-end encrypted" (no details). SSO/SAML **[UNVERIFIED]**.

### 1.7 Automation
- **Local API**: `http://local.adspower.net:50325` / `localhost:50325`, JSON, Bearer API key. Groups: browser open/close/status (V1/V2), profile CRUD/query, groups, proxies, extension categories, members (6 endpoints), recycle bin, rotating-proxy interval/traffic. Selenium/Puppeteer (Playwright works via CDP). Headless needs client ≥3.3.2 + kernel ≥2.4.2.8 (`--headless --api-key --api-port`); GUI and headless can't coexist. Paid plan required [CONFLICT: third parties say Free has it at 120/min].
- **Rate limits [CONFLICT]**: per plan/min Pro 120 / Business 300 / Enterprise 600; older doc per-sec by profile count 2/5/10; Sep 2026 note raised tiers.
- **Synchronizer**: SunBrowser Win/Mac only; mirrors clicks/typing/scroll/tabs; tile/custom layouts, multi-screen, designated per-window text; hotkeys Ctrl+Alt+S / Alt+S; English-only text sync (use "Type as human" otherwise).
- **RPA / RPA Plus**: up to 100 concurrent tasks; common + scheduled tasks, logs, shareable templates; RPA cap 500 nodes, RPA Plus 3,000 with graphical editor, JS code, debug, variables, rerun, paid marketplace templates.
- **CLI** (`npm i -g adspower-browser`: `ads`/`adspower`): start/stop, profile/proxy/group/tag CRUD, new-fingerprint, cookies, cache, kernels; works in Docker.
- **MCP**: `local-api-mcp-typescript` (npx, Node 18+, port 50325, API_KEY), Python variant, agent skill `npx skills add AdsPower/adspower-browser`.
- **AI Agent** (client ≥8.4.3): natural-language tasks across profiles, parallel + scheduled runs, Skills (+Marketplace), generate RPA from a run, Feishu/Telegram control, mid-task instructions. Credits shared by team: 200 for $3 (up to 25% off bulk), valid 360 days; 100 trial credits.

### 1.8 Pricing
| Plan | Profiles | Price | Notes |
|---|---|---|---|
| Free | 2 | $0 | 1 admin, no Data Sync/batch ops/trash restore, 0 AI credits |
| Professional | 10/20/50/100 (+2 free) | $9/$12/$21/$36 monthly | members $5/mo; 120 req/min |
| Business | 200–5,000 | graduated per profile: $0.90 (1–10), $0.30 (11–100), $0.25 (–400), $0.15 (–800), $0.13 (–1,000), $0.10 (–10,000), $0.05, $0.03, $0.01 | 200 profiles = $61/mo; 300 req/min |
| Enterprise | 5,000+ | custom | 600 req/min, dedicated support |
Duration discounts (official labels): 90d −15%, 360d −50%, 540d −60% (+600 credits). Affninja Black-Friday figures: Pro 10 = $9 / $7.65 / $4.50 / $3.60 per month; Business 200 = $61 / $51.85 / $30.50 / $24.40. Lifetime profile add-ons exist (prices **[UNVERIFIED]**). Payments: Alipay, WeChat, Visa/MC/Amex, UnionPay, PayPal, Pix, VietQR, MoMo (no crypto found).
Referral: up to 30% commission [CONFLICT with older 10% for 24 months], paid within 24h, no cap, PayPal/WebMoney/Capitalist/Alipay; thresholds unknown.

### 1.9 Mobile/cloud, platforms
iOS app (iPhone only; WebGL/media noise, cookie sync) and Android app (create/edit profiles, proxies, connectivity test). Cloud phone = DuoPlus (separate product by same team; real ARM Android 10–15; pricing unverified). Platform/solution pages: Facebook, TikTok, Instagram, Amazon, YouTube, X, Google, Shopify; e-commerce, social, affiliate, airdrop, scraping.

### 1.10 Limitations / incidents
- **Jan 2025 supply-chain attack**: tampered MetaMask/OKX extensions in AdsPower's extension store ran ~3 days; $3–4.7M stolen (Risky Business, Halborn). Store overhauled. Don't keep wallets/seed phrases in it.
- Complaints: RAM use with many profiles, RPA learning curve, seat costs, proxies billed separately, refund/billing disputes (Trustpilot, Aug 2026). Trustpilot score suppressed for guideline breach; many 5-star reviews suspect. G2 ~4.6–4.7.
- Languages: site in many languages; support: live chat + help center; free tier gets live support only.

---

## 2. Dolphin{anty}

### 2.1 Versions
- **1-5-8 (25 Nov 2026)**: Chromium 158; image-block stops network loads but data-URI images render; WebRTC fixes; Windows OS login-prompt fix. 1-5-7 (9 Nov, Chromium 157): no about:blank flash, stable ZIP extension IDs, password-manager entries. 1-5-6 (26 Oct, Chromium 156): reworked AudioContext noise. Weekly fix notes (advanced search, API default UA, Apple M4 WebGL, cookie bulk export). Chromium bumps ~every 2 weeks (155 on 13 Oct, 7 days after Chrome). Only the latest core is downloadable; no rollback. Official changelog = Telegram channels (@dolphin_anty_en, @dolphin_anty_news); GitHub repos are stale. Core: own Chromium "Anty" (`browserType: "anty"`); custom ChromeDriver for Selenium; GOST TLS option.

### 2.2 OS
Windows 10+, macOS 13+ (Intel/Apple Silicon), Linux (Ubuntu 22.04+; AppImage/deb/rpm). 2 GB RAM, 10 GB disk. No headless-server OS support (headless is a launch flag; needs display). Spoofed profile OS: Win 10/11, macOS, Linux (Android/iOS "soon").

### 2.3 Fingerprint
OS (fixed at creation), UA (auto/manual), WebRTC (Off/Real/Without UDP/Altered/Manual), WebGL (Off/Noise/Real) + WebGL info vendor/renderer (GPU list by OS), Canvas (Real/Noise/Off), WebGPU (on/off), ClientRects (Real/Noise), AudioContext (Real/Noise), fonts (real/manual, Chromium-level unique sets), timezone, language, geolocation (auto/manual, accuracy 1–100%), CPU cores + RAM (linked), screen, media devices (0–3 each), speech synthesis voices, camera spoofing (video/GIF/image), port-scan protection (block list e.g. 3389, 5938), DNT, MAC/device name (disabled by default), Local Network Access blocking, command-line switches, hide profile name/icon swap. API rejects impossible hardware combos. Battery spoofing: none documented. Vendor claims pass Pixelscan; one October test showed Iphey 50.

### 2.4 Proxies
HTTP, SOCKS4, SOCKS5 (site also lists SSH); flexible input formats; bulk add (not on Free) and bulk assign (≤500 per operation; manual/random/every-N; Working-only option); Change-IP URL; in-app check (connection, geo, timezone); built-in provider integrations by API key: NodeMaven, ASocks, ResiProx, ThorData, NaProxy, FloppyData, 911Proxy, Socks Escort (free-traffic promos for new users, unverified now); proxy sharing/transfer; team-wide "disable image/video loading" to save traffic. Free: 50 proxies. No UDP proxies or per-profile VPN.

### 2.5 Profile management
Single/Quick Profile (Base+)/templates (Base 10, Team 50, Enterprise 1000)/mass import (.xlsx)/Smart Data Import (txt/csv/xlsx with macros `{{COUNT.ID}}` etc.)/copy. Types: FB, Google, TikTok, Crypto, OnlyFans. Folders (emoji, pin, shareable with 8 per-user permissions), colored statuses, tags, notes, start pages, bookmarks (incl. Arbitrage Perks folder), extensions (CWS link or ZIP; Free 10, Starter 25, unlimited above). Cookies JSON/Netscape + Local Storage import/export; Cookie Robot (≤100 links); Smart Paste (Ctrl/Cmd+Shift+B human typing). 12 bulk actions + refresh fingerprints + transfer to Dolphin{cloud}. Trash: 48 h, one restore each (Free: permanent delete; Starter: upgrade to restore). Per-profile history (before/after values). Cloud sync on by default for paid (can disable globally/per profile; can speed launch up to 20×; deleted immediately or after 45 days). Profile passwords, run-one-by-one queue, tabs restore, time-in-browser column.

### 2.6 Team
Roles Admin/Teamlead/User; per-user profile-creation caps; extra users on Base/Team/Enterprise only ($10/$20/$25 each); folder permissions; share vs transfer with Trusted/Blacklist auto-accept; transfer rules (Free↔paid restrictions); launch indication (who/device; Base limited, Team+ full); active sessions with remote logout; 2FA + backup codes + suspicious-login email; saved account switching (Base 3, Team 4, Enterprise 11). Scenario sharing by email (Starter 50/day).

### 2.7 Automation
- **Local API** `http://localhost:3001/v1.0`: `POST /auth/login-with-token`; `GET /browser_profiles/{id}/start?automation=1[&headless=1]` → `automation.port` + `wsEndpoint`; `/stop`; cookies import/export/robot; local-storage import/export. Puppeteer/Playwright via CDP (`ws://127.0.0.1:port/ws`); Selenium via Dolphin's modified ChromeDriver. 1500 req/min. Free plan blocked (error/402); Starter+ required.
- **Public API** `https://dolphin-anty-api.com` (v2: `apiv2.dolphin-anty-api.com/api/v2`), Bearer token (shown once, name + expiry), 500 req/min (possibly stale), list page max 50. Groups: profiles (CRUD, mass, transfer, access), statuses, homepages, proxies, cookies, fingerprints, bookmarks, team users, extensions (ZIP upload), folders. Disposable launch-without-create profiles (Q1 2026).
- **Scenario Builder** (no-code): navigation, mouse, keyboard, data, Dolphin, extensions, popups blocks; loops, conditions, JS eval, HTTP, spintax; file read/write (TXT/CSV/JSON/DOCX/XLSX); sms-activate and rucaptcha integrations; step-through playback; scheduling not documented.
- **Synchronizer** (Starter+, Win/Mac/Linux); redesign announced.
- **Dolphin MCP** (built-in, port 28771, Starter+): create ≤100 profiles, rename/tag/start/stop, proxies, folders, tags, statuses, cookies/local storage, team transfers; cannot edit existing fingerprint/proxy, run scenarios, or drive pages. Access levels Read-only/Read-write/Full control; tokens up to 90 days (default 60). Works with Claude Code, Cursor, Codex, Claude Desktop (not ChatGPT chat). chrome-devtools-mcp guide to drive pages (`--autoConnect` doesn't work). Tokens stored plaintext; prompt-injection warning in docs.
- Community SDKs only: pyanty, selenium-dolphin, dolphin-mcp. Dolphin Agent (local AI product) postponed, no release found.

### 2.8 Ecosystem
Dolphin{cloud}: cloud FB-ads autoloader/manager (Keitaro/Binom per third parties; no pricing found); FB token goes into Anty settings. Dolphin{parser}: converts purchased account data to Anty/cloud formats. No mobile app. DolphinCRM, wallet/Dolphin Cash, standalone FB account checker: not found.

### 2.9 Security
2FA + backup codes, strict password policy, password change logs out all devices; cloud data "encrypted" (no details); bug bounty on Standoff365; antivirus false positives documented; one free account per device (VMs count). July 2022 breach claim comes only from competitor Octo (unverified; Oct 2022 AWS migration + mass logout confirmed in Telegram).

### 2.10 Pricing
| Plan | Price/mo | Profiles | Users |
|---|---|---|---|
| Free | $0 | 3 (20 creations/mo, 3 concurrent) | 1 |
| Starter | $10 (20) … 60 profiles in steps of 10 | 20–60 (creation caps 1,500–5,000/mo) | 1 |
| Base | $89 | 100 | +$10/user |
| Team | $159 | 300 | +$20/user |
| Enterprise | $299 | 1,000+ (steps of 100; up to 50,000) | +$25/user |
| Custom | quote (@dolphin_sales) | | |
Prepay: −20% 6 months, −40% 12 months; promo `Dolphin` −20% first payment; BF/Cyber Monday lifetime deals in 2025 (2026 unconfirmed). Payments: Stripe cards, Freekassa (Russian cards), crypto (GateWayCrypto/stablecoins; HTX/MEXC unsupported), Capitalist, Alipay, PicPay, PIX; unavailable in Russia, Belarus, Afghanistan, Iran, North Korea; EU VAT added. No refund policy stated. Referral 15% of referee spend (duration "one week" vs "for life" unclear); withdrawal via support after ≥1 week.
Languages: EN, RU, UK, ES, PT, VI, ZH. Support: in-app chat, Telegram bot, communities, docs; built-in migration tool from competitors.

### 2.11 Limitations
Free cut 10→5→3 profiles ("bait-and-switch" complaints); refunds rejected; forced updates/crashes; no rollback; ban reports blamed on updates; resource heavy; G2 4.4 (8 reviews); Trustpilot 2.2 (65% 1-star).

---

## 3. Multilogin

### 3.1 Versions / timeline
12.17 (5 Nov 2026: Facebook sign-up, cloud-phone billing fixes) • 12.16 (21 Oct: "Hide profile name", proxy IP refresh on launch error) • 12.15 (8 Oct: Google/Apple sign-in, backup codes removed, billing moves) • 12.14 (23 Sep: rewritten errors) • 12.13 (8 Sep: ADB endpoints in Postman, mobile proxy "Random" skips China) • 12.11 (26 Aug: Pro 20 added, "Business 100" unlimited seats) • 12.10 (11 Aug: cloud-phone AI-agent example, ClawHub skill) • 12.8 (15 Jul: Free plan) • 12.6 (23 Jun: ISP proxies in Billing, filters, cookie JSON paste to 100k chars) • 12.5 (4 Jun: referral 15%, Docker, cloud-phone CLI) • 12.4.1 (21 May: USD billing, favorites, notes 1,500 chars, bulk mobile ≤100) • 12.3 (6 May: Android 16 phones, profile transfer, ADB for phones, auto-stop). Mimic: 147 (21 Apr) … 150 (14 Jul: canvas/font masking), 152 (1 Sep: stable graphics, new profiles only), 157 (17 Nov: screen-resolution consistency); ~every 2–3 weeks, 1–2 weeks after Chrome; cannot pin cores. Stealthfox frozen at 146 (Playwright unsupported). Multilogin 6 discontinued for new users Mar 2025, free one-way migration, no EOL date.

### 3.2 System requirements
Win 10+ x64 only (no ARM, no Win 7/8), macOS 14+ (Apple Silicon M1–M4), Ubuntu 22+ (GUI needed; headless agent/Docker avoids). 4 GB RAM, 1 GB disk. Profile OS options: Windows, macOS, Linux, Android; browser type can't change after creation. Android *browser* profiles are legacy (replaced by cloud phones); no iOS.

### 3.3 Fingerprint (defaults *)
WebRTC Masked*/Custom/Real/Disabled • Timezone Masked*/Custom/Real • Geolocation access Prompt*/Allow/Block; data Masked*/Custom • Languages Masked*/Custom/Real • Screen Masked*/Custom/Real • Fonts Masked*/Real • Media devices Real*/Masked/Custom • Navigator (UA, platform, hardwareConcurrency, OSCPU) Masked*/Custom/Real • WebGL & WebGPU metadata Masked*/Custom/Real • WebGL graphics Noise*/Real [default noise conflict between pages] • Canvas Real*/Noise/Disabled • AudioContext Real*/Noise • Port-scan protection Masked*/Custom whitelist/Real. Philosophy: prefer Real/Noise over aggressive spoofing. ClientRects, battery, DNT, speech voices, CPU/RAM (beyond concurrency): not documented. Human typing emulation exists. Fingerprint-builder data updated Jun 2026.

### 3.4 Proxies
Built-in residential (30M+ IPs), mobile 4G/5G (295K+), ISP; HTTP/HTTPS/SOCKS5; 150+ countries/1,400+ cities; residential **$3.50/GB** top-up (bulk from $2.275/GB); plan allowances 1–10 GB/mo (rollover while subscribed; Free 200 MB once); rotation: keep ~24 h, custom 60–86,400 s, or manual; ISP proxies (Pro 50+, 30 days, unlimited traffic, country-level; price unknown); proxy check on launch with one auto-refresh retry; custom third-party proxies allowed. Restricted: banking/payments, education, government, news sites. Mobile minutes $0.011/min vs $0.0067–0.0073 in pricing text [CONFLICT]. Proxy CLI: countries/regions/cities.

### 3.5 Profile management
Cloud (all plans) or Local (paid) storage with convert option (size limits unverified); quick (disposable) profiles, "Save as regular"; folders (separate for browser/phones), tags, favorites, notes, filters (name/ID/notes/tags/browser/storage/OS), bulk ≤100, profile and proxy templates, column manager; extension manager; cookies JSON import/export, pre-made cookies, **CookieRobot** (Pro 10+, ≤10 profiles at once per CN help); Trash (retention unverified; phones deleted permanently); lock icon + unlock for profiles open elsewhere; import/export incl. Multilogin 6 migration; cloud-profile transfer (48 h approval, owner-only, not while running); auto-stop timer.

### 3.6 Team & security
Roles Owner / Manager / Operator (assigned folders) / Starter (start-stop only, can use CookieRobot/API/CLI); seats Pro 10 = 1, Pro 20/50 = 2, Business unlimited; workspaces; 2FA via authenticator (backup codes removed; workspace enforcement only if no social-login users); Google/Apple sign-in (accounts not mergeable with email accounts). Team activity/audit log: none documented. Encryption/"zero-knowledge" claims unverified; lost master password = lost data (ToS). ToS under UAE law; GDPR badge; logs kept 7 days; manual order review; refund policy: pro-rata on request (≤14 days), outage refunds only for >24 h, crypto refunded in USDT only.

### 3.7 Cloud phones
Real ARM Android devices (~30 models: Pixel, Galaxy, OnePlus, ROG), Android 10–16 (14/16 recommended for Play Integrity). IMEI/Android ID/GAID/serial auto-generated, persistent. Matches proxy IP/carrier/GPS. No SMS/calls/eSIM; root off; WebRTC off; camera webcam or .mp4. Per-minute billing, 180-min cap per >3 h session; packs 2,000 min = $16.80 … 1M min = $8,400. ADB (Android 11+, up to 50 running phones), Appium, CLI launch, AI-agent samples (GitHub multilogin-labs [unverified as official], ClawHub skill).

### 3.8 Automation
- Cloud API `https://api.multilogin.com`; Launcher `https://launcher.mlx.yt:45001` (CLI uses 45000 [unverified]).
- Tokens: regular (30 min), refresh (renews regular only), **workspace automation token** (1 h–1 month or none; password change invalidates). CLI token ~24 h.
- Flow: `GET /api/v2/profile/f/{folder}/p/{profile}/start?automation_type=selenium|puppeteer|playwright[&headless_mode=true]` → `data.port`; connect Playwright `connectOverCDP`, Selenium `webdriver.Remote`, Puppeteer via browserURL; stop via `/api/v1/profile/stop/p/{id}`. Playwright version must match Mimic core. Stealthfox: Selenium only.
- Rate limits (shared per workspace, 429 on excess): Pro 10 = 50, Pro 20 = 75, Pro 50 = 100, Business 100 (custom above). Automation requires Pro 10+.
- **CLI** `xcli` + `mlx-launcher` (Win/Mac/Linux): profiles (start/stop/create/update/clone/move/export/import/quick/cookies), folders, workspaces, proxies, tags, script-start/stop, cookie-robot, objects/extensions, 2FA, referral, cloud-phone commands. Script runner (Postman-based). Docker/headless (ports 45001+45003, automation token). No built-in scheduler found. Postman collection categories: Launcher, Profile Mgmt, Access Mgmt, Profile Data, Global IP, Pre-made Cookies, Script Runner, Import/Export, Object Storage, Bookmarks, 2FA.
- **MCP**: no official server found (community: Glama wrapper, viaSocket). Beware promotional `multilogin-x-sdk` on PyPI (affiliate/paid-bot content).

### 3.9 Pricing (USD, billed monthly / annual total)
| Plan | Profiles | Monthly | Annual | Seats | Proxy GB / phone min per mo | API RPM |
|---|---|---|---|---|---|---|
| Free | 5 (+1 phone) | $0 | – | – | 200 MB + 30 min one-time | none |
| Pro 10 | 10 | $11 | $92 | 1 | 1 GB / 60 | 50 |
| Pro 20 | 20 | $19 | $159 | 2 | 2 GB / 75 | 75 |
| Pro 50 | 50 | $29 | $243 | 2 | 3 GB / 85 | 100 |
| Business 100 | 100 | $40 | $336 | unlimited | 5 GB / 150 | 100 |
| Business 300 | 300 | $89 | $747 | unlimited | 10 GB / 450 | 100 |
| Business 500 | 500 | $115 | $966 | unlimited | 10 GB / 750 | 100 |
| Business 1,000 | 1,000 | $185 | $1,554 | unlimited | 10 GB / 1,500 | 100 |
| Business 2,000 / 5,000 / 10,000 | | $280 / $550 / $900 | $2,352 / $4,620 / $7,560 | | | |
Black Friday (ends 3 Dec 2026 08:00 UTC): 80% off first month (monthly plans, new users); code BLACKFRIDAY10 −10% on minutes/proxy traffic. Free plan profiles reportedly deleted after 7 days inactivity (third-party). No classic paid trial now. Payments: cards, SberPay, YooMoney, VietQR, USDT (ERC20/TRC20) + 10+ cryptos. Referral 15% (frozen 45 days, non-withdrawable balance for plan/minutes/proxy); affiliate up to 15% rev-share or 50% CPS (terms unconfirmed).
Languages: EN, PT, RU, VI, ZH. Support: 24/7 in 5 languages, chat/email/Telegram.

### 3.10 Limitations
Expensive for beginners; slowest launch in one vendor test; high RAM with many profiles; cloud sync delays; billing/refund complaints and auto-renewal after cancellation; Multilogin 6→X migration data-loss complaints; new-profiles-only fingerprint updates; Stealthfox retired; no team audit log documented. G2 ~4.8 (~95 reviews), Capterra ~5.0 (75); Trustpilot 156 reviews, 61% 5-star, 29% 1-star, score suppressed. Company: Dubai, UAE (Eyes of Wonder Software LLC per Trustpilot); founded 2015 (CB Insights); older sources say Estonia/Cyprus (unverified).

---

## 4. Automation comparison

| | AdsPower | Dolphin{anty} | Multilogin |
|---|---|---|---|
| Local API | 50325, Bearer key | 3001, token login | 45001 launcher, Bearer |
| Remote API | via Local only | Public API (dolphin-anty-api.com) | api.multilogin.com |
| Selenium/Puppeteer/Playwright | Yes | Yes (CDP + custom ChromeDriver) | Yes (Playwright Mimic only) |
| Headless | Yes (flag) | Flag, needs display | Yes + Docker + Linux agent |
| No-code | RPA/RPA Plus (500/3,000) | Scenario Builder | none |
| Synchronizer | Yes | Yes | No |
| CLI | Yes | No | Yes (`xcli`) |
| MCP | Yes (+AI Agent) | Yes (built-in) | Not official |
| Min plan for API | paid | Starter | Pro 10 |

---

## 5. Incidents & trust
- AdsPower: Jan 2025 extension-store supply-chain theft ($3–4.7M). Fake/suppressed Trustpilot reviews.
- Dolphin: 2.2 Trustpilot, refund and free-tier-cut complaints; unconfirmed 2022 breach claim.
- Multilogin: no breach found; migration data-loss and refund complaints; Trustpilot suppressed.
- No sanctions links found for any of the three (Dolphin payments blocked for RU/BY/AF/IR/KP).
- Independent test evidence is thin: GoLogin's Oct 2026 test (competitor, biased, single run): Pixelscan AdsPower fail / Dolphin pass / Multilogin pass; Iphey 70 / 50 / 90; median launch 3.4 s / 5.6 s / 7.4 s. Forum consensus: proxy quality, account age and behavior matter more than the browser.

## 6. Suggested fit
- **AdsPower**: lowest per-profile cost at scale, deepest built-in automation (RPA, API, MCP, AI Agent, mobile apps). Mind billing care and the extension-security history.
- **Dolphin{anty}**: cheap, FB/affiliate-oriented (Dolphin{cloud}, parser), strong API limits and MCP; weakest trust signals and no mobile.
- **Multilogin**: best fingerprint consistency reputation, crypto payments, real-device cloud phones, mature team roles; priciest, slower, tightest API limits.

## 7. Main unverified items
Android app version (AdsPower); AdsPower lifetime prices and exact discounted tiers; AdsPower port-scan/HW-accel options; Dolphin free profile count (3 vs 5) and 2026 lifetime deals; Dolphin scheduler/battery/Cloud pricing; Multilogin Stealthfox base version, WebGL default noise, trash retention, local↔cloud size limits, official MCP, Puppeteer sample, CLI port; all rate-limit schemes should be re-checked in docs.
