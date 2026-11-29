/** Cookie + localStorage import/export into a RUNNING profile via CDP. */
import { toCdpCookies, fromCdpCookies, localStorageRestoreScript, LOCAL_STORAGE_DUMP_SCRIPT, type Cookie, type LocalStorageEntry } from '../data/cookies.js';
import { waitForEvent, type CdpTransport } from './cdp.js';

export interface CookieIoOptions {
  /** 'network' = Network.setCookies/getAllCookies (page session); 'storage' = Storage.setCookies/getCookies (browser endpoint). */
  via?: 'network' | 'storage';
  /** Cookies per set call (default 200). */
  chunkSize?: number;
}

export async function importCookies(cdp: CdpTransport, cookies: Cookie[], opts: CookieIoOptions = {}): Promise<number> {
  const params = toCdpCookies(cookies);
  const chunk = opts.chunkSize ?? 200;
  const storage = opts.via === 'storage';
  if (!storage) await cdp.send('Network.enable');
  for (let i = 0; i < params.length; i += chunk) {
    await cdp.send(storage ? 'Storage.setCookies' : 'Network.setCookies', { cookies: params.slice(i, i + chunk) });
  }
  return params.length;
}

export async function exportCookies(cdp: CdpTransport, opts: CookieIoOptions = {}): Promise<Cookie[]> {
  const storage = opts.via === 'storage';
  if (!storage) await cdp.send('Network.enable');
  const r = await cdp.send<{ cookies: any[] }>(storage ? 'Storage.getCookies' : 'Network.getAllCookies');
  return fromCdpCookies(r.cookies ?? []);
}

async function gotoOrigin(page: CdpTransport, origin: string, loadTimeoutMs: number) {
  await page.send('Page.enable');
  const loaded = waitForEvent(page, 'Page.loadEventFired', { timeoutMs: loadTimeoutMs }).catch(() => undefined);
  await page.send('Page.navigate', { url: origin + '/' });
  await loaded;
}

function throwIfException(r: any, what: string) {
  if (r?.exceptionDetails) throw new Error(`${what}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'script error'}`);
}

/** Navigates the page to each origin and restores its localStorage. Returns total items written. */
export async function importLocalStorage(page: CdpTransport, entries: LocalStorageEntry[], o: { loadTimeoutMs?: number } = {}): Promise<number> {
  let n = 0;
  for (const e of entries) {
    await gotoOrigin(page, e.origin, o.loadTimeoutMs ?? 15000);
    const r = await page.send('Runtime.evaluate', { expression: localStorageRestoreScript(e), returnByValue: true });
    throwIfException(r, `localStorage import for ${e.origin}`);
    n += Object.keys(e.items).length;
  }
  return n;
}

export async function exportLocalStorage(page: CdpTransport, origins: string[], o: { loadTimeoutMs?: number } = {}): Promise<LocalStorageEntry[]> {
  const out: LocalStorageEntry[] = [];
  for (const origin of origins) {
    await gotoOrigin(page, origin, o.loadTimeoutMs ?? 15000);
    const r = await page.send('Runtime.evaluate', { expression: LOCAL_STORAGE_DUMP_SCRIPT, returnByValue: true });
    throwIfException(r, `localStorage export for ${origin}`);
    out.push({ origin: new URL(origin).origin, items: (r.result?.value ?? {}) as Record<string, string> });
  }
  return out;
}
