/**
 * LIVE verification of the Task Runner with 2 throwaway profiles in real headless Chrome/Edge, each behind ITS OWN local SOCKS5 proxy
 * (Chrome never proxies loopback, so the "internet" is made-up *.invalid names that each proxy maps to its own local fake server):
 *   plan: search "shoes" on <fake search engine>, open <fake target>, scroll and read
 * The fake pages record every input event the page receives (isTrusted, timestamps, coordinates) and post them to their own server.
 * No real site is contacted. Skipped without a browser.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { CdpClient } from '../src/automation/cdp.js';
import { browserBin, html, site, startStack, until, type Site, type Stack } from './live-support.js';

const d = browserBin ? describe : describe.skip;
const RT = ['Runtime', 'Console', 'Debugger', 'Log'].map((x) => x + '.enable'); // built by concatenation: never the literal in one piece

const RECORDER = `<script>
(() => {
  const ev = []; const rect = (t) => { const r = t && t.getBoundingClientRect ? t.getBoundingClientRect() : null; return r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null; };
  const add = (e, extra) => ev.push({ t: performance.now(), type: e.type, trusted: e.isTrusted, key: e.key, code: e.code, x: e.clientX, y: e.clientY, dy: e.deltaY, rect: e.type === 'mousedown' ? rect(e.target) : undefined, tag: e.target && e.target.tagName, ...(extra || {}) });
  for (const t of ['keydown', 'keyup', 'mousemove', 'mousedown', 'mouseup', 'click', 'wheel']) addEventListener(t, (e) => add(e), { capture: true, passive: true });
  const flush = () => { if (!ev.length) return; const body = JSON.stringify({ page: location.pathname, events: ev.splice(0) }); try { navigator.sendBeacon('/log', body); } catch (e) {} };
  setInterval(flush, 300); addEventListener('pagehide', flush); addEventListener('visibilitychange', flush);
  const err = new Error(); let hit = false; Object.defineProperty(err, 'stack', { get() { hit = true; return ''; } }); setTimeout(() => { console.debug(err); setTimeout(() => navigator.sendBeacon('/log', JSON.stringify({ page: location.pathname, events: [{ type: 'rtprobe', hit }] })), 100); }, 400);
})();
</script>`;
const LOREM = Array.from({ length: 60 }, (_, i) => `<p>Paragraph ${i}. Running shoes are designed for comfort and cushioning, with a focus on durability and fit. ${'Words '.repeat(30)}</p>`).join('');

interface Fake { site: Site; events: Array<{ page: string; e: any }>; paths: string[] }
async function fakeWeb(): Promise<Fake> {
  const events: Fake['events'] = []; const paths: string[] = [];
  const s = await site((req, res) => {
    const u = new URL(req.url!, 'http://x');
    paths.push(`${req.method} ${u.pathname}${u.search}`);
    if (req.method === 'POST' && u.pathname === '/log') {
      const chunks: Buffer[] = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => { try { const j = JSON.parse(Buffer.concat(chunks).toString()); for (const e of j.events) events.push({ page: j.page, e }); } catch { /* */ } res.writeHead(204).end(); });
      return;
    }
    if (u.pathname === '/') return html(res, `<html><head><title>Fake search</title></head><body style="font:16px sans-serif"><h1>Fake search</h1><form action="/results" method="get"><input id="q" name="q" type="search" style="width:420px;height:36px;margin:60px 0 0 80px"><button type="submit" style="height:36px">Go</button></form>${RECORDER}</body></html>`);
    if (u.pathname === '/results') return html(res, `<html><head><title>Results</title></head><body><h1>Results for ${u.searchParams.get('q')}</h1><div class="result"><a href="http://target.invalid/article">Result one</a></div><div class="result"><a href="http://target.invalid/article">Result two</a></div>${RECORDER}</body></html>`);
    if (u.pathname === '/article') return html(res, `<html><head><title>Article</title></head><body style="font:16px/1.5 sans-serif;margin:20px 80px"><h1>Article</h1>${LOREM}<p><a href="/more">More on this site</a></p>${RECORDER}</body></html>`);
    html(res, `<html><body>${u.pathname}${RECORDER}</body></html>`);
  });
  return { site: s, events, paths };
}

