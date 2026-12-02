/** Strict validation of platform-account bodies. Messages are fixed strings: they never echo a field value (values can be secrets). */
import { arr, bad, exact, obj, str } from '../validate.js';
import { parseTotpConfig, parseTotpInput, TotpError, type TotpConfig } from './totp.js';
import type { AccountRecord, AccountSelectors } from './store.js';

export const MASK = '***';
export const ACCOUNT_KEYS = ['platform', 'loginUrl', 'username', 'password', 'totp', 'notes', 'tags', 'selectors'] as const;
const SELECTOR_KEYS = ['username', 'password', 'totp', 'submit'] as const;

export function checkLoginUrl(v: unknown): string | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  if (typeof v !== 'string' || v.length > 2048) bad('loginUrl must be a URL string (max 2048)');
  let u: URL;
  try { u = new URL(v as string); } catch { return bad('loginUrl is not a valid URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') bad('loginUrl must be http or https');
  if (u.username || u.password) bad('loginUrl must not contain credentials');
  return u.href;
}

function totpFrom(v: unknown, current?: TotpConfig): TotpConfig | undefined {
  if (v === null) return undefined;
  try {
    if (typeof v === 'string') {
      if (v === MASK) { if (!current) bad('No authenticator secret is stored'); return current; }
      return v.trim() === '' ? undefined : parseTotpInput(v);
    }
    const o = obj(v, 'totp');
    exact(o, ['secret', 'algorithm', 'digits', 'period', 'issuer'], 'totp');
    if (o.secret === MASK) {
      if (!current) bad('No authenticator secret is stored');
      return parseTotpConfig({ ...o, secret: current!.secret, issuer: o.issuer ?? current!.issuer });
    }
    if (typeof o.secret === 'string' && /^otpauth:/i.test(o.secret.trim())) return parseTotpInput(o.secret);
    return parseTotpConfig(o);
  } catch (e) {
    if (e instanceof TotpError) return bad(e.message);
    throw e;
  }
}

function selectorsFrom(v: unknown, current?: AccountSelectors): AccountSelectors | undefined {
  if (v === null) return undefined;
  const o = obj(v, 'selectors');
  exact(o, SELECTOR_KEYS, 'selectors');
  const out: AccountSelectors = { ...(current ?? {}) };
  for (const k of SELECTOR_KEYS) {
    if (!(k in o)) continue;
    const s = o[k];
    if (s === null || s === '') { delete out[k]; continue; }
    if (typeof s !== 'string' || s.length > 500) bad(`selectors.${k} must be a CSS selector string (max 500)`);
    out[k] = s as string;
  }
  return Object.keys(out).length ? out : undefined;
}

export type AccountFields = Omit<AccountRecord, 'id' | 'profileId' | 'createdAt' | 'updatedAt' | 'lastUsed'>;

/** create (cur undefined) or partial update (cur given): returns the full next field set. */
export function accountFields(raw: unknown, cur?: AccountRecord): AccountFields {
  const b = obj(raw, 'body');
  exact(b, ACCOUNT_KEYS, 'account');
  const has = (k: string) => k in b;
  const out: AccountFields = {
    platform: cur?.platform ?? '', username: cur?.username ?? '', password: cur?.password ?? '', tags: cur?.tags ?? [],
    ...(cur?.loginUrl ? { loginUrl: cur.loginUrl } : {}), ...(cur?.totp ? { totp: cur.totp } : {}),
    ...(cur?.notes ? { notes: cur.notes } : {}), ...(cur?.selectors ? { selectors: cur.selectors } : {}),
  };
  if (!cur || has('platform')) out.platform = str(b, 'platform', { min: 1, max: 100 })!.trim() || bad('platform is required');
  if (!cur || has('username')) out.username = str(b, 'username', { min: 1, max: 320 })!;
  if (has('password')) {
    if (b.password === null) out.password = '';
    else if (b.password !== MASK) out.password = str(b, 'password', { max: 1024 })!;
    else if (!cur) bad('A masked password ("***") is not a real password');
  }
  if (has('loginUrl')) { const u = checkLoginUrl(b.loginUrl); if (u) out.loginUrl = u; else delete out.loginUrl; }
  if (has('totp')) { const t = totpFrom(b.totp, cur?.totp); if (t) out.totp = t; else delete out.totp; }
  if (has('notes')) {
    if (b.notes === null || b.notes === '') delete out.notes;
    else if (b.notes !== MASK) out.notes = str(b, 'notes', { max: 5000 })!;
    else if (!cur) bad('A masked value ("***") is not real notes');
  }
  if (has('tags')) {
    const t = arr(b, 'tags', { max: 20 })!;
    if (t.some((x) => typeof x !== 'string' || !x.trim() || x.length > 50)) bad('tags must be non-empty strings (max 50 chars, 20 tags)');
    out.tags = [...new Set((t as string[]).map((x) => x.trim()))];
  }
  if (has('selectors')) { const s = selectorsFrom(b.selectors, cur?.selectors); if (s) out.selectors = s; else delete out.selectors; }
  return out;
}

/** Never put a secret in a response: password/notes/secret become "***" and the rest is metadata. */
export function accountView(a: AccountRecord) {
  return {
    id: a.id, profileId: a.profileId, platform: a.platform, ...(a.loginUrl ? { loginUrl: a.loginUrl } : {}), username: a.username,
    hasPassword: a.password.length > 0, ...(a.password ? { password: MASK } : {}),
    hasTotp: !!a.totp, ...(a.totp ? { totp: { secret: MASK, algorithm: a.totp.algorithm, digits: a.totp.digits, period: a.totp.period, ...(a.totp.issuer ? { issuer: a.totp.issuer } : {}) } } : {}),
    hasNotes: !!a.notes, ...(a.notes ? { notes: MASK } : {}),
    tags: a.tags, ...(a.selectors ? { selectors: a.selectors } : {}),
    ...(a.lastUsed ? { lastUsed: a.lastUsed } : {}), createdAt: a.createdAt, updatedAt: a.updatedAt,
  };
}
