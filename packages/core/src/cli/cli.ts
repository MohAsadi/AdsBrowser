import { ApiClient, ApiError, DEFAULT_URL, redact } from './client.js';

export interface CliOut { write(s: string): void; error(s: string): void }
export interface CliEnv { client?: ApiClient; out?: CliOut; env?: Record<string, string | undefined> }

export const EXIT = { OK: 0, ERROR: 1, USAGE: 2, AUTH: 3, UNREACHABLE: 4, NOT_FOUND: 5 } as const;

const HELP = [
  'abx - AdsBrowser CLI',
  '',
  'Usage: abx [--url URL] [--key KEY] [--json] <command>',
  '',
  'Commands:',
  '  status',
  '  profiles list [--trash]',
  '  profiles get <id>',
  '  profiles create --name N [--os windows|macos|linux] [--seed N] [--tags a,b] [--notes T] [--group G]',
  '  profiles update <id> [--name N] [--tags a,b] [--notes T] [--group G]',
  '  profiles trash <id>',
  '  profiles restore <id>',
  '  profiles purge <id>',
  '  start <id> [--headless]',
  '  stop <id>',
  '  state <id>',
  '',
  `API key: --key or ABX_API_KEY. URL: --url, ABX_API_URL, or ${DEFAULT_URL}.`,
  'Exit codes: 0 ok, 1 error, 2 usage, 3 auth, 4 unreachable, 5 not found.',
].join('\n');

interface Parsed { pos: string[]; flags: Record<string, string | true> }
const BOOL_FLAGS = new Set(['json', 'headless', 'trash', 'help']);

class UsageError extends Error {}

function parse(argv: string[]): Parsed {
  const pos: string[] = []; const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (eq > 0) flags[name] = a.slice(eq + 1);
      else if (BOOL_FLAGS.has(name)) flags[name] = true;
      else {
        const v = argv[i + 1];
        if (v === undefined || v.startsWith('--')) throw new UsageError(`Missing value for --${name}`);
        flags[name] = v; i++;
      }
    } else pos.push(a);
  }
  return { pos, flags };
}

function str(f: Record<string, string | true>, k: string): string | undefined {
  const v = f[k]; return typeof v === 'string' ? v : undefined;
}

const csv = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

export async function runCli(argv: string[], ctx: CliEnv = {}): Promise<number> {
  const out: CliOut = ctx.out ?? { write: (s) => process.stdout.write(s + '\n'), error: (s) => process.stderr.write(s + '\n') };
  const env = ctx.env ?? process.env;
  try {
    const { pos, flags } = parse(argv);
    if (flags.help || pos.length === 0 || pos[0] === 'help') {
      out.write(HELP);
      return pos.length === 0 && !flags.help ? EXIT.USAGE : EXIT.OK;
    }

    let client = ctx.client;
    if (!client) {
      const key = str(flags, 'key') ?? env.ABX_API_KEY;
      if (!key) throw new UsageError('API key required: pass --key or set ABX_API_KEY');
      client = new ApiClient({ baseUrl: str(flags, 'url') ?? env.ABX_API_URL ?? DEFAULT_URL, apiKey: key });
    }
    const json = flags.json === true;
    const emit = (data: unknown, human: (d: any) => string) => out.write(json ? JSON.stringify(redact(data), null, 2) : human(redact(data)));
    const need = (i: number) => { const v = pos[i]; if (!v) throw new UsageError('Missing <id>'); return v; };
    const line = (p: any) => `${p.id}\t${p.name}${p.tags?.length ? `\t[${p.tags.join(',')}]` : ''}${p.deletedAt ? '\t(trashed)' : ''}`;
    const [cmd, sub] = pos;

    if (cmd === 'status') {
      emit(await client.status(), (d) => `ok=${d.ok} engine=${d.engine} running=${d.running}`);
    } else if (cmd === 'profiles') {
      switch (sub) {
        case 'list': emit(await client.listProfiles({ trash: flags.trash === true }), (d) => d.map(line).join('\n') || '(no profiles)'); break;
        case 'get': emit(await client.getProfile(need(2)), (d) => JSON.stringify(d, null, 2)); break;
        case 'create': {
          const name = str(flags, 'name'); if (!name) throw new UsageError('--name is required');
          const os = str(flags, 'os') ?? 'windows';
          if (!['windows', 'macos', 'linux'].includes(os)) throw new UsageError('--os must be windows|macos|linux');
          const seedS = str(flags, 'seed');
          const seed = seedS !== undefined ? Number(seedS) : Math.floor(Math.random() * 2 ** 31);
          if (!Number.isFinite(seed)) throw new UsageError('--seed must be a number');
          const body: Record<string, unknown> = { name, fingerprint: { seed, os } };
          const tags = str(flags, 'tags'); if (tags !== undefined) body.tags = csv(tags);
          const notes = str(flags, 'notes'); if (notes !== undefined) body.notes = notes;
          const group = str(flags, 'group'); if (group !== undefined) body.group = group;
          emit(await client.createProfile(body), (d) => `created ${line(d)}`);
          break;
        }
        case 'update': {
          const id = need(2); const patch: Record<string, unknown> = {};
          const name = str(flags, 'name'); if (name !== undefined) patch.name = name;
          const tags = str(flags, 'tags'); if (tags !== undefined) patch.tags = csv(tags);
          const notes = str(flags, 'notes'); if (notes !== undefined) patch.notes = notes;
          const group = str(flags, 'group'); if (group !== undefined) patch.group = group;
          if (!Object.keys(patch).length) throw new UsageError('Nothing to update (use --name/--tags/--notes/--group)');
          emit(await client.updateProfile(id, patch), (d) => `updated ${line(d)}`);
          break;
        }
        case 'trash': emit(await client.trashProfile(need(2)), () => 'trashed'); break;
        case 'restore': emit(await client.restoreProfile(need(2)), (d) => `restored ${line(d)}`); break;
        case 'purge': emit(await client.purgeProfile(need(2)), () => 'purged'); break;
        default: throw new UsageError(`Unknown profiles subcommand: ${sub ?? '(none)'}`);
      }
    } else if (cmd === 'start') {
      emit(await client.startProfile(need(1), { headless: flags.headless === true }), (d) => `started pid=${d.pid} port=${d.port} ws=${d.wsEndpoint}`);
    } else if (cmd === 'stop') {
      emit(await client.stopProfile(need(1)), (d) => (d.wasRunning ? 'stopped' : 'was not running'));
    } else if (cmd === 'state') {
      emit(await client.profileState(need(1)), (d) => JSON.stringify(d));
    } else throw new UsageError(`Unknown command: ${cmd}`);
    return EXIT.OK;
  } catch (e) {
    if (e instanceof UsageError) { out.error(`error: ${e.message} (run "abx help")`); return EXIT.USAGE; }
    if (e instanceof ApiError) {
      out.error(`error: ${e.message}`);
      return e.status === 0 ? EXIT.UNREACHABLE : e.status === 401 || e.status === 403 ? EXIT.AUTH : e.status === 404 ? EXIT.NOT_FOUND : EXIT.ERROR;
    }
    out.error(`error: ${(e as Error).message}`);
    return EXIT.ERROR;
  }
}
