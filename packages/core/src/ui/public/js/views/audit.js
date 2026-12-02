// Audit log view.
import { $, showTable } from '../core/dom.js';
import { brief } from '../core/util.js';
import { api } from '../core/api.js';
import { msg } from '../core/toast.js';
import { nameOf } from '../core/data.js';
import { registerView, registerSidebarItem } from '../registry.js';

// ---------- audit ----------
async function loadAudit(verify) {
  const chain = $('a-chain');
  try {
    const d = await api('GET', '/audit?limit=200' + (verify ? '&verify=1' : ''));
    if (d.verify) {
      chain.textContent = `Hash chain ${d.verify.ok ? 'OK' : 'BROKEN'}: ${d.verify.entries} entries checked${d.verify.reason ? ' (' + d.verify.reason + ')' : ''}${d.verify.brokenAt ? ' at entry ' + d.verify.brokenAt : ''}.`;
      chain.className = d.verify.ok ? 'ok' : 'err';
    } else { chain.textContent = `${d.total} entries (not verified yet).`; chain.className = ''; }
    showTable('a-table', ['#', 'Time', 'Action', 'Profile', 'Detail'], [...d.entries].reverse().map((e) => [
      e.seq, new Date(e.ts).toLocaleString(), e.action, e.profileId ? nameOf(e.profileId) : '', brief(e.detail),
    ]), 'The audit log is empty.');
  } catch (e) { chain.textContent = ''; $('a-table').replaceChildren(); msg(e.message, true); }
}

function init() {
  $('a-refresh').addEventListener('click', () => loadAudit(false));
  $('a-verify').addEventListener('click', () => loadAudit(true));
}

registerView({ id: 'audit', elId: 'view-audit', show: () => loadAudit(false), init });
registerSidebarItem({ id: 'audit', domId: 'tab-audit', label: 'Audit', icon: 'shield', order: 70, section: 'views', view: 'audit' });
