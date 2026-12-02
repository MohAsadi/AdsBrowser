import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FingerprintChromiumAdapter } from '../src/engine/fingerprintChromium.js';
import { StockChromiumAdapter } from '../src/engine/stockChromium.js';
import { describeFingerprintCapabilities, PARAM_IDS } from '../src/engine/capabilities.js';
import { ChromePrefsError, PREF_REMOVE, applyChromePrefs, isBrowserRunning, readChromePrefs } from '../src/engine/chromePrefs.js';
import { planChromePrefs } from '../src/engine/fingerprintPrefs.js';
import { buildEmulationCommands } from '../src/engine/cdpEmulation.js';
import {
  OverrideError, buildEffectiveReport, checkCoherence, mergeOverrides, parseOverridePatch, parseStoredOverrides, reapplyCustomLocale, rerollPatch, resolveEffectiveFingerprint,
} from '../src/fingerprint/overrides.js';
import { matchToIp, validateFingerprint } from '../src/fingerprint/index.js';

const patched = describeFingerprintCapabilities(new FingerprintChromiumAdapter('x.exe'), { windowMode: 'emulated' });
const stock = describeFingerprintCapabilities(new StockChromiumAdapter('x.exe'), { windowMode: 'emulated' });
const base = { fingerprint: { seed: 5, os: 'windows' as const, preset: 'Win11_Nvidia_RTX3060' } };

describe('capabilities', () => {
  it('classifies every parameter for each engine kind and is honest about the hard ones', () => {
    expect(patched.kind).toBe('patched'); expect(stock.kind).toBe('stock');
    for (const c of [patched, stock]) for (const p of PARAM_IDS) { expect(c.params[p].note.length, p).toBeGreaterThan(10); expect(c.params[p].modes[0]).toBe('auto'); }
    for (const c of [patched, stock]) for (const p of ['deviceMemory', 'mediaDevices', 'speechVoices', 'battery', 'portScanProtection', 'tls'] as const) expect(c.params[p].applied, p).toBe('not-applied');
    expect(patched.params.canvas.applied).toBe('engine-flag'); expect(stock.params.canvas.applied).toBe('not-applied');
    expect(patched.params.timezone.applied).toBe('engine-flag'); expect(stock.params.timezone.applied).toBe('cdp');
    expect(patched.params.doNotTrack.applied).toBe('chrome-pref'); expect(stock.params.doNotTrack.applied).toBe('chrome-pref');
    expect(patched.params.gpu.applied).toBe('not-applied');
    expect(describeFingerprintCapabilities({ id: 'x' }).params.timezone.applied).toBe('not-applied');
  });
  it('a natural window makes the screen not-applied', () => {
    expect(describeFingerprintCapabilities(new StockChromiumAdapter('x'), { windowMode: 'natural' }).params.screen.applied).toBe('not-applied');
    expect(stock.params.screen.applied).toBe('cdp');
  });
});

describe('override schema', () => {
  it('parses, normalises and rejects with precise messages', () => {
    expect(parseStoredOverrides({ doNotTrack: { mode: 'on' }, timezone: { mode: 'custom', value: 'Europe/Berlin' }, canvas: { mode: 'auto' } })).toEqual({ doNotTrack: { mode: 'on' }, timezone: { mode: 'custom', value: 'Europe/Berlin' } });
    expect(() => parseStoredOverrides({ timezone: { mode: 'custom', value: 'Mars/Base' } })).toThrow(/IANA/);
    expect(() => parseStoredOverrides({ hardwareConcurrency: { mode: 'custom', value: 99 } })).toThrow(/1\.\.32/);
    expect(() => parseStoredOverrides({ geolocation: { mode: 'custom', lat: 91, lon: 0 } })).toThrow(/lat/);
    expect(() => parseStoredOverrides({ languages: { mode: 'custom', value: ['not a tag!'] } })).toThrow(/language tags/);
    expect(() => parseStoredOverrides({ bogus: {} })).toThrow(/unknown fingerprint parameter/);
    expect(() => parseStoredOverrides({ userAgent: { mode: 'custom', value: 'x', extra: 1 } })).toThrow(OverrideError);
    expect(() => parseStoredOverrides({ doNotTrack: { mode: 'off' } })).toThrow(/mode must be one of/);
    expect(() => parseStoredOverrides({ userAgent: { mode: 'custom', value: 'a'.repeat(30) + '\u0007' } })).toThrow(/control/);
    expect(parseOverridePatch({ doNotTrack: null })).toEqual({ doNotTrack: null });
  });
  it('merge: auto/null clears, others replace', () => {
    const cur = parseStoredOverrides({ doNotTrack: { mode: 'on' }, canvas: { mode: 'real' } });
    expect(mergeOverrides(cur, parseOverridePatch({ canvas: { mode: 'auto' }, hardwareConcurrency: { mode: 'custom', value: 8 } }))).toEqual({ doNotTrack: { mode: 'on' }, hardwareConcurrency: { mode: 'custom', value: 8 } });
  });
});

