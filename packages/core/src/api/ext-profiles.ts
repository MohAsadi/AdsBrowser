import type { ExtCtx, ExtHandler } from './ext.js';
import { MetaStore } from '../data/profileMeta.js';
import { maskProfile, makeProxyGuard, UUID, type PCtx, type Route } from './profiles/common.js';
import { obj } from './validate.js';
import { duplicateRoute } from './profiles/duplicate.js';
import { organizeRoute } from './profiles/organize.js';
import { libraryRoute } from './profiles/library.js';
import { exportRoute } from './profiles/exporter.js';
import { shortcutRoute } from './profiles/shortcut.js';
import { bulkCountryRoute } from './profiles/bulkCountry.js';

/**
 * Routes for the "profiles" feature batch (docs/FEATURE-PARITY.md, Batch 3: profile management UX). Owned by that batch only.
 *   GET  /v1/organizer                     folders + tags (+colours) + status colours + saved views in one call
 *   POST /v1/folders/{create,update,rename,delete,duplicate}   GET /v1/folders
 *   POST /v1/tags/{rename,delete,color}     GET /v1/tags
 *   GET/POST /v1/views, DELETE /v1/views/:id            POST /v1/status-colors
 *   POST /v1/profiles/bulk | bulk-run | export          POST /v1/profiles/:id/{duplicate,meta,touch,shortcut}
 *   POST /v1/profiles/bulk-country/{plan,create,verify}  GET /v1/profiles/bulk-country/{countries,status}   (docs/BULK-COUNTRY.md)
 *   /v1/proxy-library[/...]                 saved proxies (credentials encrypted, never returned)
 * A successful POST /v1/profiles/:id/start (any client) records lastUsedAt/launchCount via a response hook.
 */
const ROUTES: Route[] = [bulkCountryRoute, organizeRoute, duplicateRoute, exportRoute, shortcutRoute, libraryRoute];

export function create(ctx: ExtCtx): ExtHandler {
  const store = ctx.opts.store;
  let key: Buffer | undefined;
  try { key = ctx.opts.state ? store.deriveSubKey('profiles-meta-v1') : undefined; } catch { key = undefined; }
  const meta = new MetaStore(key && ctx.opts.state ? { dir: ctx.opts.state.dir, key } : {});
  if (ctx.shared) ctx.shared.meta = meta; // read by ext-migrate (proxy library / folders travel in a move file)
  const pctx: PCtx = {
    ...ctx, meta,
    needBody: async (req, max) => obj(await ctx.readBody(req, max), 'body'),
    maskP: maskProfile,
    guardProxy: makeProxyGuard(ctx.opts),
    record: (action, id, extra) => { try { ctx.features.record(action, id, extra); } catch { /* history never fails a request */ } },
  };
  return async (req, res, url, parts, method) => {
    // Launch bookkeeping hook: observe the built-in start route's outcome without touching the launcher.
    if (method === 'POST' && parts.length === 3 && parts[0] === 'profiles' && parts[2] === 'start' && UUID.test(parts[1]!)) {
      const id = parts[1]!;
      res.once('finish', () => { if (res.statusCode === 200) store.recordLaunch(id); });
      return false;
    }
    for (const r of ROUTES) if (await r(pctx, req, res, url, parts, method)) return true;
    return false;
  };
}
