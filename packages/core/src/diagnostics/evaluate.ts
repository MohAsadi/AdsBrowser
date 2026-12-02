import type { AppliedVia, FingerprintCapabilities, ParamId } from '../engine/capabilities.js';
import { parseUserAgent } from '../fingerprint/overrides.js';
import { COUNTRY_LOCALES } from '../proxy/geo.js';

/**
 * Pure verdict logic of "Check this profile": raw in-page observations + what the profile is supposed to look like -> pass/warn/fail checks.
 * One central rule (see `judge`): a mismatch on a parameter that the ACTIVE ENGINE does not apply (capabilities say 'not-applied', or the
 * natural window mode shows the real monitor) is a WARNING that carries the capability note, never a failure of the profile.
 */
export type CheckStatus = 'pass' | 'warn' | 'fail' | 'info';
export interface Check {
  id: string;
  group: 'Identity' | 'Locale' | 'Display' | 'Hardware' | 'Network' | 'Automation' | 'Stability' | 'Engine';
  title: string;
  status: CheckStatus;
  detail: string;
  expected?: string;
  actual?: string;
  capability?: { param: string; applied: AppliedVia; note: string };
}

export interface RawAudit {
  ua: string; platform: string; vendor?: string; languages: string[]; language: string;
  hardwareConcurrency: number; deviceMemory?: number; maxTouchPoints: number; webdriver: boolean | null | undefined; pluginsLength: number;
  uaData: null | { brands: { brand: string; version: string }[]; mobile: boolean; platform: string; high: null | { platform?: string; platformVersion?: string; architecture?: string; fullVersionList?: { brand: string; version: string }[]; uaFullVersion?: string; error?: string } };
  tz: string; locale: string;
  offsets: Record<'jan' | 'jul' | 'now', { page: number; intl: number | null }>;
  screen: { width: number; height: number; availWidth: number; availHeight: number; colorDepth: number; dpr: number };
  viewport: { innerWidth: number; innerHeight: number; outerWidth: number; outerHeight: number };
  media: { dprExact: boolean | null; deviceWidth: boolean | null; deviceHeight: boolean | null; hover: boolean | null; finePointer: boolean | null };
  webgl: { available: boolean; vendor?: string | null; renderer?: string | null; baseVendor?: string; baseRenderer?: string; version?: string; render?: string };
  stability: { canvas: (string | null)[]; audio: (string | null)[]; rects: (string | null)[]; webgl: (string | null | undefined)[] };
  headers: Record<string, string>;
  worker: { ua?: string; platform?: string; languages?: string[]; hc?: number; tz?: string; error?: string };
  rtc: { candidates: string[]; complete?: boolean; error?: string };
  automation: { leaked: string[]; chromeObject: string; headlessUa: boolean };
}

export interface Expected {
  os: 'windows' | 'macos' | 'linux';
  presetId?: string;
  platform: string;
  chPlatform: string;
  userAgent: string;
  chromeMajor?: number;
  screen: { width: number; height: number; dpr: number };
  windowMode: 'natural' | 'emulated';
  /** IANA id the browser should report, when the profile pins one (custom override, or the exit-IP geo of a proxied profile). */
  timezone?: { value: string; source: 'override' | 'geo' | 'preset' };
  languages?: string[];
  hardwareConcurrency?: number;
  deviceMemory?: number;
  gpu: { vendor: string; renderer: string };
  webrtcMode?: string;
  hasProxy: boolean;
  /** Geo of the proxy's exit (launch-time match, stored proxy check, or a live lookup the user asked for). */
  exit?: { ip?: string; country?: string; timezone?: string; source: string };
  engineMajor?: number;
  notApplied?: string[];
  emulationLimitations?: string[];
}

const PARAM_TITLES: Partial<Record<ParamId, string>> = { userAgent: 'user agent', platform: 'platform', screen: 'screen', languages: 'languages', timezone: 'timezone', hardwareConcurrency: 'CPU cores', deviceMemory: 'device memory', gpu: 'GPU', webrtc: 'WebRTC' };

