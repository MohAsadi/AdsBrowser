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
import { t, onLocaleChange } from '../../core/i18n.js';
import { registerKebabItem, registerDialog, registerInit, openDialog } from '../../registry.js';

loadCss('fingerprint');

// All labels are resolved lazily (at render time) so a language switch is picked up the next time the dialog is built.
const tabList = () => [['overview', t('fp.tab.overview', 'Overview')], ['identity', t('fp.tab.identity', 'Identity')], ['display', t('fp.tab.display', 'Display')], ['locale', t('fp.tab.locale', 'Locale')], ['hardware', t('fp.tab.hardware', 'Hardware')], ['privacy', t('fp.tab.privacy', 'Privacy')], ['advanced', t('fp.tab.advanced', 'Advanced')]];

// Editable parameters. fields: k = key in the stored entry, kind = text | int | num | list.
function specs() {
  const AUTO = ['auto', t('fp.mode.autoPreset', 'Auto (from preset / seed)')];
  const CUSTOM = ['custom', t('fp.mode.custom', 'Custom')];
  const autoIp = ['auto', t('fp.mode.autoIp', 'Auto (preset, or exit IP with a proxy)')];
  const autoNoise = ['auto', t('fp.mode.autoNoise', 'Auto (engine noise by seed)')];
  const realNoise = ['real', t('fp.mode.realNoiseOff', 'Real (noise off)')];
  return {
    userAgent: {
      tab: 'identity', label: t('fp.param.userAgent', 'User agent'), modes: [AUTO, CUSTOM],
      fields: [{ k: 'value', kind: 'text', wide: true,
        ph: 'Mozilla/5.0 (...) Chrome/NNN.0.0.0 Safari/537.36' }], // i18n-ok
    },
    screen: { tab: 'display', label: t('fp.param.screen', 'Screen / DPR'), modes: [AUTO, CUSTOM], fields: [{ k: 'width', kind: 'int', ph: t('fp.ph.width', 'width') }, { k: 'height', kind: 'int', ph: t('fp.ph.height', 'height') }, { k: 'dpr', kind: 'num', ph: t('fp.ph.dpr', 'DPR (optional)'), optional: true }] },
    languages: {
      tab: 'locale', label: t('fp.param.languages', 'Languages'), modes: [autoIp, ['real', t('fp.mode.realBrowser', 'Real (browser default)')], CUSTOM],
      fields: [{ k: 'value', kind: 'list', wide: true,
        ph: 'de-DE, de, en-US' }], // i18n-ok
    },
    timezone: {
      tab: 'locale', label: t('fp.param.timezone', 'Timezone'), modes: [autoIp, ['real', t('fp.mode.realSystem', 'Real (system)')], CUSTOM],
      fields: [{ k: 'value', kind: 'text', list: 'fp-tz-list',
        ph: 'Europe/Berlin' }], // i18n-ok
    },
    geolocation: { tab: 'locale', label: t('fp.param.geolocation', 'Geolocation'), modes: [autoIp, ['real', t('fp.mode.realPrompt', 'Real (browser prompt)')], ['blocked', t('fp.mode.blocked', 'Blocked')], CUSTOM], fields: [{ k: 'lat', kind: 'num', ph: t('fp.ph.lat', 'latitude') }, { k: 'lon', kind: 'num', ph: t('fp.ph.lon', 'longitude') }, { k: 'accuracy', kind: 'num', ph: t('fp.ph.accuracy', 'accuracy m'), optional: true }] },
    webrtc: { tab: 'locale', label: t('fp.param.webrtc', 'WebRTC'), modes: [['auto', t('fp.mode.rtcAuto', 'Auto (no non-proxied UDP with a proxy)')], ['real', t('fp.mode.real', 'Real')], ['disabled-udp', t('fp.mode.rtcUdp', 'Disable non-proxied UDP')], ['disabled', t('fp.mode.rtcDisabled', 'Disabled (same switch as above)')]], fields: [] },
    hardwareConcurrency: { tab: 'hardware', label: t('fp.param.cpu', 'CPU cores'), modes: [AUTO, ['real', t('fp.mode.real', 'Real')], CUSTOM], fields: [{ k: 'value', kind: 'int', ph: '1-32' }] }, // i18n-ok
    fonts: { tab: 'hardware', label: t('fp.param.fonts', 'Fonts'), modes: [['auto', t('fp.mode.fontsAuto', 'Auto (engine spoofing)')], ['real', t('fp.mode.fontsReal', 'Real (spoofing off)')]], fields: [] },
    doNotTrack: { tab: 'privacy', label: t('fp.param.dnt', 'Do Not Track'), modes: [['auto', t('fp.mode.dntAuto', 'Auto (leave the browser setting)')], ['unset', t('fp.mode.dntUnset', 'Off (unset)')], ['on', t('fp.mode.dntOn', 'On (DNT: 1)')]], fields: [] },
    canvas: { tab: 'privacy', label: t('fp.param.canvas', 'Canvas'), modes: [autoNoise, realNoise], fields: [] },
    webgl: { tab: 'privacy', label: t('fp.param.webgl', 'WebGL'), modes: [autoNoise, realNoise], fields: [] },
    audio: { tab: 'privacy', label: t('fp.param.audio', 'Audio'), modes: [autoNoise, realNoise], fields: [] },
    clientRects: { tab: 'privacy', label: t('fp.param.clientRects', 'ClientRects'), modes: [autoNoise, realNoise], fields: [] },
  };
}
// Read-only rows: values that follow the preset or that no engine can set. Shown with their badge and reason.
function roLabel(param) {
  return {
    platform: t('fp.ro.platform', 'Platform'), gpu: t('fp.ro.gpu', 'GPU (WebGL metadata)'), deviceMemory: t('fp.ro.deviceMemory', 'Device memory'), mediaDevices: t('fp.ro.mediaDevices', 'Media devices'),
    speechVoices: t('fp.ro.speechVoices', 'Speech voices'), battery: t('fp.ro.battery', 'Battery'), portScanProtection: t('fp.ro.portScan', 'Port-scan protection'), tls: t('fp.ro.tls', 'TLS / JA3'),
  }[param];
}

