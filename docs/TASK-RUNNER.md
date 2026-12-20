# Task Runner: "AI-free" task prompts with humanized, staggered runs

Type a plain-language instruction once, pick profiles, and every profile performs it **through its own proxy**, **staggered** (not in
sync) and with **human-looking input**. There is no LLM and no network call in the parser: the text is turned into steps by fixed rules,
and anything the rules do not understand is an error that names the phrase.

> **Honest summary.** This reduces *obvious* bot signals (instant clicks, zero-delay typing, identical timing across profiles,
> straight mouse lines, no scrolling). It **cannot guarantee** that a site will not detect automation. Search engines' terms of
> service restrict automated queries; you are responsible for how you use this. **CAPTCHAs are never solved**: the profile pauses and waits for you.

## Where

- UI: sidebar **Task Runner** (prompt, examples, *Preview plan*, profile picker with proxy / exit-IP column, options, live table).
- API: `POST /v1/tasks/plan`, `POST /v1/tasks/run`, `GET /v1/tasks/runs[/:id]`, `POST /v1/tasks/runs/:id/{pause,resume,abort}`,
  `POST /v1/tasks/runs/:id/profiles/:pid/{pause,resume,abort}`.
- CLI: `abx task plan|run|status|abort|pause|resume` (prompt as words or `--file F`).
- Code: `src/automation/taskprompt/{parse,detect,exec,runner}.ts`, `src/automation/humanize/*`, `src/api/ext-tasks.ts`.

## Grammar

Clauses are separated by `then`, `and then`, `after that`, `afterwards`, commas, semicolons, new lines, or `and` before a verb. Quoted
text (`"..."`, `'...'`, curly quotes) and URLs are never split. A leading `for all selected profiles:` is ignored. List markers
(`1.`, `-`) and a colon after the verb (`open: example.com`) are accepted, so a prompt can be written one clause per line (the
"structured" form). Programmatic callers can also send workflow-schema `steps` (validated, see below).

| You write | Steps produced |
|---|---|
| `search "q"` / `search for q on bing` / `google q` / `search "q" on duckduckgo` / `search "q" on https://engine.example/` | open the engine, type into the search box, press Enter, wait for load. Engines: google (default; `engine` option changes it), bing, duckduckgo. |
| `open example.com` / `visit https://x.org/a` / `go to ...` | navigate. A bare domain becomes `https://`. |
| `scroll` / `scroll down` / `scroll up a bit` / `scroll down 2 screens` / `scroll 600 px` | eased wheel scrolling (default 700 px). |
| `scroll to the bottom` / `scroll to the top` | stepwise scrolling with pauses. |
| `scroll and read` | skim the page: reading pause proportional to the visible text, then about one screen down, repeat. |
| `read` / `read for 20-40 seconds` | one reading pause / read (scrolling) for a random time in the range. |
| `wait 5 seconds` / `wait 5-12 seconds` / `wait 1 to 2 minutes` | exact wait / random wait. Max 120 s per wait. |
| `click a random internal link` / `click one internal link` | a same-site link (skips downloads, `target=_blank`, CAPTCHA widgets), chosen at random. |
| `click the 2nd result` / `open the third result` | the Nth search result link (Google, Bing, DuckDuckGo layouts). |
| `click link containing "pricing"` / `click "Sign in"` | a link or button by its text (exact text preferred). |
| `click selector "#id"` | a CSS selector. |
| `type "text" into the search box` / `into the field` / `into selector "css"` / `type "text"` | focus the target with a real click, type with keyboard rhythm. |
| `press enter` / `tab` / `escape` / `page down` / `arrow down` / a letter | one key press. |
| `go back` / `go forward` / `reload` | history / reload. |
| `open a new tab [and go to url]` / `close this tab` / `switch to the first tab` | tabs opened by the task only. |
| `... 3 times` / `repeat 3 times: a, b end repeat` / `..., repeat 3 times` | loops (1-50, nested up to 3). A trailing `repeat N times` repeats everything before it in the same block. |

Any other phrase fails with `I don't understand "<phrase>"` (all errors of a prompt are reported at once). Nothing is guessed.

