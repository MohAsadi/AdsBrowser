import { adspowerHeaderScore, parseAdspower } from './adspower.js';
import { dolphinHeaderScore, parseDolphin } from './dolphin.js';
import { isCookieJson, parseGeneric } from './generic.js';
import { loadInput, type Input } from './input.js';
import { parseMultilogin } from './multilogin.js';
import { asObj, jsonRecords } from './table.js';
import { IMPORT_FORMATS, IMPORT_LIMITS, ImportError, type DetectResult, type ImportFormat, type ParseOptions, type ParsedImport } from './types.js';

export * from './types.js';
export { loadInput } from './input.js';
export type { Input } from './input.js';
export { mapHints, presetForGpu } from './hints.js';
export type { MappedFingerprint } from './hints.js';
export { ADSPOWER_FIELDS } from './adspower.js';
export { DOLPHIN_FIELDS } from './dolphin.js';
export { GENERIC_FIELDS } from './generic.js';

/** Which product a file came from, judged only from its headers / JSON keys (the user can always override). */
export function detectFormat(input: Input): DetectResult {
  switch (input.kind) {
    case 'blocks': return { format: 'adspower', confidence: 'high', reason: 'key=value blocks with AdsPower template keys' };
    case 'cookies': return { format: 'generic', confidence: 'high', reason: 'a bare cookie file' };
    case 'json': {
      if (isCookieJson(input.value)) return { format: 'generic', confidence: 'high', reason: 'a cookie list' };
      const keys = new Set(jsonRecords(input.value).slice(0, 5).flatMap((r) => Object.keys(r)));
      const ap = ['user_proxy_config', 'fingerprint_config', 'group_id', 'profile_id', 'user_id', 'domain_name', 'open_urls', 'fakey'].filter((k) => keys.has(k)).length;
      const ml = ['parameters', 'folder_id', 'browser_type', 'os_type', 'core_version'].filter((k) => keys.has(k)).length;
      const dl = ['browserType', 'mainWebsite', 'webglInfo', 'useragent', 'doNotTrack', 'osVersion'].filter((k) => keys.has(k)).length;
      const best = Math.max(ap, ml, dl);
      if (best === 0) return { format: 'generic', confidence: 'low', reason: 'JSON without vendor-specific keys' };
      const pick: ImportFormat = best === ap ? 'adspower' : best === ml ? 'multilogin' : 'dolphin';
      return { format: pick, confidence: best >= 2 ? 'high' : 'medium', reason: `JSON keys typical for ${pick}` };
    }
    case 'table': {
      const ap = adspowerHeaderScore(input.headers), dl = dolphinHeaderScore(input.headers);
      if (ap >= 3 && ap >= dl) return { format: 'adspower', confidence: 'high', reason: `${ap} AdsPower template columns (proxytype, remark, tab, ...)` };
      if (dl >= 2) return { format: 'dolphin', confidence: 'medium', reason: `${dl} Dolphin{anty} import columns (column names are ASSUMED)` };
      if (ap === 2) return { format: 'adspower', confidence: 'low', reason: '2 AdsPower-like columns' };
      return { format: 'generic', confidence: 'medium', reason: 'plain profile columns' };
    }
  }
}

/** Format-aware parse. `format` overrides detection. Throws ImportError for file-level problems; row problems stay on the rows. */
export function parseImport(src: { text?: string; buffer?: Buffer; filename?: string }, o: ParseOptions & { format?: ImportFormat } = {}): { parsed: ParsedImport; detected: DetectResult; input: Input } {
  const input = loadInput(src);
  const detected = detectFormat(input);
  const format = o.format ?? detected.format;
  if (!IMPORT_FORMATS.includes(format)) throw new ImportError('Unknown import format', 'bad_option');
  const opts: ParseOptions = { ...(o.columnMap ? { columnMap: o.columnMap } : {}), ...(o.defaultDomain ? { defaultDomain: o.defaultDomain } : {}), filename: src.filename };
  const parsed = format === 'adspower' ? parseAdspower(input, opts) : format === 'dolphin' ? parseDolphin(input, opts) : format === 'multilogin' ? parseMultilogin(input, opts) : parseGeneric(input, opts);
  if (parsed.rows.length > IMPORT_LIMITS.maxRows) throw new ImportError(`Too many rows (max ${IMPORT_LIMITS.maxRows})`, 'too_many_rows');
  let cookies = 0;
  for (const r of parsed.rows) { if (r.cookies) { cookies += r.cookies.length; if (cookies > IMPORT_LIMITS.maxCookiesTotal) { delete r.cookies; r.warnings.push('Cookies dropped: the file has more than 50000 cookies in total'); } } }
  if (!parsed.rows.length) throw new ImportError('No profile rows found in the file', 'empty');
  return { parsed, detected, input };
}

export { asObj };
