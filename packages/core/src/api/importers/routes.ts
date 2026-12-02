import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ExtCtx } from '../ext.js';
import type { Profile, ProfileData } from '../../store/profileStore.js';
import { HttpError } from '../http.js';
import { bad, exact, obj, oneOf, str, strArr, validateProfileData, type O } from '../validate.js';
import {
  ADSPOWER_FIELDS, DOLPHIN_FIELDS, GENERIC_FIELDS, IMPORT_FORMATS, IMPORT_LIMITS, ImportError, mapHints, parseImport,
  type ImportFormat, type ImportRow, type MappedFingerprint, type ParsedImport,
} from '../../data/importers/index.js';
import { normalizeTags } from '../../data/organize.js';
import type { PendingCookies } from '../../data/importers/pendingCookies.js';
import { accountStoreFor } from '../accounts/store.js';
import { accountFields } from '../accounts/validate.js';

/**
 * GET  /v1/import/formats                         supported sources with accepted files and the confidence of each column name
 * POST /v1/import/preview {format?, filename, base64|text, columnMap?, defaultDomain?}   dry run: nothing is created
 * POST /v1/import/commit  {previewId, options}     creates the profiles of a preview (single use)
 * GET  /v1/import/pending                          profiles that still wait for their imported cookies (counts only)
 * POST /v1/import/pending/discard {profileId}      forget those cookies
 * Secrets (proxy passwords, cookie values) live only in the in-memory preview and, after commit, in the profile store / encrypted pending-cookie file.
 */
const PREVIEW_TTL_MS = 20 * 60 * 1000;
const MAX_PREVIEWS = 6;
const MAX_ROWS_IN_RESPONSE = 500;
const PREVIEW_BODY = 12 * 1024 * 1024;

interface PreviewRow {
  row: ImportRow;
  fp: MappedFingerprint;
  /** Final name after the commit-time duplicate rule (file order). */
  duplicateOf?: 'store' | 'file';
}
interface Preview { id: string; format: ImportFormat; filename: string; rows: PreviewRow[]; createdAt: number; busy: boolean; parsed: ParsedImport }

const FORMAT_INFO: Record<ImportFormat, { label: string; accepts: string[]; notes: string; fields: Record<string, { aliases: string[]; confidence: string; unused?: string }> }> = {
  adspower: { label: 'AdsPower', accepts: ['.xlsx', '.csv', '.tsv', '.txt', '.json'], notes: 'Bulk-create Excel/TXT template, or Local API profile JSON.', fields: ADSPOWER_FIELDS },
  dolphin: { label: 'Dolphin{anty}', accepts: ['.xlsx', '.csv', '.tsv', '.txt', '.json'], notes: 'Spreadsheet with a header row (column names are assumed), or API profile JSON.', fields: DOLPHIN_FIELDS },
  multilogin: { label: 'Multilogin', accepts: ['.json'], notes: 'Multilogin X API profile JSON only. The native export (.zip) is encrypted and cannot be imported.', fields: {} },
  generic: { label: 'Generic / our own export', accepts: ['.xlsx', '.csv', '.tsv', '.txt', '.json'], notes: 'Our export or template, any similar spreadsheet, or a bare cookie file (JSON, Netscape, name=value, Playwright storageState).', fields: GENERIC_FIELDS },
};

export interface ImportDeps { pending: PendingCookies; onPending(): void }

