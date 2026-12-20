# Moving cookies and saved passwords between PCs (src/migrate/secrets)

Implements `SecretsAdapter` from `src/migrate/secrets-contract.ts`: `createSecretsAdapter(deps)` in `packages/core/src/migrate/secrets/`.

## Feasibility matrix (measured on this machine, throwaway user-data-dirs, Windows 11)

| Browser | Data | Scheme written by the browser | Can we read it | Can we write it |
|---|---|---|---|---|
| Stock Chrome (159.0.8154.59 installed; task said 158), headless=new **and** headful | Cookies (`Default/Network/Cookies`, DB v24) | **v10** (AES-256-GCM, 32-byte SHA-256(host_key) prefix inside the plaintext). No `app_bound_encrypted_key` in Local State | Yes: via the browser (`Storage.getCookies`) and offline (DPAPI key + AES) | Yes: via the browser (`Storage.setCookies`, graceful `Browser.close`) |
| Stock Chrome | Passwords (`Login Data`, v43) | **v10** (rows we wrote; Chrome's own writes could not be produced, see below) | Yes, offline (DPAPI + AES); Chrome itself reads rows we wrote | Yes: direct INSERT with the destination's key; Chrome lists them (Password Checkup counts them) |
| Engine 148 (ungoogled/fingerprint-chromium) | Cookies | v10 (same layout) | Yes (browser + offline) | Yes (browser) |
| Engine 148 | Passwords | v10 | Yes | Yes |
| Engine 150 | Cookies | v10 | Yes | Yes |
| Engine 150 | Passwords | v10 | Yes | Yes |

Evidence: `test/mig-secrets-live.test.ts` runs the whole matrix for all three browsers (all pass). Local State held only `os_crypt.encrypted_key` (+ `audit_enabled`) in every fresh profile; cookie `encrypted_value` prefixes were `v10`.

### v20 / app-bound: NOT reproduced, NOT verified live
- The GoogleChromeElevationService exists here (stopped) and Chrome ships `elevation_service.exe`, yet throwaway profiles (headless and headful) still produced v10. Whether a real, long-lived Chrome profile on a machine where the service has run gets `app_bound_encrypted_key`/v20 cookies was **not** testable without touching the user's real Chrome data, which was off-limits.
- Design consequence (untested against real v20 data): cookies are read through the browser itself, which decrypts any scheme, so v20 should work; the offline fallback skips v20 rows and counts them (unit-tested with synthetic v20 blobs). For passwords, v20 rows are skipped, counted and reported as a warning (unit-tested synthetically). Passwords exporting through Chrome's UI needs OS re-auth, so there is no route for v20 passwords.

### Password write route: why direct INSERT
Chrome's CSV import UI was probed in headless=new: `chrome://password-manager/settings` loads, but its only import control is a "Select file" button that opens a native file dialog. There is no `<input type=file>` in the (shadow) DOM, so `DOM.setFileInputFiles` does not apply, and a native Win32 dialog is not reliably automatable. Clicking the button via script produced no dialog and no import. The "Add" dialog is automatable but per-entry, version-fragile and loses dates/usage counts. So passwords are written with INSERT OR REPLACE into Chrome's own `Login Data` (only columns that exist; Chrome-epoch microseconds; v10 with the destination's key), and Chrome itself is used as the proof: its Password Manager page lists the sites and its Password Checkup reports the number of non-blocked passwords; a row Chrome cannot decrypt would be dropped. Headless autofill of a local form did **not** fire (no proof from that).

## Behaviour
- **collect**: refuses while the profile runs (lockfile check). Cookies: headless engine, browser-level CDP (no Runtime.enable), `Storage.getCookies`, graceful close; if the engine cannot start, offline v10 decrypt. Partitioned (CHIPS) cookies are skipped and counted (the Cookie type has no partition key). Passwords: `Login Data` (+ -wal/-journal) copied to a random `abx-sec-*` temp folder, opened read-only, columns discovered with `PRAGMA table_info`, v10 decrypted with the DPAPI-unprotected `os_crypt.encrypted_key`; v20/legacy/corrupt rows skipped and counted. Timestamps in `PasswordEntry` are Unix **milliseconds**. Not transferred: `password_notes`, "Login Data For Account", legacy pre-Chrome-80 DPAPI values.
- **apply**: cookies first (starts the destination engine, which creates its own os_crypt key and databases), `Storage.setCookies` in chunks (a rejected chunk is retried per cookie), session cookies get `sessionCookieTtlSeconds` (default 30 days; `persistSessionCookies: false` skips them), graceful close, then a second start re-reads and counts what is really there. Passwords second: bootstrap run if Local State/Login Data are missing, write, then read back through the collect path and compare.
- **describe**: scheme histogram from the 3-byte blob prefixes (no secrets), engine presence, Local State key presence. Off Windows: passwords unsupported, cookies still supported via the browser.
- **Security**: DPAPI via `powershell.exe` with a constant argv; protected bytes on stdin (base64), allow-listed env; key/plaintext Buffers zeroed after use; temp copies zero-overwritten then deleted; errors/progress/warnings carry counts only (tested). JS strings of decrypted values cannot be wiped. Only PIDs we spawned are killed.
- Limitations: an engine with a session-restore setting could load pages while headless; the destination is assumed to be a different Windows user/PC (same-user copies work too).