/** SOCKS5 upstream (user/pass) mapping the made-up host names to this profile's own fake server. */
function socks5(user: string, pass: string, route: (host: string) => number | undefined) {
  const log = { creds: [] as string[], targets: [] as string[] };
  const srv = net.createServer((sock) => {
    let buf = Buffer.alloc(0); let stage = 0; sock.on('error', () => undefined);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0) { if (buf.length < 2 || buf.length < 2 + buf[1]!) return; const m = [...buf.subarray(2, 2 + buf[1]!)]; buf = buf.subarray(2 + buf[1]!); if (!m.includes(2)) { sock.end(Buffer.from([5, 0xff])); return; } sock.write(Buffer.from([5, 2])); stage = 1; }
      if (stage === 1) { if (buf.length < 2) return; const ul = buf[1]!; if (buf.length < 3 + ul) return; const pl = buf[2 + ul]!; if (buf.length < 3 + ul + pl) return; const u = buf.subarray(2, 2 + ul).toString(), p = buf.subarray(3 + ul, 3 + ul + pl).toString(); buf = buf.subarray(3 + ul + pl); log.creds.push(`${u}:${p}`); if (u !== user || p !== pass) { sock.end(Buffer.from([1, 1])); return; } sock.write(Buffer.from([1, 0])); stage = 2; }
      if (stage === 2) {
        if (buf.length < 5) return; if (buf[3] !== 3) { sock.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
        const len = buf[4]!; if (buf.length < 5 + len + 2) return;
        const host = buf.subarray(5, 5 + len).toString(); const port = buf.readUInt16BE(5 + len); buf = buf.subarray(5 + len + 2); stage = 3; sock.off('data', onData); sock.pause();
        log.targets.push(`${host}:${port}`);
        const to = route(host);
        if (!to) { sock.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
        const t = net.connect(to, '127.0.0.1', () => { sock.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); sock.pipe(t); t.pipe(sock); sock.resume(); });
        t.on('error', () => sock.destroy()); sock.on('close', () => t.destroy());
      }
    };
    sock.on('data', onData);
  });
  return { srv, log, listen: () => new Promise<number>((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as AddressInfo).port))) };
}

