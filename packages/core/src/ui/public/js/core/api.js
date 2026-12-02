// API (through the local /api proxy; the real API key never reaches the browser).
import { t } from './i18n.js';
import { state } from './state.js';

let onUnauthorized = () => {};
/** The session module registers its logout here (api must not import it: keeps the graph acyclic). */
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

export async function api(method, path, body) {
  const res = await fetch('/api' + path, {
    method,
    headers: { 'x-abx-session': state.token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (res.status === 401 && !path.startsWith('/profiles/')) onUnauthorized();
  if (!res.ok) {
    const e = new Error((data && data.error) || t('core.api.http', 'HTTP error {status}', { status: res.status }));
    e.status = res.status; e.data = data;
    throw e;
  }
  return data;
}
