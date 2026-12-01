/** Strict request-body validation for the API. Every failure is an HttpError(400) with a fixed, safe message. */
import { HttpError } from './http.js';
import { randomInt } from 'node:crypto';
import { getPreset } from '../fingerprint/presets.js';
import { parseProxy } from '../proxy/parse.js';
import type { ProxyConfig } from '../engine/adapter.js';
import type { ProfileData } from '../store/profileStore.js';
import type { StatusStore } from '../features/status.js';
import { validateBookmarks, validateExtensionIds, validateStartPages } from '../features/validate.js';
import { validateWorkflow, type Workflow } from '../automation/workflow.js';
import type { TemplateInput } from '../data/templates.js';
import type { FractionMode } from '../automation/robot.js';

export type O = Record<string, unknown>;
const IDENT = /^[A-Za-z_][\w-]{0,63}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function bad(msg: string): never { throw new HttpError(400, msg); }

export function obj(v: unknown, what: string): O {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) bad(`${what} must be an object`);
  return v as O;
}
/** Reject keys outside the allow-list (strict bodies). */
export function exact(o: O, keys: readonly string[], what: string): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) bad(`${what}: unknown field "${k.slice(0, 40)}"`);
}
export function str(o: O, k: string, opt: { max?: number; min?: number; optional?: boolean } = {}): string | undefined {
  const v = o[k];
  if (v === undefined) { if (opt.optional) return undefined; bad(`${k} is required`); }
  if (typeof v !== 'string') bad(`${k} must be a string`);
  const s = v as string;
  if (s.length < (opt.min ?? 0)) bad(`${k} is too short`);
  if (s.length > (opt.max ?? 1000)) bad(`${k} is too long`);
  return s;
}
export function int(o: O, k: string, opt: { min: number; max: number; optional?: boolean }): number | undefined {
  const v = o[k];
  if (v === undefined) { if (opt.optional) return undefined; bad(`${k} is required`); }
  if (typeof v !== 'number' || !Number.isInteger(v) || v < opt.min || v > opt.max) bad(`${k} must be an integer between ${opt.min} and ${opt.max}`);
  return v as number;
}
export function num(o: O, k: string, opt: { min: number; max: number; optional?: boolean }): number | undefined {
  const v = o[k];
  if (v === undefined) { if (opt.optional) return undefined; bad(`${k} is required`); }
  if (typeof v !== 'number' || !Number.isFinite(v) || v < opt.min || v > opt.max) bad(`${k} must be a number between ${opt.min} and ${opt.max}`);
  return v as number;
}
export function bool(o: O, k: string): boolean | undefined {
  const v = o[k];
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') bad(`${k} must be a boolean`);
  return v as boolean;
}
export function oneOf<T extends string>(o: O, k: string, allowed: readonly T[], optional = true): T | undefined {
  const v = o[k];
  if (v === undefined) { if (optional) return undefined; bad(`${k} is required`); }
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) bad(`${k} must be one of: ${allowed.join(', ')}`);
  return v as T;
}
export function arr(o: O, k: string, opt: { max: number; min?: number; optional?: boolean }): unknown[] | undefined {
  const v = o[k];
  if (v === undefined) { if (opt.optional) return undefined; bad(`${k} is required`); }
  if (!Array.isArray(v)) bad(`${k} must be an array`);
  const a = v as unknown[];
  if (a.length > opt.max) bad(`${k}: at most ${opt.max} items`);
  if (a.length < (opt.min ?? 0)) bad(`${k}: at least ${opt.min} item(s) required`);
  return a;
}
export function strArr(o: O, k: string, opt: { max: number; itemMax: number; min?: number; optional?: boolean }): string[] | undefined {
  const a = arr(o, k, opt);
  if (!a) return undefined;
  for (const x of a) if (typeof x !== 'string' || x.length === 0 || x.length > opt.itemMax) bad(`${k} must contain non-empty strings (max ${opt.itemMax} chars)`);
  return a as string[];
}

// ---------- proxies ----------

