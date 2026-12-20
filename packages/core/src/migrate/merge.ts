/**
 * mergeMoveFile(): import a move file into the RUNNING app. Profiles get NEW ids (collision-free names); their data dirs, accounts and
 * (optionally) templates/workflows/schedules/proxy library/statuses/extensions are added. Cookies + saved passwords are applied through
 * the secrets adapter BEFORE the profile ever runs. The file is read and fully authenticated into a staging dir first; the live app is
 * only touched afterwards, and each profile is imported transactionally (any failure rolls that profile back completely).
 * Live objects are injected (MergeDeps) so this is unit-testable with fakes.
 */
import { cp, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProfileData } from '../store/profileStore.js';
import { secureRemove } from '../vault/archive.js';
import { MoveError } from './format.js';
import { parseManifest, summarize, type Manifest } from './manifest.js';
import { MOVE_LIMITS, insideRoot } from './moveArchive.js';
import { readMove } from './reader.js';
import type { SecretsAdapter, SecretsPayload } from './secrets-contract.js';
import type { MoveProgress } from './progress.js';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface StateOptions { templates?: boolean; workflows?: boolean; schedules?: boolean; proxyLibrary?: boolean; statuses?: boolean; accounts?: boolean; extensions?: boolean }
export interface MergeOptions {
  passphrase: string;
  profiles?: 'all' | string[];
  state?: StateOptions;
  /** default true; false = leave cookies/passwords out even if the file has them */
  applySecrets?: boolean;
  maxBytes?: number;
  signal?: AbortSignal;
  progress?: MoveProgress;
  key?: Buffer;
}

export interface StateSink {
  statuses?(items: string[]): { added: number };
  extensions?(stageDir: string, items: Array<{ id: string; name: string; version: string; treeSha256: string }>): { installed: number; failed: string[]; installedIds: string[] };
  templates?(items: unknown[]): { added: number; skipped: number };
  workflows?(items: unknown[]): { added: number; idMap: Map<string, string> };
  schedules?(items: unknown[], profileMap: Map<string, string>, workflowMap: Map<string, string>): { added: number; skipped: number };
  proxyLibrary?(items: unknown[]): { added: number; skipped: number };
  /** ids of extensions that exist on this PC (profiles may only reference those) */
  hasExtension?(id: string): boolean;
  hasStatus?(s: string): boolean;
}

export interface MergeDeps {
  scratchDir: string;
  existingNames(): Set<string>;
  validateProfile(raw: Record<string, unknown>): ProfileData;
  createProfile(data: ProfileData): { id: string; name: string };
  trash?(id: string): void;
  /** permanent removal of a profile THIS import created (rollback) */
  purge(id: string): void | Promise<void>;
  io: { write(id: string, fill: (dir: string) => Promise<void>): Promise<void> };
  vaultEnable?(id: string): Promise<void>;
  engineOf(id: string): Promise<{ binary?: string; engineId?: string }>;
  adapter?: SecretsAdapter;
  accounts?: { addMany(profileId: string, inputs: Array<Record<string, unknown>>): unknown; removeAll(profileId: string): void };
  state?: StateSink;
  audit?(action: string, detail: Record<string, unknown>): void;
}

export interface ProfileReport {
  sourceId: string; name: string;
  status: 'ok' | 'failed';
  newId?: string; newName?: string;
  dataRestored: boolean;
  secrets: { applied: boolean; cookies: number; passwords: number } | null;
  accounts: number;
  warnings: string[];
  error?: string;
}
export interface MergeReport {
  profiles: ProfileReport[];
  state: Record<string, unknown>;
  manifest: ReturnType<typeof summarize>;
  warnings: string[];
}

async function moveDir(from: string, to: string): Promise<void> {
  try { await rename(from, to); }
  catch { await cp(from, to, { recursive: true, force: false, errorOnExist: true }); await rm(from, { recursive: true, force: true }); }
}

