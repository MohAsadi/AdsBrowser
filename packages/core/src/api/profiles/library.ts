import { randomInt, randomUUID } from 'node:crypto';
import type { ProxyConfig } from '../../engine/adapter.js';
import { checkProxies } from '../../proxy/check.js';
import { formatProxy, parseProxyList } from '../../proxy/parse.js';
import { detectDelimiter, parseDelimited } from '../../data/bulkImport.js';
import { MAX_LIBRARY, type LibraryProxy } from '../../data/profileMeta.js';
import { normalizeTags } from '../../data/organize.js';
import { HttpError } from '../http.js';
import { bad, bool, exact, int, maskProxy, oneOf, proxyFromInput, proxyReason, str, strArr, type O } from '../validate.js';
import { CHECK_BLOCKED, CHECK_FAILED, idList, methodNotAllowed, notFound, proxyKey, type PCtx, type Route } from './common.js';

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/; // eslint-disable-line no-control-regex
const MODES = ['oneToOne', 'roundRobin', 'random', 'everyN'] as const;

function usage(ctx: PCtx): Map<string, number> {
  const m = new Map<string, number>();
  for (const p of ctx.opts.store.list()) if (p.proxy) m.set(proxyKey(p.proxy), (m.get(proxyKey(p.proxy)) ?? 0) + 1);
  return m;
}

/** Library entry as the API shows it: NO credentials (only hasAuth). */
function view(ctx: PCtx, it: LibraryProxy, use: Map<string, number>) {
  const rot = [...(ctx.features.state.rotations.values() as Iterable<{ id: string; proxy?: { host: string; port: number }; intervalSec?: number }>)]
    .find((r) => r.proxy && r.proxy.host === it.proxy.host.toLowerCase() && r.proxy.port === it.proxy.port);
  const n = use.get(proxyKey(it.proxy)) ?? 0;
  return {
    id: it.id, name: it.name, type: it.proxy.type, host: it.proxy.host, port: it.proxy.port, hasAuth: !!it.proxy.username,
    tags: it.tags, ...(it.notes ? { notes: it.notes } : {}), ...(it.country ? { country: it.country } : {}), ...(it.isp ? { isp: it.isp } : {}),
    createdAt: it.createdAt, ...(it.lastCheck ? { lastCheck: it.lastCheck } : {}), usageCount: n, inUse: n > 0,
    ...(rot ? { rotation: { id: rot.id, ...(rot.intervalSec ? { intervalSec: rot.intervalSec } : {}) } } : {}),
  };
}

const text = (v: unknown, what: string, max: number): string | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > max || CONTROL.test(v)) bad(`${what} must be a string (max ${max})`);
  return (v as string).trim() || undefined;
};
const tagsOf = (v: unknown): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 50 || v.some((t) => typeof t !== 'string' || !t.trim() || t.length > 60 || CONTROL.test(t))) bad('tags must be string[] (max 50 tags of 60 chars)');
  return normalizeTags(v as string[]);
};

interface Parsed { line: number; name?: string; proxy: ProxyConfig; tags: string[]; country?: string; isp?: string; notes?: string }