**Address safety.** Only `http` and `https`. `file:`, `javascript:`, `chrome:`, `data:`... and addresses with a user name/password are
refused. Private, loopback and local-network targets (`127.0.0.1`, `localhost`, `10.x`, `192.168.x`, `169.254.x`, `*.local`, IPv6 ULA...,
including decimal/hex IPv4 forms) are refused unless the **operator** enables them (`ABX_TASKS_ALLOW_LOCAL=1`, or the `tasks.allowLocal`
server option used by tests); this is not reachable from a request. Limitation: the parser is offline, so a *public name that resolves to a
private address* (for example `127.0.0.1.nip.io`) is not caught.

**Plan preview and warnings.** `plan` returns the steps, a numbered human-readable plan (indented for loops), an estimated duration per
profile and warnings (for example "searching Google repeatedly may trigger CAPTCHAs", long repeats, many searches).

**Step schema.** The output is the existing workflow step schema (`src/automation/steps.ts`, `lintSteps()` accepts it unchanged; the
catalog is untouched). Where the schema cannot say "a random internal link" or "read the page", a marker carries it: click selector
`abx:random-internal` | `abx:link-text=<text>` | `abx:result=<n>`, type selector `abx:focused`, step ids `task:search:<engine>`,
`task:read`, `task:scroll-read`. The ordinary workflow runner does not understand these markers (it would fail the step), which is
safe. API `steps` are checked by `lintTaskSteps`: schema + allow-list (navigate, click, hover, type, pressKey, scroll, wait, randomDelay,
waitLoad, goBack, goForward, reload, tabs, loop; no `evaluate`, cookies, accounts, screenshots) + URL rules.

## Humanization model (`src/automation/humanize/*`)

Pure, seedable planners plus CDP drivers. All timing goes through an injectable `rng`/`sleep`/`now`, so tests are deterministic and instant.

- **Persona.** A per-profile seed (hash of the profile id) fixes a personality: typing speed (190-420 chars/min), key rhythm, mouse
  speed, curvature, overshoot tendency, reading speed, tendency to scroll back, think time. The same profile behaves like the same
  person across runs; two profiles differ. Pace `slow/normal/fast` scales every pause (1.6 / 1 / 0.6).
- **Mouse.** Minimum-jerk speed profile along a randomised cubic Bezier (never a straight line; sometimes an S-curve), correlated
  micro-jitter that fades near the target, Fitts-style duration, optional small overshoot then correction, integer coordinates, no
  event when the pointer did not move. Click: scroll into view first (wheel, never a jump), move, hover dwell (log-normal), re-measure
  the element, press and hold (about 65-110 ms), release. The click point is a gaussian offset inside the element box (never the exact centre).
- **Typing.** `Input.dispatchKeyEvent` keyDown/keyUp pairs with real `key`/`code`/virtual-key values, Shift around capitals and shifted
  symbols, log-normal inter-key gaps (floor 25 ms), burst/pause rhythm, slower after punctuation, a "getting ready" delay before the first
  key, rare typos (default 1.2 % per letter, configurable 0-20 %) that are noticed after a moment, deleted with Backspace and retyped.
  The final text is always exactly the requested text. Enter comes after a deliberate pause. Characters without a US-keyboard key (accents,
  Cyrillic, CJK, emoji) are inserted with `Input.insertText` (same fallback as Puppeteer): realistic delay, but no keydown/keyup pair.
- **Scrolling.** `mouseWheel` events in bell-shaped bursts (about 100 px notches, or finer for trackpad-like personas), pauses between
  bursts, occasional small back-scroll; net distance is exact.
- **Reading.** Dwell proportional to the *visible* text length (skimming rate), log-normal spread, bounded 0.9-30 s; the pointer sometimes drifts.
- **Idle and focus.** Occasional idle moments (pause, pointer drift, a short "look away" that toggles focus emulation), think time
  before every deliberate action, no instant navigation. Focus emulation keeps `document.hasFocus()` true for background windows. The
  "look away" blur is best effort: it only produces blur events when the window is really unfocused.
- **No observable CDP domains.** The runner never sends the Runtime, Console, Debugger or Log "enable" commands. Page lookups use
  `Page.createIsolatedWorld` + `Runtime.evaluate{contextId}`, exactly like the synchronizer. A static test keeps the literal out of `src/`.

