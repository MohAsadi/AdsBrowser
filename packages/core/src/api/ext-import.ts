import type { ExtCtx, ExtHandler } from './ext.js';
import { DiagnosticsHistory } from '../diagnostics/history.js';
import { PendingCookies } from '../data/importers/pendingCookies.js';
import { createDiagnoseRoutes } from './importers/diagnose.js';
import { createPendingApplier } from './importers/pending.js';
import { importRoutes } from './importers/routes.js';

/**
 * Routes for the "import" feature batch (docs/FEATURE-PARITY.md, Batch 7: importers + diagnostics). Owned by that batch only.
 *   GET  /v1/import/formats        POST /v1/import/preview | /v1/import/commit      GET /v1/import/pending   POST /v1/import/pending/discard
 *   POST /v1/profiles/:id/diagnose   GET /v1/profiles/:id/diagnose/reports   POST /v1/profiles/:id/diagnose/open-checker   GET /v1/diagnose/checkers
 * Imported cookies wait in an encrypted pending store (purpose subkey) and are applied once after the profile's first start, then deleted.
 */
export function create(ctx: ExtCtx): ExtHandler {
  const { store, state } = ctx.opts;
  const keyFor = (label: string): Buffer | undefined => { try { return state ? store.deriveSubKey(label) : undefined; } catch { return undefined; } };
  const dir = state?.dir;
  const pending = new PendingCookies({ ...(dir ? { dir } : {}), key: keyFor('import-pending-cookies-v1') });
  const history = new DiagnosticsHistory({ ...(dir ? { dir } : {}), key: keyFor('diagnostics-v1') });
  const applier = createPendingApplier(ctx, pending);
  applier.ensure(); // cookies left from an earlier run (the app was closed before the profile was started)
  const imports = importRoutes(ctx, { pending, onPending: () => applier.ensure() });
  const diagnose = createDiagnoseRoutes(ctx, history);
  return async (req, res, url, parts, method) => {
    if (parts[0] === 'import') return imports(req, res, url, parts, method);
    return diagnose(req, res, url, parts, method);
  };
}
