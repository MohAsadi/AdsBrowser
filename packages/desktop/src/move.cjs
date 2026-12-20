'use strict';
// "Move to another PC" support for the desktop shell: pure / injectable pieces (token store, name validation, first-run restore handler,
// bridge file operations). main.cjs wires the real dialog / backend / filesystem; tests inject fakes (packages/core/test/mig-desktop.test.ts).
// Secrets: a passphrase passes through restoreRun() once and is never logged, stored or echoed; errors are reduced to fixed messages.
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const EXPORT_NAME = /^[A-Za-z0-9._-]{1,100}\.abxmove$/;
const CLEAN_PREFIXES = ['incoming-', 'outgoing-'];
const TOKEN = /^[0-9a-f]{32}$/;
const GENERIC = 'Cannot open the move file: wrong passphrase, or the file is damaged.';
const SAFE_CODES = new Set(['bad-format', 'unsupported-version', 'auth-failed', 'too-large', 'bad-path', 'not-found', 'target-not-empty', 'io']);

const fail = (code, message) => Object.assign(new Error(message), { code });

/** Random-token store with a TTL: the renderer never sees (or chooses) a path, only an opaque token. */
class TokenStore {
  constructor(ttlMs = 10 * 60 * 1000, now = Date.now) { this.ttl = ttlMs; this.now = now; this.m = new Map(); }
  put(value) {
    this.sweep();
    if (this.m.size >= 16) this.m.delete(this.m.keys().next().value);
    const t = randomBytes(16).toString('hex');
    this.m.set(t, { value, at: this.now() });
    return t;
  }
  peek(t) {
    if (typeof t !== 'string' || !TOKEN.test(t)) return undefined;
    const e = this.m.get(t);
    if (!e) return undefined;
    if (this.now() - e.at > this.ttl) { this.m.delete(t); return undefined; }
    return e.value;
  }
  take(t) { const v = this.peek(t); if (v !== undefined) this.m.delete(t); return v; }
  sweep() { for (const [k, e] of this.m) if (this.now() - e.at > this.ttl) this.m.delete(k); }
  get size() { this.sweep(); return this.m.size; }
}

const validExportName = (n) => typeof n === 'string' && EXPORT_NAME.test(n) && path.basename(n) === n;
const validCleanupName = (n) => validExportName(n) && CLEAN_PREFIXES.some((p) => n.startsWith(p));
const defaultSaveName = (d = new Date()) => `AdsBrowser-move-${d.toISOString().slice(0, 10)}.abxmove`;

/** Reduces anything to a message that is safe to show (the MoveError messages are already fixed text; everything else is generic). */
function safeRestoreError(e) {
  if (e && typeof e === 'object' && e.name === 'MoveError' && SAFE_CODES.has(e.code)) {
    return { code: e.code, message: e.code === 'auth-failed' ? GENERIC : String(e.message).slice(0, 200) };
  }
  return { code: 'auth-failed', message: GENERIC };
}

/** First-run restore: re-checks "no store yet" in the main process (the renderer is never trusted). */
function makeRestoreHandler({ dataDir, backendRunning, loadRestore, tokens, log = () => {} }) {
  const storeExists = () => fs.existsSync(path.join(dataDir, 'store.db'));
  return {
    canRestore: () => !storeExists() && !backendRunning(),
    async run({ token, passphrase, onProgress }) {
      if (storeExists() || backendRunning()) throw fail('target-not-empty', 'Restore is only available on a fresh installation (no data on this PC yet).');
      const file = tokens.peek(token);
      if (!file) throw fail('no_file', 'Choose the move file first.');
      if (typeof passphrase !== 'string' || !passphrase || passphrase.length > 512) throw fail('auth-failed', GENERIC);
      let restore;
      try { restore = (await loadRestore()).restoreMoveFile; } catch { throw fail('unavailable', 'The restore module could not be loaded.'); }
      try {
        const r = await restore(file, passphrase, dataDir, { onProgress: (p) => { try { onProgress && onProgress({ phase: p.phase, read: p.read, total: p.total }); } catch { /* UI gone */ } } });
        tokens.take(token);
        log(`[desktop] restore ok profiles=${r.profiles}`);
        return {
          profiles: r.profiles, files: r.files, bytes: r.bytes, pendingSecrets: r.pendingSecrets, secretsSkipped: !!r.secretsSkipped,
          warnings: (r.warnings || []).slice(0, 20).map(String), notCarried: (r.notCarried || []).map(String),
          names: ((r.manifest && r.manifest.profiles) || []).slice(0, 200).map((p) => String(p.name)),
        };
      } catch (e) {
        const s = safeRestoreError(e);
        log(`[desktop] restore failed code=${s.code}`);
        throw fail(s.code, s.message);
      }
    },
  };
}

