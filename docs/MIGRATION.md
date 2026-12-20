# Move to another PC (`.abxmove`)

ONE encrypted file that carries everything needed to continue on another device: profiles with their browser data, cookies and saved
passwords (re-encrypted for the new PC), accounts, templates, workflows, schedules, proxy library, statuses, extensions, vault settings.
Code: `packages/core/src/migrate/*`, routes `src/api/ext-migrate.ts`, CLI `abx migrate`, UI Settings > "Move to another PC",
desktop restore on the unlock screen. Cookies/passwords adapter: `docs/MIGRATION-SECRETS.md`.

## What travels / what does not

| Travels | Does not travel |
|---|---|
| Profile records (fingerprint, proxy incl. credentials, tags, notes, startup pages, bookmarks...) | The browser **engine binary** (install the same engine on the new PC; the engine *id* is recorded, no machine path) |
| Each profile's user-data-dir: localStorage, IndexedDB, bookmarks, history, extensions, Preferences, Web Data... | Caches (Cache, Code Cache, GPUCache, GrShaderCache, ShaderCache, DawnCache/DawnGraphiteCache/DawnWebGPUCache, Service Worker/CacheStorage, Crashpad), lock files, `*.tmp`, `os_crypt` key in `Local State` |
| Cookies and saved passwords (from the secrets adapter; plaintext only inside the encrypted envelope) | `Network/Cookies*`, `Login Data*` files themselves (device-bound; they travel through the adapter). App-bound (v20) passwords are skipped and counted |
| Accounts (TOTP secrets, passwords), templates, workflows, schedules (arrive **paused** on merge), proxy library, folders/views, statuses, extensions (hash-verified), vault config + sealed files, engine choice (no paths), optionally the audit log | The remembered master password (Windows DPAPI `savedPassword`), the desktop API key (`api-key.enc`), profile passwords (the lock), run/ and exports/, pending files, `*.corrupt-*`, scrypt backups |
| | Device-bound fingerprint surfaces (WebGL/audio/canvas hashes, fonts) differ on the new PC |

## Two ways to import
1. **Merge** into the running app (`POST /v1/migrate/import`, `abx migrate import`, Settings wizard): profiles get NEW ids and collision-free names
   (`Name (imported)`), data dirs, accounts and the chosen state are added; cookies + passwords are applied through the adapter **before the
   profile ever runs**. Each profile is transactional: any failure removes that profile completely (row, data, accounts) and is reported.
   Nothing in the live app is touched until the whole file has been read and authenticated into a staging dir.
2. **Restore** into a fresh data dir (`restoreMoveFile(file, passphrase, dataDir, {replace?})` in `src/migrate/restore.ts`; desktop: unlock
   screen link "Restore from a move file…", only when no store exists). The ORIGINAL master password then opens the restored store. Refuses a
   dir that already holds `store.db` unless `replace:true` (the old files are moved to `restore-backup-<time>/`, not deleted). Extraction is into
   a sibling staging dir; `store.db` is moved last (commit point); on any failure nothing is left behind.
   Cookies/passwords are queued in `pending-secrets.bin` and applied right before each profile's first start (then deleted).
   **How the queue is encrypted without the master password:** at export a purpose subkey (`deriveSubKey('move-pending-secrets-v1')`) is put inside
   the envelope (`meta/pending-key.bin`); restore uses it once, the backend re-derives the same subkey after unlock. Vaulted profiles travel as their
   sealed `vault/<id>.abxv` (same ids, same subkey) and are not duplicated as plaintext on restore.

## File format "ABXM" v1

```
header (44 bytes) := "ABXM" | version(1)=1 | kdf(1)=1 argon2id | m(u32 LE, KiB) | t(u8) | p(u8) | salt(16) | fileId(16)
chunk             := final(1) | ctLen(u32 LE) | iv(12) | tag(16) | ciphertext        (ctLen <= 256 KiB)
file              := header chunk+           (last chunk has final=1)
key               := HMAC-SHA256( Argon2id(NFKC(passphrase), salt, m, t, p), "abxm-enc-v1" )
AAD of a chunk    := header | chunkIndex(u32 LE) | final(1)
plaintext         := DEFLATE( archive )
archive           := entry* 0x00 ;  entry := type(1) | pathLen(u16) | path | [size(u64) | data]   type 1 dir, 2 file
```
* KDF floor `m >= 128 MiB, t >= 3, p = 1`, ceiling `m <= 1 GiB, t <= 10, p <= 4`, checked **before** deriving (a downgraded or absurd header is rejected). The parameters are also authenticated through the AAD.
* Reordering, dropping, duplicating, truncating (last chunk must be final) or appending is detected; plaintext is released only after its chunk authenticated.
* After the magic/version, every failure (wrong passphrase, flipped byte, truncation) is the one error `Cannot open the move file: wrong passphrase, or the file is damaged.`
* Archive path safety/limits are the vault archive's (no `..`, absolute, drive, backslash, ADS `:`, reserved names, duplicates; max 500 000 entries; total data cap **20 GB** default, `maxGB`).
* Passphrase: min 12 characters, strength hint, confirmation in the UI, never stored, never in argv (CLI: `ABX_MOVE_PASSWORD`, `--password-file`, `--password -`).

