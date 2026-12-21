import { randomInt, randomUUID } from 'node:crypto';
import type { Profile, ProfileData } from '../../store/profileStore.js';
import type { ProxyConfig } from '../../engine/adapter.js';
import { applyTemplate, TemplateError } from '../../data/templates.js';
import { MacroError } from '../../data/macros.js';
import { FolderError, normalizeFolder } from '../../data/folders.js';
import { MAX_FOLDERS } from '../../data/profileMeta.js';
import {
  BulkCountryError, COUNTRIES, MAX_BULK_PROFILES, classifyCountry, entryCountries, findDuplicateIps, planBulkCountry, normalizeIp,
  type LibEntry, type Plan, type PlanRow, type ProxyIdent, type VerifyRecord,
} from '../../data/bulkCountry.js';
import { HttpError } from '../http.js';
import { arr, bad, bool, exact, int, obj, oneOf, str, validateProfileData, type O } from '../validate.js';
import { idList, methodNotAllowed, UUID, type PCtx, type Route } from './common.js';

/**
 * Bulk profiles by country (docs/BULK-COUNTRY.md).
 *   GET  /v1/profiles/bulk-country/countries   built-in country table + how many library proxies are labelled / unused per country
 *   POST /v1/profiles/bulk-country/plan        preview rows (nothing is created); also the shortfall + static duplicate-endpoint warnings
 *   POST /v1/profiles/bulk-country/create      re-plans server side, then creates each profile on its own (per-profile results)
 *   POST /v1/profiles/bulk-country/verify      exit lookup THROUGH each profile's proxy (launches nothing): country + exit IP + duplicate IPs
 *   GET  /v1/profiles/bulk-country/status      every profile created by this feature with its last verification snapshot
 * Audit entries hold counts only: never names, personas, proxy hosts or credentials.
 */
const BODY_MAX = 512 * 1024;
const PLAN_KEYS = ['countries', 'nameTemplate', 'pad', 'startAt', 'personas', 'baseTemplateId', 'os', 'preset', 'shareProxies', 'allowNoProxy', 'spreadTimezones', 'createFolders', 'folderParent'] as const;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/; // eslint-disable-line no-control-regex
const VERIFY_CONCURRENCY = 4;
const VERIFY_BUDGET_MS = 240_000; // below the ~5 min client timeout; profiles not reached are reported as unchecked (time_budget)

const allProfiles = (ctx: PCtx): Profile[] => [...ctx.opts.store.list(), ...ctx.opts.store.list({ trash: true })];
const libView = (ctx: PCtx): LibEntry[] => ctx.meta.data.proxies.map((x) => ({
  id: x.id, name: x.name, type: x.proxy.type, host: x.proxy.host, port: x.proxy.port, ...(x.proxy.username ? { username: x.proxy.username } : {}), tags: x.tags,
  ...(x.country ? { country: x.country } : {}), ...(x.lastCheck?.country ? { checkedCountry: x.lastCheck.country } : {}), ...(x.lastCheck ? { checkedOk: x.lastCheck.ok } : {}),
}));
const takenOf = (ctx: PCtx): ProxyIdent[] => allProfiles(ctx).filter((p) => p.proxy).map((p) => ({ type: p.proxy!.type, host: p.proxy!.host, port: p.proxy!.port, ...(p.proxy!.username ? { username: p.proxy!.username } : {}) }));
const wrap = <T,>(fn: () => T): T => { try { return fn(); } catch (e) { if (e instanceof BulkCountryError || e instanceof FolderError) return bad(e.message); throw e; } };

interface Parsed { input: Parameters<typeof planBulkCountry>[0]; baseTemplateId?: string; os?: 'windows' | 'macos' | 'linux'; preset?: string; createFolders: boolean; folderParent?: string }

