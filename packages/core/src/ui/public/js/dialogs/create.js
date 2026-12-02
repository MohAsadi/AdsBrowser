// Quick create dialog (#dlg-create).
import { $, el } from '../core/dom.js';
import { parseTags, parseProxy, describeCheck, explainProxyError } from '../core/util.js';
import { initials, SWATCHES } from '../core/avatar.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { toast } from '../core/toast.js';
import { loadPresets, load, OS_LABEL } from '../core/data.js';
import { launch } from '../core/profile-actions.js';
import { attachFolderList, refreshOrganizer } from '../core/organizer.js';
import { emit } from '../core/bus.js';
import { t, tn } from '../core/i18n.js';
import { registerDialog } from '../registry.js';

// ---------- quick create ----------
function buildSwatches() {
  const box = $('cr-swatches');
  if (box.children.length) return;
  SWATCHES.forEach((c, i) => {
    const input = el('input', { type: 'radio', name: 'cr-color', value: c, 'aria-label': t('dlg.create.color-n', 'Color {n}', { n: i + 1 }) });
    const sw = el('span', { class: 'sw' }); sw.style.setProperty('--sw', c);
    input.addEventListener('change', updatePreview);
    box.append(el('label', null, input, sw));
  });
}
function crColor() { const c = document.querySelector('input[name="cr-color"]:checked'); return c ? c.value : SWATCHES[0]; }
function updatePreview() {
  const a = $('cr-avatar');
  a.textContent = initials($('cr-name').value);
  a.style.setProperty('--av', crColor());
}
function fillPresetSelect() {
  const sel = $('cr-preset');
  const presets = state.presets || [];
  sel.replaceChildren();
  if (!presets.length) {
    for (const os of ['windows', 'macos', 'linux']) sel.append(el('option', { value: 'os:' + os, text: t('dlg.create.generic', '{os} (generic)', { os: OS_LABEL[os] }) }));
    $('cr-preset-hint').textContent = t('dlg.create.no-presets', 'Hardware presets are not available from this server; a generic profile for the chosen OS will be created.');
    return;
  }
  for (const os of ['windows', 'macos', 'linux']) {
    const g = el('optgroup', { label: OS_LABEL[os] });
    for (const pr of presets.filter((x) => x.os === os)) g.append(el('option', { value: pr.id, text: pr.label }));
    if (g.children.length) sel.append(g);
  }
  const def = presets.find((x) => x.default && x.os === 'windows') || presets.find((x) => x.os === 'windows') || presets[0];
  sel.value = def.id;
  presetHint();
}
function presetHint() {
  const pr = (state.presets || []).find((x) => x.id === $('cr-preset').value);
  $('cr-preset-hint').textContent = pr ? [pr.gpu, pr.screen && `${pr.screen.width}x${pr.screen.height}`, pr.dpr && `@${pr.dpr}x`, pr.cores && tn('dlg.create.cores', pr.cores, { one: '{n} core', other: '{n} cores' }), pr.memoryGb && t('dlg.create.gb', '{n} GB', { n: pr.memoryGb }), pr.laptop ? t('dlg.create.laptop', 'laptop') : t('dlg.create.desktop', 'desktop')].filter(Boolean).join(' · ') : '';
}
async function openCreate() {
  buildSwatches();
  $('cr-form').reset();
  const radios = [...document.querySelectorAll('input[name="cr-color"]')];
  radios[Math.floor(Math.random() * radios.length)].checked = true;
  $('cr-err').textContent = ''; $('cr-proxy-result').textContent = ''; $('cr-proxy-result').className = 'hint';
  $('cr-more').open = false;
  setCreateBusy(false);
  await loadPresets();
  await refreshOrganizer();
  attachFolderList($('cr-group'));
  fillPresetSelect();
  updatePreview();
  $('dlg-create').showModal();
  $('cr-name').focus();
}
function setCreateBusy(b) { for (const id of ['cr-create', 'cr-launch', 'cr-proxy-test']) $(id).disabled = b; }
async function testProxy() {
  const out = $('cr-proxy-result');
  const s = $('cr-proxy').value.trim();
  out.className = 'hint';
  if (!s) { out.textContent = t('dlg.create.proxy-empty', 'Enter a proxy first.'); return; }
  try { parseProxy(s); } catch (e) { out.textContent = e.message; out.className = 'hint proxy-bad'; return; }
  out.textContent = t('dlg.create.proxy-testing', 'Testing...');
  $('cr-proxy-test').disabled = true;
  try {
    let d;
    try { d = await api('POST', '/proxies/check', { proxy: s }); }
    catch (e) { if (e.status === 400 && /proxies/i.test(e.message)) d = await api('POST', '/proxies/check', { proxies: [s] }); else throw e; }
    const r = (d && d.results && d.results[0]) || (d && d.result) || d;
    if (r && r.ok) { out.textContent = t('dlg.create.proxy-working', 'Working: {detail}', { detail: describeCheck(r) || t('dlg.create.ok', 'OK') }); out.className = 'hint proxy-ok'; }
    else { out.textContent = explainProxyError((r && r.error) || t('dlg.create.proxy-silent', 'The proxy did not respond.')); out.className = 'hint proxy-bad'; }
  } catch (e) { out.textContent = explainProxyError(e.message); out.className = 'hint proxy-bad'; }
  $('cr-proxy-test').disabled = false;
}
async function submitCreate(andLaunch) {
  $('cr-err').textContent = '';
  const name = $('cr-name').value.trim();
  if (!name) { $('cr-err').textContent = t('dlg.create.name-required', 'Give the profile a name.'); $('cr-name').focus(); return; }
  setCreateBusy(true);
  try {
    const body = { name, color: crColor(), windowMode: $('cr-wm-emulated').checked ? 'emulated' : 'natural' };
    const pv = $('cr-preset').value;
    if (pv.startsWith('os:')) body.fingerprint = { seed: crypto.getRandomValues(new Uint32Array(1))[0], os: pv.slice(3) };
    else body.preset = pv;
    const proxy = parseProxy($('cr-proxy').value);
    if (proxy) body.proxy = proxy;
    const notes = $('cr-notes').value.trim(); if (notes) body.notes = notes;
    const tags = parseTags($('cr-tags').value); if (tags.length) body.tags = tags;
    const group = $('cr-group').value.trim(); if (group) body.group = group;
    emit('create:body', body); // features (e.g. fingerprint knobs) add their fields to the POST body; a throw shows in #cr-err
    const r = await api('POST', '/profiles', body);
    const prof = (r && r.profile) || r;
    $('cr-proxy').value = '';
    $('dlg-create').close();
    await load();
    toast('ok', t('dlg.create.created', 'Created {name}', { name }));
    if (andLaunch && prof && prof.id) await launch(prof);
  } catch (e) { $('cr-err').textContent = e.message; setCreateBusy(false); }
}

function init() {
  $('cr-form').addEventListener('submit', (e) => { e.preventDefault(); submitCreate(false); });
  $('cr-launch').addEventListener('click', () => submitCreate(true));
  $('cr-cancel').addEventListener('click', () => $('dlg-create').close());
  $('cr-name').addEventListener('input', updatePreview);
  $('cr-preset').addEventListener('change', presetHint);
  $('cr-proxy-test').addEventListener('click', testProxy);
}

registerDialog({ id: 'create', open: openCreate, init });
