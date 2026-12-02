import { randomUUID } from 'node:crypto';
import type { Profile } from '../../store/profileStore.js';
import { LauncherError } from '../../launcher/launcher.js';
import { getPreset } from '../../fingerprint/presets.js';
import { FolderError, inFolder, listFolders, normalizeFolder, rerootFolder } from '../../data/folders.js';
import { MAX_FOLDERS, MAX_VIEWS } from '../../data/profileMeta.js';
import { normalizeTags } from '../../data/organize.js';
import { HttpError } from '../http.js';
import { launcherHttpError } from '../features.js';
import { arr, bad, bool, exact, oneOf, str, validateProfileData, type O } from '../validate.js';
import { colorOrNull, idList, methodNotAllowed, notFound, UUID, type PCtx, type Route } from './common.js';
import { copyData, DUP_KEYS, parseDupOptions } from './duplicate.js';

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/; // eslint-disable-line no-control-regex
const MAX_BULK = 200;

const allProfiles = (ctx: PCtx): Profile[] => [...ctx.opts.store.list(), ...ctx.opts.store.list({ trash: true })];
const folderErr = <T>(fn: () => T): T => { try { return fn(); } catch (e) { if (e instanceof FolderError) return bad(e.message); throw e; } };
const tagOf = (v: unknown, what = 'tag'): string => {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > 100 || CONTROL.test(v)) bad(`${what} must be 1-100 characters`);
  return (v as string).trim();
};
const itemError = (e: unknown): string => (e instanceof HttpError ? e.message : 'Failed');

function organizer(ctx: PCtx) {
  const profiles = ctx.opts.store.list();
  const tags = new Map<string, { tag: string; count: number }>();
  for (const p of profiles) for (const t of normalizeTags(p.tags ?? [])) { const k = t.toLowerCase(); const e = tags.get(k); if (e) e.count++; else tags.set(k, { tag: t, count: 1 }); }
  const colors = ctx.meta.data.tagColors;
  return {
    total: profiles.length,
    unfiled: profiles.filter((p) => !p.group).length,
    favorites: profiles.filter((p) => p.favorite).length,
    folders: listFolders(profiles.map((p) => p.group), ctx.meta.data.folders),
    tags: [...tags.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)).map((t) => ({ ...t, ...(colors[t.tag.toLowerCase()] ? { color: colors[t.tag.toLowerCase()] } : {}) })),
    statusColors: ctx.meta.data.statusColors,
    statuses: ctx.opts.statuses?.list() ?? [],
    views: ctx.meta.data.views,
  };
}

function setGroup(ctx: PCtx, p: Profile, group: string | undefined) {
  if ((p.group ?? '') === (group ?? '')) return;
  const next = ctx.opts.store.update(p.id, { group });
  ctx.record('group_changed', p.id, { before: p.group, after: next.group });
}