export function evaluate(raw: RawAudit, exp: Expected, caps?: FingerprintCapabilities): Check[] {
  const checks: Check[] = [];
  const capOf = (p: ParamId): Check['capability'] | undefined => {
    const c = caps?.params[p];
    return c ? { param: p, applied: c.applied, note: c.note } : undefined;
  };
  const add = (c: Check) => { checks.push(c); };
  /** The central rule: a mismatch is a failure only when this engine claims to apply the parameter. */
  function judge(id: string, group: Check['group'], title: string, ok: boolean, param: ParamId | undefined, o: { pass: string; bad: string; expected?: string; actual?: string; unapplied?: boolean }): void {
    const cap = param ? capOf(param) : undefined;
    const notApplied = o.unapplied === true || (cap?.applied === 'not-applied');
    if (ok) return add({ id, group, title, status: 'pass', detail: o.pass, ...(o.expected !== undefined ? { expected: o.expected } : {}), ...(o.actual !== undefined ? { actual: o.actual } : {}), ...(cap ? { capability: cap } : {}) });
    if (notApplied) {
      return add({
        id, group, title, status: 'warn',
        detail: `${o.bad} This engine does not apply ${param ? PARAM_TITLES[param] ?? param : 'this parameter'}, so the browser shows its real value: that is a limit of the engine, not a broken profile.${cap ? ' ' + cap.note : ''}`.slice(0, 900),
        ...(o.expected !== undefined ? { expected: o.expected } : {}), ...(o.actual !== undefined ? { actual: o.actual } : {}), ...(cap ? { capability: cap } : {}),
      });
    }
    add({ id, group, title, status: 'fail', detail: o.bad, ...(o.expected !== undefined ? { expected: o.expected } : {}), ...(o.actual !== undefined ? { actual: o.actual } : {}), ...(cap ? { capability: cap } : {}) });
  }
  const info = (id: string, group: Check['group'], title: string, detail: string, extra: Partial<Check> = {}) => add({ id, group, title, status: 'info', detail, ...extra });
  const fail = (id: string, group: Check['group'], title: string, detail: string, extra: Partial<Check> = {}) => add({ id, group, title, status: 'fail', detail, ...extra });
  const pass = (id: string, group: Check['group'], title: string, detail: string, extra: Partial<Check> = {}) => add({ id, group, title, status: 'pass', detail, ...extra });
  const warn = (id: string, group: Check['group'], title: string, detail: string, extra: Partial<Check> = {}) => add({ id, group, title, status: 'warn', detail, ...extra });

  // ---------- Identity ----------
  const pua = parseUserAgent(raw.ua);
  judge('identity.ua-os', 'Identity', 'User agent matches the profile OS', pua.os === exp.os, 'userAgent', { pass: `The user agent names ${pua.os}, as the profile does.`, bad: `The user agent says ${pua.os ?? 'an unknown OS'} but the profile is ${exp.os}${exp.presetId ? ` (${exp.presetId})` : ''}.`, expected: exp.os, actual: pua.os ?? 'unknown' });
  judge('identity.platform', 'Identity', 'navigator.platform matches the preset', raw.platform === exp.platform, 'platform', { pass: `navigator.platform is ${raw.platform}.`, bad: `navigator.platform is "${raw.platform}" but the preset says "${exp.platform}".`, expected: exp.platform, actual: raw.platform });
  const chOk = raw.uaData ? raw.uaData.platform === exp.chPlatform && (raw.uaData.high?.platform === undefined || raw.uaData.high.platform === exp.chPlatform) : true;
  if (!raw.uaData) warn('identity.client-hints', 'Identity', 'Client hints present', 'navigator.userAgentData is missing: a real Chrome always has it.');
  else judge('identity.client-hints', 'Identity', 'Client-hint platform matches', chOk, 'userAgent', { pass: `Sec-CH-UA-Platform is ${raw.uaData.platform}.`, bad: `Client hints say "${raw.uaData.platform}" while the profile is ${exp.chPlatform}.`, expected: exp.chPlatform, actual: raw.uaData.platform });
  // UA major vs brands
  if (raw.uaData) {
    const brand = raw.uaData.brands.find((b) => /Google Chrome|Chromium|Microsoft Edge/.test(b.brand));
    const bMajor = brand ? Number(brand.version.split('.')[0]) : NaN;
    if (pua.major !== null && Number.isFinite(bMajor)) judge('identity.version', 'Identity', 'User-agent version matches client hints', pua.major === bMajor, 'userAgent', { pass: `Chrome ${pua.major} in both the user agent and the client hints.`, bad: `The user agent says Chrome ${pua.major} but the client-hint brand says ${bMajor}${caps?.kind === 'stock' ? ' (the stock engine emulates the user agent over DevTools but the real browser brands still show through; live-observed)' : ''}.`, expected: String(pua.major), actual: String(bMajor), unapplied: caps?.kind === 'stock' });
    if (raw.uaData.mobile) fail('identity.mobile', 'Identity', 'Desktop profile reports desktop', 'Client hints say mobile: this is a desktop profile.');
  }
  if (exp.chromeMajor && pua.major !== null) {
    if (pua.major !== exp.chromeMajor) judge('identity.expected-version', 'Identity', 'User agent equals the profile user agent', false, 'userAgent', { pass: '', bad: `The page sees Chrome ${pua.major} while the profile expects Chrome ${exp.chromeMajor}.`, expected: String(exp.chromeMajor), actual: String(pua.major) });
    else pass('identity.expected-version', 'Identity', 'User agent equals the profile user agent', `Chrome ${pua.major}, as configured.`);
  }
  if (exp.engineMajor && pua.major !== null && pua.major !== exp.engineMajor) warn('identity.engine-version', 'Identity', 'User agent claims the real engine version', `The user agent claims Chrome ${pua.major} but the browser engine is really ${exp.engineMajor}: feature checks on a page can reveal the difference.`);
  if (raw.worker && !raw.worker.error) {
    const same = raw.worker.ua === raw.ua && raw.worker.platform === raw.platform;
    if (same) pass('identity.worker', 'Identity', 'Workers agree with the page', 'A dedicated worker reports the same user agent and platform.');
    else fail('identity.worker', 'Identity', 'Workers agree with the page', 'A dedicated worker reports a different user agent or platform than the page: the override was not applied to workers (a classic detection tell).', { expected: raw.platform, actual: String(raw.worker.platform) });
  } else info('identity.worker', 'Identity', 'Workers agree with the page', `The worker probe did not answer (${raw.worker?.error ?? 'no data'}).`);

  // ---------- Locale ----------
  if (exp.timezone) {
    judge('locale.timezone', 'Locale', 'Timezone matches the profile', raw.tz === exp.timezone.value, 'timezone', { pass: `The browser reports ${raw.tz} (${exp.timezone.source}).`, bad: `The browser reports "${raw.tz}" but the profile expects "${exp.timezone.value}" (${exp.timezone.source}).`, expected: exp.timezone.value, actual: raw.tz });
  } else info('locale.timezone', 'Locale', 'Timezone matches the profile', `The profile does not pin a timezone (real system timezone): the browser reports ${raw.tz}.`);
  const offs = (['jan', 'jul', 'now'] as const).map((k) => raw.offsets[k]);
  const offsetOk = offs.every((o) => o.intl === null || o.page === o.intl);
  if (offsetOk) pass('locale.offset', 'Locale', 'Clock offset and DST follow the timezone', `Date offsets in January and July (UTC${fmtOff(raw.offsets.jan.page)} / UTC${fmtOff(raw.offsets.jul.page)}) agree with ${raw.tz}.`);
  else fail('locale.offset', 'Locale', 'Clock offset and DST follow the timezone', `Date() offsets disagree with the reported zone ${raw.tz} (page UTC${fmtOff(raw.offsets.jan.page)}/${fmtOff(raw.offsets.jul.page)} vs zone UTC${fmtOff(raw.offsets.jan.intl ?? NaN)}/${fmtOff(raw.offsets.jul.intl ?? NaN)}): the timezone is only partly overridden.`);
  if (exp.hasProxy) {
    if (exp.exit?.timezone) {
      const same = raw.tz === exp.exit.timezone || sameOffsets(raw.tz, exp.exit.timezone);
      if (same) pass('locale.geo', 'Locale', 'Timezone matches the proxy exit location', `${raw.tz} agrees with the exit location${exp.exit.country ? ' (' + exp.exit.country + ')' : ''} (${exp.exit.source}).`);
      else fail('locale.geo', 'Locale', 'Timezone matches the proxy exit location', `The browser says ${raw.tz} but the proxy exit is in ${exp.exit.timezone}${exp.exit.country ? ' (' + exp.exit.country + ')' : ''}: sites compare the two.`, { expected: exp.exit.timezone, actual: raw.tz });
    } else info('locale.geo', 'Locale', 'Timezone matches the proxy exit location', 'The exit location is unknown (the geo lookup was off or failed). Run the check with "Look up the exit IP" to compare.');
  }
  // languages
  const hdrLang = (raw.headers['accept-language'] ?? '').split(',')[0]?.split(';')[0]?.trim();
  if (hdrLang) {
    if (hdrLang.toLowerCase() === raw.language.toLowerCase()) pass('locale.header', 'Locale', 'Accept-Language matches navigator.language', `The Accept-Language header starts with ${hdrLang}, like navigator.language.`);
    else judge('locale.header', 'Locale', 'Accept-Language matches navigator.language', false, 'languages', { pass: '', bad: `The Accept-Language header starts with "${hdrLang}" but navigator.language is "${raw.language}".`, expected: raw.language, actual: hdrLang });
  } else info('locale.header', 'Locale', 'Accept-Language matches navigator.language', 'The local echo did not return an Accept-Language header.');
  if (raw.languages[0] === raw.language) pass('locale.nav', 'Locale', 'navigator.languages is consistent', `languages = ${raw.languages.join(', ')}.`);
  else fail('locale.nav', 'Locale', 'navigator.languages is consistent', `navigator.language "${raw.language}" is not the first entry of navigator.languages (${raw.languages.join(', ')}).`);
  if (raw.worker && !raw.worker.error && raw.worker.languages) {
    if (JSON.stringify(raw.worker.languages) === JSON.stringify(raw.languages)) pass('locale.worker', 'Locale', 'Worker languages agree', 'A worker reports the same languages.');
    else fail('locale.worker', 'Locale', 'Worker languages agree', `A worker reports ${raw.worker.languages.join(', ')} while the page reports ${raw.languages.join(', ')}.`);
  }
  if (exp.languages?.length) {
    judge('locale.expected', 'Locale', 'Languages match the profile', exp.languages[0]!.toLowerCase() === raw.language.toLowerCase(), 'languages', { pass: `${raw.language} as configured.`, bad: `navigator.language is "${raw.language}" but the profile expects "${exp.languages[0]}".`, expected: exp.languages.join(', '), actual: raw.languages.join(', ') });
  } else if (exp.hasProxy && exp.exit?.country) {
    const loc = COUNTRY_LOCALES[exp.exit.country]?.[0];
    if (loc) {
      const ok = loc.split('-')[0] === raw.language.split('-')[0];
      if (ok) pass('locale.geo-lang', 'Locale', 'Language fits the proxy country', `${raw.language} is a common language in ${exp.exit.country}.`);
      else warn('locale.geo-lang', 'Locale', 'Language fits the proxy country', `The proxy exit is in ${exp.exit.country} (usually ${loc}) while the browser language is ${raw.language}: not impossible, but sites may notice.`, { expected: loc, actual: raw.language });
    }
  }

  // ---------- Display ----------
  const s = raw.screen;
  const natural = exp.windowMode === 'natural';
  if (natural) info('display.size', 'Display', 'Screen size matches the preset', `Natural window mode: the browser shows your real monitor (${s.width}x${s.height} at ${s.dpr}x). Switch the profile to emulated window mode to apply the preset screen (${exp.screen.width}x${exp.screen.height}).`, { expected: `${exp.screen.width}x${exp.screen.height}`, actual: `${s.width}x${s.height}`, ...(capOf('screen') ? { capability: capOf('screen')! } : {}) });
  else {
    judge('display.size', 'Display', 'Screen size matches the profile', s.width === exp.screen.width && s.height === exp.screen.height, 'screen', { pass: `${s.width}x${s.height} as configured.`, bad: `The screen is ${s.width}x${s.height} but the profile expects ${exp.screen.width}x${exp.screen.height}.`, expected: `${exp.screen.width}x${exp.screen.height}`, actual: `${s.width}x${s.height}` });
    judge('display.dpr', 'Display', 'Pixel ratio matches the profile', Math.abs(s.dpr - exp.screen.dpr) < 0.01, 'screen', { pass: `devicePixelRatio ${s.dpr} as configured.`, bad: `devicePixelRatio is ${s.dpr} but the profile expects ${exp.screen.dpr}.`, expected: String(exp.screen.dpr), actual: String(s.dpr) });
  }
  const availOk = s.availWidth <= s.width && s.availHeight <= s.height;
  if (availOk) pass('display.avail', 'Display', 'Available area fits the screen', `Available ${s.availWidth}x${s.availHeight} inside ${s.width}x${s.height}.`);
  else fail('display.avail', 'Display', 'Available area fits the screen', `Available area ${s.availWidth}x${s.availHeight} is larger than the screen ${s.width}x${s.height}: impossible on a real machine.`);
  const v = raw.viewport;
  if (v.innerWidth <= v.outerWidth + 1 && v.innerHeight <= v.outerHeight + 1 && v.outerWidth <= s.width + 20) pass('display.viewport', 'Display', 'Window and viewport fit the screen', `Viewport ${v.innerWidth}x${v.innerHeight} in a ${v.outerWidth}x${v.outerHeight} window.`);
  else warn('display.viewport', 'Display', 'Window and viewport fit the screen', `Viewport ${v.innerWidth}x${v.innerHeight}, window ${v.outerWidth}x${v.outerHeight}, screen ${s.width}x${s.height}: the window is larger than the screen or the inner size exceeds the outer size.`);
  const mqBad: string[] = [];
  if (raw.media.dprExact === false) mqBad.push('resolution media query does not match devicePixelRatio');
  if (raw.media.deviceWidth === false) mqBad.push('device-width media query does not match screen.width');
  if (raw.media.deviceHeight === false) mqBad.push('device-height media query does not match screen.height');
  if (!mqBad.length) pass('display.media', 'Display', 'Media queries agree with the screen', 'resolution and device-width/height media queries match the reported screen.');
  else judge('display.media', 'Display', 'Media queries agree with the screen', false, 'screen', { pass: '', bad: `CSS media queries disagree with the JavaScript screen values (${mqBad.join('; ')}).` });

  // ---------- Hardware ----------
  const r = raw.webgl;
  if (!r.available) warn('hardware.webgl', 'Hardware', 'WebGL available', 'WebGL is not available in this browser (software rendering disabled?): many sites treat that as a bot signal.');
  else {
    const rend = `${r.vendor ?? r.baseVendor ?? ''} / ${r.renderer ?? r.baseRenderer ?? ''}`;
    const text = `${r.vendor ?? ''} ${r.renderer ?? ''}`;
    const osOk = exp.os === 'windows' ? /ANGLE|Direct3D|D3D/i.test(text) : exp.os === 'macos' ? /Apple|Metal|ANGLE/i.test(text) && !/Direct3D/i.test(text) : !/Direct3D/i.test(text);
    judge('hardware.gpu-os', 'Hardware', 'WebGL renderer fits the OS', osOk, 'gpu', { pass: `${rend} is typical for ${exp.os}.`, bad: `The WebGL renderer "${rend}" does not look like ${exp.os}.`, expected: exp.os, actual: rend });
    if (/SwiftShader|llvmpipe|Software|Basic Render/i.test(text)) warn('hardware.software-gl', 'Hardware', 'Real GPU renderer', `WebGL runs on software rendering (${rend}): typical for headless machines and VMs, rare on real desktops.`);
    judge('hardware.gpu-preset', 'Hardware', 'WebGL renderer matches the preset GPU', !!(r.renderer && sameGpu(r.renderer, exp.gpu.renderer)), 'gpu', { pass: 'The renderer matches the preset GPU.', bad: `The WebGL renderer is "${r.renderer ?? r.baseRenderer ?? 'unknown'}" while the preset GPU is "${exp.gpu.renderer}".`, expected: exp.gpu.renderer, actual: r.renderer ?? r.baseRenderer ?? 'unknown' });
  }
  if (exp.hardwareConcurrency) judge('hardware.cores', 'Hardware', 'CPU cores match the profile', raw.hardwareConcurrency === exp.hardwareConcurrency, 'hardwareConcurrency', { pass: `${raw.hardwareConcurrency} logical cores as configured.`, bad: `navigator.hardwareConcurrency is ${raw.hardwareConcurrency} but the profile expects ${exp.hardwareConcurrency}.`, expected: String(exp.hardwareConcurrency), actual: String(raw.hardwareConcurrency) });
  if (raw.worker && !raw.worker.error && raw.worker.hc !== undefined) {
    if (raw.worker.hc === raw.hardwareConcurrency) pass('hardware.worker-cores', 'Hardware', 'Workers report the same core count', `${raw.worker.hc} in workers and in the page.`);
    else fail('hardware.worker-cores', 'Hardware', 'Workers report the same core count', `A worker reports ${raw.worker.hc} cores, the page ${raw.hardwareConcurrency}.`);
  }
  if (raw.deviceMemory !== undefined) {
    const allowed = [0.25, 0.5, 1, 2, 4, 8].includes(raw.deviceMemory) && !(raw.hardwareConcurrency > 4 && raw.deviceMemory < 4);
    if (exp.deviceMemory !== undefined) judge('hardware.memory', 'Hardware', 'Device memory matches the profile', raw.deviceMemory === exp.deviceMemory && allowed, 'deviceMemory', { pass: `${raw.deviceMemory} GB as configured.`, bad: `navigator.deviceMemory is ${raw.deviceMemory} but the profile expects ${exp.deviceMemory}.`, expected: String(exp.deviceMemory), actual: String(raw.deviceMemory) });
    else if (allowed) pass('hardware.memory', 'Hardware', 'Device memory is plausible', `${raw.deviceMemory} GB with ${raw.hardwareConcurrency} cores.`);
    else warn('hardware.memory', 'Hardware', 'Device memory is plausible', `${raw.deviceMemory} GB with ${raw.hardwareConcurrency} cores is an unusual combination.`);
  }

  // ---------- Network / WebRTC ----------
  const ips = (raw.rtc.candidates ?? []).map(parseCandidate).filter((c): c is { ip: string; kind: 'private' | 'public' | 'mdns' | 'loopback' } => !!c);
  const pub = ips.filter((c) => c.kind === 'public'), priv = ips.filter((c) => c.kind === 'private');
  const noStun = ' No STUN server is contacted, so only local (host) candidates are examined: a public address revealed through a STUN reflexive candidate is not tested here (use an external checker for that).';
  if (raw.rtc.error && !ips.length) info('network.webrtc', 'Network', 'WebRTC does not leak an address', `WebRTC is not available (${raw.rtc.error.slice(0, 80)}).` + noStun);
  else if (exp.webrtcMode && /^disabled/.test(exp.webrtcMode) && ips.length) judge('network.webrtc', 'Network', 'WebRTC does not leak an address', false, 'webrtc', { pass: '', bad: `WebRTC is set to "${exp.webrtcMode}" but ${ips.length} candidate(s) were still gathered.` + noStun });
  else if (pub.length && exp.hasProxy) fail('network.webrtc', 'Network', 'WebRTC does not leak an address', `A public IP address (${pub[0]!.ip}) is exposed through WebRTC while the profile uses a proxy: that is the real address of this machine.` + noStun, { actual: pub.map((p) => p.ip).join(', ') });
  else if (pub.length) warn('network.webrtc', 'Network', 'WebRTC does not leak an address', `WebRTC exposes the public address ${pub[0]!.ip} (no proxy is set, so it is the same as your normal address).` + noStun);
  else if (priv.length) warn('network.webrtc', 'Network', 'WebRTC does not leak an address', `A local network address (${priv[0]!.ip}) is visible through WebRTC. It does not reveal your public IP but identifies this machine on your network.` + noStun, { actual: priv.map((p) => p.ip).join(', ') });
  else pass('network.webrtc', 'Network', 'WebRTC does not leak an address', (ips.length ? 'Only anonymised (mDNS) candidates were gathered.' : 'No candidate was exposed.') + noStun);
  if (exp.hasProxy) {
    if (exp.exit?.ip || exp.exit?.country) pass('network.exit', 'Network', 'Proxy exit identified', `Exit ${exp.exit.ip ?? 'IP unknown'}${exp.exit.country ? ', country ' + exp.exit.country : ''}${exp.exit.timezone ? ', timezone ' + exp.exit.timezone : ''} (${exp.exit.source}).`);
    else info('network.exit', 'Network', 'Proxy exit identified', 'The exit address is not known yet. Run the check with "Look up the exit IP" (one request through the profile\'s own proxy to the geo services the launch uses).');
    if (exp.exit?.ip && pub.some((p) => p.ip !== exp.exit!.ip)) fail('network.exit-vs-webrtc', 'Network', 'WebRTC address equals the proxy exit', `WebRTC shows ${pub.find((p) => p.ip !== exp.exit!.ip)!.ip} but the proxy exit is ${exp.exit.ip}.`);
  } else info('network.exit', 'Network', 'Proxy exit identified', 'The profile has no proxy: it connects with this machine\'s own address. DNS and IP leaks are only meaningful behind a proxy.');

  // ---------- Automation ----------
  if (raw.webdriver === true) fail('automation.webdriver', 'Automation', 'navigator.webdriver is not true', 'navigator.webdriver is true: the browser announces that it is automated.');
  else pass('automation.webdriver', 'Automation', 'navigator.webdriver is not true', `navigator.webdriver is ${String(raw.webdriver)}.`);
  if (raw.automation.leaked.length) fail('automation.globals', 'Automation', 'No automation globals', `Automation-framework globals are visible: ${raw.automation.leaked.slice(0, 5).join(', ')}.`);
  else pass('automation.globals', 'Automation', 'No automation globals', 'No Selenium / Puppeteer / Playwright / ChromeDriver globals were found on window or document.');
  if (raw.automation.headlessUa) fail('automation.headless', 'Automation', 'Not a headless user agent', 'The user agent contains "Headless".');
  else pass('automation.headless', 'Automation', 'Not a headless user agent', 'The user agent has no "Headless" marker.');
  if (raw.automation.chromeObject !== 'object') warn('automation.chrome', 'Automation', 'window.chrome exists', `window.chrome is "${raw.automation.chromeObject}": real Chrome has it (missing in some headless builds).`);
  if (raw.pluginsLength === 0) warn('automation.plugins', 'Automation', 'Browser plugins list is not empty', 'navigator.plugins is empty; current Chrome lists its built-in PDF viewers.');

  // ---------- Stability ----------
  const stab = (key: 'canvas' | 'audio' | 'rects' | 'webgl', title: string, param: ParamId | undefined) => {
    const [x, y] = raw.stability[key];
    if (x == null || y == null) { info(`stability.${key}`, 'Stability', title, 'This surface is not available in this browser.'); return; }
    const cap = param ? capOf(param) : undefined;
    const noise = cap && cap.applied !== 'not-applied';
    if (x === y) pass(`stability.${key}`, 'Stability', title, noise ? 'Two renderings produced the same value: the engine noise is stable per profile, as it should be.' : 'Two renderings produced the same value (this engine adds no noise here: the value is the real device value, consistent but not masked).', cap ? { capability: cap } : {});
    else fail(`stability.${key}`, 'Stability', title, 'Two identical renderings gave different values: noise that changes on every read is itself a detection signal (real devices are stable).', cap ? { capability: cap } : {});
  };
  stab('canvas', 'Canvas hash is stable', 'canvas');
  stab('webgl', 'WebGL render hash is stable', 'webgl');
  stab('audio', 'Audio hash is stable', 'audio');
  stab('rects', 'Client-rects hash is stable', 'clientRects');

  // ---------- Engine ----------
  const lim = [...(exp.notApplied ?? []), ...(exp.emulationLimitations ?? [])];
  info('engine.limits', 'Engine', 'What this engine cannot apply', caps ? `Engine "${caps.engine}" (${caps.kind}). ${lim.length ? 'Not applied for this profile: ' + [...new Set(lim)].slice(0, 12).join('; ') + '.' : 'Every configured parameter is applied by this engine.'} Mismatches on such parameters are shown as warnings, not failures.` : 'Engine capabilities are unknown.');
  return checks;
}

