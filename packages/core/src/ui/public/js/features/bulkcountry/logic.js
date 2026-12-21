// Bulk profiles by country: pure helpers (no DOM). Tested in test/bc-ui.test.ts.

export const MAX_TOTAL = 200;
/** Profiles per verify request: keeps every request short even when many lookups fail slowly. */
export const VERIFY_CHUNK = 20;
export function chunk(list, n) { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; }
export const DEFAULT_TEMPLATE = '{CC}_pc{n}';

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/** Rows of the country editor -> [{code, count}] (empty rows and zero counts dropped; a repeated country is merged). */
export function cleanCountries(rows) {
  const by = new Map();
  for (const r of rows || []) {
    const code = String((r && r.code) || '').trim().toUpperCase();
    const count = clamp(Math.round(num(r && r.count, 0)), 0, MAX_TOTAL);
    if (!/^[A-Z]{2}$/.test(code) || count < 1) continue;
    by.set(code, Math.min(MAX_TOTAL, (by.get(code) || 0) + count));
  }
  return [...by].map(([code, count]) => ({ code, count }));
}
export const totalCount = (countries) => countries.reduce((a, c) => a + c.count, 0);

/** One persona per line; blank lines dropped. */
export function parsePersonas(text) {
  return String(text || '').split(/\r?\n/).map((l) => l.trim().replace(/\s+/g, ' ')).filter(Boolean);
}

/** Body of /profiles/bulk-country/plan and /create from the form state. share-proxies is only ever sent when the user ticked it. */
export function buildBody(f) {
  const countries = cleanCountries(f.rows);
  const body = { countries };
  const tpl = String(f.nameTemplate || '').trim();
  if (tpl && tpl !== DEFAULT_TEMPLATE) body.nameTemplate = tpl;
  const pad = clamp(Math.round(num(f.pad, 0)), 0, 6); if (pad) body.pad = pad;
  const start = Math.round(num(f.startAt, 1)); if (start > 1) body.startAt = clamp(start, 0, 1000000);
  const personas = parsePersonas(f.personas); if (personas.length) body.personas = personas;
  if (f.baseTemplateId) body.baseTemplateId = String(f.baseTemplateId);
  if (f.preset) body.preset = String(f.preset); // a preset implies its own OS
  else if (['windows', 'macos', 'linux'].includes(f.os)) body.os = f.os;
  if (f.allowNoProxy === true) body.allowNoProxy = true;
  if (f.shareProxies === true) body.shareProxies = true;
  if (f.spreadTimezones === true) body.spreadTimezones = true;
  if (f.createFolders === true) { body.createFolders = true; const p = String(f.folderParent || '').trim(); if (p) body.folderParent = p; }
  return body;
}

/** Can the plan be created? At least one row that will actually be made. */
export const creatable = (plan) => !!plan && plan.rows.some((r) => r.status !== 'refused');
export const shortfallTotal = (plan) => (plan ? plan.countries.reduce((a, c) => a + c.shortfall, 0) : 0);

export const rowTone = (status) => (status === 'refused' ? 'bad' : status === 'no_proxy' ? 'warn' : 'ok');

/** Chip tone for a verification result. */
export const countryTone = (s) => (s === 'verified' ? 'ok' : s === 'mismatch' ? 'bad' : 'muted');
export const ipTone = (s) => (s === 'unique' ? 'ok' : s === 'duplicate' ? 'bad' : s === 'shared' ? 'warn' : 'muted');

/** Verify-all ids from a create result. */
export const createdIds = (res) => (res && res.results ? res.results.filter((r) => r.ok && r.id).map((r) => r.id) : []);

/** Merge a verify response into a result list (by profile id). */
export function mergeVerify(results, verify) {
  const by = new Map((verify.results || []).map((v) => [v.profileId, v]));
  return results.map((r) => {
    const v = r.id ? by.get(r.id) : undefined;
    if (!v) return r;
    const { profileId, name, at, country, ...rest } = v;
    return { ...r, ...rest };
  });
}

/** Overlay stored verification (statusRows of GET /status) onto result rows by profile id. */
export function mergeStatus(results, rows) {
  const by = new Map(rows.map((r) => [r.id, r]));
  return results.map((r) => {
    const s = r.id ? by.get(r.id) : undefined;
    if (!s) return r;
    return { ...r, countryStatus: s.countryStatus, ipStatus: s.ipStatus, ...(s.exitIp ? { exitIp: s.exitIp } : {}), ...(s.exitCountry ? { exitCountry: s.exitCountry } : {}), ...(s.sharedWith ? { sharedWith: s.sharedWith } : { sharedWith: undefined }), ...(s.verifyError ? { verifyError: s.verifyError } : {}) };
  });
}

/** Rows of the existing-profiles table from GET /status. */
export function statusRows(st) {
  return (st.profiles || []).map((p) => ({
    id: p.profileId, name: p.name, country: p.country, proxyLabel: p.proxyLabel, noProxy: !!p.noProxy,
    status: p.noProxy ? 'created_no_proxy' : 'created',
    countryStatus: p.verify ? p.verify.countryStatus : 'unchecked', ipStatus: p.verify ? p.verify.ipStatus : (p.sharedProxy ? 'shared' : 'unchecked'),
    exitIp: p.verify && p.verify.exitIp, exitCountry: p.verify && p.verify.exitCountry, sharedWith: p.verify && p.verify.sharedWith, verifyError: p.verify && p.verify.error,
  }));
}

export const summaryCounts = (rows) => ({
  verified: rows.filter((r) => r.countryStatus === 'verified').length,
  mismatch: rows.filter((r) => r.countryStatus === 'mismatch').length,
  duplicate: rows.filter((r) => r.ipStatus === 'duplicate').length,
  unique: rows.filter((r) => r.ipStatus === 'unique').length,
});
