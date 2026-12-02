// Fingerprint editor: kebab item "Fingerprint..." -> tabbed dialog (Overview / Identity / Display / Locale / Hardware / Privacy / Advanced),
// plus the key knobs in the create modal's "More options". Every control carries a capability badge that comes from the SERVER
// (GET /v1/fingerprint/capabilities + the per-profile effective view): "Applied" / "Preset only" / "Not applied by this engine".
// A parameter the active engine cannot apply is shown greyed out with the reason - never a control that silently does nothing.
import { $, el } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { enc, brief } from '../../core/util.js';
import { toast } from '../../core/toast.js';
import { createDialog } from '../../core/dialog.js';
import { loadCss } from '../../core/css.js';
import { on } from '../../core/bus.js';
import { load, OS_LABEL } from '../../core/data.js';
import { registerKebabItem, registerDialog, registerInit, openDialog } from '../../registry.js';

loadCss('fingerprint');

const TABS = [['overview', 'Overview'], ['identity', 'Identity'], ['display', 'Display'], ['locale', 'Locale'], ['hardware', 'Hardware'], ['privacy', 'Privacy'], ['advanced', 'Advanced']];
const AUTO = ['auto', 'Auto (from preset / seed)'];

// Editable parameters. fields: k = key in the stored entry, kind = text | int | num | list.
const SPEC = {
  userAgent: { tab: 'identity', label: 'User agent', modes: [AUTO, ['custom', 'Custom']], fields: [{ k: 'value', kind: 'text', ph: 'Mozilla/5.0 (...) Chrome/NNN.0.0.0 Safari/537.36', wide: true }] },
  screen: { tab: 'display', label: 'Screen / DPR', modes: [AUTO, ['custom', 'Custom']], fields: [{ k: 'width', kind: 'int', ph: 'width' }, { k: 'height', kind: 'int', ph: 'height' }, { k: 'dpr', kind: 'num', ph: 'DPR (optional)', optional: true }] },
  languages: { tab: 'locale', label: 'Languages', modes: [['auto', 'Auto (preset, or exit IP with a proxy)'], ['real', 'Real (browser default)'], ['custom', 'Custom']], fields: [{ k: 'value', kind: 'list', ph: 'de-DE, de, en-US', wide: true }] },
  timezone: { tab: 'locale', label: 'Timezone', modes: [['auto', 'Auto (preset, or exit IP with a proxy)'], ['real', 'Real (system)'], ['custom', 'Custom']], fields: [{ k: 'value', kind: 'text', ph: 'Europe/Berlin', list: 'fp-tz-list' }] },
  geolocation: { tab: 'locale', label: 'Geolocation', modes: [['auto', 'Auto (preset, or exit IP with a proxy)'], ['real', 'Real (browser prompt)'], ['blocked', 'Blocked'], ['custom', 'Custom']], fields: [{ k: 'lat', kind: 'num', ph: 'latitude' }, { k: 'lon', kind: 'num', ph: 'longitude' }, { k: 'accuracy', kind: 'num', ph: 'accuracy m', optional: true }] },
  webrtc: { tab: 'locale', label: 'WebRTC', modes: [['auto', 'Auto (no non-proxied UDP with a proxy)'], ['real', 'Real'], ['disabled-udp', 'Disable non-proxied UDP'], ['disabled', 'Disabled (same switch as above)']], fields: [] },
  hardwareConcurrency: { tab: 'hardware', label: 'CPU cores', modes: [AUTO, ['real', 'Real'], ['custom', 'Custom']], fields: [{ k: 'value', kind: 'int', ph: '1-32' }] },
  fonts: { tab: 'hardware', label: 'Fonts', modes: [['auto', 'Auto (engine spoofing)'], ['real', 'Real (spoofing off)']], fields: [] },
  doNotTrack: { tab: 'privacy', label: 'Do Not Track', modes: [['auto', 'Auto (leave the browser setting)'], ['unset', 'Off (unset)'], ['on', 'On (DNT: 1)']], fields: [] },
  canvas: { tab: 'privacy', label: 'Canvas', modes: [['auto', 'Auto (engine noise by seed)'], ['real', 'Real (noise off)']], fields: [] },
  webgl: { tab: 'privacy', label: 'WebGL', modes: [['auto', 'Auto (engine noise by seed)'], ['real', 'Real (noise off)']], fields: [] },
  audio: { tab: 'privacy', label: 'Audio', modes: [['auto', 'Auto (engine noise by seed)'], ['real', 'Real (noise off)']], fields: [] },
  clientRects: { tab: 'privacy', label: 'ClientRects', modes: [['auto', 'Auto (engine noise by seed)'], ['real', 'Real (noise off)']], fields: [] },
};
// Read-only rows: values that follow the preset or that no engine can set. Shown with their badge and reason.
const READONLY = [
  ['platform', 'identity', 'Platform'], ['gpu', 'hardware', 'GPU (WebGL metadata)'], ['deviceMemory', 'hardware', 'Device memory'], ['mediaDevices', 'hardware', 'Media devices'],
  ['speechVoices', 'hardware', 'Speech voices'], ['battery', 'hardware', 'Battery'], ['portScanProtection', 'advanced', 'Port-scan protection'], ['tls', 'advanced', 'TLS / JA3'],
];

