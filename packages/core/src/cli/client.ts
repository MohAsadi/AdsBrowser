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
  async listPresets() { return ((await this.request('GET', '/v1/presets'))?.presets ?? []) as any[]; }
  proxyCheckProfile(id: string) { return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/proxy-check`, {}); }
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
  startProfile(id: string, opts: { headless?: boolean; password?: string } = {}) {
    return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/start`, { headless: opts.headless === true, ...(opts.password !== undefined ? { password: opts.password } : {}) });
  }
  stopProfile(id: string) { return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/stop`, {}); }
  profileState(id: string) { return this.request('GET', `/v1/profiles/${encodeURIComponent(id)}/state`); }

  // ---- proxies / import / templates ----
  parseProxies(text: string) { return this.request('POST', '/v1/proxies/parse', { text }); }
  checkProxies(body: Record<string, unknown>) { return this.request('POST', '/v1/proxies/check', body); }
  assignProxies(body: Record<string, unknown>) { return this.request('POST', '/v1/proxies/assign', body); }
  importProfiles(body: Record<string, unknown>) { return this.request('POST', '/v1/profiles/import', body); }
  async listTemplates() { return ((await this.request('GET', '/v1/templates'))?.templates ?? []) as any[]; }
  createTemplate(t: Record<string, unknown>) { return this.request('POST', '/v1/templates', t); }
  deleteTemplate(id: string) { return this.request('DELETE', `/v1/templates/${encodeURIComponent(id)}`); }
  bulkCountryPlan(body: Record<string, unknown>) { return this.request('POST', '/v1/profiles/bulk-country/plan', body); }
  bulkCountryCreate(body: Record<string, unknown>) { return this.request('POST', '/v1/profiles/bulk-country/create', body); }
  bulkCountryVerify(body: Record<string, unknown>) { return this.request('POST', '/v1/profiles/bulk-country/verify', body); }
  bulkCountryStatus(batchId?: string) { return this.request('GET', `/v1/profiles/bulk-country/status${batchId ? `?batchId=${encodeURIComponent(batchId)}` : ''}`); }
  bulkCountryCountries() { return this.request('GET', '/v1/profiles/bulk-country/countries'); }
  fromTemplate(body: Record<string, unknown>) { return this.request('POST', '/v1/profiles/from-template', body); }
  quickProfile(body: Record<string, unknown>) { return this.request('POST', '/v1/profiles/quick', body); }
  saveRegular(id: string, name?: string) { return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/save-regular`, name ? { name } : {}); }
  setPassword(id: string, body: Record<string, unknown>) { return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/password`, body); }

  // ---- cookies / history / bundles ----
  exportCookies(id: string, format = 'json') { return this.request('GET', `/v1/profiles/${encodeURIComponent(id)}/cookies?format=${encodeURIComponent(format)}`); }
  importCookies(id: string, body: Record<string, unknown>) { return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/cookies`, body); }
  history(q: Record<string, string | number | undefined> = {}) {
    const qs = Object.entries(q).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
    return this.request('GET', '/v1/history' + (qs ? `?${qs}` : ''));
  }
  exportBundle(body: Record<string, unknown>) { return this.request('POST', '/v1/export', body); }
  importBundle(body: Record<string, unknown>) { return this.request('POST', '/v1/import-bundle', body); }

  // ---- vault / session bundles / store ----
  vaultStatus() { return this.request('GET', '/v1/vault/status'); }
  setVaultGlobal(enabled: boolean) { return this.request('POST', '/v1/vault/status', { enabled }); }
  setProfileVault(id: string, enabled: boolean | null) { return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/vault`, { enabled }); }
  exportSessions(body: Record<string, unknown>) { return this.request('POST', '/v1/export-sessions', body); }
  importSessions(body: Record<string, unknown>) { return this.request('POST', '/v1/import-sessions', body); }
  upgradeKdf(password: string) { return this.request('POST', '/v1/store/upgrade-kdf', { password }); }

  // ---- automation ----
  robot(id: string, body: Record<string, unknown>) { return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/robot`, body); }
  workflow(id: string, body: Record<string, unknown>) { return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/workflow`, body); }
  abortRun(id: string) { return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/abort`, {}); }
  syncStart(body: Record<string, unknown>) { return this.request('POST', '/v1/sync/start', body); }
  syncStop() { return this.request('POST', '/v1/sync/stop', {}); }
  syncStatus() { return this.request('GET', '/v1/sync'); }
  layoutTile(body: Record<string, unknown>) { return this.request('POST', '/v1/layout/tile', body); }
  async listSchedules() { return ((await this.request('GET', '/v1/schedules'))?.schedules ?? []) as any[]; }
  addSchedule(body: Record<string, unknown>) { return this.request('POST', '/v1/schedules', body); }
  removeSchedule(id: string) { return this.request('DELETE', `/v1/schedules/${encodeURIComponent(id)}`); }

  // ---- workflow library + runs ----
  async listWorkflows() { return ((await this.request('GET', '/v1/workflows'))?.workflows ?? []) as any[]; }
  getWorkflow(id: string) { return this.request('GET', `/v1/workflows/${encodeURIComponent(id)}`); }
  saveWorkflow(body: Record<string, unknown>, id?: string) { return id ? this.request('PATCH', `/v1/workflows/${encodeURIComponent(id)}`, body) : this.request('POST', '/v1/workflows', body); }
  deleteWorkflow(id: string) { return this.request('DELETE', `/v1/workflows/${encodeURIComponent(id)}`); }
  taskPlan(body: Record<string, unknown>) { return this.request('POST', '/v1/tasks/plan', body); }
  taskRun(body: Record<string, unknown>) { return this.request('POST', '/v1/tasks/run', body); }
  taskStatus(id: string) { return this.request('GET', `/v1/tasks/runs/${encodeURIComponent(id)}`); }
  taskControl(id: string, action: 'abort' | 'pause' | 'resume', profileId?: string) { return this.request('POST', `/v1/tasks/runs/${encodeURIComponent(id)}${profileId ? `/profiles/${encodeURIComponent(profileId)}` : ''}/${action}`, {}); }
  startRuns(body: Record<string, unknown>) { return this.request('POST', '/v1/runs', body); }
  getRun(id: string) { return this.request('GET', `/v1/runs/${encodeURIComponent(id)}`); }
  async listRuns(q: Record<string, string | number> = {}) { const s = new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)])).toString(); return ((await this.request('GET', '/v1/runs' + (s ? '?' + s : '')))?.runs ?? []) as any[]; }

  // ---- settings / rotations / localStorage ----
  getSettings() { return this.request('GET', '/v1/settings'); }
  setSettings(body: Record<string, unknown>) { return this.request('PATCH', '/v1/settings', body); }
  async listRotations() { return ((await this.request('GET', '/v1/rotations'))?.rotations ?? []) as any[]; }
  addRotation(body: Record<string, unknown>) { return this.request('POST', '/v1/rotations', body); }
  removeRotation(id: string) { return this.request('DELETE', `/v1/rotations/${encodeURIComponent(id)}`); }
  changeIp(body: Record<string, unknown>) { return this.request('POST', '/v1/proxies/change-ip', body); }
  exportLocalStorage(id: string, origins: string[]) { return this.request('GET', `/v1/profiles/${encodeURIComponent(id)}/localstorage?origins=${encodeURIComponent(origins.join(','))}`); }
  importLocalStorage(id: string, body: Record<string, unknown>) { return this.request('POST', `/v1/profiles/${encodeURIComponent(id)}/localstorage`, body); }

  // ---- statuses / extensions / audit ----
  async listStatuses() { return ((await this.request('GET', '/v1/statuses'))?.statuses ?? []) as string[]; }
  addStatus(name: string) { return this.request('POST', '/v1/statuses', { name }); }
  renameStatus(from: string, to: string) { return this.request('PATCH', `/v1/statuses/${encodeURIComponent(from)}`, { name: to }); }
  removeStatus(name: string) { return this.request('DELETE', `/v1/statuses/${encodeURIComponent(name)}`); }
  async listExtensions() { return ((await this.request('GET', '/v1/extensions'))?.extensions ?? []) as any[]; }
  installExtension(body: Record<string, unknown>) { return this.request('POST', '/v1/extensions/install', body); }
  verifyExtension(id: string) { return this.request('GET', `/v1/extensions/${encodeURIComponent(id)}/verify`); }
  removeExtension(id: string) { return this.request('DELETE', `/v1/extensions/${encodeURIComponent(id)}`); }
  audit(opts: { verify?: boolean; limit?: number } = {}) {
    const qs = [opts.verify ? 'verify=1' : '', opts.limit ? `limit=${opts.limit}` : ''].filter(Boolean).join('&');
    return this.request('GET', '/v1/audit' + (qs ? `?${qs}` : ''));
  }
}

/** Defensive: strip any proxy/profile password before showing data to a human/LLM (recursive). */
export function redact<T>(v: T): T {
  if (Array.isArray(v)) return v.map(redact) as any;
  if (v && typeof v === 'object') {
    const o: any = {};
    for (const [k, x] of Object.entries(v as any)) o[k] = k === 'password' && typeof x === 'string' && x ? '***' : redact(x);
    return o;
  }
  return v;
}
