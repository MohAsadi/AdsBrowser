'use strict';
const fs = require('node:fs');
const path = require('node:path');

class Config {
  constructor(dir, defaults) {
    this.file = path.join(dir, 'config.json');
    this.defaults = defaults || {};
    this.data = {};
    try { this.data = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch { this.data = {}; }
  }
  get(k) { return this.data[k] !== undefined ? this.data[k] : this.defaults[k]; }
  set(k, v) {
    if (v === undefined || v === null) delete this.data[k]; else this.data[k] = v;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

/** Newest chrome.exe under <dir> (depth <= 4), by version-ish directory name. */
function findChrome(dir, depth = 4) {
  let best = null;
  const walk = (d, n) => {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    const f = ents.find((e) => e.isFile() && e.name.toLowerCase() === 'chrome.exe');
    if (f) { const p = path.join(d, f.name); if (!best || p > best) best = p; }
    if (n <= 0) return;
    for (const e of ents) if (e.isDirectory() && e.name !== 'node_modules') walk(path.join(d, e.name), n - 1);
  };
  walk(dir, depth);
  return best;
}

/** Order: env ABX_ENGINE_PATH, config.enginePath (incl. build-time default), engines/ folder next to the app/repo, else stock. */
function resolveEngine({ cfg, env, exeDir }) {
  const ok = (p) => { try { return !!p && fs.statSync(p).isFile(); } catch { return false; } };
  if (env.ABX_ENGINE === 'stock') return { path: null, source: 'env-stock' };
  if (ok(env.ABX_ENGINE_PATH)) return { path: env.ABX_ENGINE_PATH, source: 'env' };
  const c = cfg.get('enginePath');
  if (ok(c)) return { path: c, source: 'config' };
  for (const base of [path.join(exeDir, '..', 'engines'), path.join(exeDir, '..', '..', 'engines'), path.join(exeDir, '..', '..', '..', 'engines')]) {
    if (fs.existsSync(base)) {
      const p = findChrome(base);
      if (p) return { path: p, source: 'engines-dir' };
    }
  }
  return { path: null, source: 'none' };
}

module.exports = { Config, resolveEngine, findChrome };
