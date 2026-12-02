# Import / export formats of competitor products

Research date: 2026-12-02. Method: public help centers, API docs and READMEs only (read-only; no
logins, no downloads, no sample files opened). Every item is tagged:

- **VERIFIED** - read in a public document (URL given, see Sources `[S#]`).
- **ASSUMED** - not confirmed in a public doc; reason given.

Our importer today (`packages/core/src/data/bulkImport.ts`) understands these fields (header aliases, normalised
lower-case/alnum): `name`, `group` (folder), `tags` (split on `; , |`), `notes`, `proxy`, `startUrls`
(max 10, split on whitespace or `|`), `login`, `email`, `os`, `preset`, `status`, `color`. Proxy strings:
`scheme://user:pass@host:port`, `user:pass@host:port`, `host:port`, `host:port:user:pass`; schemes
http/https/socks4/socks5; default http. Cookies (`cookies.ts`): JSON array or `{cookies:[...]}`
(EditThisCookie/Chrome style incl. `expirationDate`, `no_restriction`, `hostOnly`, `session`), Netscape
(incl. `#HttpOnly_`), and `Name=Value; ...` header strings (need a default domain), plus CDP shapes.

Mapping-target legend: name / group(folder) / tags / notes / proxy / startUrls / cookies / login /
fingerprint hint (os, preset, UA, timezone, ...) / ignored.

## 0. Verification status of the sources

Sources read only as search-result snippets or whose fetch failed are [S3] [S5] [S16] [S18] [S20] [S21] [S27]: nothing in this file is marked VERIFIED on the strength of those alone (the Multilogin export-zip rows were downgraded to ASSUMED). The importers () label every column name VERIFIED ("documented") or ASSUMED in  and in the wizard, and the test fixtures () are synthetic per these docs, not real exports.

## 1. Important caveat: template column names

Neither AdsPower's Excel template header row nor Dolphin{anty}'s Excel template is published as a column list
in any public doc I could reach. AdsPower's *Bulk Create* help page documents the **field keys** (they are
the same keys used as column titles in the template and as `key=value` keys in the TXT template) but not
their left-to-right order. Dolphin{anty} documents the import UI only; no column list. Do not hard-code
column positions: map by header name with aliases, and fall back to a column-mapping UI.

## 2. AdsPower

### 2.1 Bulk Create (Excel / TXT template) - [S1][S2]

Limits: 1,000 profiles per import; export up to 2,000 profiles per run [S2]. The Excel template is described
as 19 columns with an explanatory 2nd row and an example row to delete; columns must not be removed, renamed
or merged [S2][S1]. The help page lists 18 field keys (below), so one column is undocumented (ASSUMED
a column such as group/category selected in the UI; unconfirmed). The page states there is **no** tags and
**no** group field in the template [S1] (group/platform are chosen in the import dialog; ASSUMED from the
older help page [S3] which says the platform can be chosen for all profiles in the dialog).