const fmtOff = (m: number): string => (Number.isFinite(m) ? (m >= 0 ? '+' : '-') + String(Math.floor(Math.abs(m) / 60)).padStart(2, '0') + ':' + String(Math.abs(m) % 60).padStart(2, '0') : '?');

function zoneOffsets(tz: string): number[] | null {
  try {
    return [Date.UTC(2026, 0, 15, 12), Date.UTC(2026, 6, 15, 12)].map((ms) => {
      const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
      const g = (t: string) => Number(p.find((x) => x.type === t)?.value);
      return Math.round((Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - ms) / 60000);
    });
  } catch { return null; }
}
/** Two zone ids that behave identically all year (e.g. Europe/Berlin and Europe/Paris): the same offsets in winter and summer. */
function sameOffsets(a: string, b: string): boolean {
  const x = zoneOffsets(a), y = zoneOffsets(b);
  return !!x && !!y && x[0] === y[0] && x[1] === y[1];
}

function sameGpu(seen: string, want: string): boolean {
  const n = (s: string) => s.toLowerCase().replace(/\(r\)|\(tm\)|\bangle\b|direct3d11|vs_5_0|ps_5_0|d3d11|opengl engine|unspecified version/g, '').replace(/[^a-z0-9]/g, '');
  const a = n(seen), b = n(want);
  return a === b || a.includes(b) || b.includes(a);
}

export function parseCandidate(c: string): { ip: string; kind: 'private' | 'public' | 'mdns' | 'loopback' } | null {
  const m = /candidate:\S+ \d+ (?:udp|tcp) \d+ (\S+) \d+ typ (\w+)/i.exec(c);
  if (!m) return null;
  const ip = m[1]!;
  if (/\.local$/i.test(ip)) return { ip, kind: 'mdns' };
  if (/^127\./.test(ip) || ip === '::1') return { ip, kind: 'loopback' };
  if (/^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip) || /^(fc|fd|fe80)/i.test(ip)) return { ip, kind: 'private' };
  return { ip, kind: 'public' };
}

export function summarize(checks: Check[]): { pass: number; warn: number; fail: number; info: number; verdict: 'pass' | 'warn' | 'fail' } {
  const n = { pass: 0, warn: 0, fail: 0, info: 0 };
  for (const c of checks) n[c.status]++;
  return { ...n, verdict: n.fail ? 'fail' : n.warn ? 'warn' : 'pass' };
}