// ---------------- folders ----------------
async function foldersRoute(ctx: PCtx, req: Parameters<Route>[1], res: Parameters<Route>[2], parts: string[], method: string): Promise<boolean> {
  const sub = parts[1];
  if (parts.length === 1) { if (method === 'GET') { ctx.send(res, 200, { folders: organizer(ctx).folders }); return true; } return methodNotAllowed(); }
  if (parts.length !== 2) return false;
  if (method !== 'POST') return methodNotAllowed();
  const b = await ctx.needBody(req);
  const store = ctx.opts.store;
  const knownPaths = () => new Set(listFolders(allProfiles(ctx).map((p) => p.group), ctx.meta.data.folders).map((f) => f.path));
  const explicit = (path: string) => ctx.meta.data.folders.find((f) => f.path === path);
  const emojiOf = (v: unknown) => { if (v === null) return undefined; if (typeof v !== 'string' || !v || v.length > 8 || CONTROL.test(v)) bad('emoji must be 1-8 characters'); return v as string; };

  if (sub === 'create' || sub === 'update') {
    exact(b, ['path', 'color', 'emoji'], 'body');
    const path = folderErr(() => normalizeFolder(str(b, 'path', { min: 1, max: 200 })));
    if (sub === 'create') {
      if (knownPaths().has(path) && (explicit(path) || allProfiles(ctx).some((p) => p.group === path))) throw new HttpError(409, 'Folder already exists');
      if (ctx.meta.data.folders.length >= MAX_FOLDERS) bad(`Too many folders (max ${MAX_FOLDERS})`);
    }
    if (sub === 'update' && !knownPaths().has(path)) notFound('No such folder');
    let rec = explicit(path);
    if (!rec) { rec = { path }; ctx.meta.data.folders.push(rec); }
    if ('color' in b) { const c = colorOrNull(b.color); if (c) rec.color = c; else delete rec.color; }
    if ('emoji' in b) { const e = emojiOf(b.emoji); if (e) rec.emoji = e; else delete rec.emoji; }
    ctx.meta.save();
    ctx.send(res, sub === 'create' ? 201 : 200, { folders: organizer(ctx).folders });
    return true;
  }
  if (sub === 'rename') {
    exact(b, ['path', 'to'], 'body');
    const from = folderErr(() => normalizeFolder(str(b, 'path', { min: 1, max: 200 })));
    const to = folderErr(() => normalizeFolder(str(b, 'to', { min: 1, max: 200 })));
    const known = knownPaths();
    if (!known.has(from)) notFound('No such folder');
    if (from === to) bad('Nothing to rename');
    if (inFolder(to, from)) bad('A folder cannot be moved into itself');
    const hasChildren = [...known].some((k) => k.startsWith(from + '/'));
    if (hasChildren && to.includes('/')) bad('A folder with subfolders cannot become a subfolder (one level only)');
    if (known.has(to)) throw new HttpError(409, 'A folder with that name already exists');
    let moved = 0;
    for (const p of allProfiles(ctx)) if (p.group && inFolder(p.group, from)) { setGroup(ctx, p, rerootFolder(p.group, from, to)); moved++; }
    for (const f of ctx.meta.data.folders) if (inFolder(f.path, from)) f.path = rerootFolder(f.path, from, to);
    if (!explicit(to) && !allProfiles(ctx).some((p) => p.group === to)) ctx.meta.data.folders.push({ path: to });
    ctx.meta.save();
    ctx.send(res, 200, { moved, folders: organizer(ctx).folders });
    return true;
  }
  if (sub === 'delete') {
    exact(b, ['path'], 'body');
    const path = folderErr(() => normalizeFolder(str(b, 'path', { min: 1, max: 200 })));
    if (!knownPaths().has(path)) notFound('No such folder');
    let unfiled = 0;
    for (const p of allProfiles(ctx)) if (p.group && inFolder(p.group, path)) { setGroup(ctx, p, undefined); unfiled++; }
    ctx.meta.data.folders = ctx.meta.data.folders.filter((f) => !inFolder(f.path, path));
    ctx.meta.save();
    ctx.send(res, 200, { unfiled, folders: organizer(ctx).folders });
    return true;
  }
  if (sub === 'duplicate') {
    exact(b, ['path', 'to', ...DUP_KEYS.filter((k) => !['name', 'count', 'startCount', 'folder'].includes(k))], 'body');
    const from = folderErr(() => normalizeFolder(str(b, 'path', { min: 1, max: 200 })));
    const to = folderErr(() => normalizeFolder(str(b, 'to', { min: 1, max: 200 })));
    const known = knownPaths();
    if (!known.has(from)) notFound('No such folder');
    if (known.has(to)) throw new HttpError(409, 'A folder with that name already exists');
    if (inFolder(to, from) || inFolder(from, to)) bad('Source and target folders must be separate');
    const hasChildren = [...known].some((k) => k.startsWith(from + '/'));
    if (hasChildren && to.includes('/')) bad('A folder with subfolders cannot be cloned into a subfolder (one level only)');
    const srcs = store.list().filter((p) => p.group && inFolder(p.group, from));
    if (srcs.length > 200) bad('Folder has more than 200 profiles; clone it in parts');
    const o = parseDupOptions({ ...b, count: 1, folder: undefined, name: undefined }, false);
    const planned = srcs.map((p) => ({ p, d: copyData(ctx, p, { ...o, name: p.name, literal: true, copyFolder: true, folder: rerootFolder(p.group!, from, to) }, 0) }));
    const created = planned.map(({ d, p }) => { const c = store.create(d); ctx.record('created', c.id, { details: { name: c.name, duplicatedFrom: p.id } }); return c; });
    for (const f of ctx.meta.data.folders.filter((x) => inFolder(x.path, from))) ctx.meta.data.folders.push({ ...f, path: rerootFolder(f.path, from, to) });
    if (!ctx.meta.data.folders.some((f) => f.path === to)) ctx.meta.data.folders.push({ path: to });
    ctx.meta.save();
    ctx.send(res, 201, { created: created.length, profiles: created.map(ctx.maskP), folders: organizer(ctx).folders });
    return true;
  }
  return false;
}

