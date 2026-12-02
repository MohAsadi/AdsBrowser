import type { ExtCtx, ExtHandler } from './ext.js';
import { enginesRoutes } from './engines/routes.js';

/**
 * Routes for the "engines" feature batch (docs/FEATURE-PARITY.md, Batch 5). Owned by that batch only.
 *   GET  /v1/engines                       installed engines (+ ?hash=0 to skip hashing): kind, version, sha256 vs install lock, known issues, capabilities, usage
 *   GET  /v1/engines/known-issues          the known-issue table
 *   POST /v1/engines/verify {id}           re-hash the executable and compare with its lock (never executes it)
 *   POST /v1/engines/default {id|null}     persist the default engine (<data dir>/engine-config.json); applied at the NEXT backend start
 *   DELETE /v1/engines/:id                 delete an installed build's folder (refused when running/default/pinned by profiles)
 *   GET  /v1/engines/available[?check=1]   pinned releases (offline); check=1 = live GitHub lookup, ONLY when the user asks for it
 *   POST /v1/engines/install/plan {tag}    what an install would download (tag, size, sha256, url, pinned?, warning)
 *   POST /v1/engines/install {tag, confirm:true, expectSha256, acceptUnpinned?}   start a verified install (poll status; never executes the binary)
 *   GET  /v1/engines/install/status        POST /v1/engines/install/abort
 *   POST /v1/engines/assign {ids, engineId|null}   pin many profiles to an engine (bulk, per-profile results)
 *   GET|POST /v1/profiles/:id/engine {engineId|null}     POST /v1/profiles/:id/engine/repin   per-profile engine + drift
 *   GET  /v1/presets/mobile                mobile device presets (family android|ios, mobile:true) + the honest limitations list
 */
export function create(ctx: ExtCtx): ExtHandler {
  const handle = enginesRoutes(ctx);
  return async (req, res, url, parts, method) => {
    const root = parts[0];
    if (root === 'engines' || (root === 'presets' && parts[1] === 'mobile') || (root === 'profiles' && parts[2] === 'engine')) return handle(req, res, url, parts, method);
    return false;
  };
}
