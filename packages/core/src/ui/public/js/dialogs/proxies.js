// Proxy parse / check / assign dialog.
import { $, say, guard, showTable } from '../core/dom.js';
import { maskHost, lines } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { load } from '../core/data.js';
import { t, tn, fmtNumber } from '../core/i18n.js';
import { registerDialog, registerSidebarItem } from '../registry.js';

// ---------- proxies ----------
function openProxies() {
  say('px-msg', ''); $('px-results').replaceChildren();
  $('px-sel').textContent = tn('dlg.proxies.selected', state.selected.size, { one: '{n} profile selected', other: '{n} profiles selected' });
  $('dlg-proxy').showModal();
}
function closeProxies() { $('px-text').value = ''; $('px-results').replaceChildren(); $('dlg-proxy').close(); }
async function pxParse() {
  const d = await api('POST', '/proxies/parse', { text: $('px-text').value });
  showTable('px-results', [t('dlg.proxies.col-line', 'Line'), t('dlg.proxies.col-proxy', 'Proxy'), t('dlg.proxies.col-result', 'Result')], [
    ...d.proxies.map((x) => [x.line, `${x.proxy.type}://${x.proxy.host}:${x.proxy.port}${x.proxy.username ? ' ' + t('dlg.proxies.auth', '(auth)') : ''}`, t('dlg.proxies.valid', 'valid')]),
    ...d.errors.map((x) => [x.line, '', x.error]),
  ], t('dlg.proxies.nothing', 'Nothing to parse.'));
  say('px-msg', t('dlg.proxies.parsed', '{valid} valid, {invalid} invalid', { valid: fmtNumber(d.proxies.length), invalid: fmtNumber(d.errors.length) }), d.errors.length > 0);
}
async function pxCheck() {
  const list = lines($('px-text').value);
  if (!list.length) throw new Error(t('dlg.proxies.err-empty', 'Paste at least one proxy'));
  if (list.length > 50) throw new Error(t('dlg.proxies.err-max', 'At most 50 proxies per check'));
  say('px-msg', t('dlg.proxies.checking', 'Checking...'));
  const d = await api('POST', '/proxies/check', { proxies: list });
  showTable('px-results', ['#', t('dlg.proxies.col-proxy', 'Proxy'), t('dlg.proxies.col-status', 'Status'), t('dlg.proxies.col-latency', 'Latency'), t('dlg.proxies.col-exit-ip', 'Exit IP'), t('dlg.proxies.col-country', 'Country'), t('dlg.proxies.col-detail', 'Detail')], d.results.map((r) => [
    r.index + 1, r.proxy ? `${r.proxy.type}://${maskHost(r.proxy.host)}:${r.proxy.port}` : '', r.ok ? t('dlg.proxies.working', 'working') : t('dlg.proxies.failed', 'failed'),
    r.ok ? t('dlg.proxies.ms', '{n} ms', { n: fmtNumber(r.latencyMs) }) : '', r.exitIp || '', r.country || '', r.ok ? '' : r.error || '',
  ]), t('dlg.proxies.no-results', 'No results.'));
  say('px-msg', t('dlg.proxies.check-summary', '{ok} of {total} working', { ok: fmtNumber(d.results.filter((r) => r.ok).length), total: fmtNumber(d.results.length) }));
}
async function pxAssign() {
  const ids = [...state.selected];
  if (!ids.length) throw new Error(t('dlg.proxies.err-select', 'Select profiles in the table first'));
  const list = lines($('px-text').value);
  if (!list.length) throw new Error(t('dlg.proxies.err-empty', 'Paste at least one proxy'));
  const mode = $('px-mode').value;
  const body = { profileIds: ids, proxies: list, mode, onlyWorking: $('px-working').checked };
  if (mode === 'everyN') body.n = Math.max(1, Number($('px-n').value) || 1);
  say('px-msg', t('dlg.proxies.assigning', 'Assigning...'));
  const d = await api('POST', '/proxies/assign', body);
  const v = { assigned: fmtNumber(d.assigned.length), unassigned: fmtNumber(d.unassigned.length), missing: fmtNumber(d.missing.length), failed: fmtNumber(d.failed.length) };
  say('px-msg', d.failed.length
    ? t('dlg.proxies.assigned-failed', 'Assigned {assigned}, without proxy {unassigned}, missing {missing}, failed {failed}. Running profiles pick it up on next start.', v)
    : t('dlg.proxies.assigned', 'Assigned {assigned}, without proxy {unassigned}, missing {missing}. Running profiles pick it up on next start.', v));
  await load();
}

function init() {
  $('px-parse').addEventListener('click', guard('px-msg', pxParse));
  $('px-check').addEventListener('click', guard('px-msg', pxCheck));
  $('px-assign').addEventListener('click', guard('px-msg', pxAssign));
  $('px-close').addEventListener('click', closeProxies);
}

registerDialog({ id: 'proxies', open: openProxies, init });
registerSidebarItem({ id: 'proxies', domId: 'btn-proxies', label: () => t('dlg.proxies.nav', 'Proxies'), icon: 'globe', order: 30, section: 'views', dialog: 'proxies' });