// ---------------- tags ----------------
async function tagsRoute(ctx: PCtx, req: Parameters<Route>[1], res: Parameters<Route>[2], parts: string[], method: string): Promise<boolean> {
  if (parts.length === 1) { if (method === 'GET') { ctx.send(res, 200, { tags: organizer(ctx).tags }); return true; } return methodNotAllowed(); }
  if (parts.length !== 2) return false;
  if (method !== 'POST') return methodNotAllowed();
  const b = await ctx.needBody(req);
  const sub = parts[1];
  const colors = ctx.meta.data.tagColors;
  const rewrite = (match: string, replaceWith?: string) => {
    let n = 0;
    for (const p of allProfiles(ctx)) {
      const tags = p.tags ?? [];
      if (!tags.some((t) => t.toLowerCase() === match.toLowerCase())) continue;
      const next = normalizeTags(tags.flatMap((t) => (t.toLowerCase() === match.toLowerCase() ? (replaceWith ? [replaceWith] : []) : [t])));
      ctx.opts.store.update(p.id, { tags: next });
      ctx.record('tags_changed', p.id, { before: tags, after: next });
      n++;
    }
    return n;
  };
  if (sub === 'rename') {
    exact(b, ['from', 'to'], 'body');
    const from = tagOf(b.from, 'from'), to = tagOf(b.to, 'to');
    const merged = allProfiles(ctx).some((p) => (p.tags ?? []).some((t) => t.toLowerCase() === to.toLowerCase() && to.toLowerCase() !== from.toLowerCase()));
    const n = rewrite(from, to);
    if (colors[from.toLowerCase()] && from.toLowerCase() !== to.toLowerCase()) { if (!colors[to.toLowerCase()]) colors[to.toLowerCase()] = colors[from.toLowerCase()]!; delete colors[from.toLowerCase()]; }
    ctx.meta.save();
    ctx.send(res, 200, { updated: n, merged, tags: organizer(ctx).tags });
    return true;
  }
  if (sub === 'delete') {
    exact(b, ['tag'], 'body');
    const tag = tagOf(b.tag);
    const n = rewrite(tag);
    delete colors[tag.toLowerCase()];
    ctx.meta.save();
    ctx.send(res, 200, { updated: n, tags: organizer(ctx).tags });
    return true;
  }
  if (sub === 'color') {
    exact(b, ['tag', 'color'], 'body');
    const tag = tagOf(b.tag);
    const c = colorOrNull(b.color);
    if (c) colors[tag.toLowerCase()] = c; else delete colors[tag.toLowerCase()];
    ctx.meta.save();
    ctx.send(res, 200, { tags: organizer(ctx).tags });
    return true;
  }
  return false;
}

