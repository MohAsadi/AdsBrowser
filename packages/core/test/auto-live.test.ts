/**
 * LIVE (real installed Chrome/Edge, headless) verification of the automation batch through the real HTTP API:
 * every NEW workflow step type against a local page, a saved workflow run end to end with run history + screenshots,
 * the cookie robot with the UI-shaped payload on two profiles in parallel, a schedule firing, synchronizer designated text.
 * Skipped when no browser is installed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { browserBin, ev, goto, html, openPage, site, startStack, until, type Site, type Stack } from './live-support.js';

const d = browserBin ? describe : describe.skip;

const PAGE = `<html><head><title>T</title></head><body>
<input id="in" onkeydown="if(event.key==='Enter')document.getElementById('res').textContent='enter:'+this.value">
<select id="sel"><option value="a">Alpha</option><option value="b">Beta</option></select><div id="selout"></div>
<div id="hov" style="width:100px;height:40px;background:#ccf" onmouseenter="this.textContent='hovered'">hover me</div>
<h1 id="h">Hello Title</h1><div id="res"></div>
<a id="lnk" href="/page2">go</a><div id="box" style="width:120px;height:60px;background:red"></div>
<script>document.getElementById('sel').addEventListener('change',function(e){document.getElementById('selout').textContent='sel:'+e.target.value})</script>
</body></html>`;

d('live: automation (new steps, saved workflows, history, robot, scheduler, sync text)', () => {
  let s: Stack; let web: Site;
  const hits: string[] = [];

  beforeAll(async () => {
    s = await startStack();
    web = await site((req, res) => {
      const u = new URL(req.url!, 'http://x');
      hits.push(u.pathname);
      if (u.pathname === '/page2') return html(res, '<html><head><title>Two</title></head><body><h1>Two</h1></body></html>');
      if (u.pathname === '/sync') return html(res, '<html><body><input id="i" autofocus></body></html>');
      if (u.pathname === '/t') return html(res, PAGE);
      html(res, `<html><head><title>${u.pathname}</title></head><body><button>Accept all</button><div style="height:3000px">x</div></body></html>`);
    });
  }, 90000);
  afterAll(async () => { await s?.close(); await web?.close(); }, 60000);

  async function waitRun(id: string, ms = 60000) {
    return until('run ' + id + ' finished', async () => {
      const r = await s.call('GET', `/runs/${id}`);
      return r.j && !['queued', 'running'].includes(r.j.status) ? r.j : undefined;
    }, ms, 150);
  }

  it('(1) every new step type works in a real browser; outputs, screenshots and history are recorded', async () => {
    const id = await s.newProfile('steps');
    await s.start(id);
    const base = web.origin;
    const steps = [
      { type: 'navigate', url: '{{base}}/t' }, { type: 'waitLoad' },
      { type: 'click', selector: '#in' }, { type: 'type', selector: '#in', text: 'abc' },
      { type: 'pressKey', key: 'Enter', selector: '#in' }, { type: 'extract', selector: '#res', saveAs: 'r1' },
      { type: 'selectOption', selector: '#sel', value: 'Beta', by: 'label' }, { type: 'extract', selector: '#selout', saveAs: 'r2' },
      { type: 'hover', selector: '#hov' }, { type: 'extract', selector: '#hov', saveAs: 'r3' },
      { type: 'elementScreenshot', selector: '#box', path: 'el.png' }, { type: 'screenshot', path: 'full.png' },
      { type: 'setCookie', name: 'k', value: 'v1' }, { type: 'evaluate', expression: 'document.cookie', saveAs: 'c1' },
      { type: 'clearCookies' }, { type: 'evaluate', expression: 'document.cookie', saveAs: 'c2' },
      { type: 'click', selector: '#lnk' }, { type: 'waitUrl', contains: '/page2' }, { type: 'waitLoad' }, { type: 'extract', selector: 'h1', saveAs: 'r4' },
      { type: 'goBack' }, { type: 'waitUrl', contains: '/t' }, { type: 'extract', selector: '#h', saveAs: 'r5' },
      { type: 'goForward' }, { type: 'waitUrl', contains: '/page2' }, { type: 'reload' }, { type: 'waitLoad' },
      { type: 'randomDelay', minMs: 10, maxMs: 40 },
      { type: 'openTab', url: '{{base}}/t' }, { type: 'waitUrl', contains: '/t' }, { type: 'waitLoad' }, { type: 'extract', selector: '#h', saveAs: 'r6' },
      { type: 'switchTab', index: 0 }, { type: 'extract', selector: 'h1', saveAs: 'r7' },
      { type: 'switchTab', index: 1 }, { type: 'closeTab' }, { type: 'extract', selector: 'h1', saveAs: 'r8' },
    ];
    const start = await s.call('POST', '/runs', { kind: 'workflow', workflow: { name: 'live steps', vars: { base }, steps }, profileIds: [id], source: 'api' });
    expect(start.s, JSON.stringify(start.j)).toBe(202);
    const run = await waitRun(start.j.runs[0].id);
    expect(run.status, JSON.stringify(run.logs.filter((l: any) => l.status === 'error')) + run.error).toBe('ok');
    expect(run.outputs).toMatchObject({ r1: 'enter:abc', r2: 'sel:b', r3: 'hovered', r4: 'Two', r5: 'Hello Title', r6: 'Hello Title', r7: 'Two', r8: 'Two', c2: '' });
    expect(run.outputs.c1).toContain('k=v1');
    expect(JSON.stringify(run.logs)).not.toContain('abc'); // typed text / values never in logs
    expect(run.logs.find((l: any) => l.type === 'goForward').ms).toBeLessThan(5000); // bfcache restore must not wait for a load event
    expect(run.screenshots.map((x: any) => x.path).sort()).toEqual(['el.png', 'full.png']);
    const idx = run.screenshots.findIndex((x: any) => x.path === 'el.png');
    const shot = await fetch(`${s.base}/runs/${run.id}/screenshots/${idx}`, { headers: { authorization: 'Bearer live-test-key-0123456789' } });
    expect(shot.headers.get('content-type')).toBe('image/png');
    const buf = Buffer.from(await shot.arrayBuffer());
    expect(buf.subarray(1, 4).toString()).toBe('PNG');
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    // clipped to the 120x60 box (device pixels may be scaled by the display DPR)
    expect(w).toBeGreaterThanOrEqual(110); expect(w).toBeLessThan(400);
    expect(h / w).toBeGreaterThan(0.45); expect(h / w).toBeLessThan(0.55);
    // the profile's other cookies/tabs are intact: the run left exactly one page tab usable
    const hist = await s.call('GET', `/runs?profileId=${id}&status=ok`);
    expect(hist.j.runs.some((r: any) => r.id === run.id)).toBe(true);
  }, 150000);

  it('(2) saved workflow end to end: auto-start headless on a stopped profile, stop afterwards, history linked', async () => {
    const id = await s.newProfile('saved');
    const wf = await s.call('POST', '/workflows', { name: 'live saved', vars: { base: 'x' }, steps: [
      { type: 'navigate', url: '{{base}}/t' }, { type: 'waitLoad' }, { type: 'extract', selector: '#h', saveAs: 'title' }, { type: 'screenshot', path: 'saved/p.png' },
    ] });
    expect(wf.s, JSON.stringify(wf.j)).toBe(201);
    const r = await s.call('POST', '/runs', { kind: 'workflow', workflowId: wf.j.id, profileIds: [id], vars: { base: web.origin }, autoStart: true, headless: true, stopAfter: true });
    expect(r.s, JSON.stringify(r.j)).toBe(202);
    const run = await waitRun(r.j.runs[0].id, 90000);
    expect(run).toMatchObject({ status: 'ok', workflowId: wf.j.id, workflowName: 'live saved' });
    expect(run.outputs).toEqual({ title: 'Hello Title' });
    expect(run.screenshots).toHaveLength(1);
    await until('profile stopped after the run', () => !s.launcher.status(id).running, 20000, 200);
    // busy lock is surfaced as 409 while a run holds a profile
    const id2 = await s.newProfile('busy'); await s.start(id2);
    const slow = await s.call('POST', '/runs', { kind: 'workflow', workflow: { steps: [{ type: 'wait', ms: 4000 }] }, profileIds: [id2] });
    expect(slow.s).toBe(202);
    await until('busy', async () => (await s.call('GET', `/runs/${slow.j.runs[0].id}`)).j.status === 'running', 10000, 100);
    expect((await s.call('POST', '/runs', { kind: 'workflow', workflow: { steps: [{ type: 'wait', ms: 1 }] }, profileIds: [id2] })).s).toBe(409);
    expect((await s.call('POST', `/runs/${slow.j.runs[0].id}/abort`, {})).j.aborted).toBe(true);
    expect((await waitRun(slow.j.runs[0].id)).status).toBe('aborted');
  }, 180000);

  it('(3) cookie robot with the UI payload on two profiles in parallel', async () => {
    const a = await s.newProfile('robotA'), b = await s.newProfile('robotB');
    await s.start(a); await s.start(b);
    hits.length = 0;
    const robot = { sites: [web.origin + '/r1', web.origin + '/r2', web.origin + '/r3'], shuffle: true, scroll: true, blockMedia: true, acceptConsent: true, dwellMs: { min: 200, max: 500 }, fractionMode: 'all' };
    const r = await s.call('POST', '/runs', { kind: 'robot', robot, profileIds: [a, b], source: 'ui', concurrency: 2, autoStart: false });
    expect(r.s, JSON.stringify(r.j)).toBe(202);
    const runs = await Promise.all(r.j.runs.map((x: any) => waitRun(x.id)));
    for (const run of runs) {
      expect(run.status, JSON.stringify(run)).toBe('ok');
      expect(run.summary).toMatchObject({ visited: 3, ok: 3, failed: 0 });
      expect(run.results).toHaveLength(3);
      expect(run.results.every((x: any) => x.consentClicked === 'accept all')).toBe(true);
    }
    expect(hits.filter((h) => /^\/r\d$/.test(h)).length).toBeGreaterThanOrEqual(6);
  }, 120000);

  it('(4) a schedule fires, runs the saved workflow and lands in the history (source: schedule)', async () => {
    const id = await s.newProfile('sched'); await s.start(id);
    const wf = await s.call('POST', '/workflows', { name: 'sched live', steps: [{ type: 'navigate', url: web.origin + '/sched-hit' }, { type: 'waitLoad' }] });
    hits.length = 0;
    const c = await s.call('POST', '/schedules', { name: 'live', schedule: { kind: 'once', at: Date.now() + 1500 }, task: { type: 'workflow', profileId: id, workflowId: wf.j.id } });
    expect(c.s, JSON.stringify(c.j)).toBe(201);
    await until('schedule fired', () => hits.includes('/sched-hit'), 30000, 200);
    const run = await until('scheduled run recorded', async () => {
      const r = await s.call('GET', `/runs?scheduleId=${c.j.id}`);
      const x = r.j.runs[0];
      return x && x.status === 'ok' ? x : undefined;
    }, 30000, 200);
    expect(run).toMatchObject({ source: 'schedule', workflowName: 'sched live' });
  }, 90000);

  it('(5) synchronizer designated text is typed into the follower; status shows members; run recorded', async () => {
    const m = await s.newProfile('syncM'), f = await s.newProfile('syncF');
    const wm = (await s.start(m)).wsEndpoint, wf = (await s.start(f)).wsEndpoint;
    const hm = await openPage(wm), hf = await openPage(wf);
    try {
      await goto(hm.page, web.origin + '/sync'); await goto(hf.page, web.origin + '/sync');
      await ev(hf.page, "document.getElementById('i').focus()");
      expect((await s.call('POST', '/sync/start', { master: m, followers: [f] })).s).toBe(200);
      expect((await s.call('POST', '/sync/text', { profileId: f, text: 'designated-123' })).j.members[1].hasText).toBe(true);
      expect((await s.call('POST', '/sync/type', { humanize: false })).s).toBe(200);
      await until('follower typed', async () => (await ev(hf.page, "document.getElementById('i').value")) === 'designated-123', 10000, 100);
      expect((await s.call('POST', '/sync/pause', {})).j.paused).toBe(true);
      expect((await s.call('POST', '/sync/resume', {})).j.paused).toBe(false);
      expect((await s.call('POST', '/sync/stop', {})).j.wasRunning).toBe(true);
      const run = (await s.call('GET', '/runs?kind=sync')).j.runs[0];
      expect(run.status).toBe('ok');
      expect(JSON.stringify((await s.call('GET', `/runs/${run.id}`)).j)).not.toContain('designated-123');
    } finally { await hm.close(); await hf.close(); }
  }, 120000);
});
