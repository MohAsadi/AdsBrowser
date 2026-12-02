import { existsSync } from 'node:fs';
import { geometryLaunchArgs, webrtcPolicyArgs } from './cdpEmulation.js';
import { startUrlArgs, type EngineAdapter, type LaunchSpec } from './adapter.js';

/** Standard install locations of Chromium-based browsers on Windows. */
export function findStockBrowser(): string | null {
  const roots = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env['LOCALAPPDATA']].filter(Boolean) as string[];
  const rel = ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe'];
  for (const r of roots) for (const p of rel) { const f = `${r}\\${p}`; if (existsSync(f)) return f; }
  return null;
}

/**
 * Plain Chrome/Edge. Provides isolation (own user-data-dir), proxy, language and CDP. Stock engines ignore the
 * fingerprint, so the Launcher adds a CDP emulation layer (UA/client hints/tz/locale/geo/screen/cores) - NOT canvas/WebGL/audio/fonts. Use for integration testing and non-stealth workflows.
 */
export class StockChromiumAdapter implements EngineAdapter {
  readonly id = 'stock-chromium';
  /** Branded Chrome ignores --load-extension; Extensions.loadUnpacked over CDP works on Chrome and Edge (live-tested). */
  readonly extensionLoading = 'cdp' as const;
  /** The Launcher applies the CDP emulation layer (consistency only, not detection resistance; see cdpEmulation.ts). */
  readonly capabilities = { cdpEmulation: true };
  constructor(private readonly binaryPath: string | null = findStockBrowser()) {}
  async locate() { return this.binaryPath && existsSync(this.binaryPath) ? this.binaryPath : null; }
  async version() { return 'stock'; }
  buildLaunchArgs(spec: LaunchSpec): string[] {
    const fp = spec.fingerprint;
    const args = [
      `--user-data-dir=${spec.userDataDir}`,
      `--remote-debugging-port=${spec.remoteDebuggingPort ?? 0}`,
      // Chrome >= 1xx may ignore --remote-debugging-address for security (it binds loopback only regardless); the
      // real guarantee that the port is NOT reachable off-box is asserted by a listening-socket test, not by this flag.
      '--remote-debugging-address=127.0.0.1',
      '--remote-allow-origins=http://127.0.0.1',
      '--no-first-run', '--no-default-browser-check', '--disable-sync',
    ];
    if (fp.languages?.length && (fp as { modes?: Record<string, string> }).modes?.languages !== 'real') args.push(`--lang=${fp.languages[0]}`);
    args.push(...geometryLaunchArgs(fp as Parameters<typeof geometryLaunchArgs>[0], spec.headless, spec.windowMode)); // real window/display geometry from the first frame
    if (spec.headless) args.push('--headless=new');
    if (spec.proxy) args.push(`--proxy-server=${spec.proxy.type}://${spec.proxy.host}:${spec.proxy.port}`);
    args.push(...webrtcPolicyArgs(fp.webrtc, !!spec.proxy));
    args.push(...startUrlArgs(spec)); // URLs last
    return args;
  }
}