// ---------------- saved views ----------------
async function viewsRoute(ctx: PCtx, req: Parameters<Route>[1], res: Parameters<Route>[2], parts: string[], method: string): Promise<boolean> {
  const views = () => ctx.meta.data.views;
  if (parts.length === 1) {
    if (method === 'GET') { ctx.send(res, 200, { views: views() }); return true; }
    if (method !== 'POST') return methodNotAllowed();
    const b = await ctx.needBody(req);
    exact(b, ['name', 'config'], 'body');
    const name = str(b, 'name', { min: 1, max: 60 })!.trim();
    if (!name || CONTROL.test(name)) bad('name must be 1-60 characters');
    if (!b.config || typeof b.config !== 'object' || Array.isArray(b.config)) bad('config must be an object');
    const json = JSON.stringify(b.config);
    if (json.length > 4096) bad('config is too large (max 4096 bytes)');
    const config = JSON.parse(json) as Record<string, unknown>;
    const cur = views().find((v) => v.name.toLowerCase() === name.toLowerCase());
    if (cur) { cur.name = name; cur.config = config; }
    else {
      if (views().length >= MAX_VIEWS) bad(`Too many saved views (max ${MAX_VIEWS})`);
      views().push({ id: randomUUID(), name, config, createdAt: Date.now() });
    }
    ctx.meta.save();
    ctx.send(res, cur ? 200 : 201, { views: views() });
    return true;
  }
  if (parts.length === 2 && method === 'DELETE') {
    const id = parts[1]!;
    if (!views().some((v) => v.id === id)) notFound('No such view');
    ctx.meta.data.views = views().filter((v) => v.id !== id);
    ctx.meta.save();
    ctx.send(res, 200, { views: views() });
    return true;
  }
  return parts.length === 2 ? methodNotAllowed() : false;
}

// ---------------- bulk ----------------
const BULK_OPS = ['move', 'tags-add', 'tags-remove', 'tags-set', 'status', 'notes', 'preset', 'window-mode', 'color', 'favorite', 'pinned', 'proxy-clear', 'trash', 'restore'] as const;
type BulkOp = (typeof BULK_OPS)[number];

function applyOp(ctx: PCtx, p: Profile, op: BulkOp, b: O): void {
  const store = ctx.opts.store;
  const patch = (obj: O) => {
    const checked = validateProfileData(obj, true, ctx.features.profileDeps());
    return store.update(p.id, checked);
  };
  switch (op) {
    case 'move': {
      if (p.deletedAt) throw new HttpError(409, 'Profile is in the trash');
      const f = b.folder === null || b.folder === '' ? undefined : folderErr(() => normalizeFolder(b.folder));
      setGroup(ctx, p, f);
      return;
    }
    case 'tags-add': case 'tags-remove': case 'tags-set': {
      const tags = (b.tags as string[]).map((t) => tagOf(t));
      const cur = p.tags ?? [];
      const rm = new Set(tags.map((t) => t.toLowerCase()));
      const next = op === 'tags-add' ? normalizeTags([...cur, ...tags]) : op === 'tags-remove' ? cur.filter((t) => !rm.has(t.toLowerCase())) : normalizeTags(tags);
      if (JSON.stringify(next) === JSON.stringify(cur)) return;
      store.update(p.id, validateProfileData({ tags: next }, true));
      ctx.record('tags_changed', p.id, { before: cur, after: next });
      return;
    }
    case 'status': { const next = patch({ status: b.status === '' ? null : b.status }); ctx.record('status_changed', p.id, { before: p.status, after: next.status }); return; }
    case 'notes': {
      const text = (b.notes as string) ?? '';
      const mode = (b.notesMode as string | undefined) ?? 'set';
      const notes = mode === 'append' ? (p.notes ? p.notes + '\n' : '') + text : text;
      if (notes.length > 20000) throw new HttpError(400, 'notes is too long');
      patch({ notes });
      ctx.record('notes_changed', p.id, { details: { length: notes.length } });
      return;
    }
    case 'preset': {
      const pr = getPreset(String(b.preset));
      if (!pr) throw new HttpError(400, 'Unknown preset');
      // New hardware identity, same seed. Network-derived settings the user chose are kept; hardware overrides are reset to the preset.
      const keep = ['timezone', 'languages', 'geolocation', 'webrtc'] as const;
      const fp: Record<string, unknown> = { seed: p.fingerprint.seed, os: pr.os, preset: pr.id };
      for (const k of keep) if ((p.fingerprint as unknown as Record<string, unknown>)[k] !== undefined) fp[k] = (p.fingerprint as unknown as Record<string, unknown>)[k];
      patch({ fingerprint: fp });
      return;
    }
    case 'window-mode': patch({ windowMode: b.windowMode }); return;
    case 'color': patch({ color: b.color }); return;
    case 'favorite': case 'pinned': store.setOrganize(p.id, { [op]: b.value === true }); return;
    case 'proxy-clear': {
      if (!p.proxy) return;
      store.update(p.id, { proxy: undefined });
      ctx.record('proxy_changed', p.id, { details: { cleared: true } });
      return;
    }
    case 'trash': {
      if (p.deletedAt) return;
      if (ctx.opts.launcher.busy(p.id)) throw new HttpError(409, 'Profile is running; stop it first');
      store.trash(p.id); ctx.record('trashed', p.id);
      return;
    }
    case 'restore': {
      if (!p.deletedAt) return;
      store.restore(p.id); ctx.record('restored', p.id);
      return;
    }
  }
}

