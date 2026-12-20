import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ProfileStore, type Profile } from '../src/store/profileStore.js';
import { plainDataIO } from '../src/vault/index.js';
import type { ExportDeps, PortableState } from '../src/migrate/export.js';
import type { SecretsAdapter, SecretsPayload } from '../src/migrate/secrets-contract.js';
import { PENDING_SECRETS_LABEL } from '../src/migrate/pendingSecrets.js';

export const roots: string[] = [];
export const tmp = (p = 'abx-mig-') => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };
export const cleanup = () => { for (const r of roots) rmSync(r, { recursive: true, force: true }); };
export const MARK = 'S3CRET-MARKER-pw';
export const MARK_COOKIE = 'COOKIEVALUE-MARKER';

export function put(dir: string, rel: string, data: string | Buffer) {
  const parts = rel.split('/');
  mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true });
  writeFileSync(join(dir, ...parts), data);
}

export const sample = (name: string) => ({ name, tags: [] as string[], fingerprint: { seed: 1, os: 'windows' as const } });

export function fakeAdapter(log: string[] = []): SecretsAdapter {
  return {
    async collect(ctx) {
      log.push(`collect:${ctx.profileId}`);
      const p: SecretsPayload = {
        cookies: [{ name: 'sid', value: MARK_COOKIE, domain: '.example.com', path: '/', expires: 2000000000, httpOnly: true, secure: true }],
        passwords: [{ originUrl: 'https://example.com/', signonRealm: 'https://example.com/', usernameValue: 'alice', password: MARK }],
        warnings: ['1 cookie could not be decrypted (app-bound v20)'], stats: { cookies: 1, passwords: 1, skippedCookies: 1, skippedPasswords: 0 },
      };
      return p;
    },
    async apply(ctx, payload) {
      log.push(`apply:${ctx.profileId}`);
      put(ctx.userDataDir, 'Default/APPLIED.json', JSON.stringify({ c: payload.cookies.length, p: payload.passwords.length }));
      return { cookies: payload.cookies.length, passwords: payload.passwords.length, warnings: [] };
    },
    async describe() { return { cookies: { supported: true, scheme: 'fake', note: '' }, passwords: { supported: true, scheme: 'fake', note: '' } }; },
  };
}

export interface Env { dir: string; store: ProfileStore; scratch: string; profiles: Profile[]; deps: (o?: Partial<ExportDeps>) => ExportDeps }

/** A real store (Argon2id) with N profiles that have a realistic-ish user-data-dir. */
export async function makeEnv(n = 2, password = 'orig-master-pw'): Promise<Env> {
  const dir = tmp('abx-src-');
  const store = await ProfileStore.open(dir, password);
  const profiles: Profile[] = [];
  for (let i = 0; i < n; i++) {
    const p = store.create({ ...sample(`Profile ${i + 1}`), notes: `n${i}` });
    const u = store.userDataDir(p.id);
    put(u, 'Default/Preferences', `{"p":${i}}`);
    put(u, 'Default/Local Storage/leveldb/000003.log', `LS-${i}`);
    put(u, 'Default/Network/Cookies', 'ENCRYPTED-COOKIES');
    put(u, 'Default/Network/Cookies-journal', 'J');
    put(u, 'Default/Login Data', 'ENCRYPTED-LOGIN');
    put(u, 'Default/Cache/data_0', 'CACHE');
    put(u, 'Default/Code Cache/js/a', 'CC');
    put(u, 'GrShaderCache/x', 'S');
    put(u, 'Default/Service Worker/CacheStorage/a', 'SW');
    put(u, 'Default/Service Worker/Database/000001.log', 'SWDB');
    put(u, 'SingletonLock', 'lock');
    put(u, 'Default/foo.tmp', 'tmp');
    put(u, 'Local State', JSON.stringify({ os_crypt: { encrypted_key: 'DPAPI-KEY' }, browser: { x: 1 } }));
    profiles.push(store.get(p.id)!);
  }
  const scratch = join(dir, 'exports');
  const deps = (o: Partial<ExportDeps> = {}): ExportDeps => {
    const io = plainDataIO((id) => store.userDataDir(id));
    return {
      appVersion: '0.0.1', dataDir: dir, scratchDir: scratch, profiles, allProfiles: true,
      isBusy: () => false, snapshotStore: (d) => store.snapshotTo(d),
      withData: (id, fn) => io.read(id, fn), isVaulted: () => false,
      engineOf: async () => ({ binary: 'fake-engine', engineId: 'stock-chrome', version: '1.2.3', kind: 'stock' }),
      adapter: fakeAdapter(), flushState: () => undefined,
      portable: (): PortableState => ({ accounts: [], templates: [], workflows: [], schedules: [], proxyLibrary: [], folders: [], tagColors: {}, statusColors: {}, views: [], statuses: [], extensions: [] }),
      pendingKey: store.deriveSubKey(PENDING_SECRETS_LABEL), extensionsDir: join(dir, 'extensions'),
      ...o,
    };
  };
  return { dir, store, scratch, profiles, deps };
}
export const rnd = (n: number) => randomBytes(n);
