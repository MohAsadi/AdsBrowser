'use strict';
// Backend child process: the Electron executable running as plain Node (ELECTRON_RUN_AS_NODE=1), hidden window, stdio pipes.
// Contract: stdout line `ABX_READY {"api","ui"}` or `ABX_ERROR {"code","message"}` + non-zero exit; `shutdown` on stdin stops it.
const { spawn, execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');

const READY_TIMEOUT_MS = 90_000;

class Backend extends EventEmitter {
  /** @param {{entry:string, cwd:string, dataDir:string, enginePath?:string|null, log:(line:string)=>void}} o */
  constructor(o) {
    super();
    this.o = o;
    this.child = null;
    this.info = null; // { api, ui, token }
    this.exited = true;
    this.stopping = false;
    this.secrets = [];
  }

  redact(s) {
    let out = String(s);
    for (const x of this.secrets) if (x) out = out.split(x).join('***');
    return out;
  }

  get pid() { return this.child ? this.child.pid : null; }
  get running() { return !!this.child && !this.exited; }

  /** Resolves {api, ui, token, apiKey-less}; rejects Error with .code in wrong_password|bad_config|port_in_use|unknown. */
  start(password, opts = {}) {
    if (this.running) return Promise.reject(Object.assign(new Error('backend already running'), { code: 'unknown' }));
    // Default: random key + OS-chosen ports per launch. API access mode passes a persistent key and a fixed port (env only, never argv).
    const apiKey = opts.apiKey || randomBytes(32).toString('hex');
    const apiPort = Number.isInteger(opts.apiPort) ? opts.apiPort : 0;
    const token = randomBytes(32).toString('hex');
    this.secrets = [password, apiKey, token];
    this.apiKey = apiKey;
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^ABX_(PASSWORD|API_KEY|UI_TOKEN|DESKTOP_TEST_PASSWORD)$/.test(k)) delete env[k];
    Object.assign(env, {
      ELECTRON_RUN_AS_NODE: '1',
      ABX_DESKTOP: '1',
      // Lets the backend create per-profile shortcuts (POST /v1/profiles/:id/shortcut): only the packaged exe qualifies.
      ABX_APP_EXE: this.o.appExe || '',
      ABX_APP_PACKAGED: this.o.packaged ? '1' : '',
      ABX_PASSWORD: password,
      ABX_DATA_DIR: this.o.dataDir,
      ABX_API_KEY: apiKey,
      ABX_UI_TOKEN: token,
      ABX_API_PORT: String(apiPort),
      ABX_UI_PORT: '0',
    });
    if (this.o.enginePath) { env.ABX_ENGINE = 'fingerprint-chromium'; env.ABX_ENGINE_PATH = this.o.enginePath; }
    else { env.ABX_ENGINE = 'stock'; delete env.ABX_ENGINE_PATH; }

    return new Promise((resolve, reject) => {
      let settled = false;
      let errInfo = null;
      const tail = [];
      const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
      const child = spawn(process.execPath, [this.o.entry], {
        cwd: this.o.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child = child; this.exited = false; this.stopping = false; this.info = null;
      child.stdin.on('error', () => {});
      const timer = setTimeout(() => {
        done(reject, Object.assign(new Error('The backend did not become ready in time.'), { code: 'unknown' }));
        this.kill();
      }, READY_TIMEOUT_MS);

      const onLine = (line, stream) => {
        const safe = this.redact(line);
        if (safe.startsWith('ABX_READY ')) {
          try {
            const j = JSON.parse(safe.slice(10));
            this.info = { api: j.api, ui: j.ui, token, apiKey, fixedPort: apiPort > 0 };
            this.o.log(`[backend] ready api=${j.api} ui=${j.ui}`);
            done(resolve, this.info);
          } catch (e) { this.o.log('[backend] unparsable ABX_READY'); }
          return;
        }
        if (safe.startsWith('ABX_ERROR ')) {
          try { errInfo = JSON.parse(safe.slice(10)); } catch { errInfo = { code: 'unknown', message: 'unparsable ABX_ERROR' }; }
          this.o.log(`[backend] error code=${errInfo.code} message=${errInfo.message}`);
          return;
        }
        tail.push(safe); if (tail.length > 20) tail.shift();
        this.o.log(`[backend:${stream}] ${safe}`);
      };
      for (const [stream, name] of [[child.stdout, 'out'], [child.stderr, 'err']]) {
        let buf = '';
        stream.setEncoding('utf8');
        stream.on('data', (d) => {
          buf += d; let i;
          while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); if (l) onLine(l, name); }
          if (buf.length > 65536) buf = buf.slice(-4096);
        });
        stream.on('end', () => { if (buf.trim()) onLine(buf.trim(), name); });
      }
      child.on('error', (e) => done(reject, Object.assign(new Error(`Could not start the backend: ${e.message}`), { code: 'unknown' })));
      child.on('exit', (code, signal) => {
        this.exited = true;
        this.o.log(`[backend] exited code=${code} signal=${signal}`);
        if (!settled) {
          const code2 = errInfo && ['wrong_password', 'bad_config', 'port_in_use', 'unknown'].includes(errInfo.code) ? errInfo.code : 'unknown';
          const msg = (errInfo && errInfo.message) || tail.slice(-3).join(' | ') || `The backend exited with code ${code}.`;
          done(reject, Object.assign(new Error(msg), { code: code2 }));
        }
        this.emit('exit', { code, signal, expected: this.stopping });
      });
    });
  }

  /** Graceful: `shutdown` on stdin, wait up to timeoutMs, then force-terminate this child's process tree. */
  async stop(timeoutMs = 15_000) {
    const child = this.child;
    if (!child || this.exited) return true;
    this.stopping = true;
    try { child.stdin.write('shutdown\n'); } catch { /* ignore */ }
    const gone = await new Promise((res) => {
      const t = setTimeout(() => res(false), timeoutMs);
      child.once('exit', () => { clearTimeout(t); res(true); });
      if (this.exited) { clearTimeout(t); res(true); }
    });
    if (!gone) { this.o.log('[backend] did not stop in time; force-terminating'); await this.kill(); }
    return gone;
  }

  /** Force-terminate only our child PID (and its own descendants). */
  kill() {
    const child = this.child;
    if (!child || this.exited || !child.pid) return Promise.resolve();
    return new Promise((res) => {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => { try { child.kill(); } catch { /* */ } res(); });
    });
  }

  /** runningProfiles through the UI origin; -1 when unknown. */
  async runningProfiles() {
    if (!this.info) return 0;
    try {
      const r = await fetch(new URL('api/status', this.info.ui), { headers: { 'x-abx-session': this.info.token }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return -1;
      const j = await r.json();
      const v = j.runningProfiles;
      if (typeof v === 'number') return v;
      if (Array.isArray(v)) return v.length;
      return 0;
    } catch { return -1; }
  }
}

module.exports = { Backend };
