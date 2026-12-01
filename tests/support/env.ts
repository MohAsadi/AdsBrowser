import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const EVIDENCE = resolve(ROOT, 'tests', 'evidence');
export const MAIN_JS = resolve(ROOT, 'packages', 'core', 'dist', 'main.js');
export const CDP_JS = resolve(ROOT, 'packages', 'core', 'dist', 'automation', 'cdp.js');

export const API_PORT = 50430;
export const UI_PORT = 50431;

export const ENGINE_PATH = process.env.ABX_ENGINE_PATH || '';
/** A residential proxy URL (scheme://user:pass@host:port). NEVER written to evidence. */
export const PROXY = process.env.ABX_ACCEPT_PROXY || '';
/** Allows tests that visit third-party sites. */
export const ONLINE = process.env.ABX_ACCEPT_ONLINE === '1';
export const HEADFUL = process.env.ABX_ACCEPT_HEADFUL === '1';
export const CHROMEDRIVER_PATH = process.env.CHROMEDRIVER_PATH || '';
export const CONCURRENCY = Math.max(1, Math.min(6, Number(process.env.ABX_ACCEPT_CONCURRENCY ?? 1) || 1));
/** OS the audited profiles claim (windows | macos | linux). */
export const ACCEPT_OS = (['windows', 'macos', 'linux'].includes(process.env.ABX_ACCEPT_OS ?? '') ? process.env.ABX_ACCEPT_OS : 'windows') as 'windows' | 'macos' | 'linux';

export const C = {
  stability: '1-stability',
  uniqueness: '2-uniqueness-anti-tamper',
  consistency: '3-consistency',
  stealth: '4-automation-stealth',
  isolation: '5-isolation-purge',
  security: '6-security',
} as const;

/** Surfaces whose engine spoofing is switched OFF (diagnostics, ABX_DISABLE_SPOOFING=canvas,...): results for them are real hardware. */
export const DISABLED_SPOOFING = (process.env.ABX_DISABLE_SPOOFING ?? '').split(',').map((s) => s.trim()).filter(Boolean);
/**
 * The server auto-disables canvas spoofing for the known-bad engine build (main.ts: fingerprint-chromium 150.0.7871.186 hangs pages
 * on canvas text readback) unless ABX_ENGINE_KNOWN_ISSUES=0. Mirror that here so canvas results are reported as hardware, not spoof.
 */
const KNOWN_BAD_CANVAS_BUILD = /150.0.7871.186/.test(process.env.ABX_ENGINE_PATH ?? '') && process.env.ABX_ENGINE_KNOWN_ISSUES !== '0' && process.env.ABX_ENGINE !== 'stock';
if (KNOWN_BAD_CANVAS_BUILD && !DISABLED_SPOOFING.includes('canvas')) DISABLED_SPOOFING.push('canvas');
export const CANVAS_SPOOF_OFF = DISABLED_SPOOFING.includes('canvas');