function parseBody(ctx: PCtx, b: O, extra: readonly string[] = []): Parsed {
  exact(b, [...PLAN_KEYS, ...extra], 'body');
  const list = arr(b, 'countries', { max: 60, min: 1, optional: false })!;
  const countries = list.map((c, i) => {
    const o = obj(c, `countries[${i}]`); exact(o, ['code', 'count'], `countries[${i}]`);
    return { code: str(o, 'code', { min: 2, max: 2 })!.toUpperCase(), count: int(o, 'count', { min: 1, max: MAX_BULK_PROFILES })! };
  });
  const personas = b.personas === undefined ? undefined : wrap(() => { if (!Array.isArray(b.personas)) bad('personas must be an array of names'); return (b.personas as unknown[]).map((p) => (typeof p === 'string' ? p : bad('personas must be an array of names'))); });
  const folderParent = b.folderParent === undefined ? undefined : wrap(() => { const f = normalizeFolder(b.folderParent); if (f.includes('/')) bad('folderParent must be a single folder name'); return f; });
  const input = {
    countries,
    ...(b.nameTemplate !== undefined ? { nameTemplate: str(b, 'nameTemplate', { min: 1, max: 120 })! } : {}),
    ...(b.pad !== undefined ? { pad: int(b, 'pad', { min: 0, max: 6 })! } : {}),
    ...(b.startAt !== undefined ? { startAt: int(b, 'startAt', { min: 0, max: 1_000_000 })! } : {}),
    ...(personas ? { personas } : {}),
    shareProxies: bool(b, 'shareProxies') === true, allowNoProxy: bool(b, 'allowNoProxy') === true, spreadTimezones: bool(b, 'spreadTimezones') === true,
    folders: bool(b, 'createFolders') === true, ...(folderParent ? { folderParent } : {}),
    existingNames: allProfiles(ctx).map((p) => p.name), library: libView(ctx), taken: takenOf(ctx),
  };
  const baseTemplateId = str(b, 'baseTemplateId', { optional: true, min: 1, max: 100 });
  const os = oneOf(b, 'os', ['windows', 'macos', 'linux'] as const);
  const preset = str(b, 'preset', { optional: true, min: 1, max: 64 });
  return { input, ...(baseTemplateId ? { baseTemplateId } : {}), ...(os ? { os } : {}), ...(preset ? { preset } : {}), createFolders: input.folders === true, ...(folderParent ? { folderParent } : {}) };
}

const planOf = (p: Parsed): Plan => wrap(() => planBulkCountry(p.input));
const planAudit = (plan: Plan) => ({ countries: plan.countries.length, profiles: plan.summary.total, ready: plan.summary.ready, withoutProxy: plan.summary.noProxy, refused: plan.summary.refused, shared: plan.summary.shared, shortfall: plan.countries.reduce((a, c) => a + c.shortfall, 0) });

function ensureFolder(ctx: PCtx, path: string): boolean {
  const norm = wrap(() => normalizeFolder(path));
  if (ctx.meta.data.folders.some((f) => f.path === norm)) return false;
  if (ctx.meta.data.folders.length >= MAX_FOLDERS) bad(`Too many folders (max ${MAX_FOLDERS})`);
  ctx.meta.data.folders.push({ path: norm });
  return true;
}

/** Profile payload for one plan row: base template (if any) + country locale + the planned library proxy. Validated like POST /v1/profiles. */
function buildProfile(ctx: PCtx, p: Parsed, row: PlanRow, batchId: string, now: number): { data: ProfileData } {
  const lib = row.proxy ? ctx.meta.data.proxies.find((x) => x.id === row.proxy!.libraryId) : undefined;
  if (row.proxy && !lib) throw new HttpError(409, 'A planned proxy is no longer in the library');
  let tags: string[] = [], notes: string | undefined, group: string | undefined, startPages: string[] | undefined, fpBase: O = {};
  if (p.baseTemplateId) {
    const t = ctx.features.state.templates.get(p.baseTemplateId);
    if (!t) throw new HttpError(404, 'No such template');
    // the template's own proxy/group are NOT used: the proxy comes from the library, the folder from the country
    const { data, startTabs } = applyTemplate(t, { name: row.name });
    tags = [...data.tags]; notes = data.notes; group = data.group; if (startTabs.length) startPages = startTabs;
    const { seed: _s, ...rest } = data.fingerprint as unknown as O; fpBase = rest;
  }
  if (row.persona) notes = notes ? `Persona: ${row.persona}\n${notes}` : `Persona: ${row.persona}`;
  if (!tags.includes(row.country)) tags.push(row.country);
  if (p.createFolders && row.folder) group = row.folder;
  const fp: O = { ...fpBase, seed: randomInt(1, 2 ** 31 - 1) };
  if (p.os) fp.os = p.os;
  if (p.preset) { fp.preset = p.preset; if (!p.os) delete fp.os; }
  else if (fp.os === undefined) fp.os = 'windows';
  // Locale defaults live in the fingerprint (not in fingerprintOverrides) so geo-sync at launch (the real exit IP) still wins.
  fp.timezone = row.locale.timezone; fp.languages = row.locale.languages; fp.geolocation = row.locale.geolocation;
  const body: O = { name: row.name, tags, fingerprint: fp, ...(notes ? { notes } : {}), ...(group ? { group } : {}), ...(startPages ? { startPages } : {}), ...(lib ? { proxy: lib.proxy } : {}) };
  const data = validateProfileData(body, false, ctx.features.profileDeps()) as ProfileData;
  data.bulkCountry = {
    country: row.country, batchId, createdAt: now,
    ...(row.proxy ? { proxyLabel: row.proxy.label } : { noProxy: true }), ...(row.proxy?.shared ? { sharedProxy: true } : {}),
  };
  return { data };
}

