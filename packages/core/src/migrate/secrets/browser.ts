import { spawn, execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CdpClient } from '../../automation/cdp.js';
import { isBrowserRunning } from '../../engine/chromePrefs.js';
import { SecretsError, type BrowserSession, type LaunchBrowser } from './types.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Start the profile's engine HEADLESS on its user-data-dir, only to talk to it over browser-level CDP (Storage.getCookies / setCookies) or to let
 * it create its own os_crypt key + databases. `--remote-debugging-port=0` + DevToolsActivePort (no port races), 127.0.0.1 only. The Runtime domain is never switched on.
 * Close = Browser.close (graceful: this is what flushes Network/Cookies to disk), wait for exit, kill ONLY our own PID tree when it hangs.
 */
export const launchHeadless: LaunchBrowser = async ({ binary, userDataDir, startTimeoutMs = 45000, closeTimeoutMs = 20000 }) => {
  if (!existsSync(binary)) throw new SecretsError('browser_start_failed', 'The engine binary does not exist');
  const portFile = join(userDataDir, 'DevToolsActivePort');
  try { rmSync(portFile, { force: true }); } catch { /* ignore */ }
  const child = spawn(binary, [
    `--user-data-dir=${userDataDir}`, '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync', '--disable-component-update',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let exited = false;
  let spawnErr: Error | undefined;
  child.once('error', (e) => { spawnErr = e; });
  const exitP = new Promise<void>((r) => child.once('exit', () => { exited = true; r(); }));
  const killTree = () => new Promise<void>((resolve) => {
    if (exited || child.pid === undefined) return resolve();
    if (process.platform === 'win32') execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    else { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve(); }
  });

  let client: CdpClient | undefined;
  const deadline = Date.now() + startTimeoutMs;
  try {
    while (Date.now() < deadline && !exited && !spawnErr) {
      if (existsSync(portFile)) {
        const [port, path] = readFileSync(portFile, 'utf8').split(/\r?\n/);
        if (port && path) {
          try { client = await CdpClient.connect(`ws://127.0.0.1:${port}${path}`, { timeoutMs: 30000, connectTimeoutMs: 5000 }); break; } catch { /* not ready yet */ }
        }
      }
      await sleep(100);
    }
    if (!client) throw new SecretsError('browser_start_failed', 'The engine did not expose a debugging endpoint');
  } catch (e) {
    await killTree();
    await exitP.catch(() => undefined);
    throw e instanceof SecretsError ? e : new SecretsError('browser_start_failed', 'The engine could not be started');
  }
  const cdp = client;
  const session: BrowserSession = {
    send: (method, params, sessionId) => cdp.send(method, params ?? {}, sessionId),
    async close() {
      try { void cdp.send('Browser.close', {}, undefined, 3000).catch(() => undefined); } catch { /* ignore */ }
      const ok = await Promise.race([exitP.then(() => true), sleep(closeTimeoutMs).then(() => false)]);
      if (!ok) { await killTree(); await Promise.race([exitP, sleep(5000)]); }
      await cdp.close().catch(() => undefined);
      // the profile lock (and file handles) can outlive the main process by a moment
      for (let i = 0; i < 50 && isBrowserRunning(userDataDir); i++) await sleep(100);
      if (isBrowserRunning(userDataDir)) throw new SecretsError('browser_close_failed', 'The engine did not release the profile after closing');
      if (!ok) throw new SecretsError('browser_close_failed', 'The engine did not close gracefully and was terminated; data may be incomplete');
    },
  };
  return session;
};
