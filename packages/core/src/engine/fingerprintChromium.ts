import { extensionArgs, startUrlArgs, type EngineAdapter, type LaunchSpec } from './adapter.js';
import { geometryLaunchArgs } from './cdpEmulation.js';
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const VERSION_RE = /\d+\.\d+\.\d+\.\d+/;
const VERSION_EXACT = /^\d+\.\d+\.\d+\.\d+$/;

/**
 * Version of an engine build WITHOUT executing it: a sibling directory named like `150.0.7871.186` next to the executable
 * (Chrome layout; the highest wins), else the executable's parent directory name if it contains such a version
 * (e.g. `ungoogled-150.0.7871.186-win64`), else undefined.
 */
export function engineVersionFromPath(binary: string): string | undefined {
  try {
    const vs = readdirSync(dirname(binary)).filter((n) => VERSION_EXACT.test(n));
    vs.sort((a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i]! - y[i]!; return 0; });
    if (vs.length) return vs.at(-1);
  } catch { /* directory unreadable: fall through to the parent name */ }
  return VERSION_RE.exec(basename(dirname(binary)))?.[0];
}

/**
 * Adapter for adryfish/fingerprint-chromium (BSD-3). Flag names below are marked
 *  [README] = verified against its README (latest 150.0.7871.186, 2026-11-29)
 *  [UNVERIFIED] = documented, but exact semantics only confirmable with a live run of the real engine.
 * README facts that matter here:
 *  - GPU flags (--fingerprint-gpu-vendor/--fingerprint-gpu-renderer/--disable-gpu-fingerprint) were REMOVED in Chrome 144;
 *    they are never passed. WebGL metadata spoofing is Linux-only. --disable-spoofing=font,audio,canvas,clientrects,gpu turns
 *    spoofing OFF (diagnostics only: constructor option `disableSpoofing`).
 *  - --proxy-server does NOT support passwords: our loopback forwarder (credential-free URL) is required.
 *  - The engine does NOT apply screen/DPR or geolocation: the Launcher adds PARTIAL CDP emulation for those (deviceMemory: observed live on 148 that the
 *    engine derives its own value from the seed; nothing here can set it)
 *    (capabilities.cdpEmulation === 'partial'), never overriding what the engine already handles.
 *  - The UA version is the engine's real Chromium major (see chromeMajor()); the Launcher generates the expected fingerprint
 *    with that major so what we validate/record matches what the engine reports.
 */
export class FingerprintChromiumAdapter implements EngineAdapter {
  readonly id = 'fingerprint-chromium';
  /** Engine handles UA/hints/platform/tz/lang/cores itself; CDP only adds geolocation, screen/DPR, window bounds, touch-off. */
  readonly capabilities = { cdpEmulation: 'partial' as const };
  private readonly disableSpoofing: string[];
  constructor(private readonly binaryPath: string, opts: { disableSpoofing?: string[] } = {}) {
    this.disableSpoofing = (opts.disableSpoofing ?? []).filter((s) => /^[a-z]+$/.test(s));
  }

  async locate() {
    return existsSync(this.binaryPath) ? this.binaryPath : null;
  }
  /** Never executes the binary (see engineVersionFromPath). */
  async version(binary: string) {
    return engineVersionFromPath(binary) ?? 'unknown';
  }
  /** Real Chromium major of the engine, or undefined when it cannot be derived from the install layout. */
  chromeMajor(binary: string): number | undefined {
    const v = engineVersionFromPath(binary);
    return v ? Number(v.split('.')[0]) : undefined;
  }

  buildLaunchArgs(spec: LaunchSpec): string[] {
    const fp = spec.fingerprint;
    const args = [
      `--user-data-dir=${spec.userDataDir}`,
      `--remote-debugging-port=${spec.remoteDebuggingPort ?? 0}`,
      // Chrome >= 1xx may ignore --remote-debugging-address for security (it binds loopback only regardless); the
      // real guarantee that the port is NOT reachable off-box is asserted by a listening-socket test, not by this flag.
      '--remote-debugging-address=127.0.0.1',
      `--fingerprint=${fp.seed}`,            // [README]
      `--fingerprint-platform=${fp.os}`,     // [README] windows|linux|macos
      // [UNVERIFIED semantics] our UA claims Google Chrome; the engine's default brand is Chromium.
      '--fingerprint-brand=Chrome',
      '--no-first-run',
      '--no-default-browser-check',
    ];
    // [UNVERIFIED semantics] dotted string of the preset's client-hint platform version (README example "15.2.0"); only when known.
    const pv = (fp as { clientHints?: { platformVersion?: unknown } }).clientHints?.platformVersion;
    if (typeof pv === 'string' && /^\d+(\.\d+){0,3}$/.test(pv)) args.push(`--fingerprint-platform-version=${pv}`);
    // --fingerprint-brand-version is passed ONLY for a custom UA (spec.brandVersion, below): live-verified on 148 that client-hint versions follow it.
    const m = (fp as { modes?: Record<string, string> }).modes ?? {};
    if (fp.timezone && m.timezone !== 'real') args.push(`--timezone=${fp.timezone}`);                                             // [README]
    if (fp.languages?.length && m.languages !== 'real') args.push(`--lang=${fp.languages[0]}`, `--accept-lang=${fp.languages.join(',')}`); // [README]
    if (fp.hardwareConcurrency && m.hardwareConcurrency !== 'real') args.push(`--fingerprint-hardware-concurrency=${fp.hardwareConcurrency}`); // [README]
    // Real window + (headless) virtual display match the profile from the first frame; CDP emulation then only has to confirm them.
    args.push(...geometryLaunchArgs(fp as Parameters<typeof geometryLaunchArgs>[0], spec.headless, spec.windowMode));
    // [live-verified on 148] client-hint brands/fullVersionList follow it (the UA string itself is set over CDP).
    if (spec.brandVersion && /^\d+(\.\d+){0,3}$/.test(spec.brandVersion)) args.push(`--fingerprint-brand-version=${spec.brandVersion}`);
    const spoofOff = [...new Set([...this.disableSpoofing, ...(spec.disableSpoofing ?? []).filter((s) => /^[a-z]+$/.test(s))])];
    if (spoofOff.length) args.push(`--disable-spoofing=${spoofOff.join(',')}`);   // [README] diagnostics: turns spoofing OFF
    if (spec.headless) args.push('--headless=new');
    // WebRTC 'disabled' / 'disabled-udp' (a per-profile override) without a proxy: Chromium's own policy switch (with a proxy the Launcher forces it anyway).
    if (!spec.proxy && (fp.webrtc === 'disabled' || fp.webrtc === 'disabled-udp')) args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    if (spec.proxy) {
      const p = spec.proxy;
      // credentials are NOT put on the command line (visible in process list); a local
      // forwarding proxy handles auth (see proxy layer task).
      args.push(`--proxy-server=${p.type}://${p.host}:${p.port}`); // [README] HTTP/SOCKS, no password
      args.push('--disable-non-proxied-udp');                       // [README] WebRTC: no UDP outside the proxy (engine default on)
    }
    args.push(...extensionArgs(spec));
    args.push(...startUrlArgs(spec)); // URLs last
    return args;
  }
}
