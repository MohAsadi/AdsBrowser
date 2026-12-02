// Pure helpers (no DOM, no network).
import { t, fmtNumber } from './i18n.js';

export function maskHost(h) {
  if (!h) return '';
  return h.length <= 5 ? '***' : h.slice(0, 2) + '***' + h.slice(-3);
}
export function parseTags(s) { return [...new Set(String(s).split(',').map((t) => t.trim()).filter(Boolean))]; }
/** Accepts scheme://[user:pass@]host:port, or host:port, or host:port:user:pass. */
export function parseProxy(str) {
  const s = str.trim();
  if (!s) return null;
  let type = 'http', rest = s;
  const m = /^(https?|socks[45]):\/\/(.*)$/i.exec(s);
  if (m) { type = m[1].toLowerCase(); rest = m[2]; }
  let host, port, username, password;
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    const cred = rest.slice(0, at), hp = rest.slice(at + 1);
    const c = cred.indexOf(':');
    username = c >= 0 ? cred.slice(0, c) : cred;
    password = c >= 0 ? cred.slice(c + 1) : undefined;
    [host, port] = splitHostPort(hp);
  } else {
    const parts = rest.split(':');
    if (parts.length >= 4) { host = parts[0]; port = parts[1]; username = parts[2]; password = parts.slice(3).join(':'); }
    else [host, port] = splitHostPort(rest);
  }
  const p = Number(port);
  if (!host || !Number.isInteger(p) || p < 1 || p > 65535) throw new Error(t('core.util.badProxy', 'Invalid proxy (expected scheme://user:pass@host:port)'));
  const out = { type, host, port: p };
  if (username) out.username = username;
  if (password !== undefined) out.password = password;
  return out;
}
export function splitHostPort(hp) {
  const i = hp.lastIndexOf(':');
  return i < 0 ? [hp, ''] : [hp.slice(0, i).replace(/^\[|\]$/g, ''), hp.slice(i + 1)];
}
export function proxyToString(p) {
  if (!p) return '';
  const cred = p.username ? p.username + (p.password ? ':' + p.password : '') + '@' : '';
  return `${p.type}://${cred}${p.host}:${p.port}`;
}
export function describeCheck(c) { return [c.exitIp && t('core.util.exitIp', 'Exit IP {ip}', { ip: c.exitIp }), c.city, c.country, c.latencyMs != null && t('core.util.latency', '{ms} ms', { ms: fmtNumber(c.latencyMs) })].filter(Boolean).join(' · '); }
export function explainProxyError(m) {
  if (/private|loopback|internal|blocked|not allowed|refus/i.test(m)) return t('core.util.proxyBlocked', 'Blocked: proxies that point at private, loopback or internal addresses are refused for safety. {message}', { message: m });
  return m;
}
export const enc = encodeURIComponent;
export function lines(text) { return String(text).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')); }
export function brief(v) { if (v === undefined) return ''; const s = JSON.stringify(v); return s.length > 160 ? s.slice(0, 157) + '...' : s; }
