#!/usr/bin/env node
// Installs the fingerprint-chromium engine (adryfish/fingerprint-chromium, BSD-3) from its GitHub release ZIP, verifies it
// against a pinned or GitHub-reported SHA-256, extracts it safely, records engine-lock.json, writes .env and smoke-launches it.
//
//   node scripts/setup-engine.mjs [--release <tag>|latest] [--dry-run] [--yes] [--accept-unpinned] [--keep-zip]
//        [--verify-only --path <chrome.exe>] [--no-env] [--no-verify] [--dir engines] [--api-base URL]
//
// Trust model: for a PINNED tag the API size+digest must equal the table in scripts/lib/engine-setup.mjs (otherwise abort:
// supply-chain tamper signal). For any other tag/latest, trust rests on GitHub's own digest, so it needs --accept-unpinned
// plus an interactive confirmation (or --yes). The installer .exe is never used; only the ZIP.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  REPO, DEFAULT_API_BASE, DEFAULT_TAG, PINNED_RELEASES, MAX_DOWNLOAD_BYTES, MAX_REDIRECTS, SetupError,
  selectAsset, checkPin, validateApiBase, validateDownloadUrl, validateRedirect, versionFromDir, parseEnv, mergeEnv,
  parseNetstat, parseSs, assessListeners, validateTree,
} from './lib/engine-setup.mjs';

const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const o = { release: DEFAULT_TAG, dir: 'engines', apiBase: DEFAULT_API_BASE };
  const flags = { '--dry-run': 'dryRun', '--yes': 'yes', '--accept-unpinned': 'acceptUnpinned', '--keep-zip': 'keepZip', '--verify-only': 'verifyOnly', '--no-env': 'noEnv', '--no-verify': 'noVerify' };
  const values = { '--release': 'release', '--dir': 'dir', '--api-base': 'apiBase', '--path': 'path' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (flags[a]) o[flags[a]] = true;
    else if (values[a]) { if (i + 1 >= argv.length) throw new SetupError(`${a} needs a value`); o[values[a]] = argv[++i]; }
    else throw new SetupError(`unknown argument: ${a}`);
  }
  if (o.verifyOnly && !o.path) throw new SetupError('--verify-only needs --path <chrome.exe>');
  return o;
}

async function confirm(opts, question) {
  if (opts.yes) return true;
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim()); } finally { rl.close(); }
}