/** CSV with a header (name,proxy | type,host,port,username,password, tags,country,isp,notes) or plain proxy lines. */
export function parseLibraryText(src: string): { items: Parsed[]; errors: Array<{ line: number; error: string }> } {
  const items: Parsed[] = [], errors: Array<{ line: number; error: string }> = [];
  const lines = src.replace(/^﻿/, '');
  const recs = parseDelimited(lines, detectDelimiter(lines));
  const head = recs[0]?.cells.map((c) => c.toLowerCase().replace(/[^a-z]/g, '')) ?? [];
  const isCsv = head.includes('proxy') || (head.includes('host') && head.includes('port'));
  if (!isCsv) {
    const r = parseProxyList(src);
    for (const l of r.lines) { if (l.proxy) items.push({ line: l.line, proxy: l.proxy, tags: [] }); else if (l.error) errors.push({ line: l.line, error: `Invalid proxy (${proxyReason(l.error)})` }); }
    return { items, errors };
  }
  const col = (n: string) => head.indexOf(n);
  for (const rec of recs.slice(1)) {
    const get = (n: string) => { const i = col(n); return i < 0 ? '' : (rec.cells[i] ?? '').trim(); };
    const raw = col('proxy') >= 0 ? get('proxy') : { type: get('type') || 'http', host: get('host'), port: Number(get('port')), ...(get('username') ? { username: get('username') } : {}), ...(get('password') ? { password: get('password') } : {}) };
    const r = proxyFromInput(raw);
    if ('error' in r) { errors.push({ line: rec.line, error: r.error }); continue; }
    items.push({
      line: rec.line, proxy: r.proxy, name: get('name').slice(0, 100) || undefined, tags: normalizeTags(get('tags').split(/[;,|]/)).slice(0, 50),
      country: get('country').slice(0, 60) || undefined, isp: get('isp').slice(0, 100) || undefined, notes: get('notes').slice(0, 1000) || undefined,
    });
  }
  return { items, errors };
}

function addItems(ctx: PCtx, items: Parsed[], extraTags: string[]) {
  const lib = ctx.meta.data.proxies;
  const have = new Set(lib.map((x) => proxyKey(x.proxy)));
  let added = 0, skipped = 0;
  const out: LibraryProxy[] = [];
  for (const it of items) {
    const k = proxyKey(it.proxy);
    if (have.has(k)) { skipped++; continue; }
    if (lib.length >= MAX_LIBRARY) bad(`Proxy library is full (max ${MAX_LIBRARY})`);
    have.add(k);
    const rec: LibraryProxy = {
      id: randomUUID(), name: it.name || `${it.proxy.host}:${it.proxy.port}`, proxy: it.proxy, tags: normalizeTags([...it.tags, ...extraTags]),
      ...(it.notes ? { notes: it.notes } : {}), ...(it.country ? { country: it.country } : {}), ...(it.isp ? { isp: it.isp } : {}), createdAt: Date.now(),
    };
    lib.push(rec); out.push(rec); added++;
  }
  if (added) ctx.meta.save();
  return { added, skipped, items: out };
}

