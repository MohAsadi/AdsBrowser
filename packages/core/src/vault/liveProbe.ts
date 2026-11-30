import { execFile } from 'node:child_process';

/**
 * True if any running process has `path` in its command line (e.g. a browser started with --user-data-dir=<path>).
 * FAILS CLOSED: if the process list cannot be queried (or times out), it returns true ("assume something is using it").
 * The path is handed over via an environment variable / stdin-free argument list, never interpolated into a command string.
 */
export function processUsesPath(path: string, timeoutMs = 20_000): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (process.platform === 'win32') {
      const cmd = '$p=$env:ABX_PROBE_PATH; $n=@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($p, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.ProcessId -ne $PID }).Count; Write-Output $n';
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd],
        { windowsHide: true, timeout: timeoutMs, env: { ...process.env, ABX_PROBE_PATH: path }, maxBuffer: 1024 * 1024 },
        (err, out) => {
          if (err) return resolve(true);
          const n = Number(String(out).trim());
          resolve(!Number.isFinite(n) || n > 0);
        });
      return;
    }
    execFile('ps', ['-axo', 'args='], { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve(true);
      resolve(String(out).split('\n').some((l) => l.includes(path)));
    });
  });
}
