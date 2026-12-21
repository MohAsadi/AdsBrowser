import { randomInt } from 'node:crypto';
import type { Profile, ProfileData } from '../../store/profileStore.js';
import { expandMacros, MacroError } from '../../data/macros.js';
import { HttpError } from '../http.js';
import { bad, bool, exact, int, str, validateProfileData, type O } from '../validate.js';
import { normalizeFolder, FolderError } from '../../data/folders.js';
import { methodNotAllowed, type PCtx, type Route } from './common.js';

/** Server-side duplicate: copies the REAL proxy credentials (never returned), start pages, bookmarks, extensions, status, tags, notes, folder. */
export const DUP_KEYS = ['name', 'count', 'startCount', 'newSeed', 'copyProxy', 'copyCookies', 'copyExtensions', 'copyBookmarks', 'copyStartPages', 'copyStatus', 'copyTags', 'copyNotes', 'copyFolder', 'copyColor', 'folder'] as const;
export const MAX_DUP_COUNT = 100;

export interface DupOptions {
  name?: string; count: number; startCount: number; newSeed: boolean; copyProxy: boolean; copyExtensions: boolean; copyBookmarks: boolean;
  copyStartPages: boolean; copyStatus: boolean; copyTags: boolean; copyNotes: boolean; copyFolder: boolean; copyColor: boolean; folder?: string | null; /** internal: use name verbatim */ literal?: boolean;
}

export function parseDupOptions(b: O, allowName = true): DupOptions {
  if (bool(b, 'copyCookies') === true) bad('copyCookies is not supported: cookies live in the browser profile (use the vault / cookie export instead)');
  const f = (k: string, d: boolean) => bool(b, k) ?? d;
  let folder: string | null | undefined;
  if (b.folder !== undefined) {
    if (b.folder === null || b.folder === '') folder = null;
    else { try { folder = normalizeFolder(b.folder); } catch (e) { if (e instanceof FolderError) bad(e.message); throw e; } }
  }
  return {
    name: allowName ? str(b, 'name', { optional: true, min: 1, max: 200 }) : undefined,
    count: int(b, 'count', { min: 1, max: MAX_DUP_COUNT, optional: true }) ?? 1,
    startCount: int(b, 'startCount', { min: 0, max: 1_000_000, optional: true }) ?? 1,
    newSeed: f('newSeed', true), copyProxy: f('copyProxy', true), copyExtensions: f('copyExtensions', true), copyBookmarks: f('copyBookmarks', true),
    copyStartPages: f('copyStartPages', true), copyStatus: f('copyStatus', true), copyTags: f('copyTags', true), copyNotes: f('copyNotes', true),
    copyFolder: f('copyFolder', true), copyColor: f('copyColor', true), folder,
  };
}

// Never carried to a copy: identity, lifecycle, secrets and usage counters (the engine pin is re-created by the store).
const DROP = ['id', 'createdAt', 'deletedAt', 'passwordProtected', 'lock', 'engine', 'ephemeral', 'proxyCheck', 'lastUsedAt', 'launchCount', 'pinned', 'favorite', 'bulkCountry'] as const;

export function nameFor(src: Profile, o: DupOptions, index: number): string {
  if (o.literal && o.name) return o.name; // folder clone: keep names verbatim (a name containing {{ must not be macro-expanded)
  const counter = o.startCount + index;
  let tpl = o.name ?? (o.count > 1 ? `${src.name} {{COUNT.ID}}` : `${src.name} (copy)`);
  if (o.count > 1 && !/\{\{/.test(tpl)) tpl += ' {{COUNT.ID}}';
  let out: string;
  try { out = expandMacros(tpl, { counter }).trim(); }
  catch (e) { if (e instanceof MacroError) bad(e.message); throw e; }
  if (!out) bad('Empty profile name');
  if (out.length > 200) bad('Profile name is too long (max 200)');
  return out;
}

/** Build the copy's data from `src` (real proxy included when copyProxy). Throws HttpError for invalid options. */
export function copyData(ctx: PCtx, src: Profile, o: DupOptions, index: number): ProfileData {
  if (src.deletedAt) throw new HttpError(409, 'Profile is in the trash');
  const raw = structuredClone(src) as unknown as Record<string, unknown>;
  for (const k of DROP) delete raw[k];
  raw.name = nameFor(src, o, index);
  const fp = raw.fingerprint as Record<string, unknown>;
  if (o.newSeed) {
    fp.seed = randomInt(0, 2 ** 31);
    // An explicit engine noiseSeed override (fingerprint batch) is independent of the generation seed: a copy must not share it.
    const ov = raw.fingerprintOverrides as Record<string, unknown> | undefined;
    if (ov && 'noiseSeed' in ov) { delete ov.noiseSeed; if (!Object.keys(ov).length) delete raw.fingerprintOverrides; }
  }
  if (!o.copyProxy) delete raw.proxy;
  if (!o.copyExtensions) delete raw.extensions;
  if (!o.copyBookmarks) delete raw.bookmarks;
  if (!o.copyStartPages) delete raw.startPages;
  if (!o.copyStatus) delete raw.status;
  if (!o.copyTags) raw.tags = [];
  if (!o.copyNotes) delete raw.notes;
  if (!o.copyColor) delete raw.color;
  if (!o.copyFolder) delete raw.group;
  if (o.folder !== undefined) { if (o.folder === null) delete raw.group; else raw.group = o.folder; }
  // Re-validate everything the API validator knows (status/extension existence, lengths, URL schemes) but keep unknown top-level fields.
  const { fingerprint: _fp, ...toCheck } = raw;
  const checked = validateProfileData({ ...toCheck, fingerprint: fp } as O, false, ctx.features.profileDeps());
  return { ...(raw as unknown as ProfileData), ...(checked as ProfileData), fingerprint: fp as unknown as ProfileData['fingerprint'] };
}

export function duplicateMany(ctx: PCtx, src: Profile, o: DupOptions): Profile[] {
  const datas = Array.from({ length: o.count }, (_, i) => copyData(ctx, src, o, i)); // validate every copy before creating any
  return datas.map((d) => {
    const created = ctx.opts.store.create(d);
    ctx.record('created', created.id, { details: { name: created.name, duplicatedFrom: src.id } });
    return created;
  });
}

export const duplicateRoute: Route = async (ctx, req, res, _url, parts, method) => {
  // POST /v1/profiles/:id/duplicate
  if (!(parts[0] === 'profiles' && parts.length === 3 && parts[2] === 'duplicate')) return false;
  const id = parts[1]!;
  if (method !== 'POST') return methodNotAllowed();
  const b = await ctx.needBody(req);
  exact(b, DUP_KEYS, 'body');
  const src = ctx.requireProfile(id);
  const o = parseDupOptions(b);
  const created = duplicateMany(ctx, src, o);
  const profiles = created.map(ctx.maskP);
  ctx.send(res, 201, { profiles, ...(src.passwordProtected ? { passwordNotCopied: true } : {}) });
  return true;
};
