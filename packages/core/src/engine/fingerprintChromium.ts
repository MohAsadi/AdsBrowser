import { extensionArgs, startUrlArgs, type EngineAdapter, type LaunchSpec } from './adapter.js';
import { existsSync } from 'node:fs';

/**
 * Adapter for adryfish/fingerprint-chromium (BSD-3). Flag names VERIFIED against its README (2026-11-29):
 * --fingerprint=<seed> --fingerprint-platform --timezone --lang --accept-lang --fingerprint-hardware-concurrency.
 * README facts that matter here:
 *  - --fingerprint-gpu-vendor/--fingerprint-gpu-renderer and --disable-gpu-fingerprint were REMOVED in Chrome 144
 *    (use --disable-spoofing=font,audio,canvas,clientrects,gpu to turn spoofing OFF); WebGL GPU spoofing is Linux-only,
 *    so this adapter no longer passes GPU flags.
 *  - --proxy-server does NOT support passwords: our loopback forwarder (credential-free URL) is required.
 *  - Only seed, platform, timezone, languages and hardware concurrency are passed; other generated fields
 *    (screen, memory, fonts, client hints, geolocation, WebRTC mode) are NOT applied by this engine's flags.
 */
export class FingerprintChromiumAdapter implements EngineAdapter {
  readonly id = 'fingerprint-chromium';
  constructor(private readonly binaryPath: string) {}

  async locate() {
    return existsSync(this.binaryPath) ? this.binaryPath : null;
  }
  async version(_binary: string) {
    return 'unknown'; // filled in by the engine spike (run --version in a sandbox)
  }

  buildLaunchArgs(spec: LaunchSpec): string[] {
    const fp = spec.fingerprint;
    const args = [
      `--user-data-dir=${spec.userDataDir}`,
      `--remote-debugging-port=${spec.remoteDebuggingPort ?? 0}`,
      // Chrome >= 1xx may ignore --remote-debugging-address for security (it binds loopback only regardless); the
      // real guarantee that the port is NOT reachable off-box is asserted by a listening-socket test, not by this flag.
      '--remote-debugging-address=127.0.0.1',
      `--fingerprint=${fp.seed}`,
      `--fingerprint-platform=${fp.os}`,
      '--no-first-run',
      '--no-default-browser-check',
    ];
    if (fp.timezone) args.push(`--timezone=${fp.timezone}`);
    if (fp.languages?.length) args.push(`--lang=${fp.languages[0]}`, `--accept-lang=${fp.languages.join(',')}`);
    if (fp.hardwareConcurrency) args.push(`--fingerprint-hardware-concurrency=${fp.hardwareConcurrency}`);
    if (spec.headless) args.push('--headless=new');
    if (spec.proxy) {
      const p = spec.proxy;
      // credentials are NOT put on the command line (visible in process list); a local
      // forwarding proxy handles auth (see proxy layer task).
      args.push(`--proxy-server=${p.type}://${p.host}:${p.port}`);
    }
    args.push(...extensionArgs(spec));
    args.push(...startUrlArgs(spec)); // URLs last
    return args;
  }
}