async function bulkRoute(ctx: PCtx, req: Parameters<Route>[1], res: Parameters<Route>[2]): Promise<void> {
  const b = await ctx.needBody(req);
  exact(b, ['ids', 'op', 'folder', 'tags', 'status', 'notes', 'notesMode', 'preset', 'windowMode', 'color', 'value'], 'body');
  const ids = idList(b, 'ids', MAX_BULK);
  const op = oneOf(b, 'op', BULK_OPS, false)!;
  // Validate op arguments once, up front (one clear 400 instead of N identical item errors).
  if (op === 'move' && !('folder' in b)) bad('folder is required (null to unfile)');
  if (op === 'move' && b.folder !== null && b.folder !== '') folderErr(() => normalizeFolder(b.folder));
  if (op.startsWith('tags-')) { const t = arr(b, 'tags', { max: 100 }); if (!t) bad('tags is required'); (t as unknown[]).forEach((x) => tagOf(x)); }
  if (op === 'status' && !('status' in b)) bad('status is required (null to clear)');
  if (op === 'notes') { str(b, 'notes', { max: 20000 }); oneOf(b, 'notesMode', ['set', 'append'] as const); }
  if (op === 'preset') { if (typeof b.preset !== 'string' || !getPreset(b.preset)) bad('preset is not a known preset id'); }
  if (op === 'window-mode') oneOf(b, 'windowMode', ['natural', 'emulated'] as const, false);
  if (op === 'color') { if (b.color !== null) colorOrNull(b.color); }
  if ((op === 'favorite' || op === 'pinned') && bool(b, 'value') === undefined) bad('value (boolean) is required');
  const results = ids.map((id) => {
    const p = ctx.opts.store.get(id);
    if (!p) return { id, ok: false, error: 'No such profile' };
    try { applyOp(ctx, p, op, b); return { id, ok: true }; } catch (e) { return { id, ok: false, error: itemError(e) }; }
  });
  ctx.send(res, 200, { op, results, ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length });
}

