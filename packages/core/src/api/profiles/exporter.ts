import { inFolder, normalizeFolder, FolderError } from '../../data/folders.js';
import { buildExport, profileRow, templateRows, EXPORT_COLUMNS } from '../../data/profileExport.js';
import { bad, bool, exact, oneOf, str } from '../validate.js';
import { idList, methodNotAllowed, type Route } from './common.js';

/** POST /v1/profiles/export {ids? | folder?, format: csv|xlsx, includeProxyPassword?, template?} -> {filename, mime, csv | xlsx(base64)} */
export const exportRoute: Route = async (ctx, req, res, _url, parts, method) => {
  if (!(parts[0] === 'profiles' && parts[1] === 'export' && parts.length === 2)) return false;
  if (method !== 'POST') return methodNotAllowed();
  const b = await ctx.needBody(req);
  exact(b, ['ids', 'folder', 'format', 'includeProxyPassword', 'template'], 'body');
  const format = oneOf(b, 'format', ['csv', 'xlsx'] as const) ?? 'csv';
  if (bool(b, 'template') === true) {
    const out = buildExport(templateRows(), format);
    ctx.send(res, 200, { ...out, filename: `profiles-template.${format}`, rows: 2, columns: EXPORT_COLUMNS });
    return true;
  }
  if (b.ids !== undefined && b.folder !== undefined) bad('Provide ids or folder, not both');
  const withPw = bool(b, 'includeProxyPassword') === true;
  let list = ctx.opts.store.list();
  if (b.ids !== undefined) { const ids = new Set(idList(b, 'ids', 1000)); list = list.filter((p) => ids.has(p.id)); }
  else if (b.folder !== undefined) {
    let f: string;
    try { f = normalizeFolder(str(b, 'folder', { min: 1, max: 200 })); } catch (e) { if (e instanceof FolderError) return bad(e.message); throw e; }
    list = list.filter((p) => inFolder(p.group, f));
  }
  if (list.length > 5000) bad('Too many profiles (max 5000 per export)');
  ctx.opts.audit?.record('profiles.export', { count: list.length, format, includeProxyPassword: withPw });
  const out = buildExport([[...EXPORT_COLUMNS], ...list.map((p) => profileRow(p, withPw))], format);
  ctx.send(res, 200, { ...out, rows: list.length, includesProxyPasswords: withPw });
  return true;
};
