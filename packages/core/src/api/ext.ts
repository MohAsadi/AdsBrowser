import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Profile } from '../store/profileStore.js';
import type { ApiOptions } from './server.js';
import * as fingerprintModule from './ext-fingerprint.js';
import * as automationModule from './ext-automation.js';
import * as profilesModule from './ext-profiles.js';
import * as accountsModule from './ext-accounts.js';
import * as enginesModule from './ext-engines.js';
import * as importModule from './ext-import.js';
import * as migrateModule from './ext-migrate.js';
import * as tasksModule from './ext-tasks.js';

/**
 * Plug-in route modules, one per feature batch, so parallel work never touches the same file.
 * A handler returns true when it handled the request (it must call send()), false to fall through.
 * Every handler runs AFTER the global front door (loopback, Bearer, Host/Origin, rate limit) in server.ts,
 * and gets the same helpers the built-in routes use. `parts` = URL path segments after /v1.
 */
export interface ExtCtx {
  opts: ApiOptions;
  send: (res: ServerResponse, status: number, body: unknown) => void;
  readBody: (req: IncomingMessage, limit?: number) => Promise<unknown>;
  requireProfile: (id: string) => Profile;
  /** The object returned by createFeatures() (history recording, runners, profileDeps, ...). */
  features: any;
  /** Objects one plug-in module publishes for another (e.g. ext-profiles' MetaStore for ext-migrate). Filled in createExtHandlers. */
  shared?: Record<string, any>;
}
export type ExtHandler = (req: IncomingMessage, res: ServerResponse, url: URL, parts: string[], method: string) => Promise<boolean>;

export function createExtHandlers(base: ExtCtx): ExtHandler[] {
  const ctx: ExtCtx = base.shared ? base : { ...base, shared: {} };
  return [fingerprintModule.create(ctx), automationModule.create(ctx), profilesModule.create(ctx), accountsModule.create(ctx), enginesModule.create(ctx), importModule.create(ctx), migrateModule.create(ctx), tasksModule.create(ctx)];
}
