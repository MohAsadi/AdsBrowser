import { pathToFileURL } from 'node:url';
import { CDP_JS } from './env.js';
import { until } from './stack.js';

type CdpSession = { send<T = any>(m: string, p?: Record<string, unknown>, t?: number): Promise<T> };
export interface Page { send: CdpSession['send']; eval<T = any>(expr: string): Promise<T>; goto(url: string, ready?: string): Promise<void>; close(): Promise<void> }

let cdpMod: Promise<any> | undefined;
const loadCdp = () => (cdpMod ??= import(/* @vite-ignore */ pathToFileURL(CDP_JS).href));

/**
 * A raw CDP connection that mirrors what our own bridge does: Page.navigate + Runtime.evaluate, and NOTHING ELSE
 * (no Runtime.enable unless a test explicitly asks for it). `ready` is a JS expression polled until truthy after navigation.
 */
export async function openPage(wsEndpoint: string): Promise<Page> {
  const { CdpClient } = await loadCdp();
  const client = await CdpClient.connect(wsEndpoint, { timeoutMs: 30000, connectTimeoutMs: 15000 });
  const s: CdpSession = await client.firstPage();
  const ev = async <T = any>(expression: string): Promise<T> => {
    const r = await s.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value as T;
  };
  return {
    send: s.send.bind(s), eval: ev,
    async goto(url, ready = "document.readyState === 'complete'") {
      const r = await s.send('Page.navigate', { url });
      if (r.errorText) throw new Error(`navigate ${url}: ${r.errorText}`);
      await until(`page ${url} ready`, async () => { try { return (await ev<boolean>(`location.href === ${JSON.stringify(url)} && (${ready})`)) === true; } catch { return false; } }, 30000, 100);
    },
    close: () => client.close(),
  };
}

export const sha256 = async (s: string) => (await import('node:crypto')).createHash('sha256').update(s).digest('hex');

/** Offset (minutes, getTimezoneOffset convention: UTC - local) of an IANA zone at an instant, computed in Node. */
export function tzOffsetMinutes(tz: string, ms: number): number {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return Math.round((Math.floor(ms / 1000) * 1000 - asUtc) / 60000);
}

export function hostTimeZone(): string { return Intl.DateTimeFormat().resolvedOptions().timeZone; }
