'use strict';
// Pure(ish) helpers for "API access" (CLI / MCP / REST on this PC) in the desktop shell. No electron import here: safeStorage is injected,
// so everything is unit tested from packages/core/test/desktop-api-access.test.ts. Every value that arrives over IPC is validated here.
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const DEFAULT_PORT = 50400;
const MIN_PORT = 1024;
const MAX_PORT = 65535;

class ArgError extends Error {
  constructor(message) { super(message); this.name = 'ArgError'; this.code = 'bad_args'; }
}

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
/** Rejects any key outside `allowed` (an unexpected field is a bug or an attack, never ignored silently). */
function exactKeys(v, allowed, what) {
  if (!isPlain(v)) throw new ArgError(`${what}: an object is required`);
  for (const k of Object.keys(v)) if (!allowed.includes(k)) throw new ArgError(`${what}: unexpected field "${k.slice(0, 40)}"`);
}

/** Integer 1024..65535 (numbers or digit strings); anything else throws ArgError. */
function validatePort(v) {
  const n = typeof v === 'string' && /^\d{1,5}$/.test(v) ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < MIN_PORT || n > MAX_PORT) throw new ArgError(`Port must be a whole number between ${MIN_PORT} and ${MAX_PORT}`);
  return n;
}

/** setApiAccess({ enabled:boolean, port?:int }) -> { enabled, port|undefined } */
function parseSetApiAccess(args) {
  exactKeys(args, ['enabled', 'port'], 'setApiAccess');
  if (typeof args.enabled !== 'boolean') throw new ArgError('setApiAccess: "enabled" must be true or false');
  const out = { enabled: args.enabled };
  if (args.port !== undefined && args.port !== null) out.port = validatePort(args.port);
  return out;
}

/** getApiInfo() or getApiInfo({ reveal?:boolean }) -> { reveal:boolean } */
function parseGetApiInfo(args) {
  if (args === undefined || args === null) return { reveal: false };
  exactKeys(args, ['reveal'], 'getApiInfo');
  if (args.reveal !== undefined && typeof args.reveal !== 'boolean') throw new ArgError('getApiInfo: "reveal" must be true or false');
  return { reveal: args.reveal === true };
}

/** setShell({ keepInTray?:boolean, launchAtStartup?:boolean }) with at least one field. */
function parseSetShell(args) {
  exactKeys(args, ['keepInTray', 'launchAtStartup'], 'setShell');
  const out = {};
  for (const k of ['keepInTray', 'launchAtStartup']) {
    if (args[k] === undefined) continue;
    if (typeof args[k] !== 'boolean') throw new ArgError(`setShell: "${k}" must be true or false`);
    out[k] = args[k];
  }
  if (!Object.keys(out).length) throw new ArgError('setShell: nothing to change');
  return out;
}

/** The only commands the shell may push into the page. */
const COMMANDS = ['new-profile'];
const isCommand = (c) => typeof c === 'string' && COMMANDS.includes(c);

/** 32 random bytes as 64 hex characters (what the backend's ABX_API_KEY expects: >= 32 characters). */
const generateKey = () => randomBytes(32).toString('hex');
const isKey = (k) => typeof k === 'string' && /^[0-9a-f]{64}$/.test(k);

/** Masked display form: only the last 4 characters survive. */
function maskKey(key) {
  if (typeof key !== 'string' || key.length < 8) return '';
  return '•'.repeat(24) + key.slice(-4);
}

/** Resolves true when 127.0.0.1:<port> can be bound right now. */
function checkPortFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.unref();
    s.once('error', () => resolve(false));
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(true)));
  });
}

/** Copy-paste snippets. `key` is the real key or the masked form; the caller decides which one it may show. */
function buildSnippets({ url, key, cliPath, mcpPath }) {
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'"; // PowerShell single-quoted literal
  const cli = `$env:ABX_API_URL=${q(url)}; $env:ABX_API_KEY=${q(key)}; node ${q(cliPath)} status`;
  const mcp = JSON.stringify({ mcpServers: { adsbrowser: { command: 'node', args: [mcpPath], env: { ABX_API_URL: url, ABX_API_KEY: key } } } }, null, 2);
  const curl = `curl.exe -H "Authorization: Bearer ${key}" ${url}/v1/status`;
  return { cli, mcp, curl };
}

/** The persistent API key, encrypted with the OS keystore (Electron safeStorage = DPAPI on Windows). Never stored in plain text. */
class KeyStore {
  /** @param {{dir:string, safeStorage:{isEncryptionAvailable():boolean, encryptString(s:string):Buffer, decryptString(b:Buffer):string}}} o */
  constructor(o) { this.file = path.join(o.dir, 'api-key.enc'); this.ss = o.safeStorage; }
  get available() { try { return !!this.ss.isEncryptionAvailable(); } catch { return false; } }
  get exists() { return fs.existsSync(this.file); }
  /** The stored key, or null when missing / undecryptable / malformed. */
  get() {
    if (!this.available) return null;
    try {
      const k = this.ss.decryptString(fs.readFileSync(this.file));
      return isKey(k) ? k : null;
    } catch { return null; }
  }
  /** Generates + stores a new key (also used to rotate). Throws when encryption is unavailable. */
  create() {
    if (!this.available) throw new Error('Encrypted storage (Windows DPAPI) is not available on this PC');
    const k = generateKey();
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, this.ss.encryptString(k), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    return k;
  }
  /** The stored key, creating one the first time. */
  ensure() { return this.get() || this.create(); }
  remove() { try { fs.rmSync(this.file, { force: true }); } catch { /* */ } }
}

module.exports = {
  DEFAULT_PORT, MIN_PORT, MAX_PORT, COMMANDS, ArgError, KeyStore,
  validatePort, parseSetApiAccess, parseGetApiInfo, parseSetShell, isCommand, generateKey, isKey, maskKey, checkPortFree, buildSnippets,
};