async function fetchReleases(apiBase) {
  const url = `${apiBase}/repos/${REPO}/releases?per_page=100`;
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000), headers: { accept: 'application/vnd.github+json', 'user-agent': 'abx-setup-engine' } });
  if (!res.ok) throw new SetupError(`releases API answered HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > 20 * 1024 * 1024) throw new SetupError('releases API response is implausibly large');
  return JSON.parse(text);
}

/** Streams the asset to <dest>.part with hash + size enforcement; follows at most 5 redirects within the allow-list. */
async function download(sel, dest, testOrigin) {
  let url = validateDownloadUrl(sel.url, sel.tag, sel.name, testOrigin);
  let res;
  for (let hops = 0; ; hops++) {
    res = await fetch(url, { redirect: 'manual', headers: { 'user-agent': 'abx-setup-engine' }, signal: AbortSignal.timeout(60000) });
    if (res.status >= 300 && res.status < 400) {
      if (hops >= MAX_REDIRECTS) throw new SetupError(`more than ${MAX_REDIRECTS} redirects`);
      const loc = res.headers.get('location'); if (!loc) throw new SetupError('redirect without Location');
      await res.body?.cancel();
      url = validateRedirect(new URL(loc, url).href, testOrigin);
      continue;
    }
    break;
  }
  if (!res.ok || !res.body) throw new SetupError(`download answered HTTP ${res.status}`);
  const cl = res.headers.get('content-length');
  if (cl !== null && Number(cl) !== sel.size) throw new SetupError(`Content-Length ${cl} != API size ${sel.size}`);
  const part = `${dest}.part`;
  const out = createWriteStream(part);
  const hash = createHash('sha256');
  let got = 0, lastPrint = 0;
  const fail = (msg) => { out.destroy(); rmSync(part, { force: true }); throw new SetupError(msg); };
  try {
    for await (const chunk of res.body) {
      got += chunk.length;
      if (got > sel.size || got > MAX_DOWNLOAD_BYTES) fail(`download exceeds the expected size (${sel.size} bytes)`);
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      if (Date.now() - lastPrint > 1000) { lastPrint = Date.now(); process.stdout.write(`\r  ${(got / 1048576).toFixed(1)} / ${(sel.size / 1048576).toFixed(1)} MiB`); }
    }
    await new Promise((r, j) => { out.once('error', j); out.end(r); });
  } catch (e) { out.destroy(); rmSync(part, { force: true }); throw e; }
  process.stdout.write('\n');
  if (got !== sel.size) fail(`size mismatch: got ${got}, expected ${sel.size}`);
  const digest = hash.digest('hex');
  if (digest !== sel.sha256) fail(`SHA-256 mismatch: got ${digest}, expected ${sel.sha256}. File deleted.`);
  renameSync(part, dest);
  return digest;
}

function tarExe() {
  const sys = process.env.SystemRoot && join(process.env.SystemRoot, 'System32', 'tar.exe');
  return process.platform === 'win32' && sys && existsSync(sys) ? sys : 'tar';
}

function extractZip(zip, into) {
  const r = spawnSync(tarExe(), ['-xf', zip, '-C', into], { encoding: 'utf8', windowsHide: true });
  if (r.error) throw new SetupError(`could not run tar (bsdtar ships with Windows 10+; install it or extract manually): ${r.error.message}`);
  if (r.status !== 0) throw new SetupError(`tar failed (exit ${r.status}): ${(r.stderr || '').slice(0, 500)}`);
}

function sha256File(p) {
  return new Promise((res, rej) => {
    const h = createHash('sha256'); const s = createReadStream(p);
    s.on('data', (c) => h.update(c)); s.on('error', rej); s.on('end', () => res(h.digest('hex')));
  });
}

async function rmRetry(p) {
  for (let i = 0; i < 12; i++) {
    try { rmSync(p, { recursive: true, force: true }); return true; } catch (e) { if (i === 11) return false; await sleep(500); }
  }
  return false;
}

// ---- launch verification ------------------------------------------------------------------------------------------------

function freePort() {
  return new Promise((res, rej) => { const s = createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
}

function pidTree(root) {
  const r = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'], { encoding: 'utf8', windowsHide: true })
    : spawnSync('ps', ['-e', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  const kids = new Map();
  for (const l of (r.stdout || '').split(/\r?\n/)) { const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(l); if (m) (kids.get(+m[2]) ?? kids.set(+m[2], []).get(+m[2])).push(+m[1]); }
  const set = new Set([root]); const todo = [root];
  while (todo.length) for (const k of kids.get(todo.pop()) ?? []) if (!set.has(k)) { set.add(k); todo.push(k); }
  return set;
}

function listeners() {
  if (process.platform === 'win32') return parseNetstat(spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true }).stdout || '');
  return parseSs(spawnSync('ss', ['-ltnp'], { encoding: 'utf8' }).stdout || '');
}

async function getJson(port, path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(3000) });
  return res.json();
}

function cdpEvaluate(wsUrl, port, expression) {
  const u = new URL(wsUrl);
  if (u.protocol !== 'ws:' || u.hostname !== '127.0.0.1' || u.port !== String(port)) throw new SetupError(`refusing non-loopback DevTools websocket URL: ${wsUrl}`);
  return new Promise((resolveP, rejectP) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch { /* ignore */ } rejectP(new SetupError('CDP Runtime.evaluate timed out')); }, 15000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } })); // deliberately no Runtime.enable
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id !== 1) return;
      clearTimeout(t); ws.close();
      m.error || m.result?.exceptionDetails ? rejectP(new SetupError(`Runtime.evaluate failed: ${JSON.stringify(m.error ?? m.result.exceptionDetails.text)}`)) : resolveP(m.result.result.value);
    };
    ws.onerror = () => { clearTimeout(t); rejectP(new SetupError('DevTools websocket error')); };
  });
}

async function verifyLaunch(exe) {
  if (!existsSync(exe)) throw new SetupError(`engine binary not found: ${exe}`);
  log(`NOTICE: executing ${exe} (headless, throwaway profile, DevTools on 127.0.0.1 only) to verify it launches.`);
  const udd = mkdtempSync(join(tmpdir(), 'abx-verify-'));
  const port = await freePort();
  const args = ['--headless=new', `--user-data-dir=${udd}`, `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
    '--fingerprint=1', '--fingerprint-platform=windows', '--no-first-run', '--no-default-browser-check', 'about:blank'];
  const child = spawn(exe, args, { shell: false, windowsHide: true, stdio: 'ignore', detached: process.platform !== 'win32' });
  let exited = null; child.on('exit', (c) => { exited = c ?? -1; }); child.on('error', () => { exited = -2; });
  const report = {};
  try {
    let ver = null;
    for (const end = Date.now() + 30000; Date.now() < end && !ver; ) {
      if (exited !== null) throw new SetupError(`browser exited early (code ${exited})`);
      try { ver = await getJson(port, '/json/version'); } catch { await sleep(400); }
    }
    if (!ver) throw new SetupError('DevTools endpoint did not answer within 30 s');
    report.browser = ver.Browser; report.userAgent = ver['User-Agent'];
    const pids = pidTree(child.pid);
    const ls = assessListeners(listeners(), port, pids);
    report.listeners = ls.mine.map((l) => l.line);
    if (!ls.ok) throw new SetupError(`debug-port check failed: ${ls.reasons.join('; ')}`);
    let page; for (let i = 0; i < 20 && !page; i++) { page = (await getJson(port, '/json/list')).find((t) => t.type === 'page'); if (!page) await sleep(300); }
    if (!page) throw new SetupError('no page target found');
    const v = JSON.parse(await cdpEvaluate(page.webSocketDebuggerUrl, port, 'JSON.stringify({ua:navigator.userAgent,platform:navigator.platform,webdriver:navigator.webdriver,hc:navigator.hardwareConcurrency})'));
    Object.assign(report, { navUserAgent: v.ua, platform: v.platform, webdriver: v.webdriver, hardwareConcurrency: v.hc });
    log('Launch verification OK');
    log(`  browser:     ${report.browser}`);
    log(`  user agent:  ${report.navUserAgent}`);
    log(`  platform:    ${report.platform}   webdriver: ${report.webdriver}   hardwareConcurrency: ${report.hardwareConcurrency}`);
    for (const l of report.listeners) log(`  listener:    ${l}`);
    return report;
  } finally {
    if (child.pid && exited === null) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      else { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }
    }
    for (let i = 0; i < 20 && exited === null; i++) await sleep(250);
    if (!(await rmRetry(udd))) console.warn(`warning: could not remove temp dir ${udd}`);
  }
}

