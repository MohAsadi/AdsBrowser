export type VaultErrorCode =
  | 'bad-format' | 'unsupported-version' | 'auth-failed' | 'too-large' | 'bad-path'
  | 'not-found' | 'busy' | 'bad-id' | 'io' | 'leftover' | 'exists';

/** Error whose message is safe to show to API clients (never contains secrets or file contents). */
export class VaultError extends Error {
  constructor(public readonly code: VaultErrorCode, message: string) { super(message); this.name = 'VaultError'; }
}
