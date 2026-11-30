// Repro / regression check for the fingerprint-chromium canvas hang found on 150.0.7871.186 (Windows 11):
// with --fingerprint=<seed>, canvas 2D fillText() followed by a readback (toDataURL/getImageData) never returns.
//
//   node scripts/engine-canvas-repro.mjs [--path <chrome.exe>] [--timeout-ms 8000]
//
// Executes the given engine (default: ABX_ENGINE_PATH from .env) several times in throwaway profiles, headless, on
// 127.0.0.1 only, and kills only the PIDs it started. Use it to compare engine releases before adopting one:
//   node scripts/setup-engine.mjs --release 148.0.7778.215   (then re-run this script)
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
let exe = arg('--path');
if (!exe && existsSync('.env')) {
  const m = /^ABX_ENGINE_PATH=(.*)$/m.exec(readFileSync('.env', 'utf8'));
  if (m) exe = m[1].trim().replace(/^["']|["']$/g, '');
}
if (!exe || !existsSync(exe)) { console.error('No engine: pass --path <chrome.exe> or set ABX_ENGINE_PATH in .env'); process.exit(2); }
const timeoutMs = Number(arg('--timeout-ms') ?? 8000);
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

const EXPR = '(()=>{const c=document.createElement("canvas");c.width=280;c.height=64;const x=c.getContext("2d");x.fillStyle="#f60";x.fillRect(5,1,62,20);x.font="14px Arial";x.fillText("Cwm fjordbank",2,15);return c.toDataURL().length})()';

async function run(label, extraArgs) {
  const dir = mkdtempSync(join(tmpdir(), 'abx-repro-'));
  const port = await freePort();
  const child = spawn(exe, [`--user-data-dir=${dir}`, `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', '--headless=new', '--no-first-run', '--no-default-browser-check', ...extraArgs, 'about:blank'], { stdio: 'ignore', windowsHide: true });
  let result = 'ERROR';
  try {
    let ver;
    for (let i = 0; i < 100 && !ver; i++) { try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await new Promise((r) => setTimeout(r, 200)); } }
    const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    let id = 0; const pend = new Map();
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
    const t0 = Date.now();
    result = await new Promise((resolve) => {
      const i = ++id; pend.set(i, (m) => resolve(`OK   ${Date.now() - t0} ms  (${ver.Browser})`));
      ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: EXPR, returnByValue: true } }));
      setTimeout(() => resolve(`HUNG (no reply in ${timeoutMs} ms)  (${ver.Browser})`), timeoutMs);
    });
    ws.close();
  } catch (e) { result = 'ERROR ' + String(e).slice(0, 80); }
  finally {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    await new Promise((r) => setTimeout(r, 800));
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  console.log(label.padEnd(46), result);
}

console.log(`engine: ${exe}\n`);
await run('no fingerprint flags (control)', []);
await run('--fingerprint=11', ['--fingerprint=11']);
await run('--fingerprint=1000', ['--fingerprint=1000']);
await run('--fingerprint=11 --disable-spoofing=canvas', ['--fingerprint=11', '--disable-spoofing=canvas']);
await run('--fingerprint=11 --disable-spoofing=font', ['--fingerprint=11', '--disable-spoofing=font']);