// ---------------- verification ----------------

interface VerifyItem { profileId: string; name: string; country?: string; countryStatus: VerifyRecord['countryStatus']; ipStatus: VerifyRecord['ipStatus']; exitIp?: string; exitCountry?: string; sharedWith?: string[]; error?: string; at: number }

async function verifyProfiles(ctx: PCtx, ids: string[]): Promise<{ results: VerifyItem[]; neighboursUpdated: number }> {
  const lookup = ctx.opts.bulkCountry?.geoLookup;
  if (!lookup) throw new HttpError(409, 'Exit-country verification is unavailable: the geo lookup is turned off (ABX_GEO_MATCH=0)');
  const store = ctx.opts.store;
  const profiles = ids.map((id) => store.get(id)).filter((p): p is Profile => !!p && !p.deletedAt);
  const deadline = Date.now() + (ctx.opts.bulkCountry?.verifyBudgetMs ?? VERIFY_BUDGET_MS);
  const out = new Map<string, VerifyItem>();
  let cursor = 0;
  const work = async () => {
    for (;;) {
      const p = profiles[cursor++];
      if (!p) return;
      const it: VerifyItem = { profileId: p.id, name: p.name, ...(p.bulkCountry?.country ? { country: p.bulkCountry.country } : {}), countryStatus: 'unchecked', ipStatus: 'unchecked', at: Date.now() };
      out.set(p.id, it);
      if (!p.proxy) { it.error = 'no_proxy'; continue; }
      if (Date.now() > deadline) { it.error = 'time_budget'; continue; } // never hold one request for minutes: the rest stays unchecked, re-run for them
      let pinned: ProxyConfig | undefined;
      try { pinned = await ctx.guardProxy(p.proxy); } catch { pinned = undefined; }
      if (!pinned) { it.error = 'proxy_blocked'; continue; }
      try {
        lookup.invalidate?.(pinned);
        const r = await lookup(pinned);
        it.exitIp = r.ip; it.exitCountry = String(r.country).toUpperCase();
        it.countryStatus = classifyCountry(it.country, it.exitCountry);
        if (!it.country) it.error = 'no_intended_country';
      } catch { it.error = 'lookup_failed'; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(VERIFY_CONCURRENCY, profiles.length) }, work));

  // One IP per profile: compare against this call AND every other live profile's last known exit IP (verification snapshot, else the proxy check).
  const holders: Array<{ id: string; name: string; ip: string }> = [];
  for (const p of allProfiles(ctx)) {
    const fresh = out.get(p.id);
    const ip = fresh ? fresh.exitIp : (p.bulkCountry?.verify?.exitIp ?? (p.proxyCheck?.ok ? p.proxyCheck.exitIp : undefined));
    if (ip) holders.push({ id: p.id, name: p.name, ip });
  }
  const dups = findDuplicateIps(holders);
  for (const it of out.values()) {
    if (it.exitIp) { const w = dups.get(it.profileId); it.ipStatus = w ? 'duplicate' : 'unique'; if (w) it.sharedWith = w; }
    const prev = store.get(it.profileId);
    if (prev?.bulkCountry) {
      const v: VerifyRecord = { at: it.at, countryStatus: it.countryStatus, ipStatus: it.ipStatus, ...(it.exitIp ? { exitIp: it.exitIp } : {}), ...(it.exitCountry ? { exitCountry: it.exitCountry } : {}), ...(it.sharedWith ? { sharedWith: it.sharedWith } : {}), ...(it.error && it.error !== 'no_intended_country' ? { error: it.error } : {}) };
      store.update(it.profileId, { bulkCountry: { ...prev.bulkCountry, verify: v } });
    }
  }
  // profiles outside this call whose sharing status changed (a partner moved to another IP, or a new one joined their IP)
  let neighboursUpdated = 0;
  for (const p of store.list()) {
    if (out.has(p.id) || !p.bulkCountry?.verify?.exitIp) continue;
    const w = dups.get(p.id);
    const want: VerifyRecord['ipStatus'] = w ? 'duplicate' : 'unique';
    const cur = p.bulkCountry.verify;
    if (cur.ipStatus !== want || JSON.stringify(cur.sharedWith ?? []) !== JSON.stringify(w ?? [])) {
      const { sharedWith: _drop, ...keep } = cur;
      store.update(p.id, { bulkCountry: { ...p.bulkCountry, verify: { ...keep, ipStatus: want, ...(w ? { sharedWith: w } : {}) } } });
      neighboursUpdated++;
    }
  }
  const results = ids.map((id) => out.get(id)).filter((x): x is VerifyItem => !!x);
  ctx.opts.audit?.record('bulkcountry.verify', {
    count: results.length, verified: results.filter((r) => r.countryStatus === 'verified').length, mismatch: results.filter((r) => r.countryStatus === 'mismatch').length,
    unchecked: results.filter((r) => r.countryStatus === 'unchecked').length, duplicate: results.filter((r) => r.ipStatus === 'duplicate').length, neighboursUpdated,
  });
  void normalizeIp;
  return { results, neighboursUpdated };
}