export function importRoutes(ctx: ExtCtx, deps: ImportDeps) {
  const store = ctx.opts.store;
  const previews = new Map<string, Preview>();
  const sweep = () => {
    const now = Date.now();
    for (const [id, p] of previews) if (now - p.createdAt > PREVIEW_TTL_MS && !p.busy) previews.delete(id);
    while (previews.size > MAX_PREVIEWS) { const oldest = [...previews.values()].filter((p) => !p.busy).sort((a, b) => a.createdAt - b.createdAt)[0]; if (!oldest) break; previews.delete(oldest.id); }
  };
  const nameSet = () => new Set([...store.list(), ...store.list({ trash: true })].map((p: Profile) => p.name.trim().toLowerCase()));
  const record = (id: string, details: Record<string, unknown>) => { try { ctx.features.record('created', id, { details }); } catch { /* history never fails a request */ } };

  function describeRow(pr: PreviewRow) {
    const r = pr.row;
    return {
      line: r.line, name: r.name ?? '', group: r.group, tags: r.tags, notes: r.notes ? r.notes.slice(0, 200) : undefined,
      proxy: r.proxy ? { type: r.proxy.type, host: r.proxy.host, port: r.proxy.port, auth: !!(r.proxy.username || r.proxy.password) } : undefined,
      startUrls: r.startUrls, cookies: r.cookies?.length ?? 0,
      status: r.error ? 'error' : pr.duplicateOf ? 'duplicate' : 'ok',
      ...(r.error ? { error: r.error } : {}),
      ...(pr.duplicateOf ? { duplicateOf: pr.duplicateOf } : {}),
      warnings: [...r.warnings, ...pr.fp.warnings],
      mapped: r.mapped.slice(0, 40), ignored: [...r.ignored, ...pr.fp.ignored.map((i) => ({ field: i.field, reason: i.reason }))].slice(0, 60),
      fingerprint: { os: pr.fp.fingerprint.os, preset: pr.fp.fingerprint.preset ?? null, custom: Object.keys(pr.fp.fingerprintOverrides ?? {}), summary: pr.fp.summary },
      account: r.account ? { platform: r.account.platform, username: r.account.username, hasPassword: !!r.account.password, hasTotp: !!r.account.totp } : undefined,
      accountsDropped: r.accountsDropped,
    };
  }

  async function preview(req: IncomingMessage, res: ServerResponse) {
    const b = obj(await ctx.readBody(req, PREVIEW_BODY), 'body');
    exact(b, ['format', 'filename', 'base64', 'text', 'columnMap', 'defaultDomain'], 'body');
    if ((b.base64 === undefined) === (b.text === undefined)) bad('Provide exactly one of base64 or text');
    const format = oneOf(b, 'format', IMPORT_FORMATS);
    const filename = str(b, 'filename', { optional: true, max: 255 }) ?? '';
    const defaultDomain = str(b, 'defaultDomain', { optional: true, max: 255 });
    if (defaultDomain !== undefined && !/^[A-Za-z0-9.-]+$/.test(defaultDomain)) bad('defaultDomain must be a host name such as example.com');
    let columnMap: Record<string, string> | undefined;
    if (b.columnMap !== undefined) {
      const m = obj(b.columnMap, 'columnMap'); columnMap = {};
      for (const [k, v] of Object.entries(m)) {
        if (typeof v !== 'string' || v.length > 100) bad('columnMap values must be header names');
        if (v) columnMap[k] = v;
      }
    }
    let src: { text?: string; buffer?: Buffer; filename?: string };
    if (b.base64 !== undefined) {
      const s = str(b, 'base64', { min: 1, max: PREVIEW_BODY })!;
      if (!/^[A-Za-z0-9+/\s]+={0,2}\s*$/.test(s)) bad('base64 is not valid');
      src = { buffer: Buffer.from(s, 'base64'), filename };
    } else src = { text: str(b, 'text', { min: 1, max: IMPORT_LIMITS.maxTextBytes })!, filename };
    let out;
    try { out = parseImport(src, { ...(format ? { format } : {}), ...(columnMap ? { columnMap } : {}), ...(defaultDomain ? { defaultDomain } : {}) }); }
    catch (e) {
      if (e instanceof ImportError) throw new HttpError(e.code === 'not_importable' ? 422 : 400, e.message);
      throw e;
    }
    const { parsed, detected } = out;
    const names = nameSet();
    const seenInFile = new Set<string>();
    const rows: PreviewRow[] = parsed.rows.map((row) => {
      const fp = mapHints(row.hints);
      const pr: PreviewRow = { row, fp };
      if (!row.error && row.name) {
        const k = row.name.trim().toLowerCase();
        if (names.has(k)) pr.duplicateOf = 'store'; else if (seenInFile.has(k)) pr.duplicateOf = 'file';
        seenInFile.add(k);
      }
      return pr;
    });
    sweep();
    const id = randomBytes(12).toString('hex');
    previews.set(id, { id, format: parsed.format, filename, rows, createdAt: Date.now(), busy: false, parsed });
    sweep();
    const importableAccounts = rows.filter((r) => r.row.account && !r.row.error).length;
    const ok = rows.filter((r) => !r.row.error && !r.duplicateOf).length;
    const cookieRows = rows.filter((r) => r.row.cookies?.length);
    const counts = {
      rows: rows.length, importable: ok, errors: rows.filter((r) => r.row.error).length, duplicates: rows.filter((r) => r.duplicateOf).length,
      withWarnings: rows.filter((r) => r.row.warnings.length || r.fp.warnings.length).length,
      withProxy: rows.filter((r) => r.row.proxy).length, withAccounts: importableAccounts, withCookies: cookieRows.length, cookies: cookieRows.reduce((n, r) => n + (r.row.cookies?.length ?? 0), 0),
    };
    const ignoredCounts: Record<string, number> = {};
    for (const r of rows) for (const i of [...r.row.ignored, ...r.fp.ignored]) ignoredCounts[i.field] = (ignoredCounts[i.field] ?? 0) + 1;
    const accounts = rows.reduce((n, r) => n + r.row.accountsDropped, 0);
    ctx.send(res, 200, {
      previewId: id, expiresInMs: PREVIEW_TTL_MS, format: parsed.format, detected, filename: filename.slice(0, 120), counts,
      columns: parsed.columns, fields: parsed.fields, notes: parsed.notes,
      ignoredSummary: Object.entries(ignoredCounts).sort((x, y) => y[1] - x[1]).slice(0, 40).map(([field, rowsN]) => ({ field, rows: rowsN })),
      dropped: { accounts, accountsReason: 'account-like secrets with no place in the account store (mailbox passwords, auth tokens) are never imported' },
      rows: rows.slice(0, MAX_ROWS_IN_RESPONSE).map(describeRow), truncated: rows.length > MAX_ROWS_IN_RESPONSE,
    });
  }

  async function commit(req: IncomingMessage, res: ServerResponse) {
    const b = obj(await ctx.readBody(req), 'body');
    exact(b, ['previewId', 'options'], 'body');
    const pid = str(b, 'previewId', { min: 1, max: 64 })!;
    const o = b.options === undefined ? {} : obj(b.options, 'options');
    exact(o, ['folder', 'folderMode', 'tags', 'onDuplicate', 'cookies', 'accounts', 'excludeLines'], 'options');
    const folder = str(o, 'folder', { optional: true, max: 200 });
    if (folder !== undefined && /[\u0000-\u001f\u007f]/.test(folder)) bad('folder has control characters');
    const folderMode = oneOf(o, 'folderMode', ['fill', 'override'] as const) ?? 'fill';
    const addTags = strArr(o, 'tags', { max: 50, itemMax: 100, optional: true }) ?? [];
    if (addTags.some((t) => /[\u0000-\u001f\u007f]/.test(t))) bad('tags have control characters');
    const onDuplicate = oneOf(o, 'onDuplicate', ['skip', 'rename'] as const) ?? 'skip';
    const cookieMode = oneOf(o, 'cookies', ['pending', 'skip'] as const) ?? 'pending';
    const accountMode = oneOf(o, 'accounts', ['import', 'skip'] as const) ?? 'import';
    const exclude = new Set<number>(Array.isArray(o.excludeLines) ? (o.excludeLines as unknown[]).filter((n): n is number => Number.isInteger(n)).slice(0, 5000) : []);
    sweep();
    const pv = previews.get(pid);
    if (!pv) throw new HttpError(404, 'Unknown or expired preview: run the preview again');
    if (pv.busy) throw new HttpError(409, 'This preview is already being imported');
    pv.busy = true;
    try {
      const deps2 = ctx.features.profileDeps();
      const names = nameSet();
      const created: Array<{ line: number; id: string; name: string; cookiesPending: number }> = [];
      const skipped: Array<{ line: number; name: string; reason: string }> = [];
      const errors: Array<{ line: number; message: string }> = [];
      let cookieProfiles = 0, cookieCount = 0, accounts = 0, accountsCreated = 0, accountsFailed = 0;
      const accountStore = accountMode === 'import' ? accountStoreFor(ctx.opts) : undefined;
      for (const pr of pv.rows) {
        const r = pr.row;
        if (exclude.has(r.line)) { skipped.push({ line: r.line, name: r.name ?? '', reason: 'excluded' }); continue; }
        if (r.error || !r.name) { errors.push({ line: r.line, message: r.error ?? 'Row has no name' }); continue; }
        let name = r.name;
        if (names.has(name.trim().toLowerCase())) {
          if (onDuplicate === 'skip') { skipped.push({ line: r.line, name, reason: 'a profile with this name already exists' }); continue; }
          let k = 1; const base = name;
          do { name = `${base} (imported${k > 1 ? ' ' + k : ''})`.slice(0, 200); k++; } while (names.has(name.trim().toLowerCase()));
        }
        try {
          const raw: O = { name, fingerprint: pr.fp.fingerprint, tags: normalizeTags([...r.tags, ...addTags]) };
          if (pr.fp.fingerprintOverrides) raw.fingerprintOverrides = pr.fp.fingerprintOverrides;
          const group = folder && (folderMode === 'override' || !r.group) ? folder : r.group;
          if (group) raw.group = group;
          if (r.notes) raw.notes = r.notes;
          if (r.proxy) raw.proxy = r.proxy;
          if (r.startUrls.length) raw.startPages = r.startUrls;
          if (r.status && deps2.statuses?.has(r.status)) raw.status = r.status;
          if (r.color) raw.color = r.color;
          const data = validateProfileData(raw, false, deps2) as ProfileData;
          const p = store.create(data);
          names.add(p.name.trim().toLowerCase());
          record(p.id, { name: p.name, source: `import:${pv.format}` });
          let pendingN = 0;
          if (cookieMode === 'pending' && r.cookies?.length && deps.pending.set(p.id, r.cookies)) { pendingN = r.cookies.length; cookieProfiles++; cookieCount += pendingN; }
          accounts += r.accountsDropped;
          if (accountStore && r.account) {
            // Secrets go to the encrypted account store only; the profile record and every response stay free of them.
            try { accountStore.add(p.id, accountFields({ platform: r.account.platform, username: r.account.username, ...(r.account.password ? { password: r.account.password } : {}), ...(r.account.totp ? { totp: r.account.totp } : {}), ...(r.account.loginUrl ? { loginUrl: r.account.loginUrl } : {}) })); accountsCreated++; }
            catch { accountsFailed++; }
          }
          created.push({ line: r.line, id: p.id, name: p.name, cookiesPending: pendingN });
        } catch (e) {
          errors.push({ line: r.line, message: e instanceof HttpError ? e.message : 'Could not create the profile' });
        }
      }
      previews.delete(pid);
      if (cookieProfiles) deps.onPending();
      ctx.send(res, 200, {
        format: pv.format, created, skipped, errors,
        cookies: { mode: cookieMode, profiles: cookieProfiles, cookies: cookieCount, note: cookieProfiles ? 'Cookies are applied once, shortly after each profile is first started, then deleted from the pending store.' : undefined },
        accounts: { mode: accountMode, created: accountsCreated, failed: accountsFailed },
        dropped: { accounts, accountsReason: 'secrets with no place in the account store (mailbox passwords, auth tokens)' },
      });
    } finally { pv.busy = false; }
  }

  return async function handle(req: IncomingMessage, res: ServerResponse, _url: URL, parts: string[], method: string): Promise<boolean> {
    if (parts[0] !== 'import') return false;
    const sub = parts[1];
    if (parts.length === 2 && sub === 'formats') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      ctx.send(res, 200, {
        formats: IMPORT_FORMATS.map((id) => ({ id, label: FORMAT_INFO[id].label, accepts: FORMAT_INFO[id].accepts, notes: FORMAT_INFO[id].notes, fields: Object.fromEntries(Object.entries(FORMAT_INFO[id].fields).map(([k, d]) => [k, { aliases: d.aliases, confidence: d.confidence, ...(d.unused ? { unused: d.unused } : {}) }])) })),
        limits: { rows: IMPORT_LIMITS.maxRows, xlsxBytes: IMPORT_LIMITS.maxXlsxBytes, textBytes: IMPORT_LIMITS.maxTextBytes },
      });
      return true;
    }
    if (parts.length === 2 && sub === 'preview') { if (method !== 'POST') throw new HttpError(405, 'Method not allowed'); await preview(req, res); return true; }
    if (parts.length === 2 && sub === 'commit') { if (method !== 'POST') throw new HttpError(405, 'Method not allowed'); await commit(req, res); return true; }
    if (parts.length === 2 && sub === 'pending') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      deps.pending.prune((id) => !!store.get(id));
      ctx.send(res, 200, { profiles: deps.pending.ids().map((id) => ({ profileId: id, cookies: deps.pending.count(id) })) });
      return true;
    }
    if (parts.length === 3 && sub === 'pending' && parts[2] === 'discard') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const b = obj(await ctx.readBody(req), 'body'); exact(b, ['profileId'], 'body');
      ctx.send(res, 200, { discarded: deps.pending.delete(str(b, 'profileId', { min: 1, max: 100 })!) });
      return true;
    }
    throw new HttpError(404, 'Not found');
  };
}
