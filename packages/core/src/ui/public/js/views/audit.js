// Audit log view.
import { t, fmtNumber, fmtDateTime } from '../core/i18n.js';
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
      const v = d.verify, extra = (v.reason ? ' (' + v.reason + ')' : '') + (v.brokenAt ? ' ' + t('view.audit.brokenAt', 'at entry {n}', { n: fmtNumber(v.brokenAt) }) : '');
      chain.textContent = (v.ok ? t('view.audit.chainOk', 'Hash chain OK: {count} entries checked', { count: fmtNumber(v.entries) }) : t('view.audit.chainBroken', 'Hash chain BROKEN: {count} entries checked', { count: fmtNumber(v.entries) })) + extra + '.';
      chain.className = d.verify.ok ? 'ok' : 'err';
    } else { chain.textContent = t('view.audit.unverified', '{count} entries (not verified yet).', { count: fmtNumber(d.total) }); chain.className = ''; }
    showTable('a-table', ['#', t('view.audit.time', 'Time'), t('view.audit.action', 'Action'), t('view.audit.profile', 'Profile'), t('view.audit.detail', 'Detail')], [...d.entries].reverse().map((e) => [
      e.seq, fmtDateTime(e.ts), e.action, e.profileId ? nameOf(e.profileId) : '', brief(e.detail),
    ]), t('view.audit.empty', 'The audit log is empty.'));
  } catch (e) { chain.textContent = ''; $('a-table').replaceChildren(); msg(e.message, true); }
}

function init() {
  $('a-refresh').addEventListener('click', () => loadAudit(false));
  $('a-verify').addEventListener('click', () => loadAudit(true));
}

registerView({ id: 'audit', elId: 'view-audit', show: () => loadAudit(false), init });
registerSidebarItem({ id: 'audit', domId: 'tab-audit', label: () => t('nav.audit', 'Audit'), icon: 'shield', order: 70, section: 'views', view: 'audit' });