// ---- main ---------------------------------------------------------------------------------------------------------------

async function installEnv(opts, exe) {
  const file = resolve(process.cwd(), '.env');
  const vars = { ABX_ENGINE: 'fingerprint-chromium', ABX_ENGINE_PATH: exe };
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  let { text: next, conflicts } = mergeEnv(text, vars);
  if (conflicts.length) {
    const cur = parseEnv(text);
    log(`.env already sets ${conflicts.map((k) => `${k}=${cur[k]}`).join(', ')}`);
    if (await confirm(opts, `Overwrite ${conflicts.join(', ')} in ${file}?`)) ({ text: next } = mergeEnv(text, vars, new Set(conflicts)));
    else log('Left the existing .env values unchanged (pass --yes to overwrite).');
  }
  if (next !== text) { writeFileSync(file, next); log(`Updated ${file} (ABX_* keys only; other lines preserved).`); }
  log('\nTo use it in this PowerShell session:');
  log(`  $env:ABX_ENGINE = 'fingerprint-chromium'`);
  log(`  $env:ABX_ENGINE_PATH = '${exe.replace(/'/g, "''")}'`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.verifyOnly) { await verifyLaunch(resolve(opts.path)); return; }

  const apiBase = validateApiBase(opts.apiBase);
  const testOrigin = apiBase.startsWith('http://') ? new URL(apiBase).origin : undefined;
  const dir = resolve(opts.dir);
  log(`Querying ${apiBase}/repos/${REPO}/releases ...`);
  const sel = selectAsset(await fetchReleases(apiBase), opts.release);
  const pin = checkPin(sel);
  const url = validateDownloadUrl(sel.url, sel.tag, sel.name, testOrigin).href;
  const target = join(dir, `fingerprint-chromium-${sel.tag}`);

  log('\nPlan');
  log(`  tag:       ${sel.tag}  (published ${sel.published || 'unknown'})`);
  log(`  asset:     ${sel.name}`);
  log(`  size:      ${sel.size} bytes`);
  log(`  sha256:    ${sel.sha256}`);
  log(`  url:       ${url}`);
  log(`  target:    ${target}`);
  if (pin.pinned) {
    const p = PINNED_RELEASES[sel.tag];
    log(`  pin check: ${pin.problems.length ? 'MISMATCH' : 'MATCH'} (pinned ${p.asset}, ${p.size} bytes, ${p.sha256})`);
    if (pin.problems.length) throw new SetupError(`PINNED release ${sel.tag} does not match the embedded pin - the release may have been tampered with. Aborting.\n  ${pin.problems.join('\n  ')}`);
  } else log('  pin check: NOT PINNED - trust rests solely on the digest GitHub reports for this asset');
  if (sel.size > MAX_DOWNLOAD_BYTES) throw new SetupError(`asset is ${sel.size} bytes, above the ${MAX_DOWNLOAD_BYTES} byte cap`);
  if (opts.dryRun) { log('\n--dry-run: nothing downloaded or executed.'); return; }

  if (!pin.pinned) {
    if (!opts.acceptUnpinned) throw new SetupError(`${sel.tag} is not a pinned release; re-run with --accept-unpinned (and confirm) to install it on GitHub's digest alone`);
    if (!(await confirm(opts, `Install unpinned release ${sel.tag} (sha256 ${sel.sha256}) trusting GitHub's digest?`))) throw new SetupError('not confirmed (use --yes for non-interactive runs)');
  }
  if (existsSync(target)) throw new SetupError(`${target} already exists; remove it to reinstall`);
  mkdirSync(dir, { recursive: true });

  const zip = join(dir, sel.name);
  log('\nDownloading ...');
  const zipSha = await download(sel, zip, testOrigin);
  log('SHA-256 and size verified.');

  const tmp = join(dir, `${sel.name}.extracting-${randomBytes(4).toString('hex')}`);
  mkdirSync(tmp);
  try {
    log('Extracting ...');
    extractZip(zip, tmp);
    const tree = validateTree(tmp);
    if (!tree.chromeExe) throw new SetupError('chrome.exe not found in the archive');
    log(`Validated ${tree.files} files (${(tree.bytes / 1048576).toFixed(0)} MiB).`);
    renameSync(tmp, target);
  } catch (e) { await rmRetry(tmp); throw e; }
  if (!opts.keepZip) rmSync(zip, { force: true });

  const exe = validateTree(target).chromeExe;
  const exeRel = relative(target, exe);
  const absExe = join(target, exeRel);
  const lock = {
    engine: 'fingerprint-chromium', tag: sel.tag, asset: sel.name, zipSha256: zipSha, zipSize: sel.size,
    chromeExe: join(`fingerprint-chromium-${sel.tag}`, exeRel).replace(/\\/g, '/'), chromeExeSha256: await sha256File(absExe),
    version: versionFromDir(readdirSync(dirname(absExe))) ?? sel.tag,
    source: { releases: `${apiBase}/repos/${REPO}/releases`, download: url },
    installedAt: new Date().toISOString(), pinned: pin.pinned,
  };
  writeFileSync(join(dir, 'engine-lock.json'), JSON.stringify(lock, null, 2) + '\n');
  log(`Installed ${absExe}\nWrote ${join(dir, 'engine-lock.json')}`);

  if (!opts.noVerify) await verifyLaunch(absExe);
  if (!opts.noEnv) await installEnv(opts, absExe);
  else log(`\n--no-env: set ABX_ENGINE=fingerprint-chromium and ABX_ENGINE_PATH=${absExe} yourself.`);
}

main().catch((e) => {
  console.error(`
ERROR: ${e instanceof SetupError ? e.message : (e?.stack ?? e)}`);
  process.exit(1);
});