## Running on many profiles (`runner.ts`)

- **Staggering.** Each profile draws its own start offset (default 20-180 s; option `startDelay {minSec,maxSec}`); `maxConcurrent`
  (default 3, max 10) limits simultaneous browsers; optional `runGap` adds a random pause before a freed slot is taken.
- **Proxy rule.** A profile **without a proxy is skipped** (`no_proxy`) unless `allowNoProxy`. Launch goes through the normal launcher,
  which is fail-closed (proxy forwarder, geo-sync, kill-switch). A launch failure fails that profile only. If the browser stops during
  the run (kill-switch or manual close) the profile is failed with `profile_lost` and is **never relaunched** or continued on another connection.
  A browser the run started is stopped afterwards unless `keepOpen`; one that was already running is never stopped. Default is
  headful (a hidden browser cannot show you a CAPTCHA).
- **States.** `waiting` (offset), `queued` (waiting for a slot), `running`, `paused`, `needs_human`, `done`, `failed`, `skipped`, `aborted`.
  Abort all / one, pause / resume all / one. Hard time cap per profile (`timeCapMin`, default 20; time spent paused or waiting for a human is not counted).
- **Search politeness.** A global sliding-window limit of search-engine queries across *all* profiles and runs: 6 per minute by default
  (`ABX_TASK_SEARCH_PER_MIN`). Waiting profiles show "waiting for the search rate limit".
- **Results and history.** One history entry per profile (kind `task`). Messages contain step types and counts only: **no typed text, no
  URL query strings**. Audit entries contain counts only. Screenshots are **off** by default (`screenshots` option takes one final screenshot).
  Runs live in memory (not persisted across a backend restart; shutdown aborts them); the last 30 finished runs are kept.

## CAPTCHA, consent and block pages: a deliberate rule

After every page change (and before any input) the page is checked: `google.com/sorry`, "unusual traffic", "verify you are human",
reCAPTCHA/hCaptcha/Turnstile frames or widgets, Cloudflare check pages, consent walls (`consent.google.com`, "Before you continue to ...")
and access-denied pages. On a hit the profile **pauses as `needs_human`**, the UI shows a banner and the API state carries the kind, reason
and URL, and **no input at all is sent to that page** until a person presses Resume (after solving it in the browser window).
The runner never solves, bypasses or clicks a CAPTCHA, a human-verification widget, a consent button or a block page, and it refuses to
click any element inside a CAPTCHA container. Heuristics can miss unusual pages and can flag normal pages about CAPTCHAs; an inline cookie banner is not detected.

## API summary

```
POST /v1/tasks/plan  {prompt, engine?}                        -> {ok:true, steps, plan:[{depth,text}], warnings, estimate} | {ok:false, errors:[{phrase,message}]}
POST /v1/tasks/run   {prompt | steps, engine?, profileIds[1..100], options?}   -> 202 run view
  options: maxConcurrent 1-10, startDelay{minSec,maxSec}, runGap{minSec,maxSec}, actionPace slow|normal|fast, typoRate 0-0.2,
           allowNoProxy, headless, keepOpen, timeCapMin 1-240, screenshots
GET  /v1/tasks/runs, /v1/tasks/runs/:id      -> {id,status,options,plan,warnings,counts,profiles:[{profileId,name,status,reason,proxy,exitIp,startAt,
                                                currentStep,stepIndex,stepTotal,nextActionAt,needsHuman}]}
```
Bearer auth, loopback, body limit 256 KiB, prompt max 4000 chars, max 200 steps, max 5 active runs, a profile can be in one active run only (409).

## Limits and what was verified

- Verified live (real headless Chrome, 2 throwaway profiles, each behind its own local SOCKS5 proxy, local fake search engine and target; no real site contacted): see the final report / `test/task-live.test.ts`.
- Not verified: real search engines (never contacted by design), headful windows, real CAPTCHA pages, real proxies/kill-switch in a task run
  (kill-switch behaviour is unit-tested with a fake launcher; the launcher's own kill-switch has its own live test), non-Latin typing on real sites,
  macOS/Linux.
- Humanization is a model, not a measurement against any specific detector. Behavioural detectors also look at IP reputation, account
  history, fingerprint coherence and much more.
