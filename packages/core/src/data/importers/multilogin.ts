import { buildRow, clean, type RawRow } from './common.js';
import type { Input } from './input.js';
import { asObj, jsonRecords } from './table.js';
import { ImportError, type ImportRow, type ParseOptions, type ParsedImport } from './types.js';

/**
 * Multilogin X importer: ONLY the API profile JSON body (docs/IMPORT-FORMATS.md section 4). The native profile export is an encrypted .zip
 * that only Multilogin can import: it is reported as "not importable" (input.ts), never half-read.
 * VERIFIED (Postman guide): name, folder_id, browser_type, os_type, parameters.{flags, fingerprint{navigator{user_agent, hardware_concurrency, platform},
 * localization{languages, accept_languages, locale}, timezone{zone}, graphic{vendor, renderer}, screen{width, height, pixel_ratio}}, proxy{host,type,port,
 * username,password}, custom_start_urls}; fingerprint values apply only when the matching flag is "custom".
 * ASSUMED: notes, tags (not in the bodies that could be read); that parameters.proxy is accepted by the full Create call.
 */
const FLAG_FOR: Record<string, string> = { navigator: 'navigator_masking', localization: 'localization_masking', timezone: 'timezone_masking', graphic: 'graphics_masking', screen: 'screen_masking' };

function fromJson(value: unknown, opts: ParseOptions): ParsedImport {
  const recs = jsonRecords(value);
  if (!recs.length) throw new ImportError('No profiles found in the JSON', 'empty');
  if (recs.length > 2000) throw new ImportError('Too many profiles (max 2000)', 'too_many_rows');
  const rows = recs.map((o, i): ImportRow => {
    const mapped: string[] = [], ignored: { field: string; reason: string }[] = [];
    const raw: RawRow = { line: i + 1, mapped, ignored };
    const warnings: string[] = [];
    if (o.name !== undefined) { raw.name = o.name; mapped.push('name'); }
    if (o.os_type) { raw.os = o.os_type; mapped.push('os_type'); }
    if (clean(o.folder_id)) ignored.push({ field: 'folder_id', reason: 'only a folder id: folder names are not in the file (folder left empty)' });
    if (typeof o.notes === 'string') { raw.notes = o.notes; mapped.push('notes'); }
    if (Array.isArray(o.tags)) { raw.tags = o.tags.map((t) => (typeof t === 'string' ? t : clean(asObj(t)?.name))); mapped.push('tags'); }
    for (const k of ['browser_type', 'core_version', 'times']) if (o[k] !== undefined) ignored.push({ field: k, reason: 'engine/bulk setting: not used' });
    const p = asObj(o.parameters);
    if (p) {
      const flags = asObj(p.flags);
      const custom = (group: string) => !flags || clean(flags[FLAG_FOR[group]!]) === 'custom';
      const fp = asObj(p.fingerprint);
      if (fp) {
        const nav = asObj(fp.navigator), loc = asObj(fp.localization), tz = asObj(fp.timezone), gr = asObj(fp.graphic), sc = asObj(fp.screen);
        const apply = (group: string, fn: () => void, present: boolean) => {
          if (!present) return;
          if (custom(group)) fn(); else ignored.push({ field: 'parameters.fingerprint.' + group, reason: `the source profile uses "${clean(flags?.[FLAG_FOR[group]!]) || 'auto'}" for this group, so the values are not in effect` });
        };
        apply('navigator', () => { raw.ua = nav!.user_agent; raw.hardwareConcurrency = nav!.hardware_concurrency; mapped.push('fingerprint.navigator'); }, !!nav);
        apply('localization', () => { raw.languages = loc!.languages ?? loc!.accept_languages ?? loc!.locale; mapped.push('fingerprint.localization'); }, !!loc);
        apply('timezone', () => { raw.timezone = tz!.zone; mapped.push('fingerprint.timezone'); }, !!tz);
        apply('graphic', () => { raw.gpuVendor = gr!.vendor; raw.gpuRenderer = gr!.renderer; mapped.push('fingerprint.graphic'); }, !!gr);
        apply('screen', () => { raw.resolution = sc!.width && sc!.height ? `${sc!.width}x${sc!.height}` : undefined; mapped.push('fingerprint.screen'); }, !!sc);
        for (const k of Object.keys(fp)) if (!['navigator', 'localization', 'timezone', 'graphic', 'screen'].includes(k) && fp[k] !== undefined) ignored.push({ field: 'parameters.fingerprint.' + k, reason: 'no per-parameter equivalent imported (the profile uses its hardware preset)' });
        if (!flags && (nav || loc || tz || gr || sc)) warnings.push('No "flags" object in the file: the fingerprint values were read as if they were custom');
      }
      const px = asObj(p.proxy);
      if (px) {
        raw.proxy = px; mapped.push('parameters.proxy');
        if (flags && clean(flags.proxy_masking) && clean(flags.proxy_masking) !== 'custom') warnings.push(`proxy_masking is "${clean(flags.proxy_masking)}" in the source: that profile did not use this proxy`);
      }
      const urls = p.custom_start_urls;
      if (Array.isArray(urls)) { raw.startUrls = urls.map((x) => clean(x)).join(' '); mapped.push('parameters.custom_start_urls'); }
      for (const k of ['storage', 'flags']) if (p[k] !== undefined) ignored.push({ field: 'parameters.' + k, reason: 'engine/storage setting: not used' });
    }
    if (opts.defaultDomain) raw.cookieDomain = opts.defaultDomain;
    const row = buildRow(raw);
    row.warnings.push(...warnings);
    return row;
  });
  return { format: 'multilogin', rows, columns: [], notes: ['Multilogin X API profile JSON; notes/tags keys are ASSUMED. The native export (.zip) is encrypted and cannot be imported'], fields: [] };
}

export function parseMultilogin(input: Input, opts: ParseOptions = {}): ParsedImport {
  if (input.kind === 'json') return fromJson(input.value, opts);
  throw new ImportError('A Multilogin import needs the profile JSON (Multilogin X API body). The native export is an encrypted .zip that only Multilogin can read.', 'not_importable');
}