d('live: task runner (2 profiles, each behind its own proxy; fake search engine + target)', () => {
  let s: Stack; const webs: Fake[] = []; const proxies: Array<ReturnType<typeof socks5>> = []; const methods: string[] = [];
  const ids: string[] = []; let run: any;

  beforeAll(async () => {
    s = await startStack({
      startTimeoutMs: 60000,
      api: { connectCdp: async (ws: string) => { const c = await CdpClient.connect(ws, { timeoutMs: 20000 }); const orig = c.send.bind(c); (c as any).send = (m: string, ...r: any[]) => { methods.push(m); return (orig as any)(m, ...r); }; return c as any; } },
    });
    for (let i = 0; i < 2; i++) {
      const w = await fakeWeb(); webs.push(w);
      const p = socks5('u' + i, 'p' + i, () => w.site.port); proxies.push(p);
      const port = await p.listen();
      ids.push(await s.newProfile('task', { proxy: { type: 'socks5', host: '127.0.0.1', port, username: 'u' + i, password: 'p' + i } }));
    }
  }, 120000);
  afterAll(async () => { await s?.close(); for (const p of proxies) p.srv.close(); for (const w of webs) await w.site.close(); }, 60000);

  it('runs the plan on both profiles, staggered, through their own proxies', async () => {
    const prompt = 'search "shoes" on http://search.invalid/ then open http://target.invalid/article, scroll and read';
    const plan = await s.call('POST', '/tasks/plan', { prompt });
    expect(plan.j.ok, JSON.stringify(plan.j)).toBe(true);
    const r = await s.call('POST', '/tasks/run', { prompt, profileIds: ids, options: { maxConcurrent: 2, startDelay: { minSec: 0, maxSec: 4 }, actionPace: 'fast', typoRate: 0, headless: true } });
    expect(r.s, JSON.stringify(r.j)).toBe(202);
    run = r.j;
    const starts = run.profiles.map((p: any) => p.startAt);
    expect(new Set(starts).size).toBe(2); // start offsets differ
    const fin = await until('run finished', async () => { const v = (await s.call('GET', `/tasks/runs/${run.id}`)).j; return v.status === 'finished' || v.status === 'aborted' ? v : undefined; }, 170000, 500);
    expect(fin.profiles.map((p: any) => `${p.status} ${p.reason?.message ?? ''}`)).toEqual(['done ', 'done ']);
  }, 200000);

  it('each profile typed "shoes" with realistic key timings (trusted keydown/keyup, varied positive intervals)', () => {
    for (const w of webs) {
      const keys = w.events.filter((x) => x.page === '/' && (x.e.type === 'keydown' || x.e.type === 'keyup'));
      const downs = keys.filter((k) => k.e.type === 'keydown');
      expect(downs.map((k) => k.e.key).join('')).toBe('shoesEnter');
      expect(keys.every((k) => k.e.trusted === true)).toBe(true);
      expect(keys.filter((k) => k.e.type === 'keyup').length).toBeGreaterThanOrEqual(downs.length - 1); // the Enter keyup lands after the form navigated away
      const gaps = downs.slice(1).map((k, i) => k.e.t - downs[i]!.e.t);
      expect(gaps.every((g) => g > 15)).toBe(true);
      expect(new Set(gaps.map((g) => Math.round(g))).size).toBeGreaterThan(2);
      const dwell = downs.filter((k) => k.e.key !== 'Enter').map((k) => keys.find((u) => u.e.type === 'keyup' && u.e.key === k.e.key && u.e.t > k.e.t)!.e.t - k.e.t);
      expect(dwell.every((x) => x > 10 && x < 400)).toBe(true);
    }
  });
  it('results page loaded and the target was visited, only on that profile\'s own server', () => {
    for (const w of webs) {
      expect(w.paths).toContain('GET /results?q=shoes');
      expect(w.paths).toContain('GET /article');
    }
  });
  it('mouse events were produced with non-straight paths, and the click landed inside the box, not at its exact centre', () => {
    for (const w of webs) {
      const mv = w.events.filter((x) => x.page === '/' && x.e.type === 'mousemove' && x.e.trusted);
      expect(mv.length).toBeGreaterThan(8);
      const a = mv[0]!.e, b = mv[mv.length - 1]!.e; const len = Math.hypot(b.x - a.x, b.y - a.y);
      const dev = Math.max(...mv.map((m) => Math.abs((b.x - a.x) * (a.y - m.e.y) - (a.x - m.e.x) * (b.y - a.y)) / (len || 1)));
      expect(dev).toBeGreaterThan(1.5);
      const down = w.events.find((x) => x.page === '/' && x.e.type === 'mousedown')!.e;
      expect(down.trusted).toBe(true); expect(down.tag).toBe('INPUT');
      const r = down.rect; expect(down.x).toBeGreaterThan(r.x); expect(down.x).toBeLessThan(r.x + r.w); expect(down.y).toBeGreaterThan(r.y); expect(down.y).toBeLessThan(r.y + r.h);
      expect(down.x === Math.round(r.x + r.w / 2) && down.y === Math.round(r.y + r.h / 2)).toBe(false);
    }
  });
  it('the target page was scrolled with trusted wheel events', () => {
    for (const w of webs) {
      const wh = w.events.filter((x) => x.page === '/article' && x.e.type === 'wheel');
      expect(wh.length).toBeGreaterThan(3); expect(wh.every((x) => x.e.trusted)).toBe(true);
    }
  });
  it('each profile used its own proxy (own credentials, both made-up hosts) and nothing else', () => {
    proxies.forEach((p, i) => {
      expect(new Set(p.log.creds)).toEqual(new Set([`u${i}:p${i}`]));
      expect(p.log.targets.some((t) => t.startsWith('search.invalid'))).toBe(true);
      expect(p.log.targets.some((t) => t.startsWith('target.invalid'))).toBe(true);
    });
  });
  it('no Runtime/Console/Debugger/Log enable was sent over the task runner connections, and the page-side probe did not fire', () => {
    expect(methods.length).toBeGreaterThan(50);
    for (const m of RT) expect(methods, m).not.toContain(m);
    expect(methods).toContain('Input.dispatchKeyEvent'); expect(methods).toContain('Input.dispatchMouseEvent');
    for (const w of webs) for (const x of w.events.filter((e) => e.e.type === 'rtprobe')) expect(x.e.hit).toBe(false);
  });
  it('history has a task entry per profile without the typed text', async () => {
    const h = await s.call('GET', '/runs?kind=task');
    expect(h.j.runs.length).toBe(2); expect(JSON.stringify(h.j)).not.toMatch(/shoes/);
  });
});
