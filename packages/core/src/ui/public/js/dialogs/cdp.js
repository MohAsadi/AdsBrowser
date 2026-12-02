// CDP endpoint dialog. openDialog("cdp", { p, url }).
import { $ } from '../core/dom.js';
import { state } from '../core/state.js';
import { t } from '../core/i18n.js';
import { registerDialog } from '../registry.js';

// ---------- CDP ----------
function showCdp(p, url) {
  state.endpoints[p.id] = url;
  $('cdp-name').textContent = p.name;
  $('cdp-url').value = url || t('dlg.cdp.unavailable', '(not available)');
  $('dlg-cdp').showModal();
  $('cdp-copy').focus();
}
async function copyCdp() {
  const input = $('cdp-url');
  try { await navigator.clipboard.writeText(input.value); }
  catch { input.select(); document.execCommand('copy'); }
  $('cdp-copy').textContent = t('dlg.cdp.copied', 'Copied');
  setTimeout(() => { $('cdp-copy').textContent = t('html.cdp.copy', 'Copy'); }, 1500);
}

function init() {
  $('cdp-copy').addEventListener('click', copyCdp);
  $('cdp-close').addEventListener('click', () => $('dlg-cdp').close());
}

registerDialog({ id: 'cdp', open: ({ p, url }) => showCdp(p, url), init });
