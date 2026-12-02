// Settings > Developer: "API access". Lets CLI / MCP / REST clients on this PC reach the desktop app's backend.
// Shown ONLY inside the Electron app (window.abxDesktop). OFF by default; when on, the backend listens on a fixed loopback port with a
// persistent key kept encrypted by the OS (DPAPI). The key is fetched from the shell only when the user reveals or copies it.
import { registerSettingsPanel } from '../../registry.js';
import { el } from '../../core/dom.js';
import { t } from '../../core/i18n.js';
import { toast } from '../../core/toast.js';
import { askConfirm } from '../../core/ask.js';
import { loadCss } from '../../core/css.js';
import { bridge, call, copyText } from './bridge.js';

const REVEAL_MS = 30000;
let box = null, area = null, info = null, busy = false, revealTimer = null;

const say = (text, isErr) => {
  const n = box && box.querySelector('.dev-status');
  if (n) { n.textContent = text || ''; n.className = 'hint dev-status' + (isErr ? ' err' : ''); }
};

async function refresh() {
  if (!bridge()) return;
  try { info = await call('getApiInfo'); } catch (e) { say(e.message, true); return; }
  render();
}

function setBusy(b) {
  busy = b;
  if (box) for (const c of box.querySelectorAll('button, input')) c.disabled = b || c.dataset.locked === '1';
}

async function change(action, confirmTitle, confirmText, okText, danger) {
  if (busy) return;
  if (!(await askConfirm(confirmTitle, confirmText, okText, danger))) { render(); return; }
  setBusy(true);
  say(t('desktop.api.restarting', 'Restarting the backend…'));
  try {
    await action();
    say(t('desktop.api.applied', 'Applied. The window reloads.'));
  } catch (e) {
    setBusy(false);
    if (e.code !== 'cancelled') { say(e.message, true); toast('err', t('desktop.api.failed', 'API access not changed'), e.message); }
    await refresh();
  }
}

function copyBtn(label, getText) {
  return el('button', {
    type: 'button', class: 'ghost', text: label,
    onclick: async () => {
      let text = '';
      try { text = await getText(); } catch (e) { toast('err', t('desktop.api.copyFail', 'Could not copy'), e.message); return; }
      if (await copyText(text)) toast('ok', t('desktop.api.copied', 'Copied to the clipboard'));
      else toast('err', t('desktop.api.copyFail', 'Could not copy'));
    },
  });
}

function keyRow() {
  const shown = el('code', { class: 'dev-key', 'data-testid': 'api-key', text: info.keyMasked });
  const reveal = el('button', { type: 'button', class: 'ghost', text: t('desktop.api.reveal', 'Reveal') });
  const hide = () => { clearTimeout(revealTimer); shown.textContent = info.keyMasked; reveal.textContent = t('desktop.api.reveal', 'Reveal'); };
  reveal.addEventListener('click', async () => {
    if (shown.textContent !== info.keyMasked) { hide(); return; }
    if (!(await askConfirm(t('desktop.api.revealTitle', 'Reveal the API key?'), t('desktop.api.revealText', 'Anyone who sees this key can control your profiles through the API. It is hidden again after 30 seconds.'), t('desktop.api.reveal', 'Reveal')))) return;
    try {
      const r = await call('getApiInfo', { reveal: true });
      shown.textContent = r.key || info.keyMasked;
      reveal.textContent = t('desktop.api.hide', 'Hide');
      clearTimeout(revealTimer);
      revealTimer = setTimeout(hide, REVEAL_MS);
    } catch (e) { toast('err', t('desktop.api.failed', 'API access not changed'), e.message); }
  });
  const rotate = el('button', {
    type: 'button', class: 'danger', text: t('desktop.api.rotate', 'Rotate key'),
    onclick: () => change(() => call('rotateApiKey'), t('desktop.api.rotateTitle', 'Rotate the API key?'),
      t('desktop.api.rotateText', 'The current key stops working immediately and the backend restarts (running profiles are stopped). Update your CLI / MCP configuration afterwards.'), t('desktop.api.rotate', 'Rotate key'), true),
  });
  return { shown, reveal, rotate };
}

function snippet(title, kind) {
  return el('div', { class: 'dev-snip' },
    el('div', { class: 'row nowrap dev-snip-head' }, el('strong', { text: title }), copyBtn(t('desktop.api.copy', 'Copy'), async () => (await call('getApiInfo', { reveal: true })).snippets[kind])),
    el('pre', { class: 'dev-pre', text: info.snippets[kind] }));
}