const fmt = (v) => (typeof v === 'string' ? v : brief(v));

function badge(eff) {
  const a = eff ? eff.applied : 'not-applied';
  const [cls, text] = a === 'not-applied' ? ['none', 'Not applied by this engine'] : a === 'preset-only' ? ['preset', 'Preset only'] : ['applied', 'Applied'];
  return el('span', { class: 'fp-badge ' + cls, title: (eff && eff.note) || '', text });
}
function sourceTag(eff) { return el('span', { class: 'fp-src ' + (eff.source === 'custom' ? 'custom' : eff.source === 'not-applied' ? 'not-applied' : ''), text: eff.source }); }

/** Reads one field value according to its kind; throws a readable Error. */
function readField(f, input, label) {
  const raw = input.value.trim();
  if (!raw) { if (f.optional) return undefined; throw new Error(`${label}: ${f.k} is required`); }
  if (f.kind === 'text') return raw;
  if (f.kind === 'list') return raw.split(/[\s,]+/).filter(Boolean);
  const n = Number(raw);
  if (!Number.isFinite(n) || (f.kind === 'int' && !Number.isInteger(n))) throw new Error(`${label}: ${f.k} must be a ${f.kind === 'int' ? 'whole ' : ''}number`);
  return n;
}

function build(body, handle) {
  const ctx = { p: null, data: null, caps: null, presets: [], tab: 'overview', getters: {}, extra: {} };
  const head = el('div', { class: 'fp-head' });
  const tabs = el('div', { class: 'fp-tabs', role: 'tablist' });
  const panel = el('div', { class: 'fp-panel', role: 'tabpanel' });
  const report = el('div', { class: 'fp-report', hidden: '', role: 'status' });
  const bSave = el('button', { type: 'button', class: 'primary', text: 'Save' });
  const bVal = el('button', { type: 'button', text: 'Validate' });
  const bReset = el('button', { type: 'button', text: 'Reset to auto' });
  const bRand = el('button', { type: 'button', text: 'Randomize...', title: 'New coherent preset + seed + noise seed' });
  const actions = el('div', { class: 'fp-actions' }, bSave, bVal, bReset, el('span', { class: 'fp-spacer' }), bRand);
  const tzList = el('datalist', { id: 'fp-tz-list' });
  try { for (const z of Intl.supportedValuesOf('timeZone')) tzList.append(el('option', { value: z })); } catch { /* old engine: free text only */ }
  body.append(head, tabs, panel, actions, report, tzList);

  const eff = (param) => (ctx.data.effective.find((e) => e.param === param)) || null;
  const capOf = (param) => (param === 'noiseSeed' ? ctx.caps.noiseSeed : ctx.caps.params[param]);

  function showReport(kind, title, items) {
    report.hidden = false;
    report.className = 'fp-report ' + kind;
    report.replaceChildren(el('strong', { text: title }));
    if (items && items.length) report.append(el('ul', null, ...items.map((t) => el('li', { text: t }))));
  }
  function showError(e) {
    const d = e.data || {};
    const items = [];
    for (const x of d.problems || []) items.push(`${x.param}: ${x.message}${x.hint ? ' Fix: ' + x.hint : ''}`);
    for (const x of d.notApplied || []) items.push(`${x.param}: ${x.reason}`);
    showReport('bad', e.message, items);
  }

  function row(label, ctl, param, note) {
    const e = param ? eff(param) : null;
    return el('div', { class: 'fp-row' }, el('div', { class: 'fp-label', text: label }), el('div', { class: 'fp-ctl' }, ...ctl, note ? el('p', { class: 'fp-note', text: note }) : null), e ? badge(e) : el('span'));
  }

  function control(param) {
    const spec = SPEC[param];
    const cap = capOf(param);
    const cur = ctx.data.overrides[param];
    const allowed = new Set(cap.modes);
    const sel = el('select', { 'aria-label': spec.label + ' mode' });
    for (const [v, l] of spec.modes) if (v === 'auto' || allowed.has(v)) sel.append(el('option', { value: v, text: l }));
    if (cur && ![...sel.options].some((o) => o.value === cur.mode)) sel.append(el('option', { value: cur.mode, text: `${cur.mode} (not applied by this engine)` }));
    sel.value = cur ? cur.mode : 'auto';
    const inputs = spec.fields.map((f) => {
      const i = el('input', { type: f.kind === 'text' || f.kind === 'list' ? 'text' : 'number', class: f.wide ? 'fp-wide' : f.kind === 'text' ? '' : 'fp-num', placeholder: f.ph, 'aria-label': spec.label + ' ' + f.k, ...(f.kind === 'num' ? { step: 'any' } : {}), ...(f.list ? { list: f.list } : {}) });
      const v = cur && cur[f.k];
      i.value = v === undefined || v === null ? '' : Array.isArray(v) ? v.join(', ') : String(v);
      return i;
    });
    const sync = () => { for (const i of inputs) i.disabled = sel.value !== 'custom'; };
    sel.addEventListener('change', sync); sync();
    const only = allowed.size <= 1 && !cur;
    if (only) { sel.disabled = true; for (const i of inputs) i.disabled = true; }
    ctx.getters[param] = () => {
      if (sel.value === 'auto') return null;
      const o = { mode: sel.value };
      if (sel.value === 'custom') spec.fields.forEach((f, ix) => { const v = readField(f, inputs[ix], spec.label); if (v !== undefined) o[f.k] = v; });
      return o;
    };
    const e = eff(param);
    return row(spec.label, [sel, ...inputs], param, only || (e && e.applied === 'not-applied') ? cap.note : null);
  }

  function readonlyRow(param, label) {
    const e = eff(param);
    return row(label, [el('span', { text: e ? fmt(e.value) : '' })], param, e ? e.note : null);
  }

  const panels = {
    overview() {
      const d = ctx.preview || ctx.data;
      const out = [];
      out.push(el('p', { class: 'hint', text: `Engine: ${d.engine} (${d.engineKind})${d.chromeMajor ? ', Chromium ' + d.chromeMajor : ''}. Window mode: ${d.windowMode}. Preset: ${d.preset || 'auto-picked from the seed'}.` }));
      const t = el('table', { class: 'fp-table' }, el('thead', null, el('tr', null, ...['Parameter', 'Effective value', 'Source', 'Applied'].map((h) => el('th', { scope: 'col', text: h })))));
      const tb = el('tbody');
      for (const e of d.effective) tb.append(el('tr', null, el('td', { text: e.param }), el('td', { class: 'fp-val', text: fmt(e.value) }), el('td', null, sourceTag(e)), el('td', null, badge(e))));
      t.append(tb);
      out.push(t);
      const coh = d.coherence;
      out.push(el('div', { class: 'fp-report ' + (coh.ok ? 'good' : 'bad') }, el('strong', { text: coh.ok ? 'Coherent: UA, platform, client hints and preset agree.' : 'Incoherent fingerprint' }),
        coh.problems.length || coh.warnings.length ? el('ul', null, ...coh.problems.map((x) => el('li', { text: `${x.param}: ${x.message}${x.hint ? ' Fix: ' + x.hint : ''}` })), ...coh.warnings.map((x) => el('li', { text: `Note, ${x.param}: ${x.message}` }))) : null));
      if (d.notApplied.length) out.push(el('div', { class: 'fp-report bad' }, el('strong', { text: 'Stored but NOT applied by this engine / window mode' }), el('ul', null, ...d.notApplied.map((x) => el('li', { text: `${x.param}: ${x.reason}` })))));
      if (d.running && d.running.appliedOverrides) out.push(el('p', { class: 'hint', text: `Running now: applied ${d.running.appliedOverrides.join(', ') || 'none'}; not applied ${d.running.notApplied.map((x) => x.param).join(', ') || 'none'}.` }));
      return out;
    },
    identity() {
      const d = ctx.data;
      const sel = el('select', { 'aria-label': 'Hardware preset' });
      for (const os of ['windows', 'macos', 'linux']) {
        const g = el('optgroup', { label: OS_LABEL[os] });
        for (const pr of ctx.presets.filter((x) => x.os === os)) g.append(el('option', { value: pr.id, text: pr.label }));
        if (g.children.length) sel.append(g);
      }
      if (d.preset) sel.value = d.preset; else sel.prepend(el('option', { value: '', text: '(auto-picked from the seed)' })), sel.value = '';
      ctx.extra.preset = () => (sel.value && sel.value !== d.preset ? sel.value : undefined);
      return [
        row('OS / hardware preset', [sel], null, 'The preset fixes OS, platform, client hints, GPU, screens, cores and fonts together. Changing it changes the OS; overrides are re-validated against it.'),
        readonlyRow('platform', 'Platform'),
        control('userAgent'),
        el('p', { class: 'hint', text: 'A custom UA must be a Chrome UA of the profile OS. Client-hint brands and platform follow it. The browser binary stays what it really is.' }),
      ];
    },
    display() {
      const out = [control('screen')];
      if (ctx.data.windowMode === 'natural') {
        const b = el('button', { type: 'button', text: 'Switch this profile to emulated window mode' });
        b.addEventListener('click', async () => { try { await api('PATCH', `/profiles/${enc(ctx.p.id)}`, { windowMode: 'emulated' }); await refresh(); toast('ok', 'Window mode: emulated'); } catch (e) { showError(e); } });
        out.push(el('div', { class: 'fp-row' }, el('div', { class: 'fp-label', text: 'Window mode' }), el('div', { class: 'fp-ctl' }, b, el('p', { class: 'fp-note', text: 'Natural window mode shows the real monitor, so a custom screen/DPR is not applied there (headless always applies it).' })), el('span')));
      }
      return out;
    },
    locale() { return ['languages', 'timezone', 'geolocation', 'webrtc'].map(control); },
    hardware() { return [control('hardwareConcurrency'), readonlyRow('gpu', 'GPU (WebGL metadata)'), readonlyRow('deviceMemory', 'Device memory'), readonlyRow('battery', 'Battery'), readonlyRow('mediaDevices', 'Media devices'), control('fonts'), readonlyRow('speechVoices', 'Speech voices')]; },
    privacy() {
      const seed = el('input', { type: 'number', class: 'fp-num', placeholder: 'auto', 'aria-label': 'Noise seed' });
      const cur = ctx.data.overrides.noiseSeed;
      seed.value = cur === undefined ? '' : String(cur);
      const nc = capOf('noiseSeed');
      if (nc.applied === 'not-applied') seed.disabled = true;
      ctx.extra.noiseSeed = () => { const t = seed.value.trim(); if (!t) return null; const n = Number(t); if (!Number.isInteger(n) || n < 0) throw new Error('Noise seed must be a whole number >= 0'); return n; };
      const re = el('button', { type: 'button', text: 'Re-roll noise', title: 'New random noise seed: canvas, WebGL, audio, ClientRects and fonts all change together (the engine has one noise seed)' });
      re.disabled = nc.applied === 'not-applied';
      re.addEventListener('click', () => reroll(['noise']));
      const e = { applied: nc.applied, note: nc.note };
      return [control('doNotTrack'), control('canvas'), control('webgl'), control('audio'), control('clientRects'),
        el('div', { class: 'fp-row' }, el('div', { class: 'fp-label', text: 'Noise seed' }), el('div', { class: 'fp-ctl' }, seed, re, el('p', { class: 'fp-note', text: nc.note })), badge(e))];
    },
    advanced() {
      const force = el('input', { type: 'checkbox', id: 'fp-force' });
      force.checked = !!ctx.data.overrides.force;
      ctx.extra.force = () => force.checked;
      const rs = el('button', { type: 'button', text: 'New seed (re-derives screen, cores, fonts...)' });
      rs.addEventListener('click', () => reroll(['seed']));
      const rp = el('button', { type: 'button', text: 'New preset (same OS)' });
      rp.addEventListener('click', () => reroll(['preset']));
      return [
        el('div', { class: 'fp-row' }, el('div', { class: 'fp-label', text: 'Force' }), el('div', { class: 'fp-ctl' }, el('label', { class: 'inline' }, force, el('span', { text: 'Allow incoherent or not-applicable values (problems become launch warnings)' }))), el('span')),
        el('div', { class: 'fp-row' }, el('div', { class: 'fp-label', text: 'Re-roll' }), el('div', { class: 'fp-ctl' }, rs, rp), el('span')),
        readonlyRow('portScanProtection', 'Port-scan protection'), readonlyRow('tls', 'TLS / JA3'),
        el('div', { class: 'fp-row' }, el('div', { class: 'fp-label', text: 'Stored overrides' }), el('pre', { class: 'fp-pre', text: JSON.stringify(ctx.data.overrides, null, 2) }), el('span')),
      ];
    },
  };

  function renderTabs() {
    tabs.replaceChildren(...TABS.map(([id, label]) => {
      const b = el('button', { type: 'button', class: 'fp-tab', role: 'tab', 'aria-selected': String(id === ctx.tab), text: label });
      b.addEventListener('click', () => { ctx.tab = id; render(); });
      return b;
    }));
  }
  function render() {
    ctx.getters = {}; ctx.extra = {}; ctx.preview = null;
    head.replaceChildren(el('strong', { text: ctx.p.name }), el('span', { class: 'fp-eng', text: `${ctx.data.engine} - hover a badge for the reason` }));
    renderTabs();
    // All tabs are built (so Save reads every control), only the active one is shown.
    const wrap = TABS.map(([id]) => {
      const c = el('div', { 'data-tab': id }, ...panels[id]());
      c.hidden = id !== ctx.tab;
      return c;
    });
    panel.replaceChildren(...wrap);
  }

  function collect() {
    const overrides = {};
    for (const [param, g] of Object.entries(ctx.getters)) overrides[param] = g();
    if (ctx.extra.noiseSeed) overrides.noiseSeed = ctx.extra.noiseSeed();
    const body2 = { overrides };
    const pr = ctx.extra.preset && ctx.extra.preset();
    if (pr) body2.preset = pr;
    if (ctx.extra.force && ctx.extra.force()) body2.force = true;
    return body2;
  }
  async function refresh() {
    const id = enc(ctx.p.id);
    ctx.data = await api('GET', `/profiles/${id}/fingerprint`);
    ctx.caps = await api('GET', `/fingerprint/capabilities?windowMode=${ctx.data.windowMode}`);
    render();
  }
  async function guarded(fn) {
    for (const b of [bSave, bVal, bReset, bRand]) b.disabled = true;
    try { await fn(); } catch (e) { showError(e); } finally { for (const b of [bSave, bVal, bReset, bRand]) b.disabled = false; }
  }
  async function reroll(surfaces) {
    await guarded(async () => {
      const r = await api('POST', `/profiles/${enc(ctx.p.id)}/fingerprint/reroll`, { surfaces });
      ctx.data = r; ctx.caps = await api('GET', `/fingerprint/capabilities?windowMode=${r.windowMode}`); render(); await load();
      showReport('good', 'Re-rolled: ' + r.rerolled.join(', '), [r.note, r.restartRequired ? 'The profile is running: restart it to apply.' : null].filter(Boolean));
    });
  }

  bSave.addEventListener('click', () => guarded(async () => {
    const r = await api('PATCH', `/profiles/${enc(ctx.p.id)}/fingerprint`, collect());
    ctx.data = r; ctx.caps = await api('GET', `/fingerprint/capabilities?windowMode=${r.windowMode}`); render(); await load();
    toast('ok', 'Fingerprint saved', r.restartRequired ? 'Restart the running profile to apply it.' : undefined);
    showReport('good', 'Saved', r.notApplied.map((x) => `Not applied: ${x.param}: ${x.reason}`));
  }));
  bVal.addEventListener('click', () => guarded(async () => {
    const r = await api('POST', `/profiles/${enc(ctx.p.id)}/fingerprint/validate`, collect());
    const items = [...r.problems.map((x) => `${x.param}: ${x.message}${x.hint ? ' Fix: ' + x.hint : ''}`), ...r.warnings.map((x) => `Note, ${x.param}: ${x.message}`), ...r.notApplied.map((x) => `Not applied: ${x.param}: ${x.reason}`)];
    showReport(r.ok ? 'good' : 'bad', r.ok ? 'Coherent (nothing saved)' : 'Incoherent (nothing saved)', items);
    // The Overview tab previews the UNSAVED draft (effective values, sources, applied/not applied).
    ctx.preview = { ...ctx.data, effective: r.effective, notApplied: r.notApplied, coherence: { ok: r.ok, problems: r.problems, warnings: r.warnings } };
    const ov = panel.querySelector('[data-tab="overview"]');
    if (ov) ov.replaceChildren(el('p', { class: 'hint', text: 'Preview of the UNSAVED draft (Save to keep it).' }), ...panels.overview());
  }));
  bReset.addEventListener('click', () => guarded(async () => {
    if (!confirm('Clear every fingerprint override of this profile (back to auto)?')) return;
    const all = {}; for (const k of Object.keys(ctx.data.overrides)) if (k !== 'force') all[k] = null;
    const r = await api('PATCH', `/profiles/${enc(ctx.p.id)}/fingerprint`, { overrides: all });
    ctx.data = r; render(); await load(); showReport('good', 'All overrides cleared');
  }));
  bRand.addEventListener('click', () => {
    if (confirm('Randomize this profile: new hardware preset, seed and noise seed? Your overrides are kept and re-validated.')) reroll(['all']);
  });

  handle.fp = {
    async show(p) {
      ctx.p = p; ctx.tab = 'overview'; report.hidden = true;
      if (!ctx.presets.length) { try { ctx.presets = (await api('GET', '/presets')).presets; } catch { ctx.presets = []; } }
      await refresh();
    },
  };
}