const fmt = (v) => (typeof v === 'string' ? v : brief(v));
const problemText = (x) => (x.hint ? t('fp.problem.fix', '{param}: {message} Fix: {hint}', { param: x.param, message: x.message, hint: x.hint }) : t('fp.problem.plain', '{param}: {message}', { param: x.param, message: x.message }));
const warningText = (x) => t('fp.problem.note', 'Note, {param}: {message}', { param: x.param, message: x.message });
const notAppliedText = (x) => t('fp.problem.reason', '{param}: {reason}', { param: x.param, reason: x.reason });

function badge(eff) {
  const a = eff ? eff.applied : 'not-applied';
  const [cls, text] = a === 'not-applied' ? ['none', t('fp.badge.none', 'Not applied by this engine')] : a === 'preset-only' ? ['preset', t('fp.badge.preset', 'Preset only')] : ['applied', t('fp.badge.applied', 'Applied')];
  return el('span', { class: 'fp-badge ' + cls, title: (eff && eff.note) || '', text });
}
function sourceTag(eff) { return el('span', { class: 'fp-src ' + (eff.source === 'custom' ? 'custom' : eff.source === 'not-applied' ? 'not-applied' : ''), text: eff.source }); }

/** Reads one field value according to its kind; throws a readable Error. */
function readField(f, input, label) {
  const raw = input.value.trim();
  if (!raw) { if (f.optional) return undefined; throw new Error(t('fp.err.required', '{label}: {field} is required', { label, field: f.k })); }
  if (f.kind === 'text') return raw;
  if (f.kind === 'list') return raw.split(/[\s,]+/).filter(Boolean);
  const n = Number(raw);
  if (!Number.isFinite(n) || (f.kind === 'int' && !Number.isInteger(n))) {
    throw new Error(f.kind === 'int' ? t('fp.err.whole', '{label}: {field} must be a whole number', { label, field: f.k }) : t('fp.err.number', '{label}: {field} must be a number', { label, field: f.k }));
  }
  return n;
}