// ---------------- route ----------------

export const bulkCountryRoute: Route = async (ctx, req, res, _url, parts, method) => {
  if (parts[0] !== 'profiles' || parts[1] !== 'bulk-country' || parts.length !== 3) return false;
  const sub = parts[2];
  const store = ctx.opts.store;

  if (sub === 'countries') {
    if (method !== 'GET') return methodNotAllowed();
    const lib = libView(ctx);
    const takenKeys = new Set(takenOf(ctx).map((t) => `${t.type}|${t.host.toLowerCase()}|${t.port}|${t.username ?? ''}`));
    ctx.send(res, 200, {
      countries: COUNTRIES.map((c) => {
        const mine = lib.filter((e) => entryCountries(e).includes(c.code));
        return { code: c.code, name: c.name, timezones: c.timezones, languages: c.languages, acceptLanguage: c.acceptLanguage, geolocation: c.geolocation, proxies: { labelled: mine.length, unused: mine.filter((e) => !takenKeys.has(`${e.type}|${e.host.toLowerCase()}|${e.port}|${e.username ?? ''}`)).length } };
      }),
      maxProfiles: MAX_BULK_PROFILES,
    });
    return true;
  }
  if (sub === 'status') {
    if (method !== 'GET') return methodNotAllowed();
    const batch = _url.searchParams.get('batchId');
    const items = store.list().filter((p) => p.bulkCountry && (!batch || p.bulkCountry.batchId === batch)).map((p) => ({ profileId: p.id, name: p.name, ...p.bulkCountry! }));
    ctx.send(res, 200, { profiles: items, total: items.length });
    return true;
  }
  if (method !== 'POST') return methodNotAllowed();

  if (sub === 'plan') {
    const b = await ctx.needBody(req, BODY_MAX);
    const parsed = parseBody(ctx, b);
    if (parsed.baseTemplateId && !ctx.features.state.templates.get(parsed.baseTemplateId)) throw new HttpError(404, 'No such template');
    const plan = planOf(parsed);
    ctx.opts.audit?.record('bulkcountry.plan', planAudit(plan));
    ctx.send(res, 200, plan);
    return true;
  }

  if (sub === 'create') {
    const b = await ctx.needBody(req, BODY_MAX);
    const parsed = parseBody(ctx, b, ['verify']);
    const wantVerify = bool(b, 'verify') === true;
    if (parsed.baseTemplateId && !ctx.features.state.templates.get(parsed.baseTemplateId)) throw new HttpError(404, 'No such template');
    // Re-plan NOW (never trust rows from the client). Everything from here to the end of the loop is synchronous, so two concurrent
    // calls can never take the same proxy or the same name.
    const plan = planOf(parsed);
    const batchId = randomUUID(), now = Date.now();
    const results: Array<Record<string, unknown>> = [];
    const createdIds: string[] = [];
    const foldersMade: string[] = [];
    for (const row of plan.rows) {
      const base = { index: row.index, name: row.name, country: row.country, ...(row.persona ? { persona: row.persona } : {}), ...(row.proxy ? { proxyLabel: row.proxy.label } : {}), ...(row.proxy?.shared ? { sharedProxy: true } : {}) };
      if (row.status === 'refused') { results.push({ ...base, ok: false, status: 'refused', reason: row.reason, ipStatus: 'unchecked' }); continue; }
      let made: Profile | undefined;
      try {
        const { data } = buildProfile(ctx, parsed, row, batchId, now);
        if (parsed.createFolders && row.folder && data.group === row.folder && ensureFolder(ctx, row.folder)) foldersMade.push(row.folder);
        made = store.create(data);
        try { ctx.record('created', made.id, { details: { name: made.name, bulkCountry: row.country } }); } catch { /* history never fails a request */ }
        createdIds.push(made.id);
        results.push({ ...base, ok: true, id: made.id, status: row.status === 'no_proxy' ? 'created_no_proxy' : 'created', ipStatus: row.proxy?.shared ? 'shared' : 'unchecked' });
      } catch (e) {
        if (made) { try { store.purge(made.id); } catch { /* best effort rollback */ } createdIds.splice(createdIds.indexOf(made.id), 1); }
        results.push({ ...base, ok: false, status: 'failed', error: e instanceof HttpError || e instanceof TemplateError || e instanceof MacroError ? e.message : 'Could not create profile', ipStatus: 'unchecked' });
      }
    }
    if (foldersMade.length) ctx.meta.save();
    const created = results.filter((r) => r.ok).length;
    ctx.opts.audit?.record('bulkcountry.create', { batchId, requested: plan.rows.length, created, withoutProxy: results.filter((r) => r.status === 'created_no_proxy').length, refused: results.filter((r) => r.status === 'refused').length, failed: results.filter((r) => r.status === 'failed').length, countries: plan.countries.length, sharedProxies: plan.summary.shared });
    let warnings = plan.warnings.map((w) => w.message);
    if (wantVerify && createdIds.length) {
      if (!ctx.opts.bulkCountry?.geoLookup) warnings = [...warnings, 'Exit-country verification is unavailable (geo lookup turned off).'];
      else {
        const v = await verifyProfiles(ctx, createdIds);
        for (const r of results) {
          const it = v.results.find((x) => x.profileId === r.id);
          if (it) Object.assign(r, { countryStatus: it.countryStatus, ipStatus: it.ipStatus, ...(it.exitIp ? { exitIp: it.exitIp } : {}), ...(it.exitCountry ? { exitCountry: it.exitCountry } : {}), ...(it.sharedWith ? { sharedWith: it.sharedWith } : {}), ...(it.error ? { verifyError: it.error } : {}) });
        }
      }
    }
    const failedN = results.filter((r) => r.status === 'failed').length;
    const firstFail = results.find((r) => r.status === 'failed')?.error;
    ctx.send(res, created ? 201 : 409, { ...(created ? {} : { error: `Nothing was created: ${results.length - failedN} refused, ${failedN} failed. ${[...warnings, ...(firstFail ? [String(firstFail)] : [])].join(' ').slice(0, 500)}`.trim() }), batchId, requested: plan.rows.length, created, refused: results.filter((r) => r.status === 'refused').length, failed: results.filter((r) => r.status === 'failed').length, folders: foldersMade, results, warnings, countries: plan.countries });
    return true;
  }

  if (sub === 'verify') {
    const b = await ctx.needBody(req);
    exact(b, ['profileIds', 'batchId', 'all'], 'body');
    const sel = [b.profileIds, b.batchId, b.all].filter((x) => x !== undefined).length;
    if (sel !== 1) bad('Provide exactly one of profileIds, batchId or all');
    let ids: string[];
    if (b.profileIds !== undefined) { ids = idList(b, 'profileIds', MAX_BULK_PROFILES); for (const id of ids) ctx.requireProfile(id); }
    else if (b.batchId !== undefined) { const bid = str(b, 'batchId', { min: 1, max: 100 })!; ids = store.list().filter((p) => p.bulkCountry?.batchId === bid).map((p) => p.id); }
    else { if (b.all !== true) bad('all must be true'); ids = store.list().filter((p) => p.bulkCountry).map((p) => p.id); }
    if (ids.length > MAX_BULK_PROFILES) bad(`At most ${MAX_BULK_PROFILES} profiles per call`);
    if (ids.some((id) => !UUID.test(id))) bad('Invalid profile id');
    const v = await verifyProfiles(ctx, ids);
    ctx.send(res, 200, v);
    return true;
  }
  void CONTROL;
  return false;
};
