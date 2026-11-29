export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = 'ApiError'; }
}

export const DEFAULT_URL = 'http://127.0.0.1:50400';

export interface ApiClientOptions { baseUrl?: string; apiKey: string; fetch?: typeof fetch }

/** Thin wrapper over the local REST API (/v1). Never logs or exposes the API key. */
export class ApiClient {
  readonly baseUrl: string;
  readonly #apiKey: string;
  readonly #fetch: typeof fetch;

  constructor(opts: ApiClientOptions) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_URL).replace(/\/+$/, '');
    this.#apiKey = opts.apiKey;
    this.#fetch = opts.fetch ?? globalThis.fetch;
  }

  toJSON() { return { baseUrl: this.baseUrl }; }

  async request<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.#fetch(this.baseUrl + path, {
        method,
        headers: {
          authorization: `Bearer ${this.#apiKey}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new ApiError(0, `Cannot reach API at ${this.baseUrl}: ${(e as Error).message}`);
    }
    const text = await res.text();
    let data: any = undefined;
    if (text) { try { data = JSON.parse(text); } catch { data = undefined; } }
    if (!res.ok) throw new ApiError(res.status, data && typeof data.error === 'string' ? data.error : `HTTP ${res.status}`);
    return data as T;
  }

  status() { return this.request('GET', '/v1/status'); }
  async listProfiles(opts: { trash?: boolean } = {}) {
    const r = await this.request('GET', `/v1/profiles${opts.trash ? '?trash=1' : ''}`);
    return (r?.profiles ?? []) as any[];
  }
  getProfile(id: string) { return this.request('GET', `/v1/profiles/${encodeURIComponent(id)}`); }
  createProfile(data: Record<string, unknown>) { return this.request('POST', '/v1/profiles', data); }
  updateProfile(id: string, patch: Record<string, unknown>) { return this.request('PATCH', `/v1/profiles/${encodeURIComponent(id)}`, patch); }
  trashProfile(id: string) { return this.request('DELETE', `/v1/profiles/${encodeURIComponent(id)}`); }
  purgeProfile(id: string) { return this.request('DELETE', `/v1/profiles/${encodeURIComponent(id)}?purge=1`); }
  restoreProfile(id: string) { return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/restore`, {}); }
  startProfile(id: string, opts: { headless?: boolean } = {}) { return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/start`, { headless: opts.headless === true }); }
  stopProfile(id: string) { return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/stop`, {}); }
  profileState(id: string) { return this.request('GET', `/v1/profiles/${encodeURIComponent(id)}/state`); }
}

/** Defensive: strip any proxy password before showing data to a human/LLM. */
export function redact<T>(v: T): T {
  if (Array.isArray(v)) return v.map(redact) as any;
  if (v && typeof v === 'object') {
    const o: any = { ...(v as any) };
    if (o.proxy && typeof o.proxy === 'object' && 'password' in o.proxy) o.proxy = { ...o.proxy, password: '***' };
    return o;
  }
  return v;
}
