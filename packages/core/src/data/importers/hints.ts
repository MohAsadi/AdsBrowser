import { randomInt } from 'node:crypto';
import { checkCoherence, getPreset, parseStoredOverrides, presetIds, PRESETS } from '../../fingerprint/index.js';
import { parseUserAgent } from '../../fingerprint/overrides.js';
import type { FingerprintOverrides } from '../../fingerprint/index.js';
import type { FingerprintConfig } from '../../engine/adapter.js';
import type { FingerprintHints, IgnoredField } from './types.js';

export interface MappedFingerprint {
  fingerprint: FingerprintConfig;
  fingerprintOverrides?: FingerprintOverrides;
  /** Hints that were not applied, with the reason (never values that could be secret; UAs are not secret). */
  ignored: IgnoredField[];
  warnings: string[];
  /** Human summary of what was chosen, e.g. "preset Win11_Nvidia_RTX3060 (from OS + GPU hint)". */
  summary: string[];
}

const GPU_TOKENS: [RegExp, string][] = [
  [/nvidia|geforce|\brtx\b|\bgtx\b/i, 'nvidia'],
  [/\bamd\b|radeon|\brx ?\d/i, 'amd'],
  [/intel|\buhd\b|\biris\b/i, 'intel'],
  [/apple|\bm[1-4]\b/i, 'apple'],
  [/mesa|llvmpipe/i, 'mesa'],
];

/** Pick a preset of this OS whose GPU matches the hint (model number first, then vendor family). */
export function presetForGpu(os: 'windows' | 'macos' | 'linux', vendor?: string, renderer?: string): string | undefined {
  const text = `${vendor ?? ''} ${renderer ?? ''}`.trim();
  if (!text) return undefined;
  const ids = presetIds(os).map((id) => PRESETS[id]!);
  const model = /\b((?:rtx|gtx|rx|uhd|iris|m)\s?[a-z]*\s?\d{1,4}[a-z]{0,3}(?:\s?(?:ti|super|xt))?)\b/i.exec(text)?.[1]?.toLowerCase().replace(/\s+/g, '');
  if (model) {
    const hit = ids.filter((p) => p.gpu.renderer.toLowerCase().replace(/\s+/g, '').includes(model)).sort((a, b) => b.weight - a.weight)[0];
    if (hit) return hit.id;
  }
  const fam = GPU_TOKENS.find(([re]) => re.test(text))?.[1];
  if (!fam) return undefined;
  const re = GPU_TOKENS.find(([, f]) => f === fam)![0];
  return ids.filter((p) => re.test(p.gpu.renderer) || re.test(p.gpu.vendor)).sort((a, b) => b.weight - a.weight)[0]?.id;
}

/**
 * Hints -> { fingerprint, overrides }. A preset fixes OS + GPU + screens + cores + memory TOGETHER, so the preset is chosen from OS and
 * GPU; every other hint becomes a custom override ONLY if the whole profile still passes checkCoherence (the same rule the editor uses).
 * Anything incoherent is dropped and reported, never silently stored.
 */
export function mapHints(h: FingerprintHints, opts: { seed?: number } = {}): MappedFingerprint {
  const ignored: IgnoredField[] = [];
  const warnings: string[] = [];
  const summary: string[] = [];
  const seed = opts.seed ?? randomInt(1, 2 ** 31 - 1);

  let os = h.os;
  const uaOs = h.userAgent ? parseUserAgent(h.userAgent).os : null;
  if (!os && uaOs) { os = uaOs; summary.push(`OS ${uaOs} (from the user agent)`); }
  if (!os) { os = 'windows'; summary.push('OS not in the file: windows'); }
  else if (h.os) summary.push(`OS ${os}`);

  let preset: string | undefined;
  if (h.preset) {
    const p = getPreset(h.preset);
    if (p && p.os === os) { preset = p.id; summary.push(`preset ${p.id}`); }
    else if (p) { os = p.os; preset = p.id; summary.push(`preset ${p.id} (sets the OS to ${p.os})`); }
    else ignored.push({ field: 'preset', reason: 'unknown hardware preset' });
  }
  if (!preset && (h.gpuVendor || h.gpuRenderer)) {
    preset = presetForGpu(os, h.gpuVendor, h.gpuRenderer);
    if (preset) summary.push(`preset ${preset} (from OS + GPU hint)`);
    else ignored.push({ field: 'gpu', reason: 'no hardware preset matches this GPU on this OS; a preset is chosen automatically' });
  }
  const fingerprint: FingerprintConfig = { seed, os, ...(preset ? { preset } : {}) };

  const cand: Record<string, unknown> = {};
  if (h.userAgent) cand.userAgent = { mode: 'custom', value: h.userAgent };
  if (h.screen) cand.screen = { mode: 'custom', width: h.screen.width, height: h.screen.height, ...(h.screen.dpr ? { dpr: h.screen.dpr } : {}) };
  if (h.timezone) cand.timezone = { mode: 'custom', value: h.timezone };
  if (h.languages) cand.languages = { mode: 'custom', value: h.languages };
  if (h.hardwareConcurrency) cand.hardwareConcurrency = { mode: 'custom', value: h.hardwareConcurrency };
  if (h.deviceMemory) cand.deviceMemory = { mode: 'custom', value: h.deviceMemory };
  const label: Record<string, string> = { userAgent: 'user agent', screen: 'screen resolution', timezone: 'timezone', languages: 'languages', hardwareConcurrency: 'CPU cores', deviceMemory: 'device memory' };

  // 1. each hint must parse on its own
  const ok: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cand)) {
    try { Object.assign(ok, parseStoredOverrides({ [k]: v })); }
    catch (e) { ignored.push({ field: label[k]!, reason: (e instanceof Error ? e.message : 'invalid').replace(/^[A-Za-z]+\.?/, '').slice(0, 140) || 'invalid' }); }
  }
  // 2. the whole profile must be coherent: drop the offending override and retry
  let overrides: Record<string, unknown> = { ...ok };
  for (let i = 0; i < 8 && Object.keys(overrides).length; i++) {
    const rep = checkCoherence({ fingerprint: fingerprint as never, fingerprintOverrides: overrides as FingerprintOverrides });
    if (rep.ok) break;
    let dropped = false;
    for (const p of rep.problems) {
      if (p.param in overrides) { ignored.push({ field: label[p.param] ?? p.param, reason: `not coherent with the chosen hardware: ${p.message.slice(0, 160)}` }); delete overrides[p.param]; dropped = true; }
    }
    if (!dropped) { // a problem we cannot attribute to one override: keep none of them rather than store something incoherent
      for (const k of Object.keys(overrides)) ignored.push({ field: label[k] ?? k, reason: 'dropped: the combination is not coherent' });
      overrides = {};
    }
  }
  for (const k of Object.keys(overrides)) summary.push(`${label[k] ?? k} (custom)`);
  if (!h.os && !uaOs && !h.preset) warnings.push('The file has no OS information: the profile was created as windows. Change it in the Fingerprint editor if needed.');
  return { fingerprint, ...(Object.keys(overrides).length ? { fingerprintOverrides: overrides as FingerprintOverrides } : {}), ignored, warnings, summary };
}
