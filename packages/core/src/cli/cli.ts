import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { ApiClient, ApiError, DEFAULT_URL, redact } from './client.js';

export interface CliOut { write(s: string): void; error(s: string): void }
export interface CliFs { readFile(path: string): string; writeFile(path: string, data: string): void; /** Binary file as base64 (for --xlsx). */ readFileBase64?(path: string): string }
export interface CliEnv {
  client?: ApiClient; out?: CliOut; env?: Record<string, string | undefined>; fs?: CliFs;
  /** Reads all of stdin (used by `--<secret> -` / `--<secret>-file -`). Defaults to the process stdin. */
  stdin?: () => string;
  /** Platform override (tests). */
  platform?: string;
}

const NL = String.fromCharCode(10), TAB = String.fromCharCode(9);
export const EXIT = { OK: 0, ERROR: 1, USAGE: 2, AUTH: 3, UNREACHABLE: 4, NOT_FOUND: 5 } as const;

const HELP = [
  'abx - AdsBrowser CLI',
  '',
  'Usage: abx [--url URL] [--allow-remote] [--key-file F | env ABX_API_KEY] [--json] [--overwrite] <command>',
  '',
  'Commands:',
  '  status',
  '  presets                              (hardware presets: id, label, GPU, screen, cores; one default per OS family)',
  '  profiles list [--trash]',
  '  profiles get <id>',
  '  profiles create --name N [--preset ID | --os windows|macos|linux] [--seed N] [--color #rrggbb] [--window-mode natural|emulated] [--tags a,b] [--notes T] [--group G]',
  '                  [--status S] [--start-pages u1,u2] [--extensions id1,id2]',
  '  profiles update <id> [--name N] [--tags a,b] [--notes T] [--group G] [--status S|none] [--start-pages ..] [--extensions ..]',
  '  profiles import --file F | --xlsx F.xlsx [--sheet NAME] [--map name=0,proxy=Proxy] [--delimiter ,] [--default-name N] [--dry-run]',
  '  profiles from-template --template ID [--count N] [--name N] [--first N] [--login L] [--email E] [--os OS]',
  '  profiles bulk-country plan|create --countries US=5,CA=5,GB=3 [--name-template "{CC}_pc{n}"] [--pad N] [--start-at N] [--personas "Paul Smith,Ann Lee" | --personas-file F]',
  '                  [--template ID] [--os OS] [--preset ID] [--folders] [--folder-parent NAME] [--spread-timezones] [--allow-no-proxy] [--share-proxies] [--verify]',
  '  profiles bulk-country verify (--profiles a,b | --batch ID | --all)   |   status [--batch ID]   |   countries',
  '                  (one OWN proxy from your library per profile, labelled for the country; --share-proxies BREAKS IP isolation and is off by default;',
  '                   verify = exit lookup through each profile\'s proxy: country verified/mismatch + duplicate exit IPs; launches nothing; docs/BULK-COUNTRY.md)',
  '  profiles quick [--name N] [--os OS] [--proxy P] [--start] [--headless]     (disposable; wiped on stop)',
  '  profiles save-regular <id> [--name N]',
  '  profiles password <id> (--new-file F | env ABX_PROFILE_NEW_PASSWORD) [--old-file F | env ABX_PROFILE_PASSWORD] | --remove (old password required)',
  '  profiles trash <id>',
  '  profiles restore <id>',
  '  profiles purge <id>',
  '  start <id> [--headless] [--password-file F]      (or env ABX_PROFILE_PASSWORD for protected profiles)',
  '  stop <id>',
  '  state <id>',
  '  proxies parse (--file F | --text T)',
  '  proxies check (--file F | --proxy P) [--concurrency N] [--timeout MS]',
  '  proxies assign --ids a,b --file F [--mode random|everyN|manual] [--n N] [--only-working]',
  '  proxies change-ip (--rotation ID | --profile ID)      (calls the stored change-IP URL; max once per 5 s)',
  '  rotations list | add (--profile ID | --proxy host:port) [--interval SEC 60..86400] | remove <id>',
  '                       change-IP URL (a secret): env ABX_CHANGE_IP_URL or --change-url-file F (private/loopback targets are refused)',
  '  task plan (<prompt words...> | --file F) [--engine google|bing|duckduckgo]     (preview only: parsed plan, warnings; runs nothing)',
  '  task run (<prompt words...> | --file F) --profiles a,b [--engine E] [--concurrent N] [--start-min SEC] [--start-max SEC] [--pace slow|normal|fast]',
  '           [--typo-rate 0..0.2] [--allow-no-proxy] [--keep-open] [--time-cap MIN] [--no-wait]   (staggered, humanized, through each profile\'s own proxy; CAPTCHAs are never solved)',
  '  task status <runId>       task abort <runId> [--profile ID]       task pause|resume <runId> [--profile ID]',
  '  settings get | set [--one-by-one on|off] [--trash-days N (0 = never)]',
  '  localstorage export <id> --origins https://a.com,https://b.com [--out F]    (profile must be running)',
  '  localstorage import <id> --file F      (JSON: [{"origin":"https://a.com","items":{"k":"v"}}] or {"entries":[...]})',
  '  templates list | create --file T.json | delete <id>',
  '  cookies export <id> [--format json|netscape|header] [--out F]      (profile must be running)',
  '  cookies import <id> --file F [--format json|netscape|header] [--domain D]',
  '  history [--profile ID] [--action a,b] [--user U] [--from MS] [--to MS] [--limit N]',
  '  bundle export --ids a,b --out F      (password: env ABX_BUNDLE_PASSWORD or --password-file F; --out refuses to overwrite unless --overwrite)',
  '  bundle import --file F',
  '  vault status | enable <id> | disable <id> | follow-global <id> | global on|off     (profile must be stopped; encrypts its browser data at rest)',
  '  sessions export --ids a,b --file F.abxs [--include-data] [--max-mb N] [--oversize error|skip] [--overwrite]',
  '                  (profiles must be stopped; --file is written by the API server and must end in .abxs; password: env ABX_BUNDLE_PASSWORD or --password-file F)',
  '  sessions import --file F.abxs        (same password rules)',
  '  migrate export (--ids a,b | --all) --file F.abxmove [--no-secrets] [--no-state] [--include-trash] [--include-audit] [--max-gb N] [--overwrite]',
  '  migrate inspect --file F.abxmove [--deep] | import --file F [--profiles a,b] [--state templates,workflows,schedules,proxyLibrary,statuses,accounts,extensions|all] [--no-apply-secrets]',
  '  migrate status | abort            (Move to another PC: ONE encrypted file with profiles, cookies, passwords and settings; --file is relative to the export folder;',
  '                                     passphrase (min 12): env ABX_MOVE_PASSWORD, --password-file F, or --password - (stdin); NEVER as an argument value)',
  '  store upgrade-kdf                    (master password: env ABX_PASSWORD or --password-file F; keeps a store.db.scrypt-backup)',
  '  robot <id> (--sites a,b | --sites-file F) [--fraction all|half|third|random|0.5] [--dwell-min MS --dwell-max MS]',
  '              [--block-media] [--accept-consent] [--no-scroll] [--no-shuffle] [--timeout MS]',
  '  workflow <id> --file W.json [--timeout MS]',
  '  abort <id>                           (abort a running robot/workflow)',
  '  workflows list | get <id> | delete <id> | export <id> [--out F] | import --file W.json [--name N]',
  '  workflows run <id> --profiles a,b [--auto-start] [--headless] [--stop-after] [--vars-file V.json] [--concurrency N] [--timeout MS] [--no-wait]',
  '  sync start --master ID --followers a,b | sync stop | sync status',
  '  layout tile --count N --screen WxH [--mode grid|overlap] [--ids a,b]',
  '  schedules list | add --file S.json | remove <id>',
  '  statuses list | add <name> | rename <from> <to> | remove <name>',
  '  extensions list | install (--zip P | --dir P) | verify <id> | remove <id>',
  '  audit [--verify] [--limit N]',
  '',
  'Secrets (API key, passwords, change-IP URL): prefer env vars or files. Every secret flag accepts --<name>-file F, and',
  '  "--<name>-file -" or "--<name> -" reads it from stdin. --key / --password / --old / --new / --token / --change-url VALUE on',
  '  the command line works but is visible in process listings and shell history (a warning is printed).',
  `API key: --key-file or ABX_API_KEY. URL: --url, ABX_API_URL, or ${DEFAULT_URL}. Non-loopback URLs are refused (exit 2) without --allow-remote.`,
  'Files written by the CLI (cookie/localStorage exports, bundles) are created exclusively (never overwritten unless --overwrite) with mode 0600;',
  '  on Windows modes are ignored, so the CLI tries to restrict the file to the current user with icacls (best effort).',
  'Exit codes: 0 ok, 1 error, 2 usage, 3 auth, 4 unreachable, 5 not found.',
].join('\n');

