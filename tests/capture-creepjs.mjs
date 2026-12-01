// Launcher: node tests/capture-creepjs.mjs  (loads .env like run.mjs; CAP_SEEDS=1,2,3; ABX_ACCEPT_HEADFUL=1 for headful)
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const env = { ...process.env };
try { for (const line of readFileSync(resolve(root, '.env'), 'utf8').split(/\r?\n/)) { const m = /^\s*(?:export\s+)?(ABX_[A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line); if (m && !line.trimStart().startsWith('#') && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2'); } } catch {}
delete env.ABX_ACCEPT_PROXY;
const c = spawn(process.execPath, [resolve(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'tests/vitest.capture.config.ts'], { cwd: root, env, stdio: 'inherit' });
c.on('exit', (x) => process.exit(x ?? 1));
