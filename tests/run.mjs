// Launcher for the acceptance suite. `--local` strips the env that enables third-party visits / proxies,
// so the run needs no configuration at all. Everything after `--` is passed to vitest.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const local = args.includes('--local');
const env = { ...process.env };
if (local) for (const k of ['ABX_ACCEPT_ONLINE', 'ABX_ACCEPT_PROXY', 'CHROMEDRIVER_PATH']) delete env[k];
const vitest = resolve(root, 'node_modules', 'vitest', 'vitest.mjs');
const child = spawn(process.execPath, [vitest, 'run', '--config', 'tests/vitest.acceptance.config.ts', ...args.filter((a) => a !== '--local')], { cwd: root, env, stdio: 'inherit' });
child.on('exit', (c) => process.exit(c ?? 1));