interface Parsed { pos: string[]; flags: Record<string, string | true> }
const BOOL_FLAGS = new Set(['json', 'headless', 'trash', 'help', 'only-working', 'block-media', 'accept-consent', 'no-scroll', 'no-shuffle', 'dry-run', 'remove', 'verify', 'start', 'allow-remote', 'overwrite', 'include-data', 'auto-start', 'stop-after', 'no-wait', 'all', 'no-secrets', 'no-state', 'include-trash', 'include-audit', 'deep', 'no-apply-secrets', 'allow-no-proxy', 'keep-open', 'screenshots', 'task-headless', 'share-proxies', 'spread-timezones', 'folders']);
/** Flags whose value is a secret: also accepted as --<name>-file F, or '-' for stdin. */
const SECRET_FLAGS = new Set(['key', 'password', 'old', 'new', 'token', 'change-url']);
const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|::1)$/i;

/** Best effort: restrict a freshly written secret file to the current user on Windows. Fixed args, no shell. */
function restrictWindowsAcl(path: string, user: string | undefined): boolean {
  if (!user || !/^[\w .\\@-]{1,104}$/.test(user)) return false;
  try { execFileSync('icacls', [path, '/inheritance:r', '/grant:r', `${user}:F`], { stdio: 'ignore', timeout: 10_000, windowsHide: true }); return true; } catch { return false; }
}

