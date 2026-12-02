import type { ExtCtx, ExtHandler } from './ext.js';

/** Routes for the "automation" feature batch (see docs/FEATURE-PARITY.md). Owned by that batch only. */
export function create(_ctx: ExtCtx): ExtHandler {
  return async () => false;
}
