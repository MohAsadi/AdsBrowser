import { extensionArgs, startUrlArgs, type EngineAdapter, type LaunchSpec } from './adapter.js';
import { existsSync } from 'node:fs';

/**
 * Adapter for adryfish/fingerprint-chromium style engines (flag-driven).
 * Flag names follow that project's README and MUST be re-verified against the
 * binary we actually vet; treat as provisional until the engine spike is done.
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
      `--fingerprint=${fp.seed}`,
      `--fingerprint-platform=${fp.os}`,
      '--no-first-run',
      '--no-default-browser-check',
    ];
    if (fp.timezone) args.push(`--timezone=${fp.timezone}`);
    if (fp.languages?.length) args.push(`--lang=${fp.languages[0]}`, `--accept-lang=${fp.languages.join(',')}`);
    if (fp.hardwareConcurrency) args.push(`--fingerprint-hardware-concurrency=${fp.hardwareConcurrency}`);
    if (fp.gpu) args.push(`--fingerprint-gpu-vendor=${fp.gpu.vendor}`, `--fingerprint-gpu-renderer=${fp.gpu.renderer}`);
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