export async function mergeMoveFile(d: MergeDeps, file: string, o: MergeOptions): Promise<MergeReport> {
  const prog = o.progress;
  await mkdir(d.scratchDir, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(d.scratchDir, '.abx-import-'));
  const mem = new Map<string, Buffer>();
  const st = o.state ?? {};
  let manifest: Manifest | undefined;
  const selected = new Set<string>();
  const known = new Set<string>();
  let wantAll = true;
  if (Array.isArray(o.profiles)) { wantAll = false; for (const id of o.profiles) { if (typeof id !== 'string' || !ID_RE.test(id)) throw new MoveError('bad-input', 'Invalid profile selection.'); selected.add(id); } }
  try {
    prog?.set({ phase: 'reading' });
    await readMove(file, o.passphrase, {
      ...(o.key ? { key: o.key } : {}), ...(o.signal ? { signal: o.signal } : {}), maxBytes: o.maxBytes ?? MOVE_LIMITS.maxBytes,
      onFileProgress: (read, total) => prog?.set({ bytes: read, bytesTotal: total }),
      onEntry: (p, _d, i) => { if (i === 0 && p !== 'manifest.json') throw new MoveError('bad-format', 'The move file has no manifest.'); },
      route: (p) => {
        const segs = p.split('/');
        if (p === 'manifest.json' || segs[0] === 'meta' && segs.length === 2 && /\.json$/.test(p)) return { to: 'memory' };
        if (segs[0] === 'secrets' && segs.length === 2 && /^[A-Za-z0-9_-]{1,64}\.json$/.test(segs[1]!)) return { to: o.applySecrets === false ? 'skip' : 'memory' };
        if (st.extensions && segs[0] === 'data' && segs[1] === 'extensions' && segs.length >= 3) return { to: 'disk', abs: insideRoot(join(stage, 'ext'), segs.slice(2).join('/')) };
        if (segs[0] === 'profiles' && segs.length >= 2) {
          const id = segs[1]!;
          if (!ID_RE.test(id) || !known.has(id)) throw new MoveError('bad-format', 'The move file lists data for an unknown profile.');
          if (!wantAll && !selected.has(id)) return { to: 'skip' };
          return { to: 'disk', abs: insideRoot(join(stage, 'profiles'), segs.slice(1).join('/')) };
        }
        return { to: 'skip' };
      },
      onMemory: (p, data) => {
        if (p === 'manifest.json') { manifest = parseManifest(data); for (const mp of manifest.profiles) known.add(mp.id); return; }
        mem.set(p, data);
      },
    });
    if (!manifest) throw new MoveError('bad-format', 'The move file has no manifest.');
    const m: Manifest = manifest;
    const records = mem.get('meta/profiles.json') ? (JSON.parse(mem.get('meta/profiles.json')!.toString('utf8')) as Array<{ id: string; deletedAt?: number; data: Record<string, unknown> }>) : [];
    if (!Array.isArray(records)) throw new MoveError('bad-format', 'The move file has invalid profile records.');
    const portable = mem.get('meta/state.json') ? JSON.parse(mem.get('meta/state.json')!.toString('utf8')) as Record<string, unknown[] | Record<string, string>> : {};
    const accountsAll = mem.get('meta/accounts.json') ? (JSON.parse(mem.get('meta/accounts.json')!.toString('utf8')) as Array<Record<string, unknown>>) : [];

    const warnings: string[] = [];
    const stateReport: Record<string, unknown> = {};
    const list = (k: string): unknown[] => (Array.isArray(portable[k]) ? (portable[k] as unknown[]) : []);

    // ---- things profiles may depend on first
    prog?.set({ phase: 'applying' });
    if (st.statuses && d.state?.statuses) stateReport.statuses = d.state.statuses(list('statuses') as string[]);
    if (st.extensions && d.state?.extensions) {
      const r = d.state.extensions(join(stage, 'ext'), list('extensions') as Array<{ id: string; name: string; version: string; treeSha256: string }>);
      stateReport.extensions = { installed: r.installed, failed: r.failed };
      if (r.failed.length) warnings.push(`${r.failed.length} extension(s) failed the integrity check and were not installed.`);
    }

    const chosen = records.filter((r) => known.has(r.id) && (wantAll || selected.has(r.id)));
    prog?.set({ profilesTotal: chosen.length, profilesDone: 0 });
    const names = d.existingNames();
    const profileMap = new Map<string, string>();
    const reports: ProfileReport[] = [];
    for (const rec of chosen) {
      if (o.signal?.aborted) throw new MoveError('aborted', 'Cancelled');
      const mp = m.profiles.find((x) => x.id === rec.id)!;
      prog?.set({ currentProfile: mp.name });
      const rep: ProfileReport = { sourceId: rec.id, name: mp.name, status: 'failed', dataRestored: false, secrets: null, accounts: 0, warnings: [] };
      let newId: string | undefined;
      try {
        const raw: Record<string, unknown> = { ...rec.data };
        delete raw.engineId; delete raw.engine; delete raw.lock; delete raw.passwordProtected; delete raw.id;
        if (mp.engineId) rep.warnings.push(`Was using engine ${mp.engineId}${mp.engineVersion ? ' ' + mp.engineVersion : ''}; this PC's default engine is used (pick one in Engines).`);
        if (Array.isArray(raw.extensions)) { const keep = (raw.extensions as string[]).filter((x) => d.state?.hasExtension?.(x)); if (keep.length !== (raw.extensions as string[]).length) rep.warnings.push('Some extensions are not installed on this PC and were detached.'); raw.extensions = keep; }
        if (typeof raw.status === 'string' && !d.state?.hasStatus?.(raw.status)) { rep.warnings.push('The status label does not exist on this PC and was cleared.'); delete raw.status; }
        const data = d.validateProfile(raw);
        let name = data.name, n = 1;
        while (names.has(name.trim().toLowerCase())) { n++; name = `${data.name} (imported${n > 2 ? ' ' + (n - 1) : ''})`.slice(0, 200); }
        data.name = name;
        const created = d.createProfile(data);
        newId = created.id; names.add(name.trim().toLowerCase());
        const payload = (() => { const b = mem.get(`secrets/${rec.id}.json`); if (!b) return undefined; try { return JSON.parse(b.toString('utf8')) as SecretsPayload; } catch { return undefined; } })();
        const staged = join(stage, 'profiles', rec.id);
        await mkdir(staged, { recursive: true });
        const id2 = newId;
        await d.io.write(id2, async (dir) => {
          await rm(dir, { recursive: true, force: true });
          await moveDir(staged, dir);
          if (payload && (payload.cookies.length || payload.passwords.length)) {
            if (!d.adapter) { rep.warnings.push('Cookies and passwords were not applied: the secrets module is not available on this PC.'); return; }
            const eng = await d.engineOf(id2).catch(() => ({} as { binary?: string; engineId?: string }));
            try {
              const a = await d.adapter.apply({ profileId: id2, userDataDir: dir, engineBinary: eng.binary ?? '', ...(eng.engineId ? { engineId: eng.engineId } : {}) }, payload);
              rep.secrets = { applied: true, cookies: a.cookies, passwords: a.passwords };
              rep.warnings.push(...a.warnings.slice(0, 20));
            } catch { throw new MoveError('io', 'Cookies and passwords could not be applied.'); }
          }
        });
        rep.dataRestored = true;
        if (mp.vaulted && d.vaultEnable) { try { await d.vaultEnable(newId); } catch { rep.warnings.push('The data vault could not be enabled for this profile.'); } }
        if (st.accounts && d.accounts) {
          const mine = accountsAll.filter((a) => a.profileId === rec.id).map((a) => { const { id: _i, profileId: _p, createdAt: _c, updatedAt: _u, ...rest } = a; return rest; });
          if (mine.length) { d.accounts.addMany(newId, mine); rep.accounts = mine.length; }
        }
        if (rec.deletedAt && d.trash) d.trash(newId);
        profileMap.set(rec.id, newId);
        rep.status = 'ok'; rep.newId = newId; rep.newName = name;
        d.audit?.('migrate.import.profile', { profileId: newId, sourceId: rec.id });
      } catch (e) {
        if (newId) { try { d.accounts?.removeAll(newId); await d.purge(newId); } catch { /* best effort */ } }
        rep.status = 'failed'; delete rep.newId; delete rep.newName; rep.dataRestored = false; rep.secrets = null; rep.accounts = 0;
        rep.error = e instanceof MoveError ? e.message : 'This profile could not be imported.';
      }
      reports.push(rep);
      prog?.set({ profilesDone: reports.length });
    }

    // ---- state that may refer to the imported profiles
    if (st.templates && d.state?.templates) stateReport.templates = d.state.templates(list('templates'));
    let wfMap = new Map<string, string>();
    if (st.workflows && d.state?.workflows) { const r = d.state.workflows(list('workflows')); wfMap = r.idMap; stateReport.workflows = { added: r.added }; }
    if (st.schedules && d.state?.schedules) { const r = d.state.schedules(list('schedules'), profileMap, wfMap); stateReport.schedules = r; if (r.added) warnings.push('Imported schedules are PAUSED: review and enable them in Automation.'); }
    if (st.proxyLibrary && d.state?.proxyLibrary) stateReport.proxyLibrary = d.state.proxyLibrary(list('proxyLibrary'));
    d.audit?.('migrate.import', { profiles: reports.filter((r) => r.status === 'ok').length, failed: reports.filter((r) => r.status === 'failed').length, mode: 'merge' });
    prog?.end('done');
    return { profiles: reports, state: stateReport, manifest: summarize(m), warnings: [...warnings, ...m.warnings] };
  } catch (e) {
    prog?.end(e instanceof MoveError && e.code === 'aborted' ? 'aborted' : 'error', e instanceof MoveError ? e.message : 'Import failed.');
    throw e instanceof MoveError ? e : new MoveError('io', 'The import failed; nothing was changed.');
  } finally {
    mem.clear();
    await secureRemove(stage, { overwrite: false }).catch(() => undefined);
  }
}
