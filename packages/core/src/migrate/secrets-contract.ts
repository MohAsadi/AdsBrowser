import type { Cookie } from '../data/cookies.js';

/**
 * Contract between the "Move to another PC" bundle orchestration (src/migrate/*, Agent B) and the Chromium secrets
 * implementation (src/migrate/secrets/*, Agent A).
 *
 * Chromium on Windows encrypts cookies and saved passwords with a key bound to the Windows USER ACCOUNT (os_crypt /
 * DPAPI; newer Chrome versions add app-bound encryption for cookies). A plain copy of a profile folder therefore loses
 * them on another PC. The adapter reads them OUT in plaintext on the old PC (in the user's own account) and writes them
 * back IN, re-encrypted for the new PC. Plaintext only ever lives in memory and inside the encrypted bundle.
 */

export interface PasswordEntry {
  originUrl: string;
  actionUrl?: string;
  signonRealm: string;
  usernameElement?: string;
  usernameValue: string;
  passwordElement?: string;
  /** PLAINTEXT. Never log, never include in errors/audit/history. */
  password: string;
  dateCreated?: number;
  dateLastUsed?: number;
  timesUsed?: number;
  /** Chrome 'blacklisted_by_user' rows (never-save entries) are carried as-is with an empty password. */
  blocked?: boolean;
}

export interface SecretsPayload {
  cookies: Cookie[];
  passwords: PasswordEntry[];
  /** Human-readable, secret-free notes, e.g. "148 cookies could not be decrypted (app-bound v20)". */
  warnings: string[];
  stats: { cookies: number; passwords: number; skippedCookies: number; skippedPasswords: number };
}

export interface SecretsContext {
  profileId: string;
  /** The profile's user-data-dir (already opened/decrypted if the vault is enabled). The profile must be STOPPED. */
  userDataDir: string;
  /** Absolute path of the engine binary this profile uses (the adapter may start it headless via its own spawn). */
  engineBinary: string;
  engineId?: string;
  /** Called with secret-free progress text. */
  onProgress?: (msg: string) => void;
}

export interface SecretsAdapter {
  /** OLD PC: read cookies + passwords of one profile. */
  collect(ctx: SecretsContext): Promise<SecretsPayload>;
  /** NEW PC: write cookies + passwords into a profile that has never run here (profile STOPPED). */
  apply(ctx: SecretsContext, payload: SecretsPayload): Promise<{ cookies: number; passwords: number; warnings: string[] }>;
  /** Pure feasibility report for this machine + engine (no secrets): which of the two can be transferred and why. */
  describe(ctx: Pick<SecretsContext, 'userDataDir' | 'engineBinary' | 'engineId'>): Promise<{
    cookies: { supported: boolean; scheme: string; note: string };
    passwords: { supported: boolean; scheme: string; note: string };
  }>;
}
