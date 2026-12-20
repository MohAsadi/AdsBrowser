/**
 * Optional, injectable access to the Chromium secrets implementation (src/migrate/secrets/index.js, built by another module).
 * The specifier is kept out of tsc's static resolution so this compiles and runs whether or not that module exists; when it is
 * missing every secrets operation reports "not available" instead of failing.
 */
import type { SecretsAdapter } from './secrets-contract.js';

export type AdapterLoader = () => Promise<SecretsAdapter | undefined>;

export const defaultAdapterLoader: AdapterLoader = async () => {
  try {
    const spec = './secrets/index.js';
    const m = (await import(/* @vite-ignore */ spec)) as { createSecretsAdapter?: () => SecretsAdapter | Promise<SecretsAdapter> };
    return typeof m.createSecretsAdapter === 'function' ? await m.createSecretsAdapter() : undefined;
  } catch { return undefined; }
};
