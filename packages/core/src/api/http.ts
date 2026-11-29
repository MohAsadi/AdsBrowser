/** Error whose message is safe to show to API clients. Anything else becomes a generic 500. */
export class HttpError extends Error {
  constructor(readonly status: number, msg: string) { super(msg); }
}
