import { describe, expect, it } from 'vitest';
import { describeFingerprintCapabilities } from '../src/engine/capabilities.js';
import { resolveEffectiveFingerprint } from '../src/fingerprint/index.js';
import { buildExpected } from '../src/diagnostics/expected.js';
import { evaluate, parseCandidate, summarize, type RawAudit } from '../src/diagnostics/evaluate.js';
import { PAGE_SCRIPT } from '../src/diagnostics/pageScript.js';

const stock = describeFingerprintCapabilities({ id: 'stock', capabilities: { cdpEmulation: true } } as never, { windowMode: 'emulated' });
const stockNatural = describeFingerprintCapabilities({ id: 'stock', capabilities: { cdpEmulation: true } } as never, { windowMode: 'natural' });
const patched = describeFingerprintCapabilities({ id: 'fpc', capabilities: { cdpEmulation: 'partial' } } as never, { windowMode: 'emulated' });

function profile(extra: Record<string, unknown> = {}): any {
  return { id: 'p', createdAt: 1, name: 'x', tags: [], fingerprint: { seed: 7, os: 'windows', preset: 'Win11_Nvidia_RTX3060' }, ...extra };
}

/** A page observation that matches the profile exactly (what a correctly applied profile shows). */
function cleanRaw(p: any, caps = stock, geoTz?: string): RawAudit {
  const fp = resolveEffectiveFingerprint(p, { caps }).fp;
  const tz = geoTz ?? fp.timezone;
  const off = (ms: number) => { const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)); const g = (t: string) => Number(parts.find((x) => x.type === t)!.value); return Math.round((Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - ms) / 60000); };
  const o = (ms: number) => ({ page: off(ms), intl: off(ms) });
  const same = ['h1', 'h1'] as [string, string];
  return {
    ua: fp.userAgent, platform: fp.platform, vendor: 'Google Inc.', languages: fp.languages, language: fp.languages[0]!, hardwareConcurrency: fp.hardwareConcurrency, deviceMemory: fp.deviceMemory, maxTouchPoints: 0, webdriver: false, pluginsLength: 5,
    uaData: { brands: [{ brand: 'Chromium', version: String(fp.chromeMajor) }, { brand: 'Google Chrome', version: String(fp.chromeMajor) }], mobile: false, platform: fp.clientHints.platform, high: { platform: fp.clientHints.platform } },
    tz, locale: fp.languages[0]!, offsets: { jan: o(Date.UTC(2026, 0, 15, 12)), jul: o(Date.UTC(2026, 6, 15, 12)), now: o(Date.now()) },
    screen: { width: fp.screen.width, height: fp.screen.height, availWidth: fp.screen.width, availHeight: fp.screen.height - 40, colorDepth: 24, dpr: fp.devicePixelRatio },
    viewport: { innerWidth: fp.screen.width - 16, innerHeight: fp.screen.height - 120, outerWidth: fp.screen.width, outerHeight: fp.screen.height - 40 },
    media: { dprExact: true, deviceWidth: true, deviceHeight: true, hover: true, finePointer: true },
    webgl: { available: true, vendor: fp.gpu.vendor, renderer: fp.gpu.renderer, baseVendor: 'WebKit', baseRenderer: 'WebKit WebGL', version: 'WebGL 1.0' },
    stability: { canvas: same, audio: same, rects: same, webgl: same },
    headers: { 'accept-language': fp.languages.map((l, i) => (i === 0 ? l : `${l};q=${(1 - i * 0.1).toFixed(1)}`)).join(',') },
    worker: { ua: fp.userAgent, platform: fp.platform, languages: fp.languages, hc: fp.hardwareConcurrency, tz },
    rtc: { candidates: [], complete: true },
    automation: { leaked: [], chromeObject: 'object', headlessUa: false },
  };
}
const exp = (p: any, caps = stock, st: any = { windowMode: 'emulated' }, exit?: any) => buildExpected(p, caps, st, exit);
const by = (checks: ReturnType<typeof evaluate>, id: string) => checks.find((c) => c.id === id)!;

