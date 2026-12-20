import type { Cookie } from '../../data/cookies.js';

/** Thrown by the secrets adapter. Messages never contain secret material (no values, no key bytes, no paths of temp copies). */
export type SecretsErrorCode =
  | 'browser_running' | 'unsupported_platform' | 'dpapi_failed' | 'browser_start_failed' | 'browser_close_failed'
  | 'io' | 'verify_failed' | 'bad_input';
export class SecretsError extends Error {
  constructor(readonly code: SecretsErrorCode, message: string) { super(message); this.name = 'SecretsError'; }
}

/** DPAPI (CurrentUser scope). Implementations must not leak the data in argv/env. */
export interface Dpapi {
  unprotect(data: Buffer): Promise<Buffer>;
}

/** A headless browser session on a user-data-dir: browser-level CDP + graceful close (flushes cookies/DBs to disk). */
export interface BrowserSession {
  send<T = any>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>;
  /** Browser.close, wait for exit (kills only our own PID when it hangs), wait until the profile lock is released. */
  close(): Promise<void>;
}
export interface LaunchBrowserOptions { binary: string; userDataDir: string; startTimeoutMs?: number; closeTimeoutMs?: number }
export type LaunchBrowser = (o: LaunchBrowserOptions) => Promise<BrowserSession>;

export interface SecretsAdapterDeps {
  dpapi?: Dpapi;
  launchBrowser?: LaunchBrowser;
  /** True while a browser owns the user-data-dir (default: chromePrefs.isBrowserRunning). */
  isRunning?: (userDataDir: string) => boolean;
  /** Where random-named temp copies are made (default os.tmpdir()). */
  tmpRoot?: string;
  /**
   * APPLY: session cookies (no expiry) would vanish when the headless browser closes. true (default) gives them an expiry of
   * `sessionCookieTtlSeconds` (default 30 days) so they survive; false skips them (counted in the warnings).
   */
  persistSessionCookies?: boolean;
  sessionCookieTtlSeconds?: number;
  /** APPLY: re-read cookies through a second browser start after the close (default true). */
  verifyCookies?: boolean;
  cookieChunkSize?: number;
  now?: () => number;
  platform?: NodeJS.Platform;
  startTimeoutMs?: number;
  closeTimeoutMs?: number;
}

export type { Cookie };
