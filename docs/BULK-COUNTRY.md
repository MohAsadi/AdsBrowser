# Bulk profiles by country

Create many profiles at once from "how many per country" (for example `US 5, CA 5, GB 3`). Every profile gets
its **own** proxy from **your own proxy library** (one you labelled for that country), the country's locale defaults, a
sequential name, and optionally a persona name that **you** typed. Nothing is generated, nothing is signed up anywhere.

## Where

- UI: sidebar **Bulk by country** (countries and counts, name template, persona list, base template, proxy rules, *Preview plan*,
  *Create profiles*, *Verify exit country*).
- API: `GET /v1/profiles/bulk-country/countries`, `POST /v1/profiles/bulk-country/plan`, `POST /v1/profiles/bulk-country/create`,
  `POST /v1/profiles/bulk-country/verify`, `GET /v1/profiles/bulk-country/status[?batchId=]`.
- CLI: `abx profiles bulk-country plan|create|verify|status|countries` (see `abx help`).
- Code: `src/data/bulkCountry.ts` (pure: country table, planner, classification), `src/api/profiles/bulkCountry.ts` (routes).

## The one-IP-per-profile guarantee (and its limit)

1. **Default: one proxy per profile, never reused.** A library entry is only paired when no existing profile (trashed ones included,
   so a restore can never share an IP) and no earlier row of the same plan uses it.
2. **Static duplicate-endpoint check (at plan time).** Two library entries are treated as "possibly the same exit" when they have the
   same `host:port` (whatever the login) or the same host with the same login. The planner pairs only one of them and shows an
   `endpoint_conflict` warning naming the entry. This also applies against proxies already on existing profiles.
3. **Share proxies is OFF by default** and labelled as breaking IP isolation. Turning it on (`shareProxies: true`, `--share-proxies`)
   is the only way to reuse one entry for several profiles or to pair entries that share an endpoint. Those rows are marked
   `shared` and the plan warns that the profiles will have the same exit IP.
4. **Verify exit country** (below) records every profile's real exit IP and flags **duplicates across the batch and across the
   existing profiles in the store** (`duplicate IP`, with the names of the profiles sharing it). Each result row has a per-profile
   *Unique IP* status: `unique`, `duplicate`, `shared` (you opted in), or `unchecked`.

The snapshot is cleared when a profile's proxy changes (PATCH or library assign), so a stale "unique IP" is never shown, and a
duplicated profile does not inherit it or the batch marker. Trashed profiles still count as holders of their proxy and exit IP.

**The limit:** the exit check is a *snapshot*. Rotating or backconnect proxies (a gateway host:port whose exit changes per
request or session) can give two profiles different IPs today and the same IP tomorrow, or the other way round. Static checks cannot
see that. Re-run *Verify exit country* when it matters.

## Honest note on country labels

The country of a proxy is whatever **you or your provider** wrote on the library entry (the library `country` field, e.g. `US` or
`United States`, or a tag such as `US` / `country:us`). A provider can route an IP somewhere else than advertised, so the label is
a claim and not a fact. Only the exit lookup shows the real country: *Verify exit country* looks the exit IP up **through each
profile's proxy** (it launches no browser) and compares the answer with the intended country:

| Country status | Meaning |
|---|---|
| `verified` | exit country equals the intended country |
| `mismatch` | the exit is somewhere else (the provider's label was wrong, or the exit moved) |
| `unchecked` | no proxy, proxy host refused by the SSRF guard (private/loopback), or the lookup failed; never shown as verified |

The lookup is the same two-provider cross-checked HTTPS geo lookup used at launch (ipwho.is + ipapi.co, through the proxy, so it
sends the exit IP to those services). It is unavailable (HTTP 409) when `ABX_GEO_MATCH=0`. The library's own *Check proxy* result
is never used to match a country; when it disagrees with the label, the plan only shows a `label_mismatch` warning.

## Planning rules

- **Countries**: 53 built-in countries (`GET /countries`): time zones (most populous first), primary languages, `Accept-Language`
  and a default geolocation (a major city). Max 200 profiles per call across all countries; a country may be listed once.
- **Name template** (default `{CC}_pc{n}`): tokens `{CC}`, `{cc}`, `{country}` and exactly one `{n}`. `n` starts at 1 (or `startAt`) and
  **continues after existing names** of the same pattern (trash included); a collision is never produced. `pad` zero-pads `{n}`
  (0-6 digits).
- **Personas**: an optional list of names you type (one per line / `--personas-file`). They are assigned in order to the profiles that will
  actually be created and stored in the profile notes as `Persona: Paul Smith` (before the template's notes, if any). The plan
  warns when the list is longer or shorter than the profiles.
- **Base template**: an existing template supplies OS/engine/fingerprint options, tags, notes (macros expanded), start URLs. Its
  own proxy and group are **ignored** (the proxy comes from the library, the folder from the country). `os` / `preset` can override.
- **Locale**: timezone, languages and geolocation of the country are written into the profile's fingerprint (not into
  `fingerprintOverrides`, which would beat the exit IP). **Geo-sync stays on** and fail-closed: at launch the real exit IP's
  country/timezone/languages win. `spreadTimezones` rotates through a large country's zones instead of always using the first.
- **Folders**: optional, one per country (`US`, or `Parent/US` with `folderParent`).
- **Shortfall**: if a country has fewer unused proxies than requested, the plan lists the shortfall per country and `create` **refuses**
  the extra profiles (status `refused`). *Create without proxy* (`allowNoProxy`) is an explicit opt-in: the extras are created with
  no proxy and marked `noProxy`.

## Verify details

`POST /verify` takes exactly one of `profileIds` (max 200), `batchId` or `all`. It runs 4 lookups at a time and stops *starting*
lookups after 240 s; profiles not reached are reported `unchecked` with `error: time_budget`, never as verified. The UI therefore
verifies in chunks of 20 profiles per request and fills the table in as it goes. Errors are codes (`no_proxy`, `proxy_blocked`,
`lookup_failed`, `time_budget`), never provider text.

## Create

`POST /create` re-plans on the server (client rows are never trusted) and creates each profile on its own: a failing profile is
rolled back (purged) and reported, the others are unaffected. Results per profile: `created`, `created_no_proxy`, `refused`
(with a reason) or `failed`, plus the unique-IP status. Pass `verify: true` (CLI `--verify`) to run the exit check straight after.
The response is HTTP 201 when at least one profile was created, else 409.

## Privacy and audit

Audit entries (`bulkcountry.plan`, `bulkcountry.create`, `bulkcountry.verify`) hold **counts only**: never names, personas, proxy
hosts, exit IPs or credentials. Proxy passwords are never returned by any route (the UI shows the library label and `host:port`).
The per-profile snapshot (`bulkCountry` on the profile) stores the country, the proxy's label, and the last verification
(statuses, exit IP and country, names of profiles sharing the IP).

## Not done / limits

- The UI's *Create* sends exactly the body that was previewed; any later change to the form disables it until the next preview.
- The `bulkCountry` marker is not carried by *Move to another PC* (the import validator keeps only known profile fields); the profiles
  themselves, their proxies and notes move normally. Run a fresh *Verify exit country* on the new PC.

- The static check cannot know what a gateway does with a login: two logins on one gateway are refused unless you share.
- No fake identity generation, no account sign-up, no CAPTCHA handling of any kind.
- The country table has 53 countries; anything else needs a code change.