describe('resolver', () => {
  it('applies overrides coherently on the patched engine and reports what it cannot apply', () => {
    const ov = parseStoredOverrides({
      timezone: { mode: 'custom', value: 'Asia/Tokyo' }, languages: { mode: 'custom', value: ['ja-JP', 'ja'] }, hardwareConcurrency: { mode: 'custom', value: 4 },
      deviceMemory: { mode: 'custom', value: 2 }, canvas: { mode: 'real' }, webgl: { mode: 'real' }, fonts: { mode: 'custom', value: ['Arial', 'Calibri', 'Cambria', 'Consolas', 'Verdana'] }, noiseSeed: 777, doNotTrack: { mode: 'on' },
    });
    const r = resolveEffectiveFingerprint({ ...base, fingerprintOverrides: ov }, { chromeMajor: 148, caps: patched });
    expect(r.fp.timezone).toBe('Asia/Tokyo'); expect(r.fp.languages).toEqual(['ja-JP', 'ja']); expect(r.fp.hardwareConcurrency).toBe(4);
    expect(r.engineSeed).toBe(777); expect(r.disableSpoofing.sort()).toEqual(['canvas', 'gpu']);
    expect(r.applied.sort()).toEqual(['canvas', 'doNotTrack', 'hardwareConcurrency', 'languages', 'noiseSeed', 'timezone', 'webgl']);
    expect(r.notApplied.map((n) => n.param).sort()).toEqual(['deviceMemory', 'fonts']);
    expect(r.fp.deviceMemory).not.toBe(2); // not applied: the preset value stays
    expect(validateFingerprint(r.fp)).toEqual([]);
    const s = resolveEffectiveFingerprint({ ...base, fingerprintOverrides: ov }, { chromeMajor: 148, caps: stock });
    expect(s.notApplied.map((n) => n.param).sort()).toEqual(['canvas', 'deviceMemory', 'fonts', 'noiseSeed', 'webgl']);
  });
  it('a custom UA re-derives chrome major and client hints; screen derives viewport/avail', () => {
    const ov = parseStoredOverrides({ userAgent: { mode: 'custom', value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' }, screen: { mode: 'custom', width: 1600, height: 900, dpr: 1.75 } });
    const r = resolveEffectiveFingerprint({ ...base, fingerprintOverrides: ov }, { chromeMajor: 148, caps: stock });
    expect(r.fp.chromeMajor).toBe(140); expect(r.fp.clientHints.brands.find((b) => b.brand === 'Chromium')?.version).toBe('140');
    expect(r.fp.screen).toEqual({ width: 1600, height: 900 }); expect(r.fp.viewport.width).toBe(1600); expect(r.fp.viewport.height).toBeLessThan(r.fp.availScreen.height);
    expect(r.hasCustomDpr).toBe(true);
    expect(validateFingerprint(r.fp, { skipPresetDpr: true })).toEqual([]);
    expect(validateFingerprint(r.fp).join()).toMatch(/devicePixelRatio/);
  });
  it('custom locale survives exit-IP matching', () => {
    const ov = parseStoredOverrides({ timezone: { mode: 'custom', value: 'Asia/Tokyo' } });
    const r = resolveEffectiveFingerprint({ ...base, fingerprintOverrides: ov }, { caps: stock });
    const matched = { ...r.fp, timezone: 'Europe/Paris' };
    expect(reapplyCustomLocale(matched, ov, r.applied).timezone).toBe('Asia/Tokyo');
    expect(reapplyCustomLocale(matched, parseStoredOverrides({}), []).timezone).toBe('Europe/Paris');
  });
  it('real / blocked / custom modes SURVIVE the real exit-IP matcher (proxied profiles): CDP commands, adapter flags and prefs', () => {
    const ip = { ip: '203.0.113.9', timezone: 'Europe/Paris', country: 'FR', lat: 48.85, lon: 2.35, languages: ['fr-FR'] };
    const run = (o: unknown, c: typeof stock) => {
      const ov = parseStoredOverrides(o); const r = resolveEffectiveFingerprint({ ...base, fingerprintOverrides: ov }, { caps: c });
      return { ov, r, fp: reapplyCustomLocale(matchToIp(ip, r.fp), ov, r.applied) };
    };
    const a = run({ timezone: { mode: 'real' }, languages: { mode: 'real' }, geolocation: { mode: 'blocked' } }, stock);
    const m = buildEmulationCommands(a.fp, 'full');
    expect(m.map((c) => c.method)).not.toContain('Emulation.setTimezoneOverride'); expect(m.map((c) => c.method)).not.toContain('Emulation.setLocaleOverride');
    expect(m.find((c) => c.method === 'Browser.setPermission')?.params).toMatchObject({ setting: 'denied' }); expect(m.map((c) => c.method)).not.toContain('Emulation.setGeolocationOverride');
    expect(planChromePrefs(a.fp, a.ov, stock)['intl.accept_languages']).toBe(PREF_REMOVE);
    const b = run({ timezone: { mode: 'real' }, languages: { mode: 'real' } }, patched);
    const args = new FingerprintChromiumAdapter('x.exe').buildLaunchArgs({ profileId: 'p', userDataDir: 'd', fingerprint: b.fp });
    expect(args.some((x) => /^--(timezone|lang|accept-lang)=/.test(x))).toBe(false);
    const c = run({ timezone: { mode: 'custom', value: 'Asia/Tokyo' }, geolocation: { mode: 'real' }, webrtc: { mode: 'real' } }, stock);
    expect(c.fp.timezone).toBe('Asia/Tokyo'); expect(c.fp.languages).toEqual(['fr-FR', 'fr']); // auto languages follow the exit IP
    expect(buildEmulationCommands(c.fp, 'full').map((x) => x.method)).not.toContain('Emulation.setGeolocationOverride');
    expect(c.fp.webrtc).toBe('real');
  });
  it('CDP commands: blocked geolocation denies the permission, real hardware sends no override, patched UA only with uaOverride', () => {
    const r = resolveEffectiveFingerprint({ ...base, fingerprintOverrides: parseStoredOverrides({ geolocation: { mode: 'blocked' }, hardwareConcurrency: { mode: 'real' } }) }, { caps: stock });
    const m = buildEmulationCommands(r.fp, 'full').map((c) => c.method);
    expect(m).toContain('Browser.setPermission'); expect(m).not.toContain('Emulation.setGeolocationOverride'); expect(m).not.toContain('Emulation.setHardwareConcurrencyOverride');
    expect(buildEmulationCommands(r.fp, 'partial').map((c) => c.method)).not.toContain('Emulation.setUserAgentOverride');
    expect(buildEmulationCommands(r.fp, 'partial', { uaOverride: true }).map((c) => c.method)).toContain('Emulation.setUserAgentOverride');
  });
  it('adapter flags follow the modes (real = flag omitted, spoofing list merged)', () => {
    const r = resolveEffectiveFingerprint({ ...base, fingerprintOverrides: parseStoredOverrides({ timezone: { mode: 'real' }, languages: { mode: 'real' }, hardwareConcurrency: { mode: 'real' }, canvas: { mode: 'real' }, noiseSeed: 4242 }) }, { caps: patched });
    const a = new FingerprintChromiumAdapter('x.exe', { disableSpoofing: ['audio'] }).buildLaunchArgs({ profileId: 'p', userDataDir: 'd', fingerprint: { ...r.fp, seed: r.engineSeed }, disableSpoofing: r.disableSpoofing });
    expect(a).toContain('--fingerprint=4242'); expect(a).toContain('--disable-spoofing=audio,canvas');
    expect(a.some((x) => /^--(timezone|lang|accept-lang|fingerprint-hardware-concurrency)=/.test(x))).toBe(false);
  });
});

describe('coherence validator', () => {
  const ua = (os: string) => `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36`;
  it('rejects a macOS UA on a Windows preset with a fix hint, accepts a matching one', () => {
    const r = checkCoherence({ ...base, fingerprintOverrides: parseStoredOverrides({ userAgent: { mode: 'custom', value: ua('Macintosh; Intel Mac OS X 10_15_7') } }) });
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatchObject({ param: 'userAgent' }); expect(r.problems[0]!.message).toMatch(/macos.*windows/i); expect(r.problems[0]!.hint).toMatch(/preset/);
    expect(checkCoherence({ ...base, fingerprintOverrides: parseStoredOverrides({ userAgent: { mode: 'custom', value: ua('Windows NT 10.0; Win64; x64') } }) }, { chromeMajor: 148 }).ok).toBe(true);
  });
  it('warns when the UA major differs from the real engine major; flags non canonical UAs; macOS needs DPR >= 2', () => {
    const w = checkCoherence({ ...base, fingerprintOverrides: parseStoredOverrides({ userAgent: { mode: 'custom', value: ua('Windows NT 10.0; Win64; x64').replace('148', '130') } }) }, { chromeMajor: 148 });
    expect(w.ok).toBe(true); expect(w.warnings[0]!.message).toMatch(/really 148/);
    expect(checkCoherence({ ...base, fingerprintOverrides: parseStoredOverrides({ userAgent: { mode: 'custom', value: ua('Windows NT 10.0; Win64; x64') + ' OPR/100' } }) }).problems.some((p) => /canonical/.test(p.message))).toBe(true);
    const mac = checkCoherence({ fingerprint: { seed: 1, os: 'macos', preset: 'MacOS_M1_AppleGPU' }, fingerprintOverrides: parseStoredOverrides({ screen: { mode: 'custom', width: 1728, height: 1117, dpr: 1 } }) });
    expect(mac.problems.some((p) => p.param === 'screen' && /Retina/.test(p.message))).toBe(true);
  });
});

describe('effective report and re-roll', () => {
  it('flags the source of every parameter', () => {
    const rep = buildEffectiveReport({ ...base, fingerprintOverrides: parseStoredOverrides({ doNotTrack: { mode: 'on' }, deviceMemory: { mode: 'custom', value: 4 } }) }, patched, { chromeMajor: 148 });
    const by = Object.fromEntries(rep.params.map((p) => [p.param, p]));
    expect(by.doNotTrack).toMatchObject({ source: 'custom', applied: 'chrome-pref' });
    expect(by.deviceMemory).toMatchObject({ source: 'not-applied', applied: 'not-applied' });
    expect(by.canvas).toMatchObject({ source: 'engine', applied: 'engine-flag' });
    expect(by.timezone).toMatchObject({ source: 'auto', applied: 'engine-flag' });
    expect(by.tls!.source).toBe('not-applied');
    const legacy = buildEffectiveReport({ fingerprint: { ...base.fingerprint, timezone: 'Asia/Tokyo' } }, patched).params.find((p) => p.param === 'timezone')!;
    expect(legacy).toMatchObject({ source: 'custom', mode: 'custom (fingerprint.*)' });
    expect(buildEffectiveReport({ ...base, proxy: {} }, patched).params.find((p) => p.param === 'timezone')!.value).toBe('from exit IP at launch');
  });
  it('re-roll maps every noise surface to the one noise seed and keeps the OS', () => {
    const r = rerollPatch(base, ['canvas'], () => 123);
    expect(r.noiseSeed).toBe(123); expect(r.fingerprint).toBeUndefined();
    const all = rerollPatch(base, ['all'], (n) => Math.floor(n / 3));
    expect(all.fingerprint?.preset).toBeTruthy(); expect(all.fingerprint?.seed).toBeDefined();
  });
});

describe('chrome prefs writer', () => {
  const dirs: string[] = [];
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'abx-prefs-')); dirs.push(d); return d; };
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it('creates a missing file/dir, merges only its own keys, preserves everything else and is atomic', () => {
    const d = tmp();
    expect(applyChromePrefs(d, { enable_do_not_track: true })).toMatchObject({ changed: true, created: true });
    expect(readChromePrefs(d)).toEqual({ enable_do_not_track: true });
    writeFileSync(join(d, 'Default', 'Preferences'), JSON.stringify({ browser: { theme: { x: 1 } }, intl: { selected_languages: 'en', accept_languages: 'en-US' }, other: [1, 2], 'ü': 'ñ' }));
    const r = applyChromePrefs(d, { enable_do_not_track: true, 'intl.accept_languages': 'de-DE,de', 'profile.name': 'Work' });
    expect(r.changed).toBe(true);
    expect(readChromePrefs(d)).toEqual({ browser: { theme: { x: 1 } }, intl: { selected_languages: 'en', accept_languages: 'de-DE,de' }, other: [1, 2], 'ü': 'ñ', enable_do_not_track: true, profile: { name: 'Work' } });
    expect(readdirSync(join(d, 'Default')).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(applyChromePrefs(d, { 'intl.accept_languages': 'de-DE,de' }).changed).toBe(false); // idempotent: no rewrite
    applyChromePrefs(d, { 'intl.accept_languages': PREF_REMOVE, 'missing.key': PREF_REMOVE });
    expect((readChromePrefs(d) as any).intl).toEqual({ selected_languages: 'en' });
  });
  it('recovers from a corrupt file by moving it aside', () => {
    const d = tmp(); mkdirSync(join(d, 'Default'));
    writeFileSync(join(d, 'Default', 'Preferences'), '{"half": ');
    const r = applyChromePrefs(d, { enable_do_not_track: false });
    expect(r.recoveredCorrupt).toBeTruthy(); expect(existsSync(r.recoveredCorrupt!)).toBe(true);
    expect(readFileSync(r.recoveredCorrupt!, 'utf8')).toBe('{"half": ');
    expect(readChromePrefs(d)).toEqual({ enable_do_not_track: false });
    writeFileSync(join(d, 'Default', 'Preferences'), '[1,2]'); // valid JSON but not an object
    expect(applyChromePrefs(d, { a: 1 }).recoveredCorrupt).toBeTruthy();
  });
  it('refuses while the browser runs, for hash-protected prefs, for bad keys and for non-dictionary parents', () => {
    const d = tmp();
    try { applyChromePrefs(d, { a: 1 }, { isRunning: () => true }); expect.unreachable(); } catch (e) { expect((e as ChromePrefsError).code).toBe('browser_running'); }
    expect(existsSync(join(d, 'Default', 'Preferences'))).toBe(false);
    for (const k of ['homepage', 'session.startup_urls', 'extensions.settings.x']) expect(() => applyChromePrefs(d, { [k]: 1 })).toThrow(/hash-protected/);
    expect(applyChromePrefs(d, { homepage: 'https://x.test' }, { allowTracked: true }).changed).toBe(true);
    for (const k of ['', 'a..b', '__proto__.x', 'a.constructor', 'a b', '1x']) expect(() => applyChromePrefs(d, { [k]: 1 }), k).toThrow(ChromePrefsError);
    applyChromePrefs(d, { scalar: 5 });
    expect(() => applyChromePrefs(d, { 'scalar.sub': 1 })).toThrow(/not a dictionary/);
    expect(({} as any).x).toBeUndefined(); // no prototype pollution
  });
  it('isBrowserRunning is false for a missing or unlocked lockfile', () => {
    const d = tmp(); expect(isBrowserRunning(d)).toBe(false);
    writeFileSync(join(d, 'lockfile'), ''); if (process.platform === 'win32') expect(isBrowserRunning(d)).toBe(false);
  });
  it('plans only the prefs this feature owns', () => {
    const fp = { languages: ['de-DE', 'de'], modes: {} as any };
    expect(planChromePrefs(fp, undefined, patched)).toEqual({ 'intl.accept_languages': 'de-DE,de' }); // DNT untouched without an override
    expect(planChromePrefs(fp, parseStoredOverrides({ doNotTrack: { mode: 'on' } }), stock)).toEqual({ enable_do_not_track: true, 'intl.accept_languages': 'de-DE,de' });
    expect(planChromePrefs({ ...fp, modes: { languages: 'real' } as any }, undefined, stock)['intl.accept_languages']).toBe(PREF_REMOVE);
    expect(planChromePrefs(fp, parseStoredOverrides({ doNotTrack: { mode: 'on' } }), describeFingerprintCapabilities({ id: 'x' }))).toEqual({});
  });
});