function build(body, handle) {
  const ctx = { p: null, data: null, caps: null, presets: [], tab: 'overview', getters: {}, extra: {} };
  const SPEC = specs();
  const head = el('div', { class: 'fp-head' });
  const tabs = el('div', { class: 'fp-tabs', role: 'tablist' });
  const panel = el('div', { class: 'fp-panel', role: 'tabpanel' });
  const report = el('div', { class: 'fp-report', hidden: '', role: 'status' });
  const bSave = el('button', { type: 'button', class: 'primary', text: t('fp.btn.save', 'Save') });
  const bVal = el('button', { type: 'button', text: t('fp.btn.validate', 'Validate') });
  const bReset = el('button', { type: 'button', text: t('fp.btn.reset', 'Reset to auto') });
  const bRand = el('button', { type: 'button', text: t('fp.btn.randomize', 'Randomize...'), title: t('fp.btn.randomizeTip', 'New coherent preset + seed + noise seed') });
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
    if (items && items.length) report.append(el('ul', null, ...items.map((s) => el('li', { text: s }))));
  }
  function showError(e) {
    const d = e.data || {};
    const items = [];
    for (const x of d.problems || []) items.push(problemText(x));
    for (const x of d.notApplied || []) items.push(notAppliedText(x));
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
    const sel = el('select', { 'aria-label': t('fp.aria.mode', '{label} mode', { label: spec.label }) });
    for (const [v, l] of spec.modes) if (v === 'auto' || allowed.has(v)) sel.append(el('option', { value: v, text: l }));
    if (cur && ![...sel.options].some((o) => o.value === cur.mode)) sel.append(el('option', { value: cur.mode, text: t('fp.mode.notApplied', '{mode} (not applied by this engine)', { mode: cur.mode }) }));
    sel.value = cur ? cur.mode : 'auto';
    const inputs = spec.fields.map((f) => {
      const i = el('input', { type: f.kind === 'text' || f.kind === 'list' ? 'text' : 'number', class: f.wide ? 'fp-wide' : f.kind === 'text' ? '' : 'fp-num', placeholder: f.ph, 'aria-label': t('fp.aria.field', '{label} {field}', { label: spec.label, field: f.k }), ...(f.kind === 'num' ? { step: 'any' } : {}), ...(f.list ? { list: f.list } : {}) });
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

  function readonlyRow(param) {
    const e = eff(param);
    return row(roLabel(param), [el('span', { text: e ? fmt(e.value) : '' })], param, e ? e.note : null);
  }

  const panels = {
    overview() {
      const d = ctx.preview || ctx.data;
      const out = [];
      const preset = d.preset || t('fp.ov.autoPicked', 'auto-picked from the seed');
      out.push(el('p', { class: 'hint', text: d.chromeMajor
        ? t('fp.ov.engineChromium', 'Engine: {engine} ({kind}), Chromium {major}. Window mode: {mode}. Preset: {preset}.', { engine: d.engine, kind: d.engineKind, major: d.chromeMajor, mode: d.windowMode, preset })
        : t('fp.ov.engine', 'Engine: {engine} ({kind}). Window mode: {mode}. Preset: {preset}.', { engine: d.engine, kind: d.engineKind, mode: d.windowMode, preset }) }));
      const table = el('table', { class: 'fp-table' }, el('thead', null, el('tr', null, ...[t('fp.ov.colParam', 'Parameter'), t('fp.ov.colValue', 'Effective value'), t('fp.ov.colSource', 'Source'), t('fp.ov.colApplied', 'Applied')].map((h) => el('th', { scope: 'col', text: h })))));
      const tb = el('tbody');
      for (const e of d.effective) tb.append(el('tr', null, el('td', { text: e.param }), el('td', { class: 'fp-val', text: fmt(e.value) }), el('td', null, sourceTag(e)), el('td', null, badge(e))));
      table.append(tb);
      out.push(table);
      const coh = d.coherence;
      out.push(el('div', { class: 'fp-report ' + (coh.ok ? 'good' : 'bad') }, el('strong', { text: coh.ok ? t('fp.ov.coherent', 'Coherent: UA, platform, client hints and preset agree.') : t('fp.ov.incoherent', 'Incoherent fingerprint') }),
        coh.problems.length || coh.warnings.length ? el('ul', null, ...coh.problems.map((x) => el('li', { text: problemText(x) })), ...coh.warnings.map((x) => el('li', { text: warningText(x) }))) : null));
      if (d.notApplied.length) out.push(el('div', { class: 'fp-report bad' }, el('strong', { text: t('fp.ov.notApplied', 'Stored but NOT applied by this engine / window mode') }), el('ul', null, ...d.notApplied.map((x) => el('li', { text: notAppliedText(x) })))));
      if (d.running && d.running.appliedOverrides) {
        out.push(el('p', { class: 'hint', text: t('fp.ov.running', 'Running now: applied {applied}; not applied {notApplied}.', {
          applied: d.running.appliedOverrides.join(', ') || t('fp.none', 'none'),
          notApplied: d.running.notApplied.map((x) => x.param).join(', ') || t('fp.none', 'none'),
        }) }));
      }
      return out;
    },
    identity() {
      const d = ctx.data;
      const sel = el('select', { 'aria-label': t('fp.aria.preset', 'Hardware preset') });
      for (const os of ['windows', 'macos', 'linux']) {
        const g = el('optgroup', { label: OS_LABEL[os] });
        for (const pr of ctx.presets.filter((x) => x.os === os)) g.append(el('option', { value: pr.id, text: pr.label }));
        if (g.children.length) sel.append(g);
      }
      if (d.preset) sel.value = d.preset; else sel.prepend(el('option', { value: '', text: t('fp.preset.auto', '(auto-picked from the seed)') })), sel.value = '';
      ctx.extra.preset = () => (sel.value && sel.value !== d.preset ? sel.value : undefined);
      return [
        row(t('fp.preset.label', 'OS / hardware preset'), [sel], null, t('fp.preset.note', 'The preset fixes OS, platform, client hints, GPU, screens, cores and fonts together. Changing it changes the OS; overrides are re-validated against it.')),
        readonlyRow('platform'),
        control('userAgent'),
        el('p', { class: 'hint', text: t('fp.ua.hint', 'A custom UA must be a Chrome UA of the profile OS. Client-hint brands and platform follow it. The browser binary stays what it really is.') }),
      ];
    },
    display() {
      const out = [control('screen')];
      if (ctx.data.windowMode === 'natural') {
        const b = el('button', { type: 'button', text: t('fp.win.switch', 'Switch this profile to emulated window mode') });
        b.addEventListener('click', async () => { try { await api('PATCH', `/profiles/${enc(ctx.p.id)}`, { windowMode: 'emulated' }); await refresh(); toast('ok', t('fp.win.switched', 'Window mode: emulated')); } catch (e) { showError(e); } });
        out.push(el('div', { class: 'fp-row' }, el('div', { class: 'fp-label', text: t('fp.win.label', 'Window mode') }), el('div', { class: 'fp-ctl' }, b, el('p', { class: 'fp-note', text: t('fp.win.note', 'Natural window mode shows the real monitor, so a custom screen/DPR is not applied there (headless always applies it).') })), el('span')));
      }
      return out;
    },
    locale() { return ['languages', 'timezone', 'geolocation', 'webrtc'].map(control); },
    hardware() { return [control('hardwareConcurrency'), readonlyRow('gpu'), readonlyRow('deviceMemory'), readonlyRow('battery'), readonlyRow('mediaDevices'), control('fonts'), readonlyRow('speechVoices')]; },
    privacy() {
      const seed = el('input', { type: 'number', class: 'fp-num', placeholder: t('fp.ph.auto', 'auto'), 'aria-label': t('fp.noise.label', 'Noise seed') });
      const cur = ctx.data.overrides.noiseSeed;
      seed.value = cur === undefined ? '' : String(cur);
      const nc = capOf('noiseSeed');
      if (nc.applied === 'not-applied') seed.disabled = true;
      ctx.extra.noiseSeed = () => { const s = seed.value.trim(); if (!s) return null; const n = Number(s); if (!Number.isInteger(n) || n < 0) throw new Error(t('fp.noise.err', 'Noise seed must be a whole number >= 0')); return n; };
      const re = el('button', { type: 'button', text: t('fp.noise.reroll', 'Re-roll noise'), title: t('fp.noise.rerollTip', 'New random noise seed: canvas, WebGL, audio, ClientRects and fonts all change together (the engine has one noise seed)') });
      re.disabled = nc.applied === 'not-applied';
      re.addEventListener('click', () => reroll(['noise']));
      const e = { applied: nc.applied, note: nc.note };
      return [control('doNotTrack'), control('canvas'), control('webgl'), control('audio'), control('clientRects'),
        el('div', { class: 'fp-row' }, el('div', { class: 'fp-label', text: t('fp.noise.label', 'Noise seed') }), el('div', { class: 'fp-ctl' }, seed, re, el('p', { class: 'fp-note', text: nc.note })), badge(e))];
    },
    advanced() {
      const force = el('input', { type: 'checkbox', id: 'fp-force' });
      force.checked = !!ctx.data.overrides.force;
      ctx.extra.force = () => force.checked;
      const rs = el('button', { type: 'button', text: t('fp.adv.newSeed', 'New seed (re-derives screen, cores, fonts...)') });
      rs.addEventListener('click', () => reroll(['seed']));
      const rp = el('button', { type: 'button', text: t('fp.adv.newPreset', 'New preset (same OS)') });
      rp.addEventListener('click', () => reroll(['preset']));
      return [
        el('div', { class: 'fp-row' }, el('div', { class: 'fp-label', text: t('fp.adv.force', 'Force') }), el('div', { class: 'fp-ctl' }, el('label', { class: 'inline' }, force, el('span', { text: t('fp.adv.forceHint', 'Allow incoherent or not-applicable values (problems become launch warnings)') }))), el('span')),
        el('div', { class: 'fp-row' }, el('div', { class: 'fp-label', text: t('fp.adv.reroll', 'Re-roll') }), el('div', { class: 'fp-ctl' }, rs, rp), el('span')),
        readonlyRow('portScanProtection'), readonlyRow('tls'),
        el('div', { class: 'fp-row' }, el('div', { class: 'fp-label', text: t('fp.adv.stored', 'Stored overrides') }), el('pre', { class: 'fp-pre', text: JSON.stringify(ctx.data.overrides, null, 2) }), el('span')),
      ];
    },
  };

  function renderTabs() {
    tabs.replaceChildren(...tabList().map(([id, label]) => {
      const b = el('button', { type: 'button', class: 'fp-tab', role: 'tab', 'aria-selected': String(id === ctx.tab), text: label });
      b.addEventListener('click', () => { ctx.tab = id; render(); });
      return b;
    }));
  }
  function render() {
    ctx.getters = {}; ctx.extra = {}; ctx.preview = null;
    head.replaceChildren(el('strong', { text: ctx.p.name }), el('span', { class: 'fp-eng', text: t('fp.head.engine', '{engine} - hover a badge for the reason', { engine: ctx.data.engine }) }));
    renderTabs();
    // All tabs are built (so Save reads every control), only the active one is shown.
    const wrap = tabList().map(([id]) => {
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
      showReport('good', t('fp.reroll.done', 'Re-rolled: {what}', { what: r.rerolled.join(', ') }), [r.note, r.restartRequired ? t('fp.reroll.restart', 'The profile is running: restart it to apply.') : null].filter(Boolean));
    });
  }

  bSave.addEventListener('click', () => guarded(async () => {
    const r = await api('PATCH', `/profiles/${enc(ctx.p.id)}/fingerprint`, collect());
    ctx.data = r; ctx.caps = await api('GET', `/fingerprint/capabilities?windowMode=${r.windowMode}`); render(); await load();
    toast('ok', t('fp.save.toast', 'Fingerprint saved'), r.restartRequired ? t('fp.save.restart', 'Restart the running profile to apply it.') : undefined);
    showReport('good', t('fp.save.report', 'Saved'), r.notApplied.map((x) => t('fp.save.notApplied', 'Not applied: {param}: {reason}', { param: x.param, reason: x.reason })));
  }));
  bVal.addEventListener('click', () => guarded(async () => {
    const r = await api('POST', `/profiles/${enc(ctx.p.id)}/fingerprint/validate`, collect());
    const items = [...r.problems.map(problemText), ...r.warnings.map(warningText), ...r.notApplied.map((x) => t('fp.save.notApplied', 'Not applied: {param}: {reason}', { param: x.param, reason: x.reason }))];
    showReport(r.ok ? 'good' : 'bad', r.ok ? t('fp.val.ok', 'Coherent (nothing saved)') : t('fp.val.bad', 'Incoherent (nothing saved)'), items);
    // The Overview tab previews the UNSAVED draft (effective values, sources, applied/not applied).
    ctx.preview = { ...ctx.data, effective: r.effective, notApplied: r.notApplied, coherence: { ok: r.ok, problems: r.problems, warnings: r.warnings } };
    const ov = panel.querySelector('[data-tab="overview"]');
    if (ov) ov.replaceChildren(el('p', { class: 'hint', text: t('fp.val.preview', 'Preview of the UNSAVED draft (Save to keep it).') }), ...panels.overview());
  }));
  bReset.addEventListener('click', () => guarded(async () => {
    if (!confirm(t('fp.reset.confirm', 'Clear every fingerprint override of this profile (back to auto)?'))) return;
    const all = {}; for (const k of Object.keys(ctx.data.overrides)) if (k !== 'force') all[k] = null;
    const r = await api('PATCH', `/profiles/${enc(ctx.p.id)}/fingerprint`, { overrides: all });
    ctx.data = r; render(); await load(); showReport('good', t('fp.reset.done', 'All overrides cleared'));
  }));
  bRand.addEventListener('click', () => {
    if (confirm(t('fp.rand.confirm', 'Randomize this profile: new hardware preset, seed and noise seed? Your overrides are kept and re-validated.'))) reroll(['all']);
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
  if (!dlg) dlg = createDialog({ id: 'dlg-fp', title: t('fp.dlg.title', 'Fingerprint'), wide: true, build });
  return dlg.fp.show(p).then(() => dlg.dialog.showModal()).catch((e) => toast('err', t('fp.dlg.loadError', 'Could not load the fingerprint'), e.message));
}
registerDialog({ id: 'fingerprint', open: openFingerprint });
registerKebabItem({ id: 'fingerprint-editor', order: 25, build: (p) => ({ label: t('fp.kebab', 'Fingerprint...'), fn: () => openDialog('fingerprint', p) }) });

// ---------- create modal: key knobs in "More options" ----------
const relabelers = []; // re-run on a language switch: the knobs are built once, so their text is refreshed in place (values stay)
const relabel = (fn) => { relabelers.push(fn); fn(); };
onLocaleChange(() => {
  for (const fn of relabelers) fn();
  // the tabbed dialog is rebuilt in the new language the next time it opens
  if (dlg) { if (dlg.dialog.open) dlg.dialog.close(); dlg.dialog.remove(); dlg = null; }
});

function initCreateKnobs() {
  const more = document.querySelector('#cr-more .more');
  if (!more) return;
  // opts: [value, () => label]; aria: () => accessible name
  const sel = (aria, opts) => {
    const s = el('select');
    for (const [v] of opts) s.append(el('option', { value: v }));
    relabel(() => { s.setAttribute('aria-label', aria()); opts.forEach(([, l], i) => { s.options[i].textContent = l(); }); });
    return s;
  };
  const text = (tag, props, fn) => { const n = el(tag, props); relabel(() => { n.textContent = fn(); }); return n; };
  const auto = () => t('fp.knob.auto', 'Auto');
  const custom = () => t('fp.mode.custom', 'Custom');
  const real = () => t('fp.mode.real', 'Real');
  const dntLabel = () => t('fp.param.dnt', 'Do Not Track');
  const tzLabel = () => t('fp.param.timezone', 'Timezone');
  const lgLabel = () => t('fp.param.languages', 'Languages');
  const rtcLabel = () => t('fp.param.webrtc', 'WebRTC');
  const dnt = sel(dntLabel, [['auto', auto], ['unset', () => t('fp.knob.off', 'Off')], ['on', () => t('fp.mode.dntOn', 'On (DNT: 1)')]]);
  const tzMode = sel(tzLabel, [['auto', auto], ['custom', custom]]);
  const tz = el('input', { type: 'text', placeholder: 'Europe/Berlin', list: 'fp-tz-list-cr' }); // i18n-ok
  relabel(() => tz.setAttribute('aria-label', tzLabel()));
  const lgMode = sel(lgLabel, [['auto', auto], ['custom', custom]]);
  const lg = el('input', { type: 'text', placeholder: 'de-DE, de' }); // i18n-ok
  relabel(() => lg.setAttribute('aria-label', lgLabel()));
  const rtc = sel(rtcLabel, [['auto', auto], ['real', real], ['disabled-udp', () => t('fp.mode.rtcUdp', 'Disable non-proxied UDP')]]);
  const noise = el('input', { type: 'checkbox' });
  relabel(() => noise.setAttribute('aria-label', t('fp.knob.noiseAria', 'Use real canvas, WebGL, audio and ClientRects values')));
  let capNote = null; // set once the capabilities say the engine cannot turn noise off
  const noiseNote = text('p', { class: 'fp-note' }, () => (capNote === null ? t('fp.knob.noiseNote', 'Real values: engine noise off for canvas, WebGL, audio and ClientRects.') : t('fp.knob.notApplied', 'Not applied by this engine: {note}', { note: capNote })));
  const tzList = el('datalist', { id: 'fp-tz-list-cr' });
  try { for (const z of Intl.supportedValuesOf('timeZone')) tzList.append(el('option', { value: z })); } catch { /* free text */ }
  const box = el('div', { class: 'fp-more' },
    text('strong', null, () => t('fp.knob.title', 'Fingerprint (what the engine really applies is shown in Edit > Fingerprint...)')),
    el('label', null, text('span', null, () => dntLabel() + ' '), dnt),
    el('div', { class: 'fp-ctl' }, text('span', null, () => tzLabel() + ' '), tzMode, tz),
    el('div', { class: 'fp-ctl' }, text('span', null, () => lgLabel() + ' '), lgMode, lg),
    el('label', null, text('span', null, () => rtcLabel() + ' '), rtc),
    el('label', { class: 'inline' }, noise, text('span', null, () => t('fp.knob.noise', 'Real canvas / WebGL / audio / rects'))), noiseNote, tzList);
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
      capNote = noise.disabled ? c.params.canvas.note : null;
      noiseNote.textContent = capNote === null ? t('fp.knob.noiseNote', 'Real values: engine noise off for canvas, WebGL, audio and ClientRects.') : t('fp.knob.notApplied', 'Not applied by this engine: {note}', { note: capNote });
    } catch { /* capabilities unavailable: leave the knobs usable, the server validates */ }
  });
  // create.js emits this with the POST body just before sending it.
  on('create:body', (body) => {
    const ov = {};
    if (dnt.value !== 'auto') ov.doNotTrack = { mode: dnt.value };
    if (tzMode.value === 'custom') { if (!tz.value.trim()) throw new Error(t('fp.knob.tzErr', 'Timezone: enter an IANA id such as Europe/Berlin')); ov.timezone = { mode: 'custom', value: tz.value.trim() }; }
    if (lgMode.value === 'custom') { const v = lg.value.split(/[\s,]+/).filter(Boolean); if (!v.length) throw new Error(t('fp.knob.lgErr', 'Languages: enter at least one tag such as de-DE')); ov.languages = { mode: 'custom', value: v }; }
    if (rtc.value !== 'auto') ov.webrtc = { mode: rtc.value };
    if (noise.checked && !noise.disabled) for (const k of ['canvas', 'webgl', 'audio', 'clientRects']) ov[k] = { mode: 'real' };
    if (Object.keys(ov).length) body.fingerprintOverrides = ov;
  });
}
registerInit(initCreateKnobs);
