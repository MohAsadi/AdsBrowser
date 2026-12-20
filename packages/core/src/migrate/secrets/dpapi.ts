import { spawn } from 'node:child_process';
import { SecretsError, type Dpapi } from './types.js';

/**
 * DPAPI (CurrentUser) via powershell.exe. FIXED argv (the script is a constant); the protected bytes go in on STDIN as base64 and the
 * plaintext comes back on STDOUT as base64: nothing secret is ever in the command line or the environment. The child gets an allow-listed
 * environment (not the parent's whole env, which may hold API keys of the user).
 */
export const DPAPI_SCRIPT =
  "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;" +
  '$b=[Convert]::FromBase64String(([Console]::In.ReadToEnd()).Trim());' +
  '$o=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);' +
  '[Console]::Out.Write([Convert]::ToBase64String($o))';
export const DPAPI_ARGS = ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', DPAPI_SCRIPT] as const;

const ENV_ALLOW = ['SystemRoot', 'windir', 'SystemDrive', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PATH', 'Path', 'PATHEXT', 'COMSPEC',
  'USERNAME', 'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'PSModulePath', 'HOMEDRIVE', 'HOMEPATH', 'COMPUTERNAME'];
export function dpapiChildEnv(src: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ENV_ALLOW) if (src[k] !== undefined) env[k] = src[k];
  return env;
}

export function createDpapi(o: { timeoutMs?: number; exe?: string } = {}): Dpapi {
  return {
    unprotect(data: Buffer): Promise<Buffer> {
      return new Promise<Buffer>((resolve, reject) => {
        if (process.platform !== 'win32') return reject(new SecretsError('unsupported_platform', 'DPAPI is only available on Windows'));
        const child = spawn(o.exe ?? 'powershell.exe', [...DPAPI_ARGS], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: dpapiChildEnv() });
        const out: Buffer[] = [];
        let done = false;
        const timer = setTimeout(() => { fail('timed out'); try { child.kill(); } catch { /* gone */ } }, o.timeoutMs ?? 30000);
        const wipe = () => { for (const b of out) b.fill(0); out.length = 0; };
        const fail = (why: string) => { if (done) return; done = true; clearTimeout(timer); wipe(); reject(new SecretsError('dpapi_failed', `DPAPI unprotect failed (${why})`)); };
        child.stdout.on('data', (d: Buffer) => out.push(d));
        child.stderr.on('data', () => { /* never surfaced: could echo input */ });
        child.once('error', () => fail('powershell.exe could not be started'));
        child.once('close', (code) => {
          if (done) return;
          if (code !== 0) return fail(`exit code ${code}`);
          done = true; clearTimeout(timer);
          const b64 = Buffer.concat(out); wipe();
          const res = Buffer.from(b64.toString('latin1'), 'base64');
          b64.fill(0);
          resolve(res);
        });
        child.stdin.on('error', () => { /* surfaced through exit code */ });
        const payload = Buffer.from(data.toString('base64'), 'latin1');
        child.stdin.end(payload, () => payload.fill(0));
      });
    },
  };
}
