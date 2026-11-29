/**
 * LIVE verification of start/stop/kill-tree: 5 real profiles started concurrently, stopped concurrently through the API,
 * then NO process whose command line contains the profile temp dir may remain, and purge must succeed (no EBUSY).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { browserBin, ev, goto, openPage, processesWith, startStack, until, type Stack } from './live-support.js';

const d = browserBin ? describe : describe.skip;

d('live: concurrent start, stop kills the whole tree, purge works', () => {
  let s: Stack;
  beforeAll(async () => { s = await startStack(); }, 30000);
  afterAll(async () => { await s?.close(); }, 60000);

  it('5 profiles: concurrent start -> distinct pids/ports -> concurrent stop -> no leftover process -> purge', async () => {
    const ids = await Promise.all([1, 2, 3, 4, 5].map((i) => s.newProfile(`k${i}`)));
    const infos = await Promise.all(ids.map((id) => s.start(id)));
    expect(new Set(infos.map((i) => i.port)).size).toBe(5);
    expect(new Set(infos.map((i) => i.pid)).size).toBe(5);

    // every browser is alive and isolated: its own user-data-dir in the command line, and answers over CDP
    const alive = await processesWith(s.dir);
    for (const id of ids) {
      const dir = s.store.userDataDir(id);
      expect(alive.some((p) => p.cmd.includes(dir) && /--remote-debugging-port=\d+/.test(p.cmd)), `main process of ${id}`).toBe(true);
    }
    expect(alive.length).toBeGreaterThanOrEqual(5);
    const h = await openPage(infos[2]!.wsEndpoint);
    try { await goto(h.page, 'about:blank'); expect(await ev(h.page, '1+1')).toBe(2); } finally { await h.close(); }
    expect((await s.call('GET', '/status')).j.running).toBe(5);

    // stop all concurrently through the API
    const stops = await Promise.all(ids.map((id) => s.call('POST', `/profiles/${id}/stop`, {})));
    expect(stops.every((r) => r.s === 200 && r.j.wasRunning === true)).toBe(true);
    expect((await s.call('GET', '/status')).j.running).toBe(0);

    // the whole tree (renderer/gpu/utility children included) is gone
    const left = await until('no process left with the data dir in its command line', async () => ((await processesWith(s.dir)).length === 0 ? true : false), 15000, 300)
      .then(() => [], async () => processesWith(s.dir));
    expect(left.map((p) => `${p.pid} ${p.name}`)).toEqual([]);

    // purge: directories removed, rows gone, no EBUSY
    for (const id of ids) {
      const dir = s.store.userDataDir(id);
      expect(existsSync(dir)).toBe(true);
      const r = await s.call('DELETE', `/profiles/${id}?purge=1`);
      expect(r.s, JSON.stringify(r.j)).toBe(200);
      expect(existsSync(dir)).toBe(false);
      expect((await s.call('GET', `/profiles/${id}`)).s).toBe(404);
    }
  }, 150000);

  it('stop of a not-running profile is a clean no-op and a stopped profile can be started again', async () => {
    const id = await s.newProfile('again');
    expect((await s.call('POST', `/profiles/${id}/stop`, {})).j.wasRunning).toBe(false);
    await s.start(id);
    expect((await s.call('POST', `/profiles/${id}/stop`, {})).j.wasRunning).toBe(true);
    const i2 = await s.start(id);
    expect(i2.wsEndpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\//);
    await s.call('POST', `/profiles/${id}/stop`, {});
    expect((await s.call('DELETE', `/profiles/${id}?purge=1`)).s).toBe(200);
  }, 90000);
});