let dlg;
function openFingerprint(p) {
  if (!dlg) dlg = createDialog({ id: 'dlg-fp', title: 'Fingerprint', wide: true, build });
  return dlg.fp.show(p).then(() => dlg.dialog.showModal()).catch((e) => toast('err', 'Could not load the fingerprint', e.message));
}
registerDialog({ id: 'fingerprint', open: openFingerprint });
registerKebabItem({ id: 'fingerprint-editor', order: 25, build: (p) => ({ label: 'Fingerprint...', fn: () => openDialog('fingerprint', p) }) });

// ---------- create modal: key knobs in "More options" ----------
function initCreateKnobs() {
  const more = document.querySelector('#cr-more .more');
  if (!more) return;
  const sel = (label, opts) => { const s = el('select', { 'aria-label': label }); for (const [v, t] of opts) s.append(el('option', { value: v, text: t })); return s; };
  const dnt = sel('Do Not Track', [['auto', 'Auto'], ['unset', 'Off'], ['on', 'On (DNT: 1)']]);
  const tzMode = sel('Timezone', [['auto', 'Auto'], ['custom', 'Custom']]);
  const tz = el('input', { type: 'text', placeholder: 'Europe/Berlin', list: 'fp-tz-list-cr', 'aria-label': 'Timezone' });
  const lgMode = sel('Languages', [['auto', 'Auto'], ['custom', 'Custom']]);
  const lg = el('input', { type: 'text', placeholder: 'de-DE, de', 'aria-label': 'Languages' });
  const rtc = sel('WebRTC', [['auto', 'Auto'], ['real', 'Real'], ['disabled-udp', 'Disable non-proxied UDP']]);
  const noise = el('input', { type: 'checkbox', 'aria-label': 'Use real canvas, WebGL, audio and ClientRects values' });
  const noiseNote = el('p', { class: 'fp-note', text: 'Real values: engine noise off for canvas, WebGL, audio and ClientRects.' });
  const tzList = el('datalist', { id: 'fp-tz-list-cr' });
  try { for (const z of Intl.supportedValuesOf('timeZone')) tzList.append(el('option', { value: z })); } catch { /* free text */ }
  const box = el('div', { class: 'fp-more' },
    el('strong', { text: 'Fingerprint (what the engine really applies is shown in Edit > Fingerprint...)' }),
    el('label', null, 'Do Not Track ', dnt), el('div', { class: 'fp-ctl' }, 'Timezone ', tzMode, tz), el('div', { class: 'fp-ctl' }, 'Languages ', lgMode, lg),
    el('label', null, 'WebRTC ', rtc), el('label', { class: 'inline' }, noise, el('span', { text: 'Real canvas / WebGL / audio / rects' })), noiseNote, tzList);
  more.append(box);
  const sync = () => { tz.disabled = tzMode.value !== 'custom'; lg.disabled = lgMode.value !== 'custom'; };
  tzMode.addEventListener('change', sync); lgMode.addEventListener('change', sync); sync();
  const reset = () => { dnt.value = 'auto'; tzMode.value = 'auto'; lgMode.value = 'auto'; rtc.value = 'auto'; noise.checked = false; tz.value = ''; lg.value = ''; sync(); };
  const dlgCreate = $('dlg-create');
  if (dlgCreate) dlgCreate.addEventListener('close', reset);
  const det = $('cr-more');
  if (det) det.addEventListener('toggle', async () => {
    if (!det.open) return;
    try {
      const c = await api('GET', '/fingerprint/capabilities');
      const can = (p, m) => c.params[p].modes.includes(m);
      for (const o of dnt.options) o.disabled = o.value !== 'auto' && !can('doNotTrack', o.value);
      for (const o of rtc.options) o.disabled = o.value !== 'auto' && !can('webrtc', o.value);
      noise.disabled = !can('canvas', 'real');
      noiseNote.textContent = noise.disabled ? 'Not applied by this engine: ' + c.params.canvas.note : 'Real values: engine noise off for canvas, WebGL, audio and ClientRects.';
    } catch { /* capabilities unavailable: leave the knobs usable, the server validates */ }
  });
  // create.js emits this with the POST body just before sending it.
  on('create:body', (body) => {
    const ov = {};
    if (dnt.value !== 'auto') ov.doNotTrack = { mode: dnt.value };
    if (tzMode.value === 'custom') { if (!tz.value.trim()) throw new Error('Timezone: enter an IANA id such as Europe/Berlin'); ov.timezone = { mode: 'custom', value: tz.value.trim() }; }
    if (lgMode.value === 'custom') { const v = lg.value.split(/[\s,]+/).filter(Boolean); if (!v.length) throw new Error('Languages: enter at least one tag such as de-DE'); ov.languages = { mode: 'custom', value: v }; }
    if (rtc.value !== 'auto') ov.webrtc = { mode: rtc.value };
    if (noise.checked && !noise.disabled) for (const k of ['canvas', 'webgl', 'audio', 'clientRects']) ov[k] = { mode: 'real' };
    if (Object.keys(ov).length) body.fingerprintOverrides = ov;
  });
}
registerInit(initCreateKnobs);
