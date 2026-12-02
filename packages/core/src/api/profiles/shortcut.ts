import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { HttpError } from '../http.js';
import { exact, oneOf } from '../validate.js';
import { methodNotAllowed, UUID, type Route } from './common.js';

/**
 * Per-profile desktop / Start Menu shortcut (Windows .lnk). CLI contract of the desktop app: `AdsBrowser.exe --launch-profile=<uuid>`.
 * Only the packaged desktop shell qualifies: it sets ABX_APP_PACKAGED=1 and ABX_APP_EXE=<its exe> for the backend child.
 * ABX_SHORTCUT_DIR (test hook) redirects the output folder, and is honoured ONLY inside the OS temp dir.
 * The PowerShell script is a fixed constant; every value reaches it through environment variables (no string interpolation).
 */
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$dir = $env:ABX_LNK_DIR',
  "if (-not $dir) { if ($env:ABX_LNK_LOC -eq 'startmenu') { $dir = [Environment]::GetFolderPath('Programs') } else { $dir = [Environment]::GetFolderPath('Desktop') } }",
  'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
  "$p = Join-Path $dir ($env:ABX_LNK_NAME + '.lnk')",
  '$s = (New-Object -ComObject WScript.Shell).CreateShortcut($p)',
  '$s.TargetPath = $env:ABX_LNK_TARGET',
  '$s.Arguments = $env:ABX_LNK_ARGS',
  '$s.WorkingDirectory = Split-Path -Parent $env:ABX_LNK_TARGET',
  "$s.IconLocation = $env:ABX_LNK_TARGET + ',0'",
  '$s.Description = $env:ABX_LNK_DESC',
  '$s.Save()',
  'Write-Output $p',
].join('\n');

const insideTmp = (p: string) => (resolve(p).toLowerCase() + sep).startsWith(resolve(tmpdir()).toLowerCase() + sep);
export const lnkBaseName = (name: string, id: string) => {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 60) || 'Profile';
  return `${clean} - AdsBrowser ${id.slice(0, 8)}`;
};

const ENV_ALLOW = ['SystemRoot', 'windir', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'USERNAME', 'ComSpec', 'PUBLIC', 'ProgramData', 'OneDrive', 'PATH', 'PATHEXT'];

export const shortcutRoute: Route = async (ctx, req, res, _url, parts, method) => {
  if (!(parts[0] === 'profiles' && parts.length === 3 && parts[2] === 'shortcut')) return false;
  if (method !== 'POST') return methodNotAllowed();
  const id = parts[1]!;
  const b = await ctx.needBody(req);
  exact(b, ['location'], 'body');
  const location = oneOf(b, 'location', ['desktop', 'startmenu'] as const) ?? 'desktop';
  if (!UUID.test(id)) throw new HttpError(400, 'Invalid profile id');
  const p = ctx.requireProfile(id);
  if (p.deletedAt) throw new HttpError(409, 'Profile is in the trash');
  if (process.platform !== 'win32') throw new HttpError(409, 'Shortcuts are only supported on Windows');
  const exe = process.env.ABX_APP_EXE;
  if (process.env.ABX_APP_PACKAGED !== '1' || !exe || !isAbsolute(exe) || !/\.exe$/i.test(exe) || !existsSync(exe) || !statSync(exe).isFile()) {
    throw new HttpError(409, 'Shortcuts need the packaged AdsBrowser desktop app (this server is not running inside it)');
  }
  let dir = '';
  if (process.env.ABX_SHORTCUT_DIR) {
    if (!insideTmp(process.env.ABX_SHORTCUT_DIR)) throw new HttpError(409, 'ABX_SHORTCUT_DIR must be inside the OS temp directory');
    dir = resolve(process.env.ABX_SHORTCUT_DIR);
  }
  const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env: Record<string, string> = {};
  for (const k of ENV_ALLOW) if (process.env[k]) env[k] = process.env[k]!;
  const base = lnkBaseName(p.name, id);
  Object.assign(env, {
    ABX_LNK_DIR: dir, ABX_LNK_LOC: location, ABX_LNK_NAME: base, ABX_LNK_TARGET: exe, ABX_LNK_ARGS: `--launch-profile=${id}`,
    ABX_LNK_DESC: `Open ${p.name.replace(/[\r\n]/g, ' ').slice(0, 120)} in AdsBrowser`,
  });
  const out = await new Promise<string>((ok, no) => {
    execFile(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
      { env, windowsHide: true, timeout: 30_000 }, (e, so) => (e ? no(e) : ok(String(so).trim())));
  }).catch(() => { throw new HttpError(500, 'Could not create the shortcut'); });
  ctx.opts.audit?.record('profile.shortcut', { profileId: id, location });
  ctx.send(res, 200, { ok: true, location, path: out, arguments: `--launch-profile=${id}` });
  return true;
};