function render() {
  if (!area || !info) return;
  clearTimeout(revealTimer);
  const toggle = el('input', { type: 'checkbox', id: 'dev-api-toggle', 'aria-describedby': 'dev-api-hint' });
  toggle.checked = info.enabled;
  if (!info.available) { toggle.disabled = true; toggle.dataset.locked = '1'; }
  toggle.addEventListener('change', () => {
    const want = toggle.checked;
    if (want) change(() => call('setApiAccess', { enabled: true, port: Number(port.value) || info.port }), t('desktop.api.onTitle', 'Allow API access on this PC?'),
      t('desktop.api.onText', 'The backend restarts and listens on 127.0.0.1 only, on a fixed port, with a key that stays the same until you rotate it. Running profiles are stopped (you are asked first).'), t('desktop.api.turnOn', 'Turn on'));
    else change(() => call('setApiAccess', { enabled: false }), t('desktop.api.offTitle', 'Turn API access off?'),
      t('desktop.api.offText', 'The backend restarts with a random port and key. CLI / MCP clients using the saved key stop working. Running profiles are stopped (you are asked first).'), t('desktop.api.turnOff', 'Turn off'));
  });
  const port = el('input', { type: 'number', id: 'dev-api-port', min: String(1024), max: String(65535), step: '1', value: String(info.port), 'aria-label': t('desktop.api.port', 'Port') });
  const apply = el('button', { type: 'button', id: 'dev-api-apply', text: t('desktop.api.applyPort', 'Apply port'), onclick: () => change(() => call('setApiAccess', { enabled: true, port: Number(port.value) }), t('desktop.api.portTitle', 'Change the API port?'), t('desktop.api.portText', 'The backend restarts on the new port (running profiles are stopped; you are asked first).'), t('desktop.api.applyPort', 'Apply port')) });
  const nodes = [
    el('label', { class: 'inline' }, toggle, el('span', { text: t('desktop.api.toggle', 'Allow CLI / MCP / REST access on this PC') })),
    el('p', { class: 'hint', id: 'dev-api-hint', text: info.available
      ? t('desktop.api.hint', 'Off by default: each launch then uses random ports and a random key that nobody else can see. On: a fixed port on 127.0.0.1 and a persistent key (stored encrypted by Windows) so scripts keep working.')
      : t('desktop.api.unavailable', 'Unavailable: {reason}', { reason: info.reason }) }),
  ];
  if (info.available) nodes.push(el('div', { class: 'row nowrap' }, el('label', null, t('desktop.api.port', 'Port'), port), info.enabled ? apply : null));
  if (info.error) nodes.push(el('p', { class: 'err', role: 'alert', text: info.error }));
  if (info.active) {
    const k = keyRow();
    nodes.push(
      el('div', { class: 'dev-kv' }, el('span', { class: 'dev-k', text: t('desktop.api.url', 'Base URL') }), el('code', { class: 'dev-url', 'data-testid': 'api-url', text: info.url }), copyBtn(t('desktop.api.copy', 'Copy'), async () => info.url)),
      el('div', { class: 'dev-kv' }, el('span', { class: 'dev-k', text: t('desktop.api.key', 'API key') }), k.shown, k.reveal,
        copyBtn(t('desktop.api.copy', 'Copy'), async () => (await call('getApiInfo', { reveal: true })).key), k.rotate),
      snippet(t('desktop.api.snipCli', 'CLI (PowerShell, needs Node.js)'), 'cli'),
      snippet(t('desktop.api.snipMcp', 'MCP config (Claude Desktop / Cursor)'), 'mcp'),
      snippet(t('desktop.api.snipCurl', 'curl'), 'curl'),
      el('p', { class: 'hint', text: t('desktop.api.safety', 'The API only accepts requests from this PC (loopback) with this key. Never paste the key into websites or share it.') }));
  }
  nodes.push(
    el('p', { class: 'dev-status hint', role: 'status' }),
    el('div', { class: 'row nowrap' },
      el('button', { type: 'button', class: 'ghost', text: t('desktop.logs', 'Open log folder'), onclick: () => call('openLogs').catch((e) => toast('err', t('desktop.openFail', 'Could not open'), e.message)) }),
      el('button', { type: 'button', class: 'ghost', text: t('desktop.data', 'Open data folder'), onclick: () => call('openDataDir').catch((e) => toast('err', t('desktop.openFail', 'Could not open'), e.message)) })));
  area.replaceChildren(...nodes);
}

registerSettingsPanel({
  id: 'desktop-api', label: t('desktop.api.title', 'Developer'), order: 90,
  build: (b) => {
    box = b;
    if (!bridge()) { b.hidden = true; return; }
    loadCss('desktop');
    area = el('div', { class: 'stack' });
    b.append(area);
  },
  onOpen: async () => { if (bridge()) await refresh(); },
});