/** File operations of the Settings panel. `backendInfo()` -> {api, apiKey} or null while the backend is not running. */
function makeMoveBridge({ backendInfo, showSave, showOpen, tokens, fetchImpl = fetch, fsx = fs, rand = () => randomBytes(8).toString('hex') }) {
  const need = () => { const b = backendInfo(); if (!b) throw fail('unavailable', 'The backend is not running.'); return b; };
  async function exportDir() {
    const b = need();
    const r = await fetchImpl(new URL('/v1/migrate/info', b.api), { headers: { authorization: `Bearer ${b.apiKey}` }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw fail('error', 'The backend could not tell where move files are kept.');
    const j = await r.json();
    if (!j || typeof j.exportDir !== 'string' || !path.isAbsolute(j.exportDir)) throw fail('error', 'Unexpected answer from the backend.');
    fsx.mkdirSync(j.exportDir, { recursive: true });
    return path.resolve(j.exportDir);
  }
  const inside = (dir, name) => { const p = path.resolve(dir, name); if (path.dirname(p).toLowerCase() !== dir.toLowerCase()) throw fail('bad_name', 'Invalid file name.'); return p; };
  const obj = (a, keys) => {
    if (!a || typeof a !== 'object' || Array.isArray(a)) throw fail('bad_args', 'Invalid arguments.');
    for (const k of Object.keys(a)) if (!keys.includes(k)) throw fail('bad_args', 'Invalid arguments.');
    return a;
  };
  return {
    async chooseSave() {
      need();
      const r = await showSave({ defaultName: defaultSaveName() });
      if (!r || r.canceled || !r.filePath) return { chosen: false };
      let p = path.resolve(r.filePath);
      if (!/\.abxmove$/i.test(p)) p += '.abxmove';
      return { chosen: true, token: tokens.put({ kind: 'save', path: p }), name: path.basename(p) };
    },
    async finishExport(args) {
      const a = obj(args, ['token', 'exportName']);
      if (!validExportName(a.exportName)) throw fail('bad_name', 'Invalid file name.');
      const t = tokens.peek(a.token);
      if (!t || t.kind !== 'save') throw fail('no_target', 'Choose where to save the file first.');
      const dir = await exportDir();
      const src = inside(dir, a.exportName);
      const st = fsx.statSync(src, { throwIfNoEntry: false });
      if (!st || !st.isFile()) throw fail('not_found', 'The exported file was not found.');
      const tmp = `${t.path}.tmp-${rand()}`;
      try {
        fsx.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
        fsx.renameSync(tmp, t.path); // the user confirmed overwriting in the native dialog
      } catch (e) { try { fsx.unlinkSync(tmp); } catch { /* none */ } throw fail('io', 'Could not write the file to the chosen location.'); }
      try { fsx.unlinkSync(src); } catch { /* best effort: moveCleanup retries */ }
      tokens.take(a.token);
      return { name: path.basename(t.path) };
    },
    async chooseOpen() {
      need();
      const r = await showOpen();
      if (!r || r.canceled || !r.filePaths || !r.filePaths[0]) return { chosen: false };
      const p = path.resolve(r.filePaths[0]);
      const st = fsx.statSync(p, { throwIfNoEntry: false });
      if (!st || !st.isFile()) throw fail('not_found', 'The file was not found.');
      return { chosen: true, token: tokens.put({ kind: 'open', path: p }), name: path.basename(p), size: st.size };
    },
    async stageImport(args) {
      const a = obj(args, ['token']);
      const t = tokens.peek(a.token);
      if (!t || t.kind !== 'open') throw fail('no_file', 'Choose the move file first.');
      const dir = await exportDir();
      const name = `incoming-${rand()}.abxmove`;
      try { fsx.copyFileSync(t.path, inside(dir, name), fs.constants.COPYFILE_EXCL); }
      catch { throw fail('io', 'Could not copy the file.'); }
      return { exportName: name };
    },
    async cleanup(args) {
      const a = obj(args, ['exportName']);
      if (!validCleanupName(a.exportName)) throw fail('bad_name', 'Invalid file name.');
      const dir = await exportDir();
      try { fsx.unlinkSync(inside(dir, a.exportName)); } catch (e) { if (!e || e.code !== 'ENOENT') throw fail('io', 'Could not delete the temporary file.'); }
      return { removed: true };
    },
  };
}

module.exports = { TokenStore, validExportName, validCleanupName, defaultSaveName, safeRestoreError, makeRestoreHandler, makeMoveBridge, GENERIC, EXPORT_NAME };
