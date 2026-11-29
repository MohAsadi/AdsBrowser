import type { ProxyConfig } from '../engine/adapter.js';

const TYPES = ['http', 'https', 'socks4', 'socks5'] as const;

function validPort(s: string): number {
  if (!/^\d{1,5}$/.test(s)) throw new Error(`invalid port "${s}"`);
  const n = Number(s);
  if (n < 1 || n > 65535) throw new Error(`port out of range "${s}"`);
  return n;
}

function splitHostPort(s: string): { host: string; port: number } {
  const m = /^(?:\[([^\]]+)\]|([^:\s]+)):(\d+)$/.exec(s);
  if (!m) throw new Error(`expected host:port, got "${s}"`);
  return { host: (m[1] ?? m[2])!, port: validPort(m[3]!) };
}

/**
 * Accepts host:port, host:port:user:pass, user:pass@host:port with an optional
 * http:// https:// socks4:// socks5:// prefix (default type: http).
 */
export function parseProxy(line: string): ProxyConfig {
  let s = line.trim();
  if (!s) throw new Error('empty proxy line');
  let type: ProxyConfig['type'] = 'http';
  const sm = /^([a-z0-9]+):\/\//i.exec(s);
  if (sm) {
    const t = sm[1]!.toLowerCase();
    if (!(TYPES as readonly string[]).includes(t)) throw new Error(`unsupported proxy scheme "${t}"`);
    type = t as ProxyConfig['type'];
    s = s.slice(sm[0].length);
  }
  s = s.replace(/\/+$/, '');
  const at = s.lastIndexOf('@');
  if (at >= 0) {
    const cred = s.slice(0, at);
    const ci = cred.indexOf(':');
    if (ci < 0) throw new Error('credentials must be user:pass');
    const { host, port } = splitHostPort(s.slice(at + 1));
    return { type, host, port, username: decodeURIComponent(cred.slice(0, ci)), password: decodeURIComponent(cred.slice(ci + 1)) };
  }
  const parts = s.split(':');
  if (parts.length === 2) return { type, ...splitHostPort(s) };
  if (parts.length >= 4 && !s.startsWith('[')) {
    const host = parts[0]!;
    if (!host) throw new Error('missing host');
    return { type, host, port: validPort(parts[1]!), username: parts[2]!, password: parts.slice(3).join(':') };
  }
  throw new Error(`unrecognised proxy format "${line.trim()}"`);
}

export interface ParsedLine { line: number; raw: string; proxy?: ProxyConfig; error?: string }

/** Bulk parse; blank lines and #comments are skipped. Errors are reported per line. */
export function parseProxyList(text: string): { proxies: ProxyConfig[]; errors: { line: number; raw: string; error: string }[]; lines: ParsedLine[] } {
  const proxies: ProxyConfig[] = [];
  const errors: { line: number; raw: string; error: string }[] = [];
  const lines: ParsedLine[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const t = raw.trim();
    if (!t || t.startsWith('#')) return;
    try {
      const proxy = parseProxy(t);
      proxies.push(proxy);
      lines.push({ line: i + 1, raw: t, proxy });
    } catch (e) {
      const error = (e as Error).message;
      errors.push({ line: i + 1, raw: t, error });
      lines.push({ line: i + 1, raw: t, error });
    }
  });
  return { proxies, errors, lines };
}

export function formatProxy(p: ProxyConfig, withCredentials = false): string {
  const cred = withCredentials && p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password ?? '')}@` : '';
  return `${p.type}://${cred}${p.host.includes(':') ? `[${p.host}]` : p.host}:${p.port}`;
}
