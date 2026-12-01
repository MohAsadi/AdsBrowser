// Start the ABX manager: asks for the master password (hidden) unless ABX_PASSWORD is already set, then runs
// packages/core/dist/main.js (engine, ports and other settings come from .env / the environment, see README).
//
//   npm run build   (once)      npm start      (or: node scripts/start.mjs)
//
// The first time you run it with a new data directory the password you type becomes the master password of the encrypted
// store (./abx-data by default, or ABX_DATA_DIR). There is no recovery if you forget it.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const main = resolve('packages/core/dist/main.js');
if (!existsSync(main)) { console.error('Not built yet: run `npm run build` first.'); process.exit(2); }

function askHidden(prompt) {
  return new Promise((res) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const orig = rl._writeToOutput;
    rl._writeToOutput = function (s) { if (s.includes(prompt)) orig.call(rl, s); else if (/[\r\n]/.test(s)) orig.call(rl, s); };
    rl.question(prompt, (a) => { rl.close(); process.stdout.write('\n'); res(a); });
  });
}

const env = { ...process.env };
if (!env.ABX_PASSWORD) {
  if (!process.stdin.isTTY) { console.error('ABX_PASSWORD is not set and there is no terminal to ask on.'); process.exit(2); }
  const first = await askHidden('Master password (encrypts your profile store; no recovery if lost): ');
  if (first.length < 8) { console.error('Use at least 8 characters.'); process.exit(2); }
  if (!existsSync(resolve(env.ABX_DATA_DIR ?? 'abx-data', 'store.db'))) {
    const again = await askHidden('Repeat it (new store): ');
    if (again !== first) { console.error('Passwords differ.'); process.exit(2); }
  }
  env.ABX_PASSWORD = first;
}

const child = spawn(process.execPath, [main], { env, stdio: 'inherit' });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code) => process.exit(code ?? 0));