/** Start/stop several profiles in ONE call (so a folder-wide launch does not burn the per-minute request budget). */
async function bulkRunRoute(ctx: PCtx, req: Parameters<Route>[1], res: Parameters<Route>[2]): Promise<void> {
  const b = await ctx.needBody(req);
  exact(b, ['ids', 'action', 'headless'], 'body');
  const ids = idList(b, 'ids', 20);
  const action = oneOf(b, 'action', ['start', 'stop'] as const, false)!;
  const headless = bool(b, 'headless') === true;
  const store = ctx.opts.store, launcher = ctx.opts.launcher;
  const results = await Promise.all(ids.map(async (id) => {
    const p = store.get(id);
    if (!p) return { id, ok: false, error: 'No such profile' };
    try {
      if (action === 'stop') {
        ctx.features.abortProfile(id);
        const was = await launcher.stop(id);
        if (was) ctx.record('stopped', id);
        return { id, ok: true, wasRunning: was };
      }
      if (p.deletedAt) return { id, ok: false, error: 'Profile is in the trash' };
      if (p.passwordProtected) return { id, ok: false, code: 'locked', error: 'Password protected: start it individually' };
      const i = await ctx.features.startQueued(() => launcher.start(id, { headless }));
      ctx.record('started', id, { details: { headless } });
      store.recordLaunch(id);
      return { id, ok: true, ...(i.warnings?.length ? { warnings: i.warnings.map((w: { code?: string }) => w.code ?? 'warning') } : {}) };
    } catch (e) {
      if (e instanceof LauncherError) return { id, ok: false, code: e.code, error: launcherHttpError(e).message };
      return { id, ok: false, error: itemError(e) };
    }
  }));
  ctx.send(res, 200, { action, results, ok: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length });
}

export const organizeRoute: Route = async (ctx, req, res, _url, parts, method) => {
  const [r1, r2, r3] = parts;
  switch (r1) {
    case 'organizer':
      if (parts.length !== 1) return false;
      if (method !== 'GET') return methodNotAllowed();
      ctx.send(res, 200, organizer(ctx)); return true;
    case 'folders': return foldersRoute(ctx, req, res, parts, method);
    case 'tags': return tagsRoute(ctx, req, res, parts, method);
    case 'views': return viewsRoute(ctx, req, res, parts, method);
    case 'status-colors': {
      if (parts.length !== 1) return false;
      if (method === 'GET') { ctx.send(res, 200, { statusColors: ctx.meta.data.statusColors }); return true; }
      if (method !== 'POST') return methodNotAllowed();
      const b = await ctx.needBody(req);
      exact(b, ['status', 'color'], 'body');
      const status = str(b, 'status', { min: 1, max: 40 })!;
      if (ctx.opts.statuses && !ctx.opts.statuses.has(status)) bad('Unknown status');
      const c = colorOrNull(b.color);
      if (c) ctx.meta.data.statusColors[status] = c; else delete ctx.meta.data.statusColors[status];
      ctx.meta.save();
      ctx.send(res, 200, { statusColors: ctx.meta.data.statusColors });
      return true;
    }
    case 'profiles': {
      if (r2 === 'bulk' && parts.length === 2) { if (method !== 'POST') return methodNotAllowed(); await bulkRoute(ctx, req, res); return true; }
      if (r2 === 'bulk-run' && parts.length === 2) { if (method !== 'POST') return methodNotAllowed(); await bulkRunRoute(ctx, req, res); return true; }
      if (parts.length === 3 && r2 && UUID.test(r2) && (r3 === 'meta' || r3 === 'touch')) {
        if (method !== 'POST') return methodNotAllowed();
        const b = await ctx.needBody(req);
        const p = ctx.requireProfile(r2);
        if (r3 === 'touch') { exact(b, [], 'body'); ctx.opts.store.recordLaunch(p.id); ctx.send(res, 200, ctx.maskP(ctx.opts.store.get(p.id)!)); return true; }
        exact(b, ['favorite', 'pinned'], 'body');
        const flags: { favorite?: boolean; pinned?: boolean } = {};
        for (const k of ['favorite', 'pinned'] as const) if (k in b) { if (typeof b[k] !== 'boolean') bad(`${k} must be a boolean`); flags[k] = b[k] as boolean; }
        ctx.send(res, 200, ctx.maskP(ctx.opts.store.setOrganize(p.id, flags)));
        return true;
      }
      return false;
    }
  }
  return false;
};
