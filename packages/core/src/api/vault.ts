/**
 * Routes for the profile-data vault and session-carrying bundles. Dispatched from server.ts after the security front
 * door (loopback/Host/Origin/Bearer/rate limit), before the generic feature routes:
 *   GET  /v1/vault/status                 -> {global, profiles[], needsAttention[]}
 *   POST /v1/vault/status {enabled}       -> set the global default (applies to profiles without their own setting)
 *   POST /v1/profiles/:id/vault {enabled} -> per-profile on/off (enabled:null follows global); profile must be stopped
 *   POST /v1/export-sessions {ids,password,path,includeData?,maxMBPerProfile?,oversize?,overwrite?}
 *   POST /v1/import-sessions {path,password}
 * All error messages are fixed text; internals are never echoed.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import type { Profile, ProfileData, ProfileStore } from '../store/profileStore.js';
import type { Launcher } from '../launcher/launcher.js';
import type { AuditLog } from '../features/audit.js';
import { BundleError } from '../data/bundle.js';
import { HttpError } from './http.js';
import { bad, bool, exact, int, oneOf, str, strArr, type O } from './validate.js';
import { VaultError, exportSessionBundle, importSessionBundle, type Vault, type SessionDataIO } from '../vault/index.js';

export interface VaultRouteDeps {
  /** All bundle paths are confined to this directory (created on demand). */
  exportDir: string;
  vault: Vault;
  store: ProfileStore;
  launcher: Launcher;
  audit?: AuditLog;
  send(res: ServerResponse, status: number, body: unknown): void;
  readBody(req: IncomingMessage, max?: number): Promise<any>;
  requireProfile(id: string): Profile;
  /** Validate + sanitise an untrusted profile record from a bundle (same rules as POST /v1/profiles). */
  validateProfile(raw: O): ProfileData;
}

const EXT = '.abxs';
const MAX_EXPORT_PROFILES = 500;

function vaultHttp(e: unknown): never {
  if (e instanceof HttpError) throw e;
  if (e instanceof BundleError) {
    throw new HttpError(e.code === 'bad-password' || e.code === 'auth-failed' ? 403 : 400, e.message);
  }
  if (e instanceof VaultError) {
    const status = e.code === 'busy' || e.code === 'leftover' || e.code === 'exists' ? 409
      : e.code === 'too-large' ? 413
      : e.code === 'not-found' ? 404
      : e.code === 'auth-failed' ? 403
      : e.code === 'io' ? 500 : 400;
    throw new HttpError(status, e.message);
  }
  throw e;
}

const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
const inside = (root: string, p: string) => fold(p) === fold(root) || fold(p).startsWith(fold(root.endsWith(sep) ? root : root + sep));

/** Resolve a bundle path inside exportDir (relative paths are resolved there). Rejects UNC/device paths and traversal. */
function pathOf(b: O, mustHaveExt: boolean, exportDir: string, create: boolean): string {
  const p = str(b, 'path', { min: 1, max: 1024 })!;
  const fail = (): never => bad(create ? 'path not allowed (must be inside the export directory)' : 'Cannot read bundle');
  if (p.includes('\0') || /^[\\/]{2}/.test(p)) fail();
  if (/(^|[\\/])\.\.([\\/]|$)/.test(p)) fail();
  let root: string;
  try { mkdirSync(exportDir, { recursive: true }); root = realpathSync(exportDir); } catch { return fail(); }
  const r = resolve(root, p);
  if (!inside(root, r) || fold(r) === fold(root)) fail();
  if (mustHaveExt && !r.toLowerCase().endsWith(EXT)) bad(`path must end with ${EXT}`);
  try {
    if (create) mkdirSync(dirname(r), { recursive: true });
    const real = existsSync(r) ? realpathSync(r) : resolve(realpathSync(dirname(r)), r.slice(dirname(r).length + 1));
    if (!inside(root, real)) fail();
  } catch (e) { if (e instanceof HttpError) throw e; fail(); }
  return r;
}