describe('Check this profile: verdicts', () => {
  it('a clean, correctly applied profile has no failures (stock engine, emulated window)', () => {
    const p = profile();
    const checks = evaluate(cleanRaw(p), exp(p), stock);
    const bad = checks.filter((c) => c.status === 'fail');
    expect(bad, JSON.stringify(bad)).toEqual([]);
    expect(summarize(checks).verdict === 'fail').toBe(false);
    expect(by(checks, 'identity.ua-os').status).toBe('pass');
    expect(by(checks, 'stability.canvas').status).toBe('pass');
  });

  it('flags UA/OS, platform and client-hint mismatches as failures where the engine applies them', () => {
    const p = profile();
    const raw = cleanRaw(p);
    raw.ua = raw.ua.replace('Windows NT 10.0; Win64; x64', 'Macintosh; Intel Mac OS X 10_15_7');
    raw.platform = 'MacIntel';
    raw.uaData!.platform = 'macOS';
    const checks = evaluate(raw, exp(p), stock);
    for (const id of ['identity.ua-os', 'identity.platform', 'identity.client-hints']) expect(by(checks, id).status, id).toBe('fail');
    expect(by(checks, 'identity.worker').status).toBe('fail'); // the worker still reports the profile values
    expect(summarize(checks).verdict).toBe('fail');
  });

  it('a mismatch on a parameter the engine does not apply is a WARNING carrying the capability note', () => {
    const p = profile();
    const raw = cleanRaw(p);
    raw.webgl.renderer = 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)';
    raw.deviceMemory = 4; raw.hardwareConcurrency = 4; raw.worker.hc = 4;
    const checks = evaluate(raw, exp(p), stock);
    const gpu = by(checks, 'hardware.gpu-preset');
    expect(gpu.status).toBe('warn');
    expect(gpu.detail).toMatch(/does not apply GPU/);
    expect(gpu.capability).toMatchObject({ param: 'gpu', applied: 'not-applied' });
    expect(by(checks, 'hardware.memory').status).toBe('warn');
    expect(by(checks, 'hardware.cores').status).toBe('fail'); // stock applies hardwareConcurrency over CDP
    expect(checks.some((c) => c.id === 'hardware.gpu-preset' && c.status === 'fail')).toBe(false);
  });

  it('natural window mode reports the real screen as info, emulated mode checks it', () => {
    const p = profile();
    const raw = cleanRaw(p);
    raw.screen.width = 3840; raw.screen.height = 2160; raw.screen.availWidth = 3840; raw.screen.availHeight = 2100;
    expect(by(evaluate(raw, exp(p, stockNatural, { windowMode: 'natural' }), stockNatural), 'display.size').status).toBe('info');
    expect(by(evaluate(raw, exp(p), stock), 'display.size').status).toBe('fail');
  });

  it('flags a timezone override that disagrees with the proxy exit geo (the deliberately mismatched profile)', () => {
    const mism = profile({ proxy: { type: 'http', host: 'proxy.example.net', port: 80 }, fingerprintOverrides: { timezone: { mode: 'custom', value: 'America/New_York' } } });
    const st = { windowMode: 'emulated' as const, geo: { country: 'DE', timezone: 'Europe/Berlin' } };
    const checks = evaluate(cleanRaw(mism, stock, 'America/New_York'), exp(mism, stock, st), stock);
    expect(by(checks, 'locale.timezone').status).toBe('pass'); // the override IS applied
    expect(by(checks, 'locale.geo').status).toBe('fail');
    expect(by(checks, 'locale.geo').detail).toMatch(/Europe\/Berlin/);
    // clean: no override, the browser follows the exit geo
    const clean = profile({ proxy: { type: 'http', host: 'proxy.example.net', port: 80 } });
    const ok = evaluate(cleanRaw(clean, stock, 'Europe/Berlin'), exp(clean, stock, st), stock);
    expect(by(ok, 'locale.geo').status).toBe('pass');
    expect(ok.filter((c) => c.status === 'fail')).toEqual([]);
    // unknown exit: informational, not a verdict
    const unk = evaluate(cleanRaw(clean, stock, 'Europe/Berlin'), exp(clean, stock, { windowMode: 'emulated' }), stock);
    expect(by(unk, 'locale.geo').status).toBe('info');
  });

  it('detects a clock whose Date offsets contradict the reported timezone (half-applied override)', () => {
    const p = profile();
    const raw = cleanRaw(p);
    raw.offsets.jul = { page: raw.offsets.jul.page + 60, intl: raw.offsets.jul.intl };
    expect(by(evaluate(raw, exp(p), stock), 'locale.offset').status).toBe('fail');
  });

  it('checks Accept-Language against navigator.language and workers against the page', () => {
    const p = profile();
    const raw = cleanRaw(p);
    raw.headers['accept-language'] = 'ru-RU,ru;q=0.9';
    raw.worker.languages = ['ru-RU'];
    const checks = evaluate(raw, exp(p), stock);
    expect(by(checks, 'locale.header').status).toBe('fail');
    expect(by(checks, 'locale.worker').status).toBe('fail');
  });

  it('WebRTC: a public address behind a proxy is a leak; mDNS-only and no candidates pass; the STUN limit is stated', () => {
    const p = profile({ proxy: { type: 'http', host: 'proxy.example.net', port: 80 } });
    const st = { windowMode: 'emulated' as const, geo: { country: 'DE', timezone: 'Europe/Berlin' } };
    const raw = cleanRaw(p, stock, 'Europe/Berlin');
    raw.rtc = { candidates: ['candidate:1 1 udp 2113937151 198.51.100.77 54321 typ host generation 0'], complete: true };
    const leak = by(evaluate(raw, exp(p, stock, st), stock), 'network.webrtc');
    expect(leak.status).toBe('fail'); expect(leak.detail).toMatch(/198\.51\.100\.77/); expect(leak.detail).toMatch(/No STUN server/);
    raw.rtc = { candidates: ['candidate:1 1 udp 2113937151 b1e0.local 54321 typ host generation 0'], complete: true };
    expect(by(evaluate(raw, exp(p, stock, st), stock), 'network.webrtc').status).toBe('pass');
    raw.rtc = { candidates: ['candidate:1 1 udp 2113937151 192.168.1.20 54321 typ host generation 0'], complete: true };
    expect(by(evaluate(raw, exp(p, stock, st), stock), 'network.webrtc').status).toBe('warn');
    expect(parseCandidate('candidate:1 1 udp 1 fe80::1 5 typ host')?.kind).toBe('private');
    expect(parseCandidate('garbage')).toBeNull();
  });

  it('automation tells: webdriver, globals and headless UA fail; clean passes', () => {
    const p = profile();
    const raw = cleanRaw(p);
    raw.webdriver = true; raw.automation = { leaked: ['window.cdc_adoQpoasnfa76pfcZLmcfl_Array'], chromeObject: 'undefined', headlessUa: true };
    const checks = evaluate(raw, exp(p), stock);
    for (const id of ['automation.webdriver', 'automation.globals', 'automation.headless']) expect(by(checks, id).status, id).toBe('fail');
    expect(by(checks, 'automation.chrome').status).toBe('warn');
  });

  it('flags noise that changes between two identical renderings; stable values pass with an engine-specific explanation', () => {
    const p = profile();
    const raw = cleanRaw(p);
    raw.stability.canvas = ['a', 'b'];
    const checks = evaluate(raw, exp(p), stock);
    expect(by(checks, 'stability.canvas').status).toBe('fail');
    expect(by(checks, 'stability.audio').detail).toMatch(/adds no noise/); // stock: real values
    const pc = evaluate(cleanRaw(p, patched), exp(p, patched), patched);
    expect(by(pc, 'stability.audio').detail).toMatch(/stable per profile/);
  });

  it('an engine without capabilities degrades every mismatch to a warning and says what is limited', () => {
    const none = describeFingerprintCapabilities({ id: 'unknown-engine' } as never);
    const p = profile();
    const raw = cleanRaw(p, stock);
    raw.platform = 'MacIntel';
    const checks = evaluate(raw, exp(p, none), none);
    expect(by(checks, 'identity.platform').status).toBe('warn');
    expect(checks.some((c) => c.status === 'fail' && /^identity\.(ua-os|platform)/.test(c.id))).toBe(false);
    expect(by(checks, 'engine.limits').detail).toMatch(/unknown-engine/);
  });

  it('the in-page script is self-contained: no network URLs, no template literals, one global entry point', () => {
    expect(PAGE_SCRIPT).not.toMatch(/https?:\/\//);
    expect(PAGE_SCRIPT).not.toContain('`');
    expect(PAGE_SCRIPT).toContain('window.abxDiag = abxDiag');
    expect(PAGE_SCRIPT).toContain("new RTCPeerConnection({ iceServers: [] })");
    expect(() => new Function(PAGE_SCRIPT)).not.toThrow();
  });
});