Archive layout (order matters: manifest first, `data/vault` before `profiles/`):
```
manifest.json            format/appVersion/createdAt/platform(os,arch)/options/counts/engines(id,version)/profiles[](id,name,vaulted,files,bytes,secret counts,warnings)/secrets flags+warnings
meta/profiles.json       portable profile records (merge mode; store.db rows are keyed by the source master password)
meta/state.json          templates, workflows, schedules, proxy library, folders/tag colours/views, statuses, extensions(id,hash)
meta/accounts.json       accounts (only with secrets)         meta/pending-key.bin  the pending-secrets subkey (only with secrets)
secrets/<profileId>.json SecretsPayload (cookies, passwords, warnings, stats)   <- plaintext, only inside the envelope
data/                    allowlist: store.db (VACUUM INTO snapshot, only the selected rows), api-state.bin, profiles-meta.bin, diagnostics.bin, statuses.json,
                         accounts.bin, engine-config.json (no absolute paths), extensions/, vault/config.bin (filtered) + vault/<id>.abxv, [audit.log.jsonl, audit.anchor]
profiles/<id>/           user-data-dir minus the exclusions above; `Local State` without os_crypt
```
The manifest contains no OS user name, home path or data-dir path (tested).

## API (`src/api/ext-migrate.ts`, behind the normal front door)
| Route | |
|---|---|
| `GET /v1/migrate/info` | export folder, min passphrase, 20 GB default, `secrets.available`, `notCarried` list |
| `POST /v1/migrate/export` | `{ids \| all, includeSecrets=true, includeTrash, includeState=true, includeAudit, maxGB, path, password, overwrite, wait}`; `path` must end in `.abxmove` and is confined to the export dir (traversal/UNC/symlink escape refused). **409 `{busy:[{id,name}]}`** if any profile runs. Returns 202 (poll `/status`) or, with `wait:true`, the result |
| `GET /v1/migrate/status` | `phase, profilesDone/Total, bytes/bytesTotal, currentProfile, busy, last:{kind,ok,result\|error}` (no secrets) |
| `POST /v1/migrate/abort` | cancels the running operation |
| `POST /v1/migrate/inspect` | `{path,password,deep?}` manifest summary without importing; `deep` authenticates the whole file |
| `POST /v1/migrate/import` | `{path,password,mode:'merge',options:{profiles:'all'\|ids, applySecrets, state:{templates,workflows,schedules,proxyLibrary,statuses,accounts,extensions}}, wait}` |

One operation at a time (409), heavy calls limited to 10/min (429). Exports go to a random-named temp file (`wx`), fsync, then link/rename (exclusive unless `overwrite`); scratch is under `<exportDir>/.migrate-tmp` and removed. Vaulted profiles are read through the vault's scratch decryption. The audit entry (`migrate.export/import/inspect`, counts only) never contains passphrases or secrets.

## CLI
`abx migrate export (--ids a,b | --all) --file F.abxmove [--no-secrets] [--no-state] [--include-trash] [--include-audit] [--max-gb N] [--overwrite]`,
`abx migrate inspect --file F [--deep]`, `abx migrate import --file F [--profiles a,b] [--state ...|all] [--no-apply-secrets]`, `abx migrate status|abort`.

## First start after a restore
`launcher.start` is wrapped once by `ext-migrate`: if `pending-secrets.bin` holds secrets for the profile, they are applied through the adapter
(profile stopped; vaulted profiles via copy-out + `replaceData`) and deleted; on failure the entry is kept (max 8 attempts) and the start proceeds.

## Verified vs not
See the final report of the task that added this feature; summarised at the end of this file by the maintainer once the desktop/UI parts are re-verified.