export const libraryRoute: Route = async (ctx, req, res, _url, parts, method) => {
  if (parts[0] !== 'proxy-library') return false;
  const lib = ctx.meta.data.proxies;
  const sub = parts[1];
  if (parts.length === 1) {
    if (method === 'GET') {
      const use = usage(ctx);
      ctx.send(res, 200, { proxies: lib.map((x) => view(ctx, x, use)), total: lib.length });
      return true;
    }
    if (method !== 'POST') return methodNotAllowed();
    const b = await ctx.needBody(req);
    exact(b, ['name', 'proxy', 'tags', 'notes', 'country', 'isp'], 'body');
    const r = proxyFromInput(b.proxy);
    if ('error' in r) bad(r.error);
    const px = (r as { proxy: ProxyConfig }).proxy;
    if (lib.some((x) => proxyKey(x.proxy) === proxyKey(px))) throw new HttpError(409, 'This proxy is already in the library');
    const a = addItems(ctx, [{ line: 1, proxy: px, name: text(b.name, 'name', 100), tags: tagsOf(b.tags), notes: text(b.notes, 'notes', 1000), country: text(b.country, 'country', 60), isp: text(b.isp, 'isp', 100) }], []);
    ctx.send(res, 201, view(ctx, a.items[0]!, usage(ctx)));
    return true;
  }

  if (parts.length === 2 && sub && !['bulk', 'check', 'assign', 'export', 'import', 'delete'].includes(sub)) {
    const it = lib.find((x) => x.id === sub);
    if (!it) notFound('No such proxy');
    if (method === 'DELETE') { ctx.meta.data.proxies = lib.filter((x) => x.id !== sub); ctx.meta.save(); ctx.send(res, 200, { ok: true }); return true; }
    if (method !== 'PATCH') return methodNotAllowed();
    const b = await ctx.needBody(req);
    exact(b, ['name', 'proxy', 'tags', 'notes', 'country', 'isp'], 'body');
    if ('name' in b) it!.name = text(b.name, 'name', 100) ?? `${it!.proxy.host}:${it!.proxy.port}`;
    if ('tags' in b) it!.tags = tagsOf(b.tags);
    for (const k of ['notes', 'country', 'isp'] as const) if (k in b) { const v = text(b[k], k, k === 'notes' ? 1000 : 100); if (v) it![k] = v; else delete it![k]; }
    if ('proxy' in b) {
      const r = proxyFromInput(b.proxy);
      if ('error' in r) bad(r.error);
      const px = (r as { proxy: ProxyConfig }).proxy;
      if (lib.some((x) => x !== it && proxyKey(x.proxy) === proxyKey(px))) throw new HttpError(409, 'This proxy is already in the library');
      it!.proxy = px; delete it!.lastCheck;
    }
    ctx.meta.save();
    ctx.send(res, 200, view(ctx, it!, usage(ctx)));
    return true;
  }
  if (parts.length !== 2) return false;
  if (method !== 'POST') return methodNotAllowed();
  const b = await ctx.needBody(req, 4 * 1024 * 1024);

  if (sub === 'bulk' || sub === 'import') {
    exact(b, sub === 'bulk' ? ['text', 'tags'] : ['text'], 'body');
    const src = str(b, 'text', { min: 1, max: 2_000_000 })!;
    if (src.split('\n').length > MAX_LIBRARY + 1) bad(`Too many lines (max ${MAX_LIBRARY})`);
    const { items, errors } = parseLibraryText(src);
    const a = addItems(ctx, items, sub === 'bulk' ? tagsOf(b.tags) : []);
    ctx.send(res, 200, { added: a.added, skipped: a.skipped, errors: errors.slice(0, 200), errorCount: errors.length });
    return true;
  }
  if (sub === 'delete') {
    exact(b, ['ids'], 'body');
    const ids = new Set(idList(b, 'ids', 1000));
    const before = lib.length;
    ctx.meta.data.proxies = lib.filter((x) => !ids.has(x.id));
    ctx.meta.save();
    ctx.send(res, 200, { deleted: before - ctx.meta.data.proxies.length });
    return true;
  }
  if (sub === 'export') {
    exact(b, ['ids', 'includePasswords'], 'body');
    const sel = b.ids === undefined ? undefined : new Set(idList(b, 'ids', MAX_LIBRARY));
    const withPw = bool(b, 'includePasswords') === true;
    const q = (v: string) => (/[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
    const safe = (v: string) => (/^[=+\-@\t\r]/.test(v) ? "'" + v : v);
    const rows = [['name', 'proxy', 'tags', 'country', 'isp', 'notes'], ...lib.filter((x) => !sel || sel.has(x.id)).map((x) => [x.name, formatProxy(x.proxy, withPw), x.tags.join(';'), x.country ?? '', x.isp ?? '', x.notes ?? ''])];
    ctx.opts.audit?.record('proxylibrary.export', { count: rows.length - 1, includePasswords: withPw });
    ctx.send(res, 200, { filename: 'proxy-library.csv', mime: 'text/csv', includePasswords: withPw, csv: '﻿' + rows.map((r, i) => r.map((c) => q(i ? safe(c) : c)).join(',')).join('\r\n') + '\r\n' });
    return true;
  }
  if (sub === 'check') {
    exact(b, ['ids', 'concurrency', 'timeoutMs'], 'body');
    const ids = idList(b, 'ids', 50);
    const targets = ids.map((id) => lib.find((x) => x.id === id));
    const guarded = await Promise.all(targets.map((t) => (t ? ctx.guardProxy(t.proxy) : Promise.resolve(undefined))));
    const run = targets.map((t, i) => ({ t, g: guarded[i] })).filter((x) => x.t && x.g);
    const raw = await checkProxies(run.map((x) => x.g!), {
      ...(ctx.opts.proxyCheck ?? {}), timeoutMs: int(b, 'timeoutMs', { min: 1000, max: 30000, optional: true }) ?? ctx.opts.proxyCheck?.timeoutMs,
      concurrency: int(b, 'concurrency', { min: 1, max: 10, optional: true }) ?? 5,
    });
    const now = Date.now();
    const results = ids.map((id, i) => {
      const t = targets[i];
      if (!t) return { id, ok: false, error: 'No such proxy' };
      const j = run.findIndex((x) => x.t === t);
      if (j < 0) { t.lastCheck = { at: now, ok: false }; return { id, ok: false, error: CHECK_BLOCKED }; }
      const r = raw[j]!;
      t.lastCheck = { at: now, ok: r.ok, latencyMs: r.latencyMs, ...(r.ok && r.country ? { country: r.country } : {}), ...(r.ok && r.exitIp ? { exitIp: r.exitIp } : {}) };
      return { id, ok: r.ok, latencyMs: r.latencyMs, ...(r.ok ? { country: r.country, exitIp: r.exitIp } : { error: CHECK_FAILED }) };
    });
    ctx.meta.save();
    ctx.opts.audit?.record('proxylibrary.check', { count: ids.length, ok: results.filter((r) => r.ok).length });
    ctx.send(res, 200, { results });
    return true;
  }
  if (sub === 'assign') {
    exact(b, ['profileIds', 'proxyIds', 'mode', 'n', 'onlyWorking', 'onlyFree', 'onlyWithoutProxy'], 'body');
    const profileIds = idList(b, 'profileIds', 500);
    const mode = oneOf(b, 'mode', MODES, false)!;
    const n = int(b, 'n', { min: 1, max: 10000, optional: true }) ?? 1;
    const use = usage(ctx);
    let pool: LibraryProxy[] = b.proxyIds === undefined ? [...lib] : idList(b, 'proxyIds', MAX_LIBRARY).map((id) => lib.find((x) => x.id === id)).filter((x): x is LibraryProxy => !!x);
    if (bool(b, 'onlyWorking') === true) pool = pool.filter((x) => x.lastCheck?.ok === true);
    if (bool(b, 'onlyFree') === true) pool = pool.filter((x) => !(use.get(proxyKey(x.proxy)) ?? 0));
    const store = ctx.opts.store;
    const missing: string[] = [], skipped: string[] = [];
    let targets = profileIds.filter((id) => { const p = store.get(id); if (!p || p.deletedAt) { missing.push(id); return false; } return true; });
    if (bool(b, 'onlyWithoutProxy') === true) targets = targets.filter((id) => { if (store.get(id)!.proxy) { skipped.push(id); return false; } return true; });
    const pick = (i: number): LibraryProxy | undefined => {
      if (!pool.length) return undefined;
      if (mode === 'roundRobin') return pool[i % pool.length];
      if (mode === 'random') return pool[randomInt(0, pool.length)];
      return pool[Math.floor(i / (mode === 'everyN' ? n : 1))];
    };
    const assigned: Array<{ profileId: string; proxyId: string; name: string }> = [], unassigned: string[] = [], failed: string[] = [];
    targets.forEach((pid, i) => {
      const it = pick(i);
      if (!it) { unassigned.push(pid); return; }
      try {
        const before = store.get(pid)?.proxy;
        store.update(pid, { proxy: it.proxy, ...(it.lastCheck?.ok ? { proxyCheck: { at: it.lastCheck.at, ok: true, ...(it.lastCheck.country ? { country: it.lastCheck.country } : {}), ...(it.lastCheck.exitIp ? { exitIp: it.lastCheck.exitIp } : {}), ...(it.lastCheck.latencyMs !== undefined ? { latencyMs: it.lastCheck.latencyMs } : {}) } } : {}) });
        ctx.record('proxy_changed', pid, { before: before ? maskProxy(before) : undefined, after: maskProxy(it.proxy) });
        assigned.push({ profileId: pid, proxyId: it.id, name: it.name });
      } catch { failed.push(pid); }
    });
    ctx.send(res, 200, { assigned, unassigned, missing, skipped, failed, poolSize: pool.length });
    return true;
  }
  void strArr;
  return false;
};
