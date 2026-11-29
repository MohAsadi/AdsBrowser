// Live check of the ABX_ALLOW_PRIVATE_CHANGE_IP wiring in the BUILT server (dist/main.js), no browser needed.
// Usage: npm run build && node scripts/live-rotation.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { createServer as net } from 'node:net';

const KEY = 'live-rot-key-1234567890';
const free = () => new Promise((r) => { const s = net(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
let hits = 0;
const provider = createServer((_q, res) => { hits++; res.end('ok'); });
await new Promise((r) => provider.listen(0, '127.0.0.1', r));
const pp = provider.address().port;
const results = [];
const ok = (n, c, x = '') => { results.push(c); console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  - ' + x : ''}`); };

async function run(allow) {
  const dir = mkdtempSync(join(tmpdir(), 'abx-liverot-'));
  const apiPort = await free(), uiPort = await free();
  const env = { ...process.env, ABX_PASSWORD: 'p', ABX_DATA_DIR: join(dir, 'd'), ABX_API_KEY: KEY, ABX_API_PORT: String(apiPort), ABX_UI_PORT: String(uiPort) };
  delete env.ABX_ALLOW_PRIVATE_CHANGE_IP;
  if (allow) env.ABX_ALLOW_PRIVATE_CHANGE_IP = '1';
  const srv = spawn(process.execPath, [resolve('packages/core/dist/main.js')], { env, stdio: 'ignore' });
  const api = async (m, p, b) => { const r = await fetch(`http://127.0.0.1:${apiPort}/v1${p}`, { method: m, headers: { authorization: `Bearer ${KEY}`, ...(b ? { 'content-type': 'application/json' } : {}) }, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, j: await r.json().catch(() => ({})) }; };
  try {
    for (let i = 0; i < 100; i++) { try { if ((await api('GET', '/status')).s === 200) break; } catch { /* wait */ } await new Promise((r) => setTimeout(r, 100)); }
    const c = await api('POST', '/rotations', { proxy: { host: '203.0.113.5', port: 8080 }, changeIpUrl: `http://127.0.0.1:${pp}/rotate?t=1` });
    if (allow) {
      ok('env=1: rotation to loopback provider accepted', c.s === 201, `status ${c.s}`);
      const r = await api('POST', '/proxies/change-ip', { rotationId: c.j.id });
      ok('env=1: change-ip 200 and provider hit', r.s === 200 && hits === 1, `status ${r.s} hits ${hits}`);
    } else {
      ok('no env: loopback rotation refused (400)', c.s === 400, `status ${c.s}`);
      ok('no env: provider never contacted', hits === 0, `hits ${hits}`);
    }
  } finally { srv.kill(); await new Promise((r) => setTimeout(r, 800)); try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
}
try { await run(false); await run(true); } finally { provider.close(); }
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