/** Write a file that may hold secrets: exclusive create (wx) unless overwrite, mode 0600, Windows ACL hardening. */
export function writeSecretFile(path: string, data: string, o: { overwrite?: boolean; platform?: string; user?: string; warn?: (s: string) => void } = {}): void {
  try { writeFileSync(path, data, { encoding: 'utf8', mode: 0o600, flag: o.overwrite ? 'w' : 'wx' }); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Refusing to overwrite existing file ${path} (use --overwrite)`);
    throw e;
  }
  if ((o.platform ?? process.platform) === 'win32') {
    const ok = restrictWindowsAcl(path, o.user ?? process.env.USERNAME);
    o.warn?.(`warning: file modes are ignored on Windows; ${ok ? 'restricted ' + path + ' to the current user with icacls' : 'could not restrict ' + path + ' (run icacls manually)'}. The file contains secrets.`);
  }
}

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

    let stdinCache: string | undefined;
    const readStdin = (): string => {
      if (stdinCache !== undefined) return '';
      try { stdinCache = (ctx.stdin ?? (() => readFileSync(0, 'utf8')))(); } catch { throw new UsageError('Cannot read secret from stdin'); }
      return stdinCache;
    };
    const rfile = (p: string): string => { try { return (ctx.fs?.readFile ?? ((q: string) => readFileSync(q, 'utf8')))(p); } catch { throw new UsageError(`Cannot read file: ${p}`); } };
    // Warn (never echo the value) for every secret passed on argv, including flags no command consumes (e.g. --token).
    for (const name of SECRET_FLAGS) {
      const v = flags[name];
      if (typeof v === 'string' && v !== '-') out.error(`warning: --${name} on the command line is visible in process listings and shell history; use --${name}-file, "--${name} -" (stdin) or an environment variable instead`);
    }
    /**
     * Secret resolution: --<name>-file F (or '-' = stdin), --<name> VALUE ('-' = stdin; VALUE warns because argv is
     * visible in process listings), then the env fallbacks. The value is never echoed.
     */
    const secret = (name: string, envNames: string[] = []): string | undefined => {
      if (!SECRET_FLAGS.has(name)) throw new Error(`not a secret flag: ${name}`);
      const strip = (v: string) => v.replace(/\r?\n$/, '');
      const f = str(flags, `${name}-file`);
      const v = str(flags, name);
      if (f !== undefined && v !== undefined) throw new UsageError(`Use either --${name} or --${name}-file`);
      if (f !== undefined) { const r = strip(f === '-' ? readStdin() : rfile(f)); if (!r) throw new UsageError(`--${name}-file is empty`); return r; }
      if (v !== undefined) {
        if (v === '-') { const r = strip(readStdin()); if (!r) throw new UsageError(`--${name} - read an empty value from stdin`); return r; }
        return v;
      }
      for (const e of envNames) if (env[e]) return env[e];
      return undefined;
    };

    let client = ctx.client;
    if (!client) {
      const key = secret('key', ['ABX_API_KEY']);
      if (!key) throw new UsageError('API key required: set ABX_API_KEY or pass --key-file (or --key - to read stdin)');
      const baseUrl = str(flags, 'url') ?? env.ABX_API_URL ?? DEFAULT_URL;
      let u: URL;
      try { u = new URL(baseUrl); } catch { throw new UsageError('Invalid --url'); }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UsageError('--url must be http(s)');
      if (!LOOPBACK.test(u.hostname.replace(/^\[|\]$/g, ''))) {
        if (flags['allow-remote'] !== true) throw new UsageError(`Refusing to send the API key to non-loopback host "${u.hostname}" (pass --allow-remote if you really mean it)`);
        out.error(`warning: sending the API key to remote host ${u.hostname}${u.protocol === 'http:' ? ' over plain http' : ''}`);
      }
      client = new ApiClient({ baseUrl, apiKey: key });
    }
    const json = flags.json === true;
    const emit = (data: unknown, human: (d: any) => string) => out.write(json ? JSON.stringify(redact(data), null, 2) : human(redact(data)));
    const need = (i: number) => { const v = pos[i]; if (!v) throw new UsageError('Missing argument'); return v; };
    const line = (p: any) => `${p.id}\t${p.name}${p.tags?.length ? `\t[${p.tags.join(',')}]` : ''}${p.deletedAt ? '\t(trashed)' : ''}`;
    const [cmd, sub] = pos;
    const fs: CliFs = ctx.fs ?? { readFile: (p) => readFileSync(p, 'utf8'), writeFile: (p, d) => writeSecretFile(p, d, { overwrite: flags.overwrite === true, platform: ctx.platform, warn: out.error }), readFileBase64: (p) => readFileSync(p).toString('base64') };
    /** Text from --file (or --<inline> when allowed). */
    const readText = (f: Record<string, string | true>, inline?: string): string => {
      const file = str(f, 'file'); const txt = inline ? str(f, inline) : undefined;
      if (file !== undefined && txt !== undefined) throw new UsageError(`Use either --file or --${inline}`);
      if (file !== undefined) { try { return fs.readFile(file); } catch { throw new UsageError(`Cannot read file: ${file}`); } }
      if (txt !== undefined) return txt;
      throw new UsageError(inline ? `--file or --${inline} is required` : '--file is required');
    };
    const parseJson = (t: string, what: string): Record<string, unknown> => {
      try { const v = JSON.parse(t); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch { /* fallthrough */ }
      throw new UsageError(`${what} file must contain a JSON object`);
    };
    const bundlePassword = (): string => {
      const pw = secret('password', ['ABX_BUNDLE_PASSWORD']);
      if (!pw) throw new UsageError('Bundle password required: set ABX_BUNDLE_PASSWORD or pass --password-file');
      return pw;
    };

    if (cmd === 'status') {
      emit(await client.status(), (d) => `ok=${d.ok} engine=${d.engine} running=${d.running}${d.kdf ? ` kdf=${d.kdf}` : ''}`);
    } else if (cmd === 'presets') {
      emit(await client.listPresets(), (d) => d.map((p: any) => `${p.default ? '*' : ' '} ${p.id}\t${p.label}\t${p.screen.width}x${p.screen.height}@${p.dpr}\t${p.cores} cores${p.laptop ? '\tlaptop' : ''}`).join('\n') || '(no presets)');
    } else if (cmd === 'profiles') {
      switch (sub) {
        case 'list': emit(await client.listProfiles({ trash: flags.trash === true }), (d) => d.map(line).join('\n') || '(no profiles)'); break;
        case 'get': emit(await client.getProfile(need(2)), (d) => JSON.stringify(d, null, 2)); break;
        case 'create': {
          const name = str(flags, 'name'); if (!name) throw new UsageError('--name is required');
          const preset = str(flags, 'preset');
          const osFlag = str(flags, 'os');
          const os = osFlag ?? 'windows';
          if (!['windows', 'macos', 'linux'].includes(os)) throw new UsageError('--os must be windows|macos|linux');
          const seedS = str(flags, 'seed');
          const seed = seedS !== undefined ? Number(seedS) : Math.floor(Math.random() * 2 ** 31);
          if (!Number.isFinite(seed)) throw new UsageError('--seed must be a number');
          // With --preset the server derives the OS (and a random seed) from the preset unless --os/--seed are given.
          const body: Record<string, unknown> = { name, fingerprint: preset
            ? { preset, ...(osFlag !== undefined ? { os } : {}), ...(seedS !== undefined ? { seed } : {}) }
            : { seed, os } };
          const color = str(flags, 'color'); if (color !== undefined) body.color = color;
          const wm = str(flags, 'window-mode'); if (wm !== undefined) body.windowMode = wm;
          const tags = str(flags, 'tags'); if (tags !== undefined) body.tags = csv(tags);
          const notes = str(flags, 'notes'); if (notes !== undefined) body.notes = notes;
          const group = str(flags, 'group'); if (group !== undefined) body.group = group;
          const status = str(flags, 'status'); if (status !== undefined) body.status = status;
          const sp = str(flags, 'start-pages'); if (sp !== undefined) body.startPages = csv(sp);
          const ex = str(flags, 'extensions'); if (ex !== undefined) body.extensions = csv(ex);
          emit(await client.createProfile(body), (d) => `created ${line(d)}`);
          break;
        }
        case 'update': {
          const id = need(2); const patch: Record<string, unknown> = {};
          const name = str(flags, 'name'); if (name !== undefined) patch.name = name;
          const tags = str(flags, 'tags'); if (tags !== undefined) patch.tags = csv(tags);
          const notes = str(flags, 'notes'); if (notes !== undefined) patch.notes = notes;
          const group = str(flags, 'group'); if (group !== undefined) patch.group = group;
          const color = str(flags, 'color'); if (color !== undefined) patch.color = color === 'none' ? null : color;
          const wm = str(flags, 'window-mode'); if (wm !== undefined) patch.windowMode = wm;
          const status = str(flags, 'status'); if (status !== undefined) patch.status = status === 'none' ? null : status;
          const sp = str(flags, 'start-pages'); if (sp !== undefined) patch.startPages = csv(sp);
          const ex = str(flags, 'extensions'); if (ex !== undefined) patch.extensions = csv(ex);
          if (!Object.keys(patch).length) throw new UsageError('Nothing to update (use --name/--tags/--notes/--group/--status/--start-pages/--extensions)');
          emit(await client.updateProfile(id, patch), (d) => `updated ${line(d)}`);
          break;
        }
        case 'trash': emit(await client.trashProfile(need(2)), () => 'trashed'); break;
        case 'restore': emit(await client.restoreProfile(need(2)), (d) => `restored ${line(d)}`); break;
        case 'purge': emit(await client.purgeProfile(need(2)), () => 'purged'); break;
        case 'import': {
          const map: Record<string, string | number> = {};
          for (const part of csv(str(flags, 'map') ?? '')) {
            const i = part.indexOf('=');
            if (i < 1) throw new UsageError('--map expects field=column pairs, e.g. name=0,proxy=Proxy');
            const v = part.slice(i + 1);
            map[part.slice(0, i)] = /^\d+$/.test(v) ? Number(v) : v;
          }
          const xl = str(flags, 'xlsx');
          if (xl !== undefined && str(flags, 'file') !== undefined) throw new UsageError('Use either --file or --xlsx');
          let src: Record<string, unknown>;
          if (xl !== undefined) {
            try { src = { xlsx: (fs.readFileBase64 ?? (() => { throw new Error('binary read unsupported'); }))(xl) }; } catch { throw new UsageError(`Cannot read file: ${xl}`); }
            const sh = str(flags, 'sheet'); if (sh !== undefined) src.sheet = sh;
          } else src = { text: readText(flags) };
          const body: Record<string, unknown> = { ...src, ...(Object.keys(map).length ? { columnMap: map } : {}) };
          const dl = str(flags, 'delimiter'); if (dl !== undefined) body.delimiter = dl === 'tab' ? '\t' : dl;
          const dn = str(flags, 'default-name'); if (dn !== undefined) body.defaultName = dn;
          if (flags['dry-run'] === true) body.dryRun = true;
          emit(await client.importProfiles(body), (d) => [`${d.dryRun ? 'would create' : 'created'} ${d.created.length}, errors ${d.errors.length}`, ...d.errors.map((e: any) => `  line ${e.line}: ${e.message}`)].join('\n'));
          break;
        }
        case 'from-template': {
          const t = str(flags, 'template'); if (!t) throw new UsageError('--template is required');
          const body: Record<string, unknown> = { templateId: t };
          const count = str(flags, 'count'); if (count !== undefined) body.count = Number(count);
          const name = str(flags, 'name'); if (name !== undefined) body.name = name;
          const first = str(flags, 'first'); if (first !== undefined) body.startCount = Number(first);
          for (const k of ['login', 'email', 'os']) { const v = str(flags, k); if (v !== undefined) body[k] = v; }
          emit(await client.fromTemplate(body), (d) => [`created ${d.created.length}`, ...d.created.map((c: any) => `  ${c.id}\t${c.name}`), ...d.errors.map((e: any) => `  #${e.index}: ${e.message}`)].join('\n'));
          break;
        }
        case 'bulk-country': {
          const act = pos[2];
          const inputBody = (): Record<string, unknown> => {
            const spec = str(flags, 'countries'); if (!spec) throw new UsageError('--countries is required, e.g. --countries US=5,CA=5,GB=3');
            const countries = csv(spec).map((part) => {
              const m = /^([A-Za-z]{2})\s*[=:]\s*(\d{1,4})$/.exec(part);
              if (!m) throw new UsageError(`Bad --countries entry "${part}" (expected CC=count, e.g. US=5)`);
              return { code: m[1]!.toUpperCase(), count: Number(m[2]) };
            });
            const body: Record<string, unknown> = { countries };
            const nt = str(flags, 'name-template'); if (nt !== undefined) body.nameTemplate = nt;
            for (const [flag, key] of [['pad', 'pad'], ['start-at', 'startAt']] as const) { const v = str(flags, flag); if (v !== undefined) { if (!/^\d+$/.test(v)) throw new UsageError(`--${flag} must be a number`); body[key] = Number(v); } }
            const pf = str(flags, 'personas-file'), pl = str(flags, 'personas');
            if (pf !== undefined && pl !== undefined) throw new UsageError('Use either --personas or --personas-file');
            if (pf !== undefined) body.personas = rfile(pf).split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
            else if (pl !== undefined) body.personas = csv(pl);
            const tpl = str(flags, 'template'); if (tpl !== undefined) body.baseTemplateId = tpl;
            const os = str(flags, 'os'); if (os !== undefined) body.os = os;
            const pr = str(flags, 'preset'); if (pr !== undefined) body.preset = pr;
            const fp = str(flags, 'folder-parent'); if (fp !== undefined) body.folderParent = fp;
            if (flags.folders === true) body.createFolders = true;
            if (flags['spread-timezones'] === true) body.spreadTimezones = true;
            if (flags['allow-no-proxy'] === true) body.allowNoProxy = true;
            if (flags['share-proxies'] === true) body.shareProxies = true;
            return body;
          };
          const ipText = (r: any) => (r.ipStatus === 'duplicate' ? `DUPLICATE IP (with ${(r.sharedWith ?? []).join(', ')})` : r.ipStatus === 'unique' ? 'unique IP' : r.ipStatus === 'shared' ? 'shared proxy (by choice)' : 'IP not checked');
          if (act === 'plan') {
            emit(await client.bulkCountryPlan(inputBody()), (d) => [
              ...d.rows.map((r: any) => `${r.status === 'refused' ? 'REFUSED' : r.status === 'no_proxy' ? 'NO PROXY' : 'ready'}${TAB}${r.name}${TAB}${r.country}${TAB}${r.persona ?? '-'}${TAB}${r.proxy ? r.proxy.label + (r.proxy.shared ? ' (SHARED)' : '') : '-'}${TAB}${r.locale.timezone} ${r.locale.languages.join(',')}${r.reason ? TAB + r.reason : ''}`),
              `${d.summary.ready} ready, ${d.summary.noProxy} without proxy, ${d.summary.refused} refused`, ...d.warnings.map((w: any) => 'warning: ' + w.message)].join(NL));
          } else if (act === 'create') {
            const body = inputBody(); if (flags.verify === true) body.verify = true;
            const d = await client.bulkCountryCreate(body);
            emit(d, (x) => [`batch ${x.batchId}: created ${x.created} of ${x.requested} (${x.refused} refused, ${x.failed} failed)`,
              ...x.results.map((r: any) => `${r.status}${TAB}${r.name}${TAB}${r.country}${TAB}${r.proxyLabel ?? '-'}${TAB}${ipText(r)}${r.countryStatus ? TAB + 'country ' + r.countryStatus + (r.exitCountry ? ' (' + r.exitCountry + ')' : '') : ''}${r.error ? TAB + r.error : r.reason ? TAB + r.reason : ''}`),
              ...x.warnings.map((w: string) => 'warning: ' + w)].join(NL));
            return d.created > 0 ? EXIT.OK : EXIT.ERROR;
          } else if (act === 'verify') {
            const sel: Record<string, unknown> = {};
            const pr = str(flags, 'profiles'), bt = str(flags, 'batch');
            if (pr !== undefined) sel.profileIds = csv(pr); if (bt !== undefined) sel.batchId = bt; if (flags.all === true) sel.all = true;
            if (Object.keys(sel).length !== 1) throw new UsageError('Give exactly one of --profiles a,b | --batch ID | --all');
            const d = await client.bulkCountryVerify(sel);
            emit(d, (x) => x.results.map((r: any) => `${r.countryStatus.toUpperCase()}${TAB}${r.name}${TAB}intended ${r.country ?? '-'}${TAB}exit ${r.exitCountry ?? '-'} ${r.exitIp ?? ''}${TAB}${ipText(r)}${r.error && r.error !== 'no_intended_country' ? TAB + r.error : ''}`).join(NL) || '(nothing to verify)');
            return d.results.some((r: any) => r.countryStatus === 'mismatch' || r.ipStatus === 'duplicate') ? EXIT.ERROR : EXIT.OK;
          } else if (act === 'status') {
            emit(await client.bulkCountryStatus(str(flags, 'batch')), (d) => d.profiles.map((p: any) => `${p.name}${TAB}${p.country}${TAB}${p.verify ? p.verify.countryStatus + ' / ' + p.verify.ipStatus : 'unchecked'}${TAB}${p.proxyLabel ?? (p.noProxy ? 'no proxy' : '-')}`).join(NL) || '(none)');
          } else if (act === 'countries') {
            emit(await client.bulkCountryCountries(), (d) => d.countries.map((c: any) => `${c.code}${TAB}${c.name}${TAB}${c.timezones[0]}${TAB}${c.acceptLanguage}${TAB}proxies ${c.proxies.unused}/${c.proxies.labelled} unused`).join(NL));
          } else throw new UsageError('Usage: profiles bulk-country plan|create|verify|status|countries');
          break;
        }
        case 'quick': {
          const body: Record<string, unknown> = {};
          const name = str(flags, 'name'); if (name !== undefined) body.name = name;
          const os = str(flags, 'os'); if (os !== undefined) body.os = os;
          const px = str(flags, 'proxy'); if (px !== undefined) body.proxy = px;
          if (flags.start === true) body.start = true;
          if (flags.headless === true) body.headless = true;
          emit(await client.quickProfile(body), (d) => `quick ${line(d.profile)}${d.run ? `\tws=${d.run.wsEndpoint}` : ''}`);
          break;
        }
        case 'save-regular': emit(await client.saveRegular(need(2), str(flags, 'name')), (d) => `saved ${line(d)}`); break;
        case 'password': {
          const id = need(2);
          const oldPw = secret('old', ['ABX_PROFILE_PASSWORD']);
          const body: Record<string, unknown> = {};
          if (oldPw !== undefined) body.oldPassword = oldPw;
          if (flags.remove === true) body.remove = true;
          else {
            const nw = secret('new', ['ABX_PROFILE_NEW_PASSWORD']);
            if (nw === undefined) throw new UsageError('--new-file (or ABX_PROFILE_NEW_PASSWORD) or --remove is required');
            body.newPassword = nw;
          }
          emit(await client.setPassword(id, body), (d) => (d.passwordProtected ? 'password set' : 'password removed'));
          break;
        }
        default: throw new UsageError(`Unknown profiles subcommand: ${sub ?? '(none)'}`);
      }
    } else if (cmd === 'start') {
      emit(await client.startProfile(need(1), { headless: flags.headless === true, password: secret('password', ['ABX_PROFILE_PASSWORD']) }), (d) => `started pid=${d.pid} port=${d.port} ws=${d.wsEndpoint}`);
    } else if (cmd === 'stop') {
      emit(await client.stopProfile(need(1)), (d) => (d.wasRunning ? 'stopped' : 'was not running'));
    } else if (cmd === 'state') {
      emit(await client.profileState(need(1)), (d) => JSON.stringify(d));
    } else if (cmd === 'proxies') {
      if (sub === 'parse') {
        emit(await client.parseProxies(readText(flags, 'text')), (d) => [`${d.proxies.length} valid, ${d.errors.length} invalid`, ...d.proxies.map((x: any) => `  line ${x.line}\t${x.proxy.type}://${x.proxy.host}:${x.proxy.port}`), ...d.errors.map((e: any) => `  line ${e.line}: ${e.error}`)].join('\n'));
      } else if (sub === 'check') {
        const px = str(flags, 'proxy');
        const list = px !== undefined ? [px] : readText(flags, 'text').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
        const body: Record<string, unknown> = { proxies: list };
        const c = str(flags, 'concurrency'); if (c !== undefined) body.concurrency = Number(c);
        const t = str(flags, 'timeout'); if (t !== undefined) body.timeoutMs = Number(t);
        emit(await client.checkProxies(body), (d) => d.results.map((r: any) => `${r.index}\t${r.ok ? 'OK ' : 'ERR'}\t${r.ok ? `${r.latencyMs}ms ${r.exitIp ?? ''} ${r.country ?? ''}` : r.error}`).join('\n'));
      } else if (sub === 'change-ip') {
        const rid = str(flags, 'rotation'), pid = str(flags, 'profile');
        if ((rid === undefined) === (pid === undefined)) throw new UsageError('Provide exactly one of --rotation or --profile');
        emit(await client.changeIp(rid !== undefined ? { rotationId: rid } : { profileId: pid }), (d) => `change-IP ok (HTTP ${d.status})`);
      } else if (sub === 'assign') {
        const ids = str(flags, 'ids'); if (!ids) throw new UsageError('--ids is required');
        const proxies = readText(flags, 'text').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
        const body: Record<string, unknown> = { profileIds: csv(ids), proxies, mode: str(flags, 'mode') ?? 'everyN' };
        const n = str(flags, 'n'); if (n !== undefined) body.n = Number(n);
        if (flags['only-working'] === true) body.onlyWorking = true;
        emit(await client.assignProxies(body), (d) => `assigned ${d.assigned.length}, unassigned ${d.unassigned.length}, missing ${d.missing.length}`);
      } else throw new UsageError(`Unknown proxies subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'settings') {
      if (sub === 'get') emit(await client.getSettings(), (d) => [`oneByOne: ${d.oneByOne}`, `trashRetentionDays: ${d.trashRetentionDays}${d.trashRetentionDays === 0 ? ' (never expire)' : ''}`, `allowPrivateChangeIp: ${d.allowPrivateChangeIp} (operator-level, read-only)`].join('\n'));
      else if (sub === 'set') {
        const body: Record<string, unknown> = {};
        const ob = str(flags, 'one-by-one');
        if (ob !== undefined) {
          if (!['on', 'true', '1', 'off', 'false', '0'].includes(ob.toLowerCase())) throw new UsageError('--one-by-one must be on|off');
          body.oneByOne = ['on', 'true', '1'].includes(ob.toLowerCase());
        }
        const td = str(flags, 'trash-days');
        if (td !== undefined) { if (!/^\d+$/.test(td)) throw new UsageError('--trash-days must be a whole number (0 = never)'); body.trashRetentionDays = Number(td); }
        if (!Object.keys(body).length) throw new UsageError('Nothing to set (use --one-by-one and/or --trash-days)');
        emit(await client.setSettings(body), (d) => `oneByOne: ${d.oneByOne}\ntrashRetentionDays: ${d.trashRetentionDays}`);
      } else throw new UsageError(`Unknown settings subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'rotations') {
      if (sub === 'list') emit(await client.listRotations(), (d) => d.map((r: any) => `${r.id}\t${r.profileId ? 'profile ' + r.profileId : 'proxy ' + r.proxy.host + ':' + r.proxy.port}\t${r.changeIpUrl}\t${r.intervalSec ? r.intervalSec + 's' : 'manual'}\t${r.lastResult ? (r.lastResult.ok ? 'last ok' : 'last ' + r.lastResult.error) : '-'}`).join('\n') || '(no rotations)');
      else if (sub === 'add') {
        const url = secret('change-url', ['ABX_CHANGE_IP_URL']);
        if (!url) throw new UsageError('change-IP URL required: set ABX_CHANGE_IP_URL or pass --change-url-file');
        const pf = str(flags, 'profile'), px = str(flags, 'proxy');
        if ((pf === undefined) === (px === undefined)) throw new UsageError('Provide exactly one of --profile or --proxy');
        const body: Record<string, unknown> = { changeIpUrl: url };
        if (pf !== undefined) body.profileId = pf;
        else {
          const m = /^(?:\[([^\]]+)\]|([^:\s]+)):(\d{1,5})$/.exec(px!);
          if (!m) throw new UsageError('--proxy expects host:port');
          body.proxy = { host: m[1] ?? m[2], port: Number(m[3]) };
        }
        const iv = str(flags, 'interval'); if (iv !== undefined) body.intervalSec = Number(iv);
        emit(await client.addRotation(body), (d) => `added rotation ${d.id} (${d.changeIpUrl})`);
      } else if (sub === 'remove') emit(await client.removeRotation(need(2)), () => 'removed');
      else throw new UsageError(`Unknown rotations subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'localstorage') {
      if (sub === 'export') {
        const origins = str(flags, 'origins'); if (!origins) throw new UsageError('--origins is required (comma-separated)');
        const d = await client.exportLocalStorage(need(2), csv(origins));
        const outFile = str(flags, 'out');
        if (outFile) { fs.writeFile(outFile, JSON.stringify(d.entries, null, 2)); out.write(`wrote ${d.count} item(s) from ${d.entries.length} origin(s) to ${outFile}`); }
        else out.write(JSON.stringify(json ? d : d.entries, null, 2)); // raw data on purpose: this is the export
      } else if (sub === 'import') {
        let v: unknown;
        try { v = JSON.parse(readText(flags)); } catch (e) { if (e instanceof UsageError) throw e; throw new UsageError('localStorage file must be JSON'); }
        const entries = Array.isArray(v) ? v : (v && typeof v === 'object' ? (v as any).entries : undefined);
        if (!Array.isArray(entries)) throw new UsageError('localStorage file must be an array of {origin, items} or {"entries": [...]}');
        emit(await client.importLocalStorage(need(2), { entries }), (d) => `imported ${d.imported} item(s) into ${d.origins} origin(s)`);
      } else throw new UsageError(`Unknown localstorage subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'templates') {
      if (sub === 'list') emit(await client.listTemplates(), (d) => d.map((t: any) => `${t.id}\t${t.name}\t${t.namePattern ?? ''}`).join('\n') || '(no templates)');
      else if (sub === 'create') emit(await client.createTemplate(parseJson(readText(flags), 'template')), (d) => `created template ${d.id}\t${d.name}`);
      else if (sub === 'delete') emit(await client.deleteTemplate(need(2)), () => 'deleted');
      else throw new UsageError(`Unknown templates subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'cookies') {
      if (sub === 'export') {
        const d = await client.exportCookies(need(2), str(flags, 'format') ?? 'json');
        const outFile = str(flags, 'out');
        if (outFile) { fs.writeFile(outFile, d.data); out.write(`wrote ${d.count} cookies to ${outFile}`); }
        else out.write(json ? JSON.stringify(d, null, 2) : d.data); // raw data on purpose: this is the export
      } else if (sub === 'import') {
        const body: Record<string, unknown> = { data: readText(flags) };
        const f = str(flags, 'format'); if (f !== undefined) body.format = f;
        const dom = str(flags, 'domain'); if (dom !== undefined) body.defaultDomain = dom;
        emit(await client.importCookies(need(2), body), (d) => `imported ${d.imported} cookies`);
      } else throw new UsageError(`Unknown cookies subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'history') {
      const q: Record<string, string | undefined> = { profileId: str(flags, 'profile'), action: str(flags, 'action'), user: str(flags, 'user'), from: str(flags, 'from'), to: str(flags, 'to'), limit: str(flags, 'limit') };
      emit(await client.history(q), (d) => d.events.map((e: any) => `${new Date(e.ts).toISOString()}\t${e.profileId}\t${e.action}\t${e.user}`).join('\n') || '(no events)');
    } else if (cmd === 'bundle') {
      if (sub === 'export') {
        const ids = str(flags, 'ids'); if (!ids) throw new UsageError('--ids is required');
        const outFile = str(flags, 'out'); if (!outFile) throw new UsageError('--out is required');
        const d = await client.exportBundle({ ids: csv(ids), password: bundlePassword() });
        fs.writeFile(outFile, d.bundle);
        out.write(`exported ${d.profiles} profile(s) to ${outFile}`);
      } else if (sub === 'import') {
        emit(await client.importBundle({ bundle: readText(flags).trim(), password: bundlePassword() }), (d) => `imported ${d.created.length}, errors ${d.errors.length}`);
      } else throw new UsageError(`Unknown bundle subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'vault') {
      const vline = (p: any) => `${p.id}\t${p.enabled ? 'vault on' : 'vault off'}${p.explicit === null ? ' (global)' : ''}\t${p.sealed ? `sealed ${p.sealedBytes}B` : 'not sealed'}${p.open ? '\topen' : ''}`;
      if (sub === 'status') emit(await client.vaultStatus(), (d) => [`global: ${d.global ? 'on' : 'off'}`, ...d.profiles.map(vline), ...d.needsAttention.map((n: any) => `NEEDS ATTENTION ${n.id}: ${n.reason}`)].join('\n'));
      else if (sub === 'enable' || sub === 'disable' || sub === 'follow-global') {
        const en = sub === 'enable' ? true : sub === 'disable' ? false : null;
        emit(await client.setProfileVault(need(2), en), (d) => `vault ${vline(d)}`);
      } else if (sub === 'global') {
        const v = need(2);
        if (v !== 'on' && v !== 'off') throw new UsageError('vault global expects on|off');
        emit(await client.setVaultGlobal(v === 'on'), (d) => `global vault: ${d.global ? 'on' : 'off'}`);
      } else throw new UsageError(`Unknown vault subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'sessions') {
      if (sub === 'export') {
        const ids = str(flags, 'ids'); if (!ids) throw new UsageError('--ids is required');
        const file = str(flags, 'file'); if (!file) throw new UsageError('--file is required');
        const body: Record<string, unknown> = { ids: csv(ids), path: resolvePath(file), password: bundlePassword(), includeData: flags['include-data'] === true };
        const mb = str(flags, 'max-mb'); if (mb !== undefined) { if (!/^\d+$/.test(mb)) throw new UsageError('--max-mb must be a whole number'); body.maxMBPerProfile = Number(mb); }
        const ov = str(flags, 'oversize'); if (ov !== undefined) { if (ov !== 'error' && ov !== 'skip') throw new UsageError('--oversize must be error|skip'); body.oversize = ov; }
        if (flags.overwrite === true) body.overwrite = true;
        emit(await client.exportSessions(body), (d) => [`exported ${d.profiles} profile(s) (${d.withData.length} with browser data, ${d.bytes} bytes) to ${d.path}`, ...d.skipped.map((x: any) => `  skipped ${x.id}: ${x.reason}`)].join('\n'));
      } else if (sub === 'import') {
        const file = str(flags, 'file'); if (!file) throw new UsageError('--file is required');
        emit(await client.importSessions({ path: resolvePath(file), password: bundlePassword() }), (d) => [`imported ${d.created.length}, errors ${d.errors.length}`, ...d.created.map((c: any) => `  ${c.id}\t${c.name}${c.dataRestored ? '\t(data restored)' : ''}`), ...d.errors.map((e: any) => `  ${e.sourceId}: ${e.message}`)].join('\n'));
      } else throw new UsageError(`Unknown sessions subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'migrate') {
      const pwArg = flags.password;
      if (typeof pwArg === 'string' && pwArg !== '-') throw new UsageError('The passphrase must not be passed as an argument: use ABX_MOVE_PASSWORD, --password-file F or --password - (stdin)');
      const movePassword = (): string => {
        const pw = secret('password', ['ABX_MOVE_PASSWORD']);
        if (!pw) throw new UsageError('Passphrase required: set ABX_MOVE_PASSWORD, pass --password-file F, or --password - (stdin)');
        return pw;
      };
      const file = () => { const f = str(flags, 'file'); if (!f) throw new UsageError('--file is required'); return f; };
      if (sub === 'export') {
        const ids = str(flags, 'ids');
        if ((ids === undefined) === (flags.all !== true)) throw new UsageError('Give either --ids a,b or --all');
        const body: Record<string, unknown> = { path: file(), password: movePassword(), wait: true, ...(ids ? { ids: csv(ids) } : { all: true }) };
        if (flags['no-secrets'] === true) body.includeSecrets = false;
        if (flags['no-state'] === true) body.includeState = false;
        if (flags['include-trash'] === true) body.includeTrash = true;
        if (flags['include-audit'] === true) body.includeAudit = true;
        if (flags.overwrite === true) body.overwrite = true;
        const gb = str(flags, 'max-gb'); if (gb !== undefined) { if (!/^\d+$/.test(gb)) throw new UsageError('--max-gb must be a whole number'); body.maxGB = Number(gb); }
        emit(await client.request('POST', '/v1/migrate/export', body), (d) => [`exported ${d.profiles} profile(s), ${d.bytes} bytes to ${d.path}`, d.secrets ? `  cookies ${d.secrets.cookies}, passwords ${d.secrets.passwords} (skipped: ${d.secrets.skippedCookies} cookies, ${d.secrets.skippedPasswords} passwords)` : '  no cookies/passwords included', ...(d.warnings ?? []).map((w: string) => `  warning: ${w}`)].join(NL));
      } else if (sub === 'inspect') {
        emit(await client.request('POST', '/v1/migrate/inspect', { path: file(), password: movePassword(), ...(flags.deep === true ? { deep: true } : {}) }), (d) => [`move file from ${d.createdAt} (app ${d.appVersion}), verified: ${d.verified}`, ...d.profiles.map((p: any) => `  ${p.id}\t${p.name}${p.vaulted ? '\t(vault)' : ''}${p.secrets ? `\tcookies ${p.secrets.cookies}, passwords ${p.secrets.passwords}` : ''}`), ...(d.warnings ?? []).map((w: string) => `  warning: ${w}`)].join(NL));
      } else if (sub === 'import') {
        const st = str(flags, 'state');
        const all = ['templates', 'workflows', 'schedules', 'proxyLibrary', 'statuses', 'accounts', 'extensions'];
        const names = st === undefined ? [] : st === 'all' ? all : csv(st);
        for (const n of names) if (!all.includes(n)) throw new UsageError(`Unknown --state item: ${n}`);
        const pr = str(flags, 'profiles');
        const body = { path: file(), password: movePassword(), mode: 'merge', wait: true, options: { profiles: pr ? csv(pr) : 'all', state: Object.fromEntries(names.map((n) => [n, true])), ...(flags['no-apply-secrets'] === true ? { applySecrets: false } : {}) } };
        emit(await client.request('POST', '/v1/migrate/import', body), (d) => [...d.profiles.map((p: any) => `  ${p.status}\t${p.sourceId} -> ${p.newId ?? '-'}\t${p.newName ?? p.name}${p.error ? ' (' + p.error + ')' : ''}${p.warnings?.length ? ' [' + p.warnings.length + ' warning(s)]' : ''}`), ...(d.warnings ?? []).map((w: string) => `  warning: ${w}`)].join(NL));
      } else if (sub === 'status') {
        emit(await client.request('GET', '/v1/migrate/status'), (d) => `${d.phase}${d.busy ? ` (${d.profilesDone}/${d.profilesTotal})` : ''}${d.error ? ': ' + d.error : ''}`);
      } else if (sub === 'abort') {
        emit(await client.request('POST', '/v1/migrate/abort', {}), (d) => (d.aborted ? 'aborting' : 'nothing is running'));
      } else throw new UsageError(`Unknown migrate subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'store') {
      if (sub !== 'upgrade-kdf') throw new UsageError(`Unknown store subcommand: ${sub ?? '(none)'}`);
      const pw = secret('password', ['ABX_PASSWORD']);
      if (!pw) throw new UsageError('Master password required: set ABX_PASSWORD or pass --password-file');
      emit(await client.upgradeKdf(pw), (d) => (d.upgraded ? `upgraded to ${d.kdf}${d.backup ? ` (backup: ${d.backup})` : ''}` : `already ${d.kdf}`));
    } else if (cmd === 'robot') {
      const id = need(1);
      const sitesFile = str(flags, 'sites-file');
      const sites = str(flags, 'sites') !== undefined ? csv(str(flags, 'sites')!) : sitesFile !== undefined ? fs.readFile(sitesFile).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) : undefined;
      if (!sites?.length) throw new UsageError('--sites or --sites-file is required');
      const body: Record<string, unknown> = { sites };
      const fr = str(flags, 'fraction'); if (fr !== undefined) body.fractionMode = /^[\d.]+$/.test(fr) ? Number(fr) : fr;
      const dmin = str(flags, 'dwell-min'), dmax = str(flags, 'dwell-max');
      if (dmin !== undefined || dmax !== undefined) body.dwellMs = { min: Number(dmin ?? dmax), max: Number(dmax ?? dmin) };
      if (flags['block-media'] === true) body.blockMedia = true;
      if (flags['accept-consent'] === true) body.acceptConsent = true;
      if (flags['no-scroll'] === true) body.scroll = false;
      if (flags['no-shuffle'] === true) body.shuffle = false;
      const to = str(flags, 'timeout'); if (to !== undefined) body.timeoutMs = Number(to);
      emit(await client.robot(id, body), (d) => [`visited ${d.visited}, ok ${d.ok}, failed ${d.failed}${d.aborted ? ' (aborted)' : ''}`, ...d.results.map((r: any) => `  ${r.ok ? 'OK ' : 'ERR'}\t${r.site}${r.error ? '\t' + r.error : ''}`)].join('\n'));
    } else if (cmd === 'workflow') {
      const body: Record<string, unknown> = { workflow: parseJson(readText(flags), 'workflow') };
      const to = str(flags, 'timeout'); if (to !== undefined) body.timeoutMs = Number(to);
      emit(await client.workflow(need(1), body), (d) => [`${d.ok ? 'ok' : 'FAILED'}${d.aborted ? ' (aborted)' : ''} in ${d.durationMs}ms${d.error ? ': ' + d.error : ''}`, ...d.logs.map((l: any) => `  ${l.path}\t${l.type}\t${l.status}${l.message ? '\t' + l.message : ''}`)].join('\n'));
    } else if (cmd === 'abort') {
      emit(await client.abortRun(need(1)), (d) => (d.wasBusy ? 'aborting' : 'nothing was running'));
    } else if (cmd === 'task') {
      const promptText = (): string => {
        const f = str(flags, 'file');
        if (f !== undefined) return rfile(f).trim();
        const t = pos.slice(2).join(' ').trim();
        if (!t) throw new UsageError('A prompt is required (words after the subcommand, or --file F)');
        return t;
      };
      const eng = str(flags, 'engine');
      if (eng !== undefined && !['google', 'bing', 'duckduckgo'].includes(eng)) throw new UsageError('--engine must be google|bing|duckduckgo');
      const showRun = (d: any) => [`run ${d.id}: ${d.status}  (${Object.entries(d.counts).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ')})`, ...d.profiles.map((p: any) => `  ${p.profileId}${TAB}${p.name}${TAB}${p.status}${TAB}${p.stepIndex}/${p.stepTotal}${p.reason ? TAB + p.reason.message : ''}${p.needsHuman ? TAB + 'NEEDS YOU: ' + p.needsHuman.reason : ''}`)].join(NL);
      if (sub === 'plan') {
        emit(await client.taskPlan({ prompt: promptText(), ...(eng ? { engine: eng } : {}) }), (d) => d.ok
          ? [...d.plan.map((l: any, i: number) => `${String(i + 1).padStart(2)}. ${'  '.repeat(l.depth)}${l.text}`), `estimated ${d.estimate.minSec}-${d.estimate.maxSec} s per profile`, ...d.warnings.map((w: string) => 'warning: ' + w)].join(NL)
          : ['The prompt was not understood:', ...d.errors.map((e: any) => `  - ${e.message}`)].join(NL));
        return EXIT.OK;
      } else if (sub === 'run') {
        const profiles = str(flags, 'profiles');
        if (!profiles) throw new UsageError('--profiles a,b is required');
        const o: Record<string, unknown> = {};
        const nn = (k: string) => { const v = str(flags, k); if (v === undefined) return undefined; const x = Number(v); if (!Number.isFinite(x)) throw new UsageError(`--${k} must be a number`); return x; };
        const mc = nn('concurrent'); if (mc !== undefined) o.maxConcurrent = mc;
        const smin = nn('start-min'), smax = nn('start-max');
        if (smin !== undefined || smax !== undefined) o.startDelay = { minSec: smin ?? 0, maxSec: smax ?? smin ?? 0 };
        const pace = str(flags, 'pace'); if (pace !== undefined) o.actionPace = pace;
        const tr = nn('typo-rate'); if (tr !== undefined) o.typoRate = tr;
        const tc = nn('time-cap'); if (tc !== undefined) o.timeCapMin = tc;
        if (flags['allow-no-proxy'] === true) o.allowNoProxy = true;
        if (flags['keep-open'] === true) o.keepOpen = true;
        if (flags.headless === true) o.headless = true;
        if (flags.screenshots === true) o.screenshots = true;
        const started = await client.taskRun({ prompt: promptText(), ...(eng ? { engine: eng } : {}), profileIds: csv(profiles), options: o });
        if (flags['no-wait'] === true) { emit(started, showRun); return EXIT.OK; }
        let cur = started; let shown = '';
        for (;;) {
          if (cur.status === 'finished' || cur.status === 'aborted') break;
          const line = showRun(cur);
          if (!json && line !== shown) { out.write(line); shown = line; }
          await new Promise((r) => setTimeout(r, Number(env.ABX_POLL_MS) || 3000));
          cur = await client.taskStatus(started.id);
        }
        emit(cur, showRun);
        return cur.counts.failed > 0 ? EXIT.ERROR : EXIT.OK;
      } else if (sub === 'status') {
        emit(await client.taskStatus(need(2)), showRun);
      } else if (sub === 'abort' || sub === 'pause' || sub === 'resume') {
        const pr = str(flags, 'profile');
        emit(await client.taskControl(need(2), sub, pr), showRun);
      } else throw new UsageError(`Unknown task subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'sync') {
      if (sub === 'start') {
        const master = str(flags, 'master'), fo = str(flags, 'followers');
        if (!master || !fo) throw new UsageError('--master and --followers are required');
        emit(await client.syncStart({ master, followers: csv(fo) }), (d) => `sync started: master ${d.master}, ${d.followers.length} follower(s)`);
      } else if (sub === 'stop') emit(await client.syncStop(), (d) => (d.wasRunning ? 'sync stopped' : 'no sync was running'));
      else if (sub === 'status') emit(await client.syncStatus(), (d) => (d.running ? `running: master ${d.master}, followers ${d.followers.join(',')}` : 'not running'));
      else throw new UsageError(`Unknown sync subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'layout') {
      if (sub !== 'tile') throw new UsageError(`Unknown layout subcommand: ${sub ?? '(none)'}`);
      const m = /^(\d+)x(\d+)$/.exec(str(flags, 'screen') ?? '');
      if (!m) throw new UsageError('--screen WxH is required (e.g. 1920x1080)');
      const body: Record<string, unknown> = { screen: { width: Number(m[1]), height: Number(m[2]) } };
      const count = str(flags, 'count'); if (count !== undefined) body.count = Number(count);
      const mode = str(flags, 'mode'); if (mode !== undefined) body.mode = mode;
      const ids = str(flags, 'ids'); if (ids !== undefined) body.profileIds = csv(ids);
      if (count === undefined && ids === undefined) throw new UsageError('--count or --ids is required');
      emit(await client.layoutTile(body), (d) => `${d.rects.length} window(s), applied ${d.applied}\n` + d.rects.map((r: any) => `  ${r.x},${r.y} ${r.width}x${r.height}`).join('\n'));
    } else if (cmd === 'workflows') {
      if (sub === 'list') emit(await client.listWorkflows(), (d) => d.map((w: any) => `${w.id}${TAB}${w.name}${TAB}${w.stepCount} step(s)`).join(NL) || '(no workflows)');
      else if (sub === 'get') emit(await client.getWorkflow(need(2)), (d) => JSON.stringify(d, null, 2));
      else if (sub === 'delete') emit(await client.deleteWorkflow(need(2)), () => 'deleted');
      else if (sub === 'export') {
        const w = await client.getWorkflow(need(2));
        const doc = { name: w.name, description: w.description, vars: w.vars, steps: w.steps };
        const outFile = str(flags, 'out');
        if (outFile !== undefined) { fs.writeFile(outFile, JSON.stringify(doc, null, 2)); out.write(`exported to ${outFile}`); }
        else out.write(JSON.stringify(redact(doc), null, 2));
      } else if (sub === 'import') {
        const doc = parseJson(readText(flags), 'workflow');
        const nm = str(flags, 'name'); if (nm !== undefined) doc.name = nm;
        emit(await client.saveWorkflow(doc), (d) => `imported ${d.id}	${d.name}`);
      } else if (sub === 'run') {
        const profiles = str(flags, 'profiles');
        if (!profiles) throw new UsageError('--profiles a,b is required');
        const body: Record<string, unknown> = { kind: 'workflow', workflowId: need(2), profileIds: csv(profiles), source: 'cli', autoStart: flags['auto-start'] === true, headless: flags.headless === true, stopAfter: flags['stop-after'] === true };
        const vf = str(flags, 'vars-file'); if (vf !== undefined) body.vars = parseJson(rfile(vf), 'vars');
        const c = str(flags, 'concurrency'); if (c !== undefined) body.concurrency = Number(c);
        const t = str(flags, 'timeout'); if (t !== undefined) body.timeoutMs = Number(t);
        const started = await client.startRuns(body);
        if (flags['no-wait'] === true) { emit(started, (d) => d.runs.map((r: any) => `${r.id}${TAB}${r.profileId}${TAB}${r.status}`).join(NL)); return EXIT.OK; }
        const done: any[] = [];
        for (const r of started.runs) {
          let cur: any = r;
          for (let i = 0; i < 7200 && ['queued', 'running'].includes(cur.status); i++) { await new Promise((x) => setTimeout(x, ctx.env?.ABX_POLL_MS ? Number(ctx.env.ABX_POLL_MS) : 1000)); cur = await client.getRun(r.id); }
          done.push(cur);
        }
        emit(done, (d) => d.map((r: any) => `${r.id}${TAB}${r.profileId}${TAB}${r.status}${r.error ? TAB + r.error : ''}`).join(NL));
        return done.every((r) => r.status === 'ok') ? EXIT.OK : EXIT.ERROR;
      } else throw new UsageError(`Unknown workflows subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'schedules') {
      if (sub === 'list') emit(await client.listSchedules(), (d) => d.map((s: any) => `${s.id}\t${s.task.type}\t${s.task.profileId}\t${JSON.stringify(s.schedule)}\t${s.nextRunAt ? new Date(s.nextRunAt).toISOString() : '-'}`).join('\n') || '(no schedules)');
      else if (sub === 'add') emit(await client.addSchedule(parseJson(readText(flags), 'schedule')), (d) => `scheduled ${d.id}`);
      else if (sub === 'remove') emit(await client.removeSchedule(need(2)), () => 'removed');
      else throw new UsageError(`Unknown schedules subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'statuses') {
      if (sub === 'list') emit(await client.listStatuses(), (d) => d.join('\n') || '(no statuses)');
      else if (sub === 'add') emit(await client.addStatus(need(2)), () => 'added');
      else if (sub === 'rename') emit(await client.renameStatus(need(2), need(3)), (d) => `renamed (${d.updated} profile(s) updated)`);
      else if (sub === 'remove') emit(await client.removeStatus(need(2)), (d) => `removed (${d.cleared} profile(s) cleared)`);
      else throw new UsageError(`Unknown statuses subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'extensions') {
      if (sub === 'list') emit(await client.listExtensions(), (d) => d.map((e: any) => `${e.id}\t${e.name}\t${e.version}\t${e.warnings.length} warning(s)`).join('\n') || '(no extensions)');
      else if (sub === 'install') {
        const zip = str(flags, 'zip'), dir = str(flags, 'dir');
        if ((zip === undefined) === (dir === undefined)) throw new UsageError('Provide exactly one of --zip or --dir');
        emit(await client.installExtension(zip !== undefined ? { zipPath: zip } : { dir }), (d) => [`installed ${d.extension.id}\t${d.extension.name} ${d.extension.version}`, ...d.warnings.map((w: any) => `  [${w.severity}] ${w.message}`)].join('\n'));
      } else if (sub === 'verify') emit(await client.verifyExtension(need(2)), (d) => (d.ok ? 'ok' : 'FAILED: ' + d.problems.join('; ')));
      else if (sub === 'remove') emit(await client.removeExtension(need(2)), () => 'removed');
      else throw new UsageError(`Unknown extensions subcommand: ${sub ?? '(none)'}`);
    } else if (cmd === 'audit') {
      const lim = str(flags, 'limit');
      emit(await client.audit({ verify: flags.verify === true, limit: lim !== undefined ? Number(lim) : undefined }), (d) => [
        ...(d.verify ? [`chain: ${d.verify.ok ? 'OK' : 'BROKEN'} (${d.verify.entries} entries${d.verify.reason ? ', ' + d.verify.reason : ''})`] : []),
        ...d.entries.map((e: any) => `${new Date(e.ts).toISOString()}\t${e.action}\t${e.profileId ?? ''}`),
      ].join('\n'));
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