| Field key | Meaning | Our mapping | Status |
|---|---|---|---|
| name | Profile name, max 100 chars | name | VERIFIED [S1] |
| remark | Free-text note | notes | VERIFIED [S1] |
| tab | Start URLs, max 10 (extras dropped); separator is punctuation, commas in the example; blank = platform domain opens | startUrls | VERIFIED [S1] (exact separator set ASSUMED: comma only seen) |
| platform | Account platform domain, e.g. facebook.com | startUrls (https://platform) / ignored | VERIFIED [S1] |
| username | Account login; required if platform given or dup-check on username+password | login | VERIFIED [S1] |
| password | Account password | ignored (never stored in our profile data) | VERIFIED [S1] |
| fakey | 2FA secret | ignored | VERIFIED [S1] |
| cookie | Cookies; JSON, Netscape, or Name=Value | cookies (cookies.ts parsers) | VERIFIED [S1] |
| proxytype | `noproxy`, `http`, `https`, `socks5`, `ssh`, or a brand name; required column | proxy.type (ssh/brand: unsupported -> row error) | VERIFIED [S1] |
| ipchecker | IP2Location or ip-api | ignored | VERIFIED [S1] |
| proxy | IPv4 `Host:Port:Username:Password`; IPv6 `[Host]:Port:Username:Password` | proxy (parseProxy handles `host:port:user:pass`; the bracketed IPv6 + `:user:pass` variant is NOT handled today: parseProxy only accepts `[v6]:port` or 4-part split) | VERIFIED [S1] |
| proxyurl | IP refresh URL, mobile proxies only | ignored | VERIFIED [S1] |
| ip | IP of rotating-proxy region | ignored | VERIFIED [S1] |
| countrycode | Country of rotating proxy | ignored | VERIFIED [S1] |
| regioncode | State/province (e.g. newyork) | ignored | VERIFIED [S1] |
| citycode | City (e.g. woodside) | ignored | VERIFIED [S1] |
| proxyid | Saved proxy ID or `random` | ignored (refers to AdsPower's proxy library) | VERIFIED [S1] |
| ua | Full user-agent string | fingerprint hint (UA) | VERIFIED [S1] |
| resolution | `WIDTHxHEIGHT` (example 1080x1920) or `default` | fingerprint hint (screen) | VERIFIED [S1] |
| (tags / group / folder) | not in the documented template | tags/group | ASSUMED absent (docs say so [S1]); only present in Export/"Update profile info" files, whose columns are undocumented |

Template rules [S1]: Excel - delete example row, keep all column titles. TXT - one `key=value` per line using the
same keys; profiles are separated by a line of asterisks (the help page and the blog describe 6+ / 12
asterisks; our parser should accept any line of 3+ `*`); delete the instructions paragraph. Excel vs TXT
differences: none documented [S1]. Blog [S4] confirms key=value and notes TXT is preferred for long cookie
values (Excel cell length limit).

Proxy `proxytype` special values in an old template (911s5, luminati, lumauto, http, https, socks5, noproxy)
come from a ~5-year-old page [S5] that could not be re-fetched: ASSUMED outdated.

### 2.2 Profile export / "Update profile info" file

How to export: in the profile list select profiles (up to 2,000), choose Export, receive an Excel file, edit it
and re-upload via "Update profile info" [S2][S6]. The exact export columns are **not publicly documented**
(ASSUMED to be a superset of the template fields plus profile ID / profile no.; unverified). The Proxies page
exports `.xlsx` (<=1,000 proxies) and requires the Proxy ID column to be kept [S7] (column titles not given).
Whether export includes cookies: not documented (ASSUMED no).

### 2.3 Local API profile JSON

Base `http://local.adspower.net:50325` or `http://localhost:50325`; optional `Authorization: Bearer <key>`;
JSON POST; strings for all scalar values [S8].

**Create** `POST /api/v2/browser-profile/create` [S9] (V1 `POST /api/v1/user/create` [S10] differs only where noted).

| Field | Meaning | Our mapping | Status |
|---|---|---|---|
| name | <=100 chars | name | VERIFIED [S9] |
| group_id | required; `0` = ungrouped | group (id only; need list-groups call to get a name) | VERIFIED [S9] |
| remark | notes | notes | VERIFIED [S9] |
| platform (V2) / domain_name (V1) | platform domain | startUrls / ignored | VERIFIED [S9][S10] |
| open_urls (V1) / tabs (V2) | start URLs list | startUrls | VERIFIED [S10][S9] |
| username, password, fakey | account credentials / 2FA | login / ignored / ignored | VERIFIED [S9] |
| cookie | text, JSON or Netscape (V1 page says JSON array) | cookies | VERIFIED [S9][S10] |
| repeat_config | dedupe rule 0/2/3/4 | ignored | VERIFIED [S9] |
| ignore_cookie_error | `0` error / `1` drop bad entries (Netscape) | ignored | VERIFIED [S9] |
| proxyid | saved proxy id or `random`; one of this / user_proxy_config required | ignored | VERIFIED [S9] |
| user_proxy_config | object, see below | proxy | VERIFIED [S9][S11] |
| ip, country, region, city, ipchecker | rotating-proxy geo / IP checker | ignored | VERIFIED [S9] |
| sys_app_cate_id | app category | ignored | VERIFIED [S9] |
| fingerprint_config | required, non-empty object | fingerprint hint | VERIFIED [S9][S12] |
| tags | tag list on create | tags | ASSUMED: NOT documented on create page [S9]; a CLI mirror lists `tag_ids`/`tags_filter` only as list filters |

`user_proxy_config` (all text) [S11]: `proxy_soft` (required; one of brightdata, brightauto, oxylabsauto,
ipfoxyauto, kookauto, lumiproxyauto, other, no_proxy), `proxy_type` (http, https, socks5), `proxy_host`,
`proxy_port` (string, e.g. "123"), `proxy_user`, `proxy_password`, `proxy_url` (mobile IP-change link),
`global_config` (0/1). Mapping: `no_proxy` -> no proxy; `other` + proxy_type/host/port/user/password -> our
proxy {type, host, port:Number, username, password}; other soft values -> unsupported (warn). All VERIFIED [S11].

`fingerprint_config` [S12] (all VERIFIED there): automatic_timezone (1 = from IP, 0 = custom), timezone
(e.g. `America/Yellowknife`), webrtc (forward/proxy/local/disabled), location (ask/allow/block),
location_switch, longitude, latitude, accuracy, language_switch, language (array, e.g. ["en-US","en"]),
page_language_switch, page_language, ua, screen_resolution (`none` | `random` | `W_H`, note underscore),
fonts (array or ["all"]), canvas, webgl_image, webgl, webgl_config {unmasked_vendor, unmasked_renderer},
audio, do_not_track, hardware_concurrency, device_memory, flash, scan_port_type, allow_scan_ports,
media_devices, media_devices_num, client_rects, device_name_switch, device_name, random_ua, speech_switch,
mac_address_config, browser_kernel_config {type chrome|firefox, version}, gpu, tls_switch, tls.
Mapping: ua, timezone, language, screen_resolution -> fingerprint hint; everything else ignored. Note the
OS for our `os` field must be derived from `ua` (ASSUMED; no explicit OS field on create).

**List/query** `POST /api/v2/browser-profile/list` (V1: `GET /api/v1/user/list`) [S13]. Request: group_id,
profile_id, profile_no, sort_type, sort_order, page, limit. Response list at `data.list`; item fields
VERIFIED [S13]: name, created_time, ip, ip_country, password, fbcc_proxy_acc_id, user_proxy_config, ipchecker,
fakey, group_id, group_name, remark, last_open_time, username, platform, category_id, profile_no,
profile_id. Mapping: name, group_name -> group, remark -> notes, user_proxy_config -> proxy, platform ->
startUrls, username -> login. The V1 field names `user_id` and `domain_name` appear in V1 create/start
docs [S10]; V1 list response fields not confirmed (ASSUMED `user_id`, `domain_name` present). `tags` in list
response: not documented [S13] -> ASSUMED unavailable.

**Cookies** `GET /api/v2/browser-profile/cookies?profile_id=` (1 req/s, one profile per call) [S14]:
`data.cookies` is a JSON-encoded **string**; each cookie has name, value, domain, path, httpOnly, secure,
session, expires, sameSite (seen: "unspecified", "no_restriction"). VERIFIED [S14]. (Parse with JSON.parse
twice; `expires` unit "appears" Unix seconds - ASSUMED.) The cookie object accepted on create uses
domain, expirationDate, name, path, sameSite, secure, value, id (VERIFIED example [S9]) - i.e. EditThisCookie
style.

How to export from AdsPower: Profiles -> select -> Export (Excel) [S2]; per-profile cookies only via the
Local API call above or the browser's own cookie-export extension (no in-app cookie export documented).

## 3. Dolphin{anty}

### 3.1 Mass import (UI)

Public docs [S15]: "Mass import" uses an Excel template (.xlsx) downloadable from the import window
("Import-template-dolphin{anty}.xlsx", per the Intercom help article [S16]); fill rows per the example
without changing fields. **The column names/order are not published** - I only found that the template
covers name, cookies, proxy, user-agent and other unnamed fields [S15] (VERIFIED as "mentioned", columns
otherwise ASSUMED). A second path, **Smart Data Import**, accepts .txt, .csv, .xlsx; it auto-detects columns
for auth login, password, email login, email password, user-agent, cookies, proxy type, proxy, auth token,
lets the user remap columns and set starting row and delimiter (`;`, `:`, `|`, TAB, SPACE) [S15] (VERIFIED).

| Field / option | Meaning | Our mapping | Status |
|---|---|---|---|
| Profile name template | default `{{EMAIL.LOGIN}}`; macros `{{COUNT.ID}}`, `{{AUTH.LOGIN}}`, `{{DATE}}` (YYYY-MM-DD) | name (macros.ts already has COUNT.ID/DATE/AUTH.LOGIN style) | VERIFIED [S15] |
| auth login / password | account credentials | login / ignored | VERIFIED [S15] |
| email login / email password | mailbox | email / ignored | VERIFIED [S15] |
| user-agent | UA; outdated ones replaced by current engine version | fingerprint hint | VERIFIED [S15] |
| cookies | JSON or Netscape | cookies | VERIFIED [S15] (stated for single-profile creation) |
| proxy type + proxy | per-row or "From file" | proxy | VERIFIED [S15] |
| auth token | account token | ignored | VERIFIED [S15] |
| tags, status, folder, start pages | applied to ALL imported profiles in the dialog, not per-row columns | tags / status / group / startUrls (import-wide defaults) | VERIFIED [S15] |
| OS, profile type | same for all profiles in the file | fingerprint hint (os) | VERIFIED [S15] |
| per-profile modes (off/manual/real/noise/random/altered) for proxy, UA, WebRTC, WebGL info, CPU, memory, MAC, device name, screen, media | | ignored | VERIFIED [S15] |
| xlsx per-row columns for notes/folder/tags | | notes/group/tags | ASSUMED (undocumented) |

Proxy string formats [S17] (VERIFIED): `host:port`, `host:port:login:password`, `login:password@host:port`,
optionally prefixed `http://`, `socks5://`, `socks4://` (examples include `socks4://host:port:login:password`).
Third-party guides additionally show `host:port@login:password` [S18] - ASSUMED, not in official doc
(not parseable by our parseProxy; `@` split would treat it as auth=`host:port`). All official forms are
already handled by parseProxy.

### 3.2 Remote API profile JSON

Endpoint `POST https://dolphin-anty-api.com/browser_profiles`, `Authorization: Bearer <token>` [S19]. Official
creation template body (VERIFIED [S19]): `name`, `platform` (windows/macos/linux; hardware lookups require
same platform), `browserType` ("anty"), `mainWebsite` (""; Postman docs list google/facebook/vk/tiktok
[S20]), `useragent {mode:"manual", value}`, `webrtc {mode:"altered", ipAddress:null}`, `canvas {mode}`,
`webgl {mode}`, `webglInfo {mode, vendor, renderer, webgl2Maximum (JSON string)}`, `timezone {mode:"auto",
value:null}`, `locale {mode:"auto", value:null}`, `cpu {mode:"manual", value:4}`, `memory {mode, value:8}`,
`screen {mode:null, resolution:null}`, `doNotTrack` (bool), `osVersion` ("10"). Fingerprint lookup helpers:
`GET /fingerprints/useragent` (browser_type, browser_version, platform) and `GET /fingerprints/webgl`
(browser_type, platform), both authed [S19].

| Field | Our mapping | Status |
|---|---|---|
| name | name | VERIFIED [S19] |
| platform | fingerprint hint (os) | VERIFIED [S19] |
| useragent.value, timezone.value, locale.value, cpu.value, memory.value, screen.resolution | fingerprint hints | VERIFIED [S19] |
| webrtc / canvas / webgl / webglInfo / doNotTrack / osVersion | ignored | VERIFIED [S19] |
| mainWebsite | startUrls (hint) | VERIFIED [S19] |
| tags (array of strings) | tags | ASSUMED: seen as `"tags": []` only in a community script found by search; not in the official template [S19] |
| notes / folder | notes / group | ASSUMED: names not confirmed in any public doc I could read |
| proxy object (name, host, port, login, password, type) | proxy | ASSUMED: not in the official creation template page; Postman docs [S20] could not be read |
| cookies in the create body | cookies | ASSUMED (separate cookie import endpoint exists per research notes; shape not confirmed) |

### 3.3 Cookie / local storage import-export

UI: JSON and Netscape for cookies [S15]; Local API `http://localhost:3001/v1.0` exposes cookies and
local-storage import/export (endpoint names not confirmed here; only the project's own research file
mentions them: ASSUMED). Cookie file shape itself is not documented by Dolphin -> ASSUMED EditThisCookie
JSON (section 5).

How to export from Dolphin: no public doc for exporting profiles to a file. Profile export is not covered
in the docs I could read (UNKNOWN). Cookies/localStorage per profile via UI export or the local API.

## 4. Multilogin X (and Multilogin 6)

### 4.1 Profile export / import files

Multilogin X exports profiles as **encrypted .zip** files (up to 10 at once; owner only) saved in
`%USERPROFILE%\mlx\exports` (macOS `/Users/<u>/mlx/exports`, Linux `/home/<u>/mlx/exports`), named by
export id; the file must not be renamed or extracted; import accepts only these zips (<=10 at once; cloud
profiles <=100 MB, local <=2 GB) [S21]. **ASSUMED** (downgraded: S21 was read only as a search-result summary, the pages were not fetched). Consequence: **no third-party import** of this archive is
possible (encrypted) - treat as "not importable". Whether cookies are inside: not confirmed (ASSUMED yes,
since it carries storage; unverified). There is no documented spreadsheet bulk import; `times` (<=10) bulk
create via API only [S22]. Multilogin 6 (classic): NOT researched; no public format claims made
(ASSUMED unknown).

### 4.2 Launcher / API profile JSON (create)

Body from the official Postman guide [S22] (VERIFIED):

| Field | Meaning | Our mapping | Status |
|---|---|---|---|
| name | profile name | name | VERIFIED [S22] |
| folder_id | target folder UUID (top-level) | group (id only; need folder list for names) | VERIFIED [S22] |
| browser_type | "mimic" (Chromium) / Stealthfox (Firefox) | ignored (engine) | VERIFIED [S22][S23] |
| core_version | e.g. 157 | ignored | VERIFIED [S22] |
| os_type | windows / macos / linux (ASSUMED full enum; only windows, macos seen) | fingerprint hint (os) | VERIFIED value seen [S22][S23] |
| parameters.storage {is_local, save_service_worker} | | ignored | VERIFIED [S22] |
| parameters.flags.* | per-category mode: `mask`, `natural`, `custom` (and `prompt` for geolocation_popup); keys audio_masking, fonts_masking, geolocation_masking, geolocation_popup, graphics_masking, graphics_noise, localization_masking, media_devices_masking, navigator_masking, ports_masking, proxy_masking, screen_masking, timezone_masking, webrtc_masking (+ canvas_noise, startup_behavior in quick-profile) | ignored | VERIFIED [S22][S23] |
| parameters.fingerprint.navigator {user_agent, hardware_concurrency, os_cpu, platform} | | fingerprint hint | VERIFIED [S22] |
| parameters.fingerprint.localization {accept_languages, languages, locale} | | fingerprint hint | VERIFIED [S22] |
| parameters.fingerprint.timezone {zone} | | fingerprint hint | VERIFIED [S22] |
| parameters.fingerprint.graphic {vendor, renderer} | | fingerprint hint | VERIFIED [S22] |
| parameters.fingerprint.webrtc {public_ip}, fonts[], media_devices {video_inputs, audio_inputs, audio_outputs}, screen {width, height, pixel_ratio}, geolocation {latitude, longitude, altitude, accuracy}, ports[], cmd_params.params[{flag,value}] | | ignored / hints | VERIFIED [S22] |
| parameters.fingerprint values apply only when matching flag = `custom` | | | VERIFIED [S22] |
| parameters.proxy {host, type, port, username, password} | proxy (type http/socks5; `proxy_masking` must be `custom`) | proxy | VERIFIED in the Quick Profile body [S23]; whether the same object is accepted by the full Create call: ASSUMED |
| parameters.custom_start_urls[] | start URLs | startUrls | VERIFIED [S23] (quick profile) |
| notes, tags (arrays/strings on create) | | notes / tags | ASSUMED: not in the bodies I could read |
| times (<=10) | bulk create count | ignored | VERIFIED [S22] |

Endpoint paths/hosts: not captured from the docs I could read (Postman guides only name the request);
ASSUMED `https://api.multilogin.com` (create/search) and the local launcher; not relied on here.

### 4.3 Cookies

UI: right-click profile -> Cookies -> Import / Export. **JSON only**; file <100 MB; importing for a site
that already has cookies overwrites them; no required fields or schema documented [S24][S25]. Export writes
one JSON file per selected profile (profile must be stopped; roles owner/manager/operator) [S25]. Field
schema is **not documented** -> ASSUMED EditThisCookie/Chrome-extension style (Multilogin's own pages point
to Cookiebro and EditThisCookie as compatible exporters [S24]). Netscape: no official support found
(only third-party converters) -> ASSUMED unsupported: convert to JSON with cookies.ts `serializeCookies(...,'json')`.

How to export from Multilogin X: Profiles -> Browser -> select (<=10) -> Export -> encrypted zip (importable
only into Multilogin) [S21]; cookies separately via Cookies -> Export cookies (JSON) [S25].

## 5. Generic cookie formats

| Format | Shape | Our parser | Status |
|---|---|---|---|
| Chrome `chrome.cookies.Cookie` (basis of EditThisCookie/Cookie-Editor JSON) | name, value, domain, hostOnly, path, secure, httpOnly, sameSite (`no_restriction`/`lax`/`strict`/`unspecified`), session, expirationDate (Unix seconds, absent for session), storeId, partitionKey | `parseJson` (reads name, value, domain, hostOnly, expirationDate\|expires\|expiry, session, sameSite, httpOnly, secure, path) | VERIFIED for the Chrome API fields [S26] |
| EditThisCookie JSON export | array of the above plus numeric `id` | same | ASSUMED: extension's own docs not readable; the `id` field and the array form are VERIFIED only through AdsPower's cookie example (domain, expirationDate, name, path, sameSite, secure, value, id) [S9] and a gist [S27] reading domain/httpOnly/hostOnly |
| Cookie-Editor JSON export | similar array (name, value, domain, hostOnly, path, secure, httpOnly, sameSite, session, firstPartyDomain, partitionKey, expirationDate, storeId) | same | ASSUMED: formats (JSON / Netscape / Header String) NOT stated in its README or site [S28]; field list from memory of the extension, unverified |
| Netscape cookies.txt | 7 TAB-separated fields: domain, include-subdomains TRUE/FALSE, path, secure TRUE/FALSE, expiry (Unix seconds, `0` = session), name, value; `#` comments; `#HttpOnly_` prefix on the domain marks HttpOnly | `parseNetscape` (handles prefix, 7 fields, tab-joined value rest) | VERIFIED [S29] |
| Header string `a=1; b=2` | `name=value` pairs separated by `; `; no attributes/domain; values may contain `=` | `parseHeader` (needs defaultDomain; splits on first `=`) | VERIFIED [S30] |
| Playwright `storageState` | `{ cookies: [{name,value,domain,path,expires,httpOnly,secure,sameSite:"Strict"\|"Lax"\|"None"}], origins: [{origin, localStorage:[{name,value}]}] }`; `expires` Unix seconds (Playwright uses -1 for session; -1 ASSUMED, not on the page I read) | `parseJson` accepts `{cookies:[...]}`, and `expires`>0 only (-1 -> session, OK); **`sameSite` capitalised is handled (lower-cased); `origins[].localStorage` as `[{name,value}]` is NOT handled by `parseLocalStorage` (expects `{k:v}` map or `items`/`localStorage` object)** | VERIFIED [S31] |
| Puppeteer `Cookie` / `CookieData` | name, value, domain, path, expires (Unix seconds; `-1` = session), size, httpOnly, secure, session, sameSite, priority, sourceScheme, partitionKey | `fromCdpCookies`/`parseJson` | VERIFIED (expires -1, session, size, CookieData fields) [S32][S33] |
| CDP `Network.getCookies/getAllCookies` | same as Puppeteer (name, value, domain, path, expires, size, httpOnly, secure, session, sameSite `Strict|Lax|None`, priority, sameParty, sourceScheme, sourcePort, partitionKey) | `fromCdpCookies` | ASSUMED: protocol page was a redirect stub and the 1.4 MB JSON could not be read within limits; shape inferred from Puppeteer docs [S32] and existing `CdpCookie` type |
| AdsPower `/cookies` response | `data.cookies` string of JSON array: name, value, domain, path, httpOnly, secure, session, expires, sameSite | `parseJson` after `JSON.parse` of the string | VERIFIED [S14] |

Gaps in our `cookies.ts` against these formats (suggested, not implemented here):
1. `parseJson` ignores `-1` expiry correctly (not > 0) but does not map `sameSite: "None"` explicitly beyond
   lower-casing - fine; `unspecified` -> undefined - fine.
2. Playwright `origins[].localStorage` array-of-{name,value} is unsupported by `parseLocalStorage`.
3. `expirationDate` in milliseconds (some exporters) is not detected (ASSUMED rare).
4. Netscape: files beginning `# Netscape HTTP Cookie File` are fine; a `HttpOnly_` line WITHOUT `#` is
   not handled (ASSUMED rare variant, not verified).
5. Header string requires `defaultDomain` - AdsPower's cookie column may be Name=Value without a domain:
   take the domain from the row's `platform`/first start URL.

## 6. Mapping summary to our BulkField set

| Product source | name | group | tags | notes | proxy | startUrls | login | fingerprint |
|---|---|---|---|---|---|---|---|---|
| AdsPower Excel/TXT | name | (dialog) | none | remark | proxytype+proxy | tab, platform | username | ua, resolution |
| AdsPower API | name | group_id/group_name | ASSUMED | remark | user_proxy_config | tabs/open_urls, platform | username | fingerprint_config |
| Dolphin mass import | name template | (dialog) | (dialog) | ASSUMED | proxy type + proxy | (dialog) | auth login | user-agent |
| Dolphin API | name | ASSUMED | ASSUMED | ASSUMED | ASSUMED | mainWebsite | n/a | useragent, timezone, locale, cpu, memory, screen |
| Multilogin X API | name | folder_id | ASSUMED | ASSUMED | parameters.proxy | custom_start_urls | n/a | parameters.fingerprint |

## Sources

- [S1] https://help.adspower.com/docs/Bulk-Create (Bulk Create template fields, Excel/TXT rules)
- [S2] https://www.adspower.com/blog/how-to-bulk-create-profiles-in-adspower (19 columns, 1,000 import / 2,000 export, TXT asterisks)
- [S3] https://help.adspower.com/docs/zQuVBk (Creating Browser Profiles; seen only via search snippet)
- [S4] https://www.adspower.com/tc/blog/txt-formats-mass-import-profiles (TXT key=value, separator, cookies)
- [S5] https://help.adspower.io/?page_id=614&lang=en (old account import template; fetch failed, search snippet only)
- [S6] https://www.adspower.com/multi-profiles-management (export, edit, "Update profile info")
- [S7] https://www.adspower.com/blog/bulk-update-proxies (proxy xlsx, Proxy ID column)
- [S8] https://localapi-doc-en.adspower.com/docs/Rdw7Iu (API overview, base URL, auth, rate limits)
- [S9] https://localapi-doc-en.adspower.com/docs/New-Profile-V2
- [S10] https://localapi-doc-en.adspower.com/docs/XDhI2D (New Profile V1: domain_name, open_urls)
- [S11] https://localapi-doc-en.adspower.com/docs/Lb8pOg (user_proxy_config)
- [S12] https://localapi-doc-en.adspower.com/docs/Awy6Dg (fingerprint_config)
- [S13] https://localapi-doc-en.adspower.com/docs/Query-Profile-V2
- [S14] https://localapi-doc-en.adspower.com/docs/Query-profile-cookies
- [S15] https://docs.dolphin-anty.com/en/working-with-profiles/creating-and-editing-profiles-in-dolphin-anty.md
- [S16] https://intercom.help/dolphinteam/en/articles/8010975-creating-edit-profile-dolphin-anty (fetch failed; search snippet: Import-template xlsx)
- [S17] https://docs.dolphin-anty.com/en/working-with-proxies/how-to-add-a-proxy-in-dolphin-anty.md
- [S18] https://dataimpulse.com/tutorials/how-to-set-up-proxies-in-dolphin-anty/ (third party, `@` variant; snippet only)
- [S19] https://docs.dolphin-anty.com/en/api/api-profile-creation-template-dolphin-anty.md
- [S20] https://www.postman.com/red-comet-430924/asd/documentation/egutrtl/dolphin-anty-remote-api-docs (content not readable; search snippet only)
- [S21] https://multilogin.com/help/how-to-export-profiles and https://multilogin.com/help/how-to-import-profiles (search-result summaries; pages not fetched)
- [S22] https://multilogin.com/help/creating-a-profile-with-postman
- [S23] https://multilogin.com/help/creating-a-quick-profile-with-postman
- [S24] https://multilogin.com/help/cookie-import
- [S25] https://multilogin.com/help/cookie-export
- [S26] https://developer.chrome.com/docs/extensions/reference/api/cookies
- [S27] https://gist.github.com/lacek/00086bf570e2fcb4c65a662e4264bc21 (search snippet only)
- [S28] https://github.com/Moustachauve/cookie-editor and https://cookie-editor.com/ (no format spec)
- [S29] https://curl.se/docs/http-cookies.html
- [S30] https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cookie
- [S31] https://playwright.dev/docs/api/class-browsercontext
- [S32] https://pptr.dev/api/puppeteer.cookie
- [S33] https://pptr.dev/api/puppeteer.cookiedata
- Local: I:\AdsBrowser\antidetect-browsers-research.md, packages/core/src/data/bulkImport.ts, cookies.ts

Not researched / could not be read: Multilogin 6 classic file formats; Dolphin{anty} profile export file;
Dolphin Excel template header row; AdsPower Excel template header row and export columns; EditThisCookie and
Cookie-Editor own format docs; CDP protocol Network.Cookie page.

## Implementation notes (Batch 7)

- Accounts: AdsPower `username/password/fakey` (+ `platform`), Dolphin `auth login/auth password` and JSON `username/password/fakey` become one platform account per profile in the encrypted account store (Batch 4) when the wizard option "Platform accounts" is on (default). Dolphin mailbox passwords and auth tokens have no home there and are dropped and counted.
- A row whose proxy cannot be represented (AdsPower `ssh`/brand proxytype, `proxyid` library reference, unparsable string) is a row ERROR so that a profile never runs without the proxy it was meant to have. A Dolphin proxy-list reference (`proxyId`, ASSUMED key) is only a warning.
- AdsPower bracketed IPv6 `[host]:port:user:pass` and the unofficial Dolphin `host:port@login:password` are parsed by the importer (not by `parseProxy`).
- Playwright `origins[].localStorage` is reported as ignored; localStorage import is not done by the importer.