export function createVaultRoutes(d: VaultRouteDeps) {
  const { vault, store, launcher, send } = d;
  const need = async (req: IncomingMessage): Promise<O> => {
    const b = await d.readBody(req);
    return b as O;
  };
  const assertStopped = (ids: string[]) => {
    for (const id of ids) if (launcher.busy(id)) throw new HttpError(409, 'Profiles must be stopped');
  };
  const nameSet = () => new Set([...store.list(), ...store.list({ trash: true })].map((p) => p.name.trim().toLowerCase()));

  async function handle(req: IncomingMessage, res: ServerResponse, _url: URL, segs: string[], method: string): Promise<boolean> {
    const [r1, r2, r3] = segs;
    try {
      if (r1 === 'vault' && r2 === 'status' && segs.length === 2) {
        if (method === 'GET') {
          send(res, 200, await vault.status(store.list().map((p) => p.id)));
          return true;
        }
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const b = await need(req); exact(b, ['enabled'], 'body');
        const en = bool(b, 'enabled'); if (en === undefined) bad('enabled (boolean) is required');
        vault.setGlobal(en!);
        d.audit?.record('vault.global', { enabled: en });
        send(res, 200, await vault.status(store.list().map((p) => p.id)));
        return true;
      }

      if (r1 === 'profiles' && r3 === 'vault' && segs.length === 3) {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const id = r2; d.requireProfile(id);
        const b = await need(req); exact(b, ['enabled'], 'body');
        const raw = (b as O).enabled;
        if (raw !== null && typeof raw !== 'boolean') bad('enabled must be true, false or null');
        assertStopped([id]);
        await vault.setProfileEnabled(id, raw as boolean | null);
        const st = await vault.status([id]);
        send(res, 200, st.profiles.find((p) => p.id === id) ?? { id, enabled: false });
        return true;
      }

      if (r1 === 'export-sessions' && segs.length === 1) {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const b = await need(req);
        exact(b, ['ids', 'password', 'path', 'includeData', 'maxMBPerProfile', 'oversize', 'overwrite'], 'body');
        const ids = strArr(b, 'ids', { max: MAX_EXPORT_PROFILES, itemMax: 100, min: 1 })!;
        if (new Set(ids).size !== ids.length) bad('ids must be distinct');
        const password = str(b, 'password', { min: 8, max: 256 })!;
        const out = pathOf(b, true, d.exportDir, true);
        const overwrite = bool(b, 'overwrite') === true;
        const mb = int(b, 'maxMBPerProfile', { min: 1, max: 4096, optional: true });
        const oversize = oneOf(b, 'oversize', ['error', 'skip'] as const);
        const profiles = ids.map((id) => d.requireProfile(id));
        assertStopped(ids);
        const r = await exportSessionBundle(profiles, password, vault.dataIO(), out, {
          includeData: bool(b, 'includeData') !== false,
          ...(mb ? { maxBytesPerProfile: mb * 1024 * 1024 } : {}),
          oversize: oversize ?? 'error',
          overwrite, // false => exclusive create (no TOCTOU): VaultError 'exists' -> 409
        });
        d.audit?.record('sessions.export', { profiles: r.profiles, withData: r.withData.length });
        send(res, 200, r);
        return true;
      }

      if (r1 === 'import-sessions' && segs.length === 1) {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const b = await need(req); exact(b, ['path', 'password'], 'body');
        const file = pathOf(b, false, d.exportDir, false);
        const password = str(b, 'password', { min: 1, max: 256 })!;
        const names = nameSet();
        let r;
        try { r = await importSessionBundle(file, password, {
          io: vault.dataIO(),
          createProfile: (src) => {
            const raw: O = { name: src.name, fingerprint: src.fingerprint, tags: src.tags };
            for (const k of ['group', 'notes', 'proxy', 'startPages', 'bookmarks'] as const) {
              const v = (src as unknown as O)[k]; if (v !== undefined && v !== null) raw[k] = v;
            }
            const data = d.validateProfile(raw);
            let name = data.name, n = 1;
            while (names.has(name.trim().toLowerCase())) name = `${data.name} (imported${n > 1 ? ' ' + n : ''})`.slice(0, 200), n++;
            data.name = name;
            const p = store.create(data);
            names.add(name.trim().toLowerCase());
            return { id: p.id, name: p.name };
          },
        }); } catch (e) {
          // not-found / too-large / io must not become a file-existence or size oracle
          if (e instanceof VaultError && ['not-found', 'too-large', 'io'].includes(e.code)) throw new HttpError(400, 'Cannot read bundle');
          throw e;
        }
        d.audit?.record('sessions.import', { created: r.created.length, errors: r.errors.length });
        send(res, 200, r);
        return true;
      }
    } catch (e) { vaultHttp(e); }
    return false;
  }
  return { handle };
}

export type { SessionDataIO };
