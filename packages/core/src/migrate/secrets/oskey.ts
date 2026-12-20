import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { zero } from './crypto.js';
import type { Dpapi } from './types.js';

export interface LocalStateCrypt { hasKey: boolean; hasAppBoundKey: boolean }

function readLocalState(userDataDir: string): Record<string, any> | undefined {
  try { const v = JSON.parse(readFileSync(join(userDataDir, 'Local State'), 'utf8')) as unknown; return v && typeof v === 'object' ? v as Record<string, any> : undefined; }
  catch { return undefined; }
}

/** Presence of the os_crypt key material in Local State (no decryption, nothing secret read out). */
export function inspectLocalState(userDataDir: string): LocalStateCrypt {
  const oc = readLocalState(userDataDir)?.os_crypt;
  return { hasKey: typeof oc?.encrypted_key === 'string' && oc.encrypted_key.length > 0, hasAppBoundKey: typeof oc?.app_bound_encrypted_key === 'string' && oc.app_bound_encrypted_key.length > 0 };
}

/**
 * The AES-256 key Chromium uses for v10 values: Local State os_crypt.encrypted_key = base64("DPAPI" + DPAPI-protected key), CurrentUser scope.
 * Returns undefined when there is no key; the caller must zero() the result.
 */
export async function readOsCryptKey(userDataDir: string, dpapi: Dpapi): Promise<Buffer | undefined> {
  const b64 = readLocalState(userDataDir)?.os_crypt?.encrypted_key;
  if (typeof b64 !== 'string' || !b64) return undefined;
  const blob = Buffer.from(b64, 'base64');
  if (blob.length < 6 || blob.subarray(0, 5).toString('latin1') !== 'DPAPI') { zero(blob); return undefined; }
  const prot = Buffer.from(blob.subarray(5));
  zero(blob);
  try {
    const key = await dpapi.unprotect(prot);
    if (key.length !== 32) { zero(key); return undefined; }
    return key;
  } finally { zero(prot); }
}