export function maskProxy(p: ProxyConfig): ProxyConfig {
  const { password, ...rest } = p;
  return password ? { ...rest, password: '***' } : rest;
}

/** Parse errors normally quote the offending line (which holds the password): never forward them. */
export function proxyReason(msg: string): string {
  if (/scheme/i.test(msg)) return 'unsupported scheme';
  if (/port/i.test(msg)) return 'invalid port';
  if (/credentials/i.test(msg)) return 'credentials must be user:pass';
  if (/host/i.test(msg) && !/format/i.test(msg)) return 'invalid host';
  return 'unrecognised format';
}

const PROXY_KEYS = ['type', 'host', 'port', 'username', 'password'];

/** String ("scheme://user:pass@host:port", ...) or {type,host,port,...}. A masked "***" password is never accepted. */
export function proxyFromInput(v: unknown): { proxy: ProxyConfig } | { error: string } {
  if (typeof v === 'string') {
    if (v.length > 2048) return { error: 'proxy line too long' };
    try { return { proxy: parseProxy(v) }; } catch (e) { return { error: `Invalid proxy (${proxyReason((e as Error).message)})` }; }
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return { error: 'proxy must be a string or object' };
  const o = v as O;
  if (Object.keys(o).some((k) => !PROXY_KEYS.includes(k))) return { error: 'proxy has unknown fields' };
  if (!['http', 'https', 'socks4', 'socks5'].includes(o.type as string)) return { error: 'proxy.type must be http, https, socks4 or socks5' };
  if (typeof o.host !== 'string' || !o.host || o.host.length > 255 || /[\s/@]/.test(o.host)) return { error: 'proxy.host is invalid' };
  if (typeof o.port !== 'number' || !Number.isInteger(o.port) || o.port < 1 || o.port > 65535) return { error: 'proxy.port is invalid' };
  for (const k of ['username', 'password']) if (o[k] !== undefined && (typeof o[k] !== 'string' || (o[k] as string).length > 256)) return { error: `proxy.${k} is invalid` };
  if (o.password === '***') return { error: 'A masked password ("***") is not a real password' };
  return { proxy: { type: o.type as ProxyConfig['type'], host: o.host, port: o.port, ...(o.username ? { username: o.username as string } : {}), ...(o.password ? { password: o.password as string } : {}) } };
}
export function proxyOrBad(v: unknown, where: string): ProxyConfig {
  const r = proxyFromInput(v);
  if ('error' in r) bad(`${where}: ${r.error}`);
  return (r as { proxy: ProxyConfig }).proxy;
}

// ---------- profile data ----------

export interface ProfileDeps { statuses?: StatusStore; knownExtension?: (id: string) => boolean }

const FP_KEYS = ['seed', 'os', 'preset', 'userAgent', 'screen', 'hardwareConcurrency', 'deviceMemory', 'gpu', 'timezone', 'languages', 'geolocation', 'webrtc', 'availScreen', 'viewport', 'devicePixelRatio'] as const;

/**
 * A preset id lets the server fill in what the client need not know: a random 31-bit seed and the preset's OS.
 * Explicit seed/os are kept (and the preset/os consistency check below still applies).
 */
function withPresetDefaults(f: O, topPreset?: unknown): O {
  const id = f.preset ?? topPreset;
  const pr = typeof id === 'string' && id.length <= 64 ? getPreset(id) : undefined;
  if (!pr) return f;
  const out: O = { ...f, preset: pr.id };
  if (out.seed === undefined) out.seed = randomInt(0, 2 ** 31);
  if (out.os === undefined) out.os = pr.os;
  return out;
}

function checkFingerprint(f0: unknown, topPreset?: unknown): ProfileData['fingerprint'] {
  if (topPreset !== undefined && (typeof topPreset !== 'string' || !getPreset(topPreset))) bad('preset is not a known preset id');
  const f = f0 === undefined && topPreset !== undefined ? {} : f0;
  if (!f || typeof f !== 'object' || Array.isArray(f)) bad('fingerprint {seed, os} is required');
  const o = withPresetDefaults(f as O, topPreset);
  for (const k of Object.keys(o)) if (FORBIDDEN_KEYS.has(k)) bad('fingerprint contains a forbidden key');
  if (typeof o.seed !== 'number' || !Number.isFinite(o.seed) || !['windows', 'macos', 'linux'].includes(o.os as string)) bad('fingerprint {seed, os} is required');
  if (JSON.stringify(o).length > 8192) bad('fingerprint is too large');
  exact(o, FP_KEYS, 'fingerprint');
  if (o.preset !== undefined) {
    if (typeof o.preset !== 'string' || o.preset.length > 64) bad('fingerprint.preset must be a string (max 64)');
    const pr = getPreset(o.preset);
    if (!pr) bad('fingerprint.preset is not a known preset id');
    else if (pr.os !== o.os) bad(`fingerprint.preset ${pr.id} is for ${pr.os}, not ${String(o.os)}`);
  }
  for (const k of ['userAgent', 'timezone']) if (o[k] !== undefined && (typeof o[k] !== 'string' || (o[k] as string).length > 500)) bad(`fingerprint.${k} must be a string`);
  for (const k of ['hardwareConcurrency', 'deviceMemory']) if (o[k] !== undefined && (typeof o[k] !== 'number' || !Number.isFinite(o[k] as number))) bad(`fingerprint.${k} must be a number`);
  if (o.languages !== undefined && (!Array.isArray(o.languages) || o.languages.length > 20 || o.languages.some((x) => typeof x !== 'string' || x.length > 35))) bad('fingerprint.languages must be string[]');
  if (o.screen !== undefined) { const s = obj(o.screen, 'fingerprint.screen'); exact(s, ['width', 'height'], 'fingerprint.screen'); int(s, 'width', { min: 200, max: 16000 }); int(s, 'height', { min: 200, max: 16000 }); }
  for (const k of ['availScreen', 'viewport'] as const) if (o[k] !== undefined) { const s = obj(o[k], `fingerprint.${k}`); exact(s, ['width', 'height'], `fingerprint.${k}`); int(s, 'width', { min: 100, max: 16000 }); int(s, 'height', { min: 100, max: 16000 }); }
  if (o.devicePixelRatio !== undefined) { if (typeof o.devicePixelRatio !== 'number' || !Number.isFinite(o.devicePixelRatio) || o.devicePixelRatio < 0.5 || o.devicePixelRatio > 5) bad('fingerprint.devicePixelRatio must be a number between 0.5 and 5'); }
  if (o.gpu !== undefined) { const s = obj(o.gpu, 'fingerprint.gpu'); exact(s, ['vendor', 'renderer'], 'fingerprint.gpu'); str(s, 'vendor', { max: 200 }); str(s, 'renderer', { max: 300 }); }
  if (o.geolocation !== undefined) { const s = obj(o.geolocation, 'fingerprint.geolocation'); exact(s, ['lat', 'lon', 'accuracy'], 'fingerprint.geolocation'); num(s, 'lat', { min: -90, max: 90 }); num(s, 'lon', { min: -180, max: 180 }); num(s, 'accuracy', { min: 0, max: 100000, optional: true }); }
  if (o.webrtc !== undefined) {
    if (typeof o.webrtc === 'string') oneOf(o, 'webrtc', ['masked', 'real', 'disabled', 'disabled-udp'] as const);
    else { const s = obj(o.webrtc, 'fingerprint.webrtc'); exact(s, ['ip'], 'fingerprint.webrtc'); str(s, 'ip', { min: 1, max: 100 }); }
  }
  const out: Record<string, unknown> = {};
  for (const k of FP_KEYS) if (o[k] !== undefined) out[k] = structuredClone(o[k]);
  return out as unknown as ProfileData['fingerprint'];
}

/** Whitelisting validator for create (partial=false) and PATCH (partial=true). */
export function validateProfileData(b: O, partial: boolean, deps: ProfileDeps = {}): Partial<ProfileData> {
  const out: Record<string, unknown> = {};
  if (!partial || 'name' in b) {
    if (typeof b.name !== 'string' || !b.name.trim()) bad('name is required');
    if ((b.name as string).length > 200) bad('name is too long');
    out.name = b.name;
  }
  // Create: `preset` at the top level (with no fingerprint, or a fingerprint without seed/os) is shorthand for fingerprint.preset.
  if (!partial || 'fingerprint' in b) out.fingerprint = checkFingerprint(b.fingerprint, partial ? undefined : b.preset);
  if ('group' in b) {
    if (b.group !== null && (typeof b.group !== 'string' || b.group.length > 200)) bad('group must be a string (max 200)');
    out.group = b.group ?? undefined;
  }
  if ('color' in b) {
    if (b.color === null) out.color = undefined;
    else {
      if (typeof b.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(b.color)) bad('color must be a #rrggbb string');
      out.color = (b.color as string).toLowerCase();
    }
  }
  if ('windowMode' in b) {
    if (b.windowMode === null) out.windowMode = undefined;
    else out.windowMode = oneOf(b, 'windowMode', ['natural', 'emulated'] as const);
  }
  if ('notes' in b) {
    if (b.notes !== null && (typeof b.notes !== 'string' || b.notes.length > 20000)) bad('notes must be a string (max 20000)');
    out.notes = b.notes ?? undefined;
  }
  if ('tags' in b) {
    if (!Array.isArray(b.tags) || b.tags.length > 100 || b.tags.some((t: unknown) => typeof t !== 'string' || t.length > 100)) bad('tags must be string[] (max 100 tags of 100 chars)');
    out.tags = b.tags;
  } else if (!partial) out.tags = [];
  if ('proxy' in b) {
    if (b.proxy === null) out.proxy = undefined;
    else {
      const p = b.proxy as O;
      // The masked password echoed back by GET means "unchanged"; the PATCH handler resolves it.
      if (partial && p && typeof p === 'object' && !Array.isArray(p) && p.password === '***') {
        const { password: _ignored, ...rest } = p;
        const r = proxyFromInput(rest);
        if ('error' in r) bad(r.error);
        out.proxy = { ...(r as { proxy: ProxyConfig }).proxy, password: '***' };
      } else out.proxy = proxyOrBad(b.proxy, 'proxy');
    }
  }
  try {
    if ('startPages' in b) out.startPages = validateStartPages(b.startPages);
    if ('bookmarks' in b) out.bookmarks = validateBookmarks(b.bookmarks);
    if ('extensions' in b) out.extensions = validateExtensionIds(b.extensions);
  } catch (e) { bad((e as Error).message); }
  if ('status' in b) {
    if (b.status === null || b.status === '') out.status = undefined;
    else {
      if (typeof b.status !== 'string' || b.status.length > 40) bad('status must be a string');
      if (deps.statuses && !deps.statuses.has(b.status as string)) bad('Unknown status');
      out.status = b.status;
    }
  }
  if (Array.isArray(out.extensions) && deps.knownExtension && (out.extensions as string[]).some((id) => !deps.knownExtension!(id))) bad('Unknown extension id');
  return out as Partial<ProfileData>;
}

// ---------- templates ----------

export function validateTemplate(b: O): TemplateInput {
  exact(b, ['name', 'namePattern', 'group', 'tags', 'notes', 'proxy', 'fingerprint', 'startUrls'], 'template');
  const t: TemplateInput = { name: str(b, 'name', { min: 1, max: 100 })! };
  const np = str(b, 'namePattern', { optional: true, max: 200 }); if (np !== undefined) t.namePattern = np;
  const g = str(b, 'group', { optional: true, max: 200 }); if (g !== undefined) t.group = g;
  const n = str(b, 'notes', { optional: true, max: 20000 }); if (n !== undefined) t.notes = n;
  const tags = strArr(b, 'tags', { max: 50, itemMax: 100, optional: true }); if (tags) t.tags = tags;
  const urls = strArr(b, 'startUrls', { max: 10, itemMax: 2048, optional: true });
  if (urls) { try { t.startUrls = validateStartPages(urls); } catch (e) { bad((e as Error).message); } }
  if (b.proxy !== undefined) {
    // Templates are stored on disk and listed freely: they must not carry credentials.
    const p = b.proxy as O;
    if (p && typeof p === 'object' && ('password' in p || 'username' in p)) bad('Templates cannot hold proxy credentials; assign proxies separately');
    if (typeof b.proxy === 'string' && /@/.test(b.proxy)) bad('Templates cannot hold proxy credentials; assign proxies separately');
    const r = proxyOrBad(b.proxy, 'proxy');
    if (r.username || r.password) bad('Templates cannot hold proxy credentials; assign proxies separately');
    t.proxy = r;
  }
  if (b.fingerprint !== undefined) {
    const f = obj(b.fingerprint, 'fingerprint');
    exact(f, ['os', 'userAgent', 'screen', 'hardwareConcurrency', 'deviceMemory', 'gpu', 'timezone', 'languages', 'geolocation', 'webrtc'], 'fingerprint');
    const out: O = {};
    if (f.os !== undefined) out.os = oneOf(f, 'os', ['windows', 'macos', 'linux'] as const);
    if (f.userAgent !== undefined) out.userAgent = str(f, 'userAgent', { max: 500 });
    if (f.timezone !== undefined) out.timezone = str(f, 'timezone', { max: 100 });
    if (f.hardwareConcurrency !== undefined) out.hardwareConcurrency = int(f, 'hardwareConcurrency', { min: 1, max: 128 });
    if (f.deviceMemory !== undefined) out.deviceMemory = num(f, 'deviceMemory', { min: 0.25, max: 512 });
    if (f.languages !== undefined) out.languages = strArr(f, 'languages', { max: 10, itemMax: 35 });
    if (f.screen !== undefined) { const s = obj(f.screen, 'screen'); exact(s, ['width', 'height'], 'screen'); out.screen = { width: int(s, 'width', { min: 200, max: 16000 }), height: int(s, 'height', { min: 200, max: 16000 }) }; }
    if (f.gpu !== undefined) { const s = obj(f.gpu, 'gpu'); exact(s, ['vendor', 'renderer'], 'gpu'); out.gpu = { vendor: str(s, 'vendor', { max: 200 }), renderer: str(s, 'renderer', { max: 300 }) }; }
    if (f.geolocation !== undefined) { const s = obj(f.geolocation, 'geolocation'); exact(s, ['lat', 'lon', 'accuracy'], 'geolocation'); out.geolocation = { lat: num(s, 'lat', { min: -90, max: 90 }), lon: num(s, 'lon', { min: -180, max: 180 }), accuracy: num(s, 'accuracy', { min: 0, max: 100000 }) }; }
    if (f.webrtc !== undefined) {
      if (typeof f.webrtc === 'string') out.webrtc = oneOf(f, 'webrtc', ['masked', 'real', 'disabled', 'disabled-udp'] as const);
      else { const s = obj(f.webrtc, 'webrtc'); exact(s, ['ip'], 'webrtc'); out.webrtc = { ip: str(s, 'ip', { min: 1, max: 100 }) }; }
    }
    t.fingerprint = out as TemplateInput['fingerprint'];
  }
  return t;
}

// ---------- robot ----------

export interface RobotInput {
  sites: string[]; fractionMode?: FractionMode; shuffle?: boolean; dwellMs?: { min: number; max: number };
  scroll?: boolean; blockMedia?: boolean; acceptConsent?: boolean; loadTimeoutMs?: number; timeoutMs?: number;
}
export const MAX_RUN_MS = 280_000; // stays below the ~5 min default HTTP client header timeout
export const ROBOT_KEYS = ['sites', 'fractionMode', 'shuffle', 'dwellMs', 'scroll', 'blockMedia', 'acceptConsent', 'loadTimeoutMs', 'timeoutMs'] as const;

/** Only http(s) targets: a bare domain gets https://. */
export function validateSite(s: unknown): string {
  if (typeof s !== 'string' || !s || s.length > 300 || /\s/.test(s)) bad('sites must be http(s) URLs or domains (max 300 chars, no spaces)');
  const t = s as string;
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(t);
  if (m && !/^https?$/i.test(m[1]!)) bad('sites: only http and https are allowed');
  if (!m && /^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[^/]+:\d+(\/|$)/.test(t)) bad('sites: only http and https are allowed');
  try { new URL(m ? t : 'https://' + t); } catch { bad('sites contains an invalid URL'); }
  return t;
}

export function validateRobot(b: O, extra: readonly string[] = []): RobotInput {
  exact(b, [...ROBOT_KEYS, ...extra], 'robot');
  const a = arr(b, 'sites', { max: 50, min: 1 })!;
  const r: RobotInput = { sites: a.map(validateSite) };
  if (b.fractionMode !== undefined) {
    const f = b.fractionMode;
    if (typeof f === 'number') { if (!(f >= 0 && f <= 1)) bad('fractionMode number must be 0..1'); r.fractionMode = f; }
    else r.fractionMode = oneOf(b, 'fractionMode', ['all', 'half', 'third', 'random'] as const);
  }
  r.shuffle = bool(b, 'shuffle'); r.scroll = bool(b, 'scroll'); r.blockMedia = bool(b, 'blockMedia'); r.acceptConsent = bool(b, 'acceptConsent');
  if (b.dwellMs !== undefined) {
    const d = obj(b.dwellMs, 'dwellMs'); exact(d, ['min', 'max'], 'dwellMs');
    const min = int(d, 'min', { min: 0, max: 60000 })!, max = int(d, 'max', { min: 0, max: 60000 })!;
    if (min > max) bad('dwellMs.min must be <= max');
    r.dwellMs = { min, max };
  }
  r.loadTimeoutMs = int(b, 'loadTimeoutMs', { min: 1000, max: 30000, optional: true });
  r.timeoutMs = int(b, 'timeoutMs', { min: 1000, max: MAX_RUN_MS, optional: true });
  for (const k of Object.keys(r) as (keyof RobotInput)[]) if (r[k] === undefined) delete r[k];
  return r;
}

// ---------- workflow ----------

export interface WorkflowInput { workflow: Workflow; vars?: Record<string, unknown>; stepTimeoutMs?: number; timeoutMs?: number }
const MAX_STEPS = 500, MAX_DEPTH = 6;

function ident(v: unknown, what: string): string {
  if (typeof v !== 'string' || !IDENT.test(v) || FORBIDDEN_KEYS.has(v)) bad(`${what} must be an identifier (letters, digits, _ -)`);
  return v as string;
}

function checkSteps(steps: unknown, where: string, depth: number, count: { n: number }): void {
  if (!Array.isArray(steps)) bad(`${where}: steps must be an array`);
  if (depth > MAX_DEPTH) bad('workflow is nested too deeply');
  for (const [i, raw] of (steps as unknown[]).entries()) {
    if (++count.n > MAX_STEPS) bad(`workflow has more than ${MAX_STEPS} steps`);
    const p = `${where}[${i}]`;
    const s = obj(raw, p);
    const common = ['type', 'id', 'timeoutMs', 'continueOnError'];
    const keys: Record<string, string[]> = {
      navigate: ['url'], click: ['selector'], type: ['selector', 'text', 'humanize'], wait: ['ms', 'selector'], scroll: ['x', 'y', 'to'],
      evaluate: ['expression', 'saveAs'], screenshot: ['path', 'format'], loop: ['count', 'steps', 'indexVar'], if: ['selector', 'then', 'else'], setVar: ['name', 'value'],
    };
    const t = s.type as string;
    if (typeof t !== 'string' || !Object.prototype.hasOwnProperty.call(keys, t)) bad(`${p}: unknown step type`);
    exact(s, [...common, ...keys[t]!], p);
    str(s, 'id', { optional: true, max: 100 });
    int(s, 'timeoutMs', { min: 1, max: 120000, optional: true });
    bool(s, 'continueOnError');
    switch (t) {
      case 'navigate': {
        const u = str(s, 'url', { min: 1, max: 2048 })!;
        if (!/^https?:\/\//i.test(u) && !u.startsWith('{{') && u !== 'about:blank') bad(`${p}: navigate url must be http(s)`);
        break;
      }
      case 'click': str(s, 'selector', { min: 1, max: 2000 }); break;
      case 'type': str(s, 'selector', { min: 1, max: 2000 }); str(s, 'text', { max: 10000 }); bool(s, 'humanize'); break;
      case 'wait':
        if (s.ms === undefined && s.selector === undefined) bad(`${p}: wait needs ms or selector`);
        int(s, 'ms', { min: 0, max: 120000, optional: true }); str(s, 'selector', { optional: true, min: 1, max: 2000 }); break;
      case 'scroll': num(s, 'x', { min: -1e6, max: 1e6, optional: true }); num(s, 'y', { min: -1e6, max: 1e6, optional: true }); oneOf(s, 'to', ['top', 'bottom'] as const); break;
      case 'evaluate': str(s, 'expression', { min: 1, max: 10000 }); if (s.saveAs !== undefined) ident(s.saveAs, 'saveAs'); break;
      case 'screenshot': str(s, 'path', { min: 1, max: 260 }); oneOf(s, 'format', ['png', 'jpeg'] as const); break;
      case 'setVar': ident(s.name, 'name'); if (!['string', 'number', 'boolean'].includes(typeof s.value)) bad(`${p}: value must be a string, number or boolean`); if (typeof s.value === 'string' && s.value.length > 10000) bad(`${p}: value too long`); break;
      case 'loop':
        if (typeof s.count === 'number') int(s, 'count', { min: 0, max: 1000 }); else str(s, 'count', { min: 1, max: 100 });
        if (s.indexVar !== undefined) ident(s.indexVar, 'indexVar');
        checkSteps(s.steps, `${p}.steps`, depth + 1, count); break;
      case 'if':
        str(s, 'selector', { min: 1, max: 2000 });
        checkSteps(s.then, `${p}.then`, depth + 1, count);
        if (s.else !== undefined) checkSteps(s.else, `${p}.else`, depth + 1, count);
        break;
    }
  }
}

export function validateVars(v: unknown, what: string): Record<string, unknown> {
  const o = obj(v, what);
  const ks = Object.keys(o);
  if (ks.length > 100) bad(`${what}: too many variables`);
  for (const k of ks) {
    ident(k, `${what} key`);
    if (!['string', 'number', 'boolean'].includes(typeof o[k]) || (typeof o[k] === 'string' && (o[k] as string).length > 10000)) bad(`${what}.${k} must be a short string, number or boolean`);
  }
  return { ...o };
}

export function validateWorkflowInput(b: O, extra: readonly string[] = []): WorkflowInput {
  exact(b, ['workflow', 'vars', 'stepTimeoutMs', 'timeoutMs', ...extra], 'workflow request');
  const w = obj(b.workflow, 'workflow');
  exact(w, ['name', 'vars', 'steps'], 'workflow');
  str(w, 'name', { optional: true, max: 100 });
  const wf: Workflow = { steps: undefined as never };
  if (w.name !== undefined) wf.name = w.name as string;
  if (w.vars !== undefined) wf.vars = validateVars(w.vars, 'workflow.vars');
  checkSteps(w.steps, 'steps', 0, { n: 0 });
  wf.steps = w.steps as Workflow['steps'];
  try { validateWorkflow(wf); } catch { bad('Invalid workflow'); }
  const r: WorkflowInput = { workflow: wf };
  if (b.vars !== undefined) r.vars = validateVars(b.vars, 'vars');
  const st = int(b, 'stepTimeoutMs', { min: 100, max: 120000, optional: true }); if (st !== undefined) r.stepTimeoutMs = st;
  const t = int(b, 'timeoutMs', { min: 1000, max: MAX_RUN_MS, optional: true }); if (t !== undefined) r.timeoutMs = t;
  return r;
}
