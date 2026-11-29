import { existsSync } from 'node:fs';
import { startUrlArgs, type EngineAdapter, type LaunchSpec } from './adapter.js';

/** Standard install locations of Chromium-based browsers on Windows. */
export function findStockBrowser(): string | null {
  const roots = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env['LOCALAPPDATA']].filter(Boolean) as string[];
  const rel = ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe'];
  for (const r of roots) for (const p of rel) { const f = `${r}\\${p}`; if (existsSync(f)) return f; }
  return null;
}

/**
 * Plain Chrome/Edge. Provides isolation (own user-data-dir), proxy, language and CDP — but NO fingerprint
 * spoofing (stock engines ignore the fingerprint). Use for integration testing and non-stealth workflows.
 */
export class StockChromiumAdapter implements EngineAdapter {
  readonly id = 'stock-chromium';
  /** Branded Chrome ignores --load-extension; Extensions.loadUnpacked over CDP works on Chrome and Edge (live-tested). */
  readonly extensionLoading = 'cdp' as const;
  constructor(private readonly binaryPath: string | null = findStockBrowser()) {}
  async locate() { return this.binaryPath && existsSync(this.binaryPath) ? this.binaryPath : null; }
  async version() { return 'stock'; }
  buildLaunchArgs(spec: LaunchSpec): string[] {
    const fp = spec.fingerprint;
    const args = [
      `--user-data-dir=${spec.userDataDir}`,
      `--remote-debugging-port=${spec.remoteDebuggingPort ?? 0}`,
      '--remote-allow-origins=http://127.0.0.1',
      '--no-first-run', '--no-default-browser-check', '--disable-sync',
    ];
    if (fp.languages?.length) args.push(`--lang=${fp.languages[0]}`);
    if (spec.headless) args.push('--headless=new');
    if (spec.proxy) args.push(`--proxy-server=${spec.proxy.type}://${spec.proxy.host}:${spec.proxy.port}`);
    args.push(...startUrlArgs(spec)); // URLs last
    return args;
  }
}
