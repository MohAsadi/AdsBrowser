// Proxy parse / check / assign dialog.
import { $, say, guard, showTable } from '../core/dom.js';
import { maskHost, lines } from '../core/util.js';
import { state } from '../core/state.js';
import { api } from '../core/api.js';
import { load } from '../core/data.js';
import { registerDialog, registerSidebarItem } from '../registry.js';

// ---------- proxies ----------
function openProxies() {
  say('px-msg', ''); $('px-results').replaceChildren();
  $('px-sel').textContent = state.selected.size + ' profile(s) selected';
  $('dlg-proxy').showModal();
}
function closeProxies() { $('px-text').value = ''; $('px-results').replaceChildren(); $('dlg-proxy').close(); }
async function pxParse() {
  const d = await api('POST', '/proxies/parse', { text: $('px-text').value });
  showTable('px-results', ['Line', 'Proxy', 'Result'], [
    ...d.proxies.map((x) => [x.line, `${x.proxy.type}://${x.proxy.host}:${x.proxy.port}${x.proxy.username ? ' (auth)' : ''}`, 'valid']),
    ...d.errors.map((x) => [x.line, '', x.error]),
  ], 'Nothing to parse.');
  say('px-msg', `${d.proxies.length} valid, ${d.errors.length} invalid`, d.errors.length > 0);
}
async function pxCheck() {
  const list = lines($('px-text').value);
  if (!list.length) throw new Error('Paste at least one proxy');
  if (list.length > 50) throw new Error('At most 50 proxies per check');
  say('px-msg', 'Checking...');
  const d = await api('POST', '/proxies/check', { proxies: list });
  showTable('px-results', ['#', 'Proxy', 'Status', 'Latency', 'Exit IP', 'Country', 'Detail'], d.results.map((r) => [
    r.index + 1, r.proxy ? `${r.proxy.type}://${maskHost(r.proxy.host)}:${r.proxy.port}` : '', r.ok ? 'working' : 'failed',
    r.ok ? r.latencyMs + ' ms' : '', r.exitIp || '', r.country || '', r.ok ? '' : r.error || '',
  ]), 'No results.');
  say('px-msg', `${d.results.filter((r) => r.ok).length} of ${d.results.length} working`);
}
async function pxAssign() {
  const ids = [...state.selected];
  if (!ids.length) throw new Error('Select profiles in the table first');
  const list = lines($('px-text').value);
  if (!list.length) throw new Error('Paste at least one proxy');
  const mode = $('px-mode').value;
  const body = { profileIds: ids, proxies: list, mode, onlyWorking: $('px-working').checked };
  if (mode === 'everyN') body.n = Math.max(1, Number($('px-n').value) || 1);
  say('px-msg', 'Assigning...');
  const d = await api('POST', '/proxies/assign', body);
  say('px-msg', `Assigned ${d.assigned.length}, without proxy ${d.unassigned.length}, missing ${d.missing.length}${d.failed.length ? ', failed ' + d.failed.length : ''}. Running profiles pick it up on next start.`);
  await load();
}

function init() {
  $('px-parse').addEventListener('click', guard('px-msg', pxParse));
  $('px-check').addEventListener('click', guard('px-msg', pxCheck));
  $('px-assign').addEventListener('click', guard('px-msg', pxAssign));
  $('px-close').addEventListener('click', closeProxies);
}

registerDialog({ id: 'proxies', open: openProxies, init });
registerSidebarItem({ id: 'proxies', domId: 'btn-proxies', label: 'Proxies', icon: 'globe', order: 30, section: 'views', dialog: 'proxies' });
