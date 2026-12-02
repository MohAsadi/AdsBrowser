import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PAGE_HTML, PAGE_SCRIPT } from './pageScript.js';

/**
 * One-shot listener on 127.0.0.1 (random port, random token path) that exists only for the duration of one check. It serves the audit page and
 * echoes the request headers the profile's browser actually sends (Accept-Language, UA, client hints). It is NOT the API (which demands a
 * Bearer key and answers other Host headers with 403), carries no data of ours, answers only GET on its two token paths and is closed in `finally`.
 */
export interface DiagServer { pageUrl: string; port: number; requests: number; close(): Promise<void> }

export async function startDiagServer(opts: { maxLifeMs?: number } = {}): Promise<DiagServer> {
  const token = randomBytes(16).toString('hex');
  let port = 0;
  const state = { requests: 0 };
  const server: Server = createServer((req, res) => {
    const host = String(req.headers.host ?? '');
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) { res.writeHead(404).end(); return; }
    if (u.pathname === `/${token}/page`) {
      state.requests++;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(PAGE_HTML(PAGE_SCRIPT));
      return;
    }
    if (u.pathname === `/${token}/echo`) {
      state.requests++;
      const h: Record<string, string> = {};
      for (const k of ['accept-language', 'user-agent', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'accept-encoding', 'accept']) {
        const v = req.headers[k]; if (v !== undefined) h[k] = Array.isArray(v) ? v.join(',') : v;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(h));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  port = (server.address() as AddressInfo).port;
  const life = setTimeout(() => { server.closeAllConnections?.(); server.close(); }, opts.maxLifeMs ?? 90_000);
  life.unref?.();
  return {
    port, pageUrl: `http://127.0.0.1:${port}/${token}/page`,
    get requests() { return state.requests; },
    close: () => new Promise<void>((resolve) => { clearTimeout(life); server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
