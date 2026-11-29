import { OS_EXCLUSIVE_FONTS, VALID_DEVICE_MEMORY, memoryOptionsForCores } from './data.js';
import type { OS } from './data.js';
import { buildUserAgent, platformFor } from './generate.js';
import type { FullFingerprint } from './types.js';

const OSES: OS[] = ['windows', 'macos', 'linux'];

/** Returns a list of incoherence errors; empty array means the fingerprint is coherent. */
export function validateFingerprint(fp: FullFingerprint): string[] {
  const errs: string[] = [];
  const os = fp.os;
  if (!OSES.includes(os)) {
    return [`unknown os "${String(os)}"`];
  }

  // --- GPU vs OS ---
  const gpu = `${fp.gpu?.vendor ?? ''} | ${fp.gpu?.renderer ?? ''}`;
  if (!fp.gpu?.vendor || !fp.gpu?.renderer) errs.push('gpu vendor/renderer missing');
  const isNvidia = /NVIDIA/i.test(gpu);
  const isAmd = /AMD|Radeon/i.test(gpu);
  const isIntel = /Intel/i.test(gpu);
  const isApple = /Apple/i.test(gpu);
  const isMesa = /Mesa|OpenGL/i.test(gpu);
  const isD3D = /Direct3D|D3D11/i.test(gpu);
  const isMetal = /Metal/i.test(gpu);
  if (os === 'macos') {
    if (isNvidia) errs.push('macOS cannot have an NVIDIA GPU');
    if (isAmd) errs.push('macOS fingerprint must not report an AMD GPU');
    if (!isApple && !isIntel) errs.push('macOS GPU must be Apple M-series or Intel Iris');
    if (isIntel && !/Iris/i.test(gpu)) errs.push('macOS Intel GPU must be an Iris model');
    if (isD3D) errs.push('macOS cannot use Direct3D renderer');
    if (isApple && !isMetal) errs.push('Apple GPU renderer must be the Metal renderer');
    if (isApple && !/Apple M\d/.test(gpu)) errs.push('Apple GPU must be an M-series chip');
    if (isApple && fp.hardwareConcurrency < 8) errs.push(`Apple M-series cannot have ${fp.hardwareConcurrency} cores`);
    if (isApple && fp.clientHints?.architecture !== 'arm') errs.push('Apple Silicon requires architecture "arm" in client hints');
    if (!isApple && fp.clientHints?.architecture === 'arm') errs.push('arm client-hint architecture requires an Apple GPU');
  } else if (os === 'windows') {
    if (!isNvidia && !isAmd && !isIntel) errs.push('Windows GPU must be NVIDIA, AMD or Intel');
    if (isApple) errs.push('Windows cannot have an Apple GPU');
    if (isMesa) errs.push('Windows cannot report a Mesa/OpenGL renderer');
    if (isMetal) errs.push('Windows cannot report a Metal renderer');
    if (!isD3D) errs.push('Windows renderer must be ANGLE Direct3D11');
  } else {
    if (isApple) errs.push('Linux cannot have an Apple GPU');
    if (isD3D) errs.push('Linux cannot report a Direct3D renderer');
    if (isMetal) errs.push('Linux cannot report a Metal renderer');
    if (!isMesa && !isNvidia) errs.push('Linux GPU must be Mesa or NVIDIA proprietary');
    if (isNvidia && /Mesa/i.test(gpu)) errs.push('NVIDIA proprietary renderer must not say Mesa');
  }

  // --- cores / memory ---
  const cores = fp.hardwareConcurrency;
  const mem = fp.deviceMemory;
  if (!Number.isInteger(cores) || cores < 1) errs.push(`invalid hardwareConcurrency ${cores}`);
  if (!VALID_DEVICE_MEMORY.includes(mem)) {
    errs.push(mem > 8 ? `deviceMemory ${mem} exceeds the reported maximum of 8` : `invalid deviceMemory ${mem}`);
  } else if (cores >= 1 && !memoryOptionsForCores(cores).includes(mem)) {
    errs.push(`${cores} cores cannot be combined with ${mem} GB deviceMemory`);
  }
  if (cores > 32) errs.push(`hardwareConcurrency ${cores} implausible`);

  // --- UA / client hints / platform ---
  const ua = fp.userAgent ?? '';
  const expectedPlatform = platformFor(os);
  if (fp.platform !== expectedPlatform) errs.push(`navigator.platform "${fp.platform}" does not match os ${os}`);
  const uaOs: OS | null = /Windows NT/.test(ua) ? 'windows' : /Macintosh|Mac OS X/.test(ua) ? 'macos' : /Linux|X11/.test(ua) ? 'linux' : null;
  if (uaOs !== os) errs.push(`UA OS (${uaOs ?? 'unknown'}) does not match os (${os})`);
  const m = /Chrome\/(\d+)\./.exec(ua);
  if (!m) errs.push('UA has no Chrome version');
  else if (Number(m[1]) !== fp.chromeMajor) errs.push(`UA Chrome ${m[1]} does not match chromeMajor ${fp.chromeMajor}`);
  if (uaOs === os && m && Number(m[1]) === fp.chromeMajor && ua !== buildUserAgent(os, fp.chromeMajor)) {
    errs.push('UA string is not in the canonical reduced Chrome format');
  }
  const ch = fp.clientHints;
  if (!ch) {
    errs.push('client hints missing');
  } else {
    const wantPlatform = os === 'windows' ? 'Windows' : os === 'macos' ? 'macOS' : 'Linux';
    if (ch.platform !== wantPlatform) errs.push(`client-hint platform "${ch.platform}" does not match os ${os}`);
    if (ch.secChUaPlatform !== `"${wantPlatform}"`) errs.push('Sec-CH-UA-Platform does not match os');
    const chrome = ch.brands.find((b) => b.brand === 'Google Chrome');
    const chromium = ch.brands.find((b) => b.brand === 'Chromium');
    if (!chrome || chrome.version !== String(fp.chromeMajor)) errs.push('client-hint Google Chrome brand version does not match chromeMajor');
    if (!chromium || chromium.version !== String(fp.chromeMajor)) errs.push('client-hint Chromium brand version does not match chromeMajor');
    if (!ch.fullVersion.startsWith(`${fp.chromeMajor}.`)) errs.push('client-hint full version does not match chromeMajor');
    if (!ch.secChUa.includes(`"Google Chrome";v="${fp.chromeMajor}"`)) errs.push('Sec-CH-UA header does not match chromeMajor');
    if (ch.mobile) errs.push('desktop fingerprint must not be mobile');
  }

  // --- fonts ---
  if (!fp.fonts || fp.fonts.length < 5) errs.push('font list too small');
  else {
    for (const other of OSES) {
      if (other === os) continue;
      const leaked = fp.fonts.filter((f) => OS_EXCLUSIVE_FONTS[other].includes(f) && !OS_EXCLUSIVE_FONTS[os].includes(f));
      if (leaked.length) errs.push(`${other} font(s) on ${os}: ${leaked.slice(0, 3).join(', ')}`);
    }
    if (new Set(fp.fonts).size !== fp.fonts.length) errs.push('duplicate fonts');
  }

  // --- screen / viewport ---
  const s = fp.screen;
  const vp = fp.viewport;
  if (!s || s.width < 800 || s.height < 600) errs.push('screen too small / missing');
  if (s && vp) {
    if (vp.width > s.width) errs.push(`viewport width ${vp.width} larger than screen ${s.width}`);
    if (vp.height > s.height) errs.push(`viewport height ${vp.height} larger than screen ${s.height}`);
    const av = fp.availScreen;
    if (av && (av.width > s.width || av.height > s.height)) errs.push('availScreen larger than screen');
    if (av && vp.height > av.height) errs.push('viewport taller than available screen area');
    if (vp.width < 300 || vp.height < 200) errs.push('viewport implausibly small');
  }
  if (os === 'macos' && fp.devicePixelRatio < 2) errs.push('macOS display must be Retina (devicePixelRatio >= 2)');
  if (os === 'linux' && fp.devicePixelRatio > 2) errs.push('devicePixelRatio implausible for Linux');
  if (!(fp.devicePixelRatio >= 1 && fp.devicePixelRatio <= 4)) errs.push(`devicePixelRatio ${fp.devicePixelRatio} out of range`);

  // --- locale / geo ---
  if (!fp.languages || fp.languages.length === 0) errs.push('languages empty');
  if (fp.timezone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: fp.timezone });
    } catch {
      errs.push(`invalid timezone "${fp.timezone}"`);
    }
  } else errs.push('timezone missing');
  const g = fp.geolocation;
  if (g && (Math.abs(g.lat) > 90 || Math.abs(g.lon) > 180)) errs.push('geolocation out of range');

  return errs;
}
