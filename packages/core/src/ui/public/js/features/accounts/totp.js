// Live authenticator code with a countdown ring. The code comes from the server (GET .../totp, RFC 6238); the ring only counts down locally
// and the widget asks for the next code the moment the period ends. The secret itself never reaches this module.
import { el } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { enc } from '../../core/util.js';
import { t } from '../../core/i18n.js';
import { copySecret } from './clip.js';

const SVGNS = 'http://www.w3.org/2000/svg';
const R = 15, C = 2 * Math.PI * R;
const widgets = new Set();

export function stopAllTotp() { for (const w of [...widgets]) w.stop(); }

function ring() {
  const svg = document.createElementNS(SVGNS, 'svg');
  svg.setAttribute('viewBox', '0 0 40 40'); svg.setAttribute('class', 'acct-ring'); svg.setAttribute('aria-hidden', 'true');
  const mk = (cls) => {
    const c = document.createElementNS(SVGNS, 'circle');
    c.setAttribute('cx', '20'); c.setAttribute('cy', '20'); c.setAttribute('r', String(R)); c.setAttribute('class', cls);
    c.setAttribute('fill', 'none'); c.setAttribute('stroke-width', '4');
    svg.append(c);
    return c;
  };
  mk('acct-ring-bg');
  const fg = mk('acct-ring-fg');
  fg.setAttribute('stroke-dasharray', C.toFixed(2)); fg.setAttribute('stroke-dashoffset', '0'); fg.setAttribute('transform', 'rotate(-90 20 20)');
  return { svg, fg };
}

const group = (code) => (code.length === 6 ? code.slice(0, 3) + ' ' + code.slice(3) : code.length === 8 ? code.slice(0, 4) + ' ' + code.slice(4) : code);

/** Builds the widget for one account. `setStatus` receives clipboard messages. Call stop() (or stopAllTotp) when the node goes away. */
export function totpWidget(profileId, accountId, setStatus) {
  const { svg, fg } = ring();
  const codeEl = el('output', { class: 'acct-code', 'aria-live': 'off', text: '------' });
  const secs = el('span', { class: 'acct-secs hint', text: '' });
  const copy = el('button', { type: 'button', text: t('accounts.copyCode', 'Copy code') });
  const node = el('div', { class: 'acct-totp' }, svg, codeEl, secs, copy);
  let cur = null, expires = 0, timer = null, stopped = false, fetching = false;

  async function refresh() {
    if (fetching || stopped) return;
    fetching = true;
    try {
      cur = await api('GET', `/profiles/${enc(profileId)}/accounts/${enc(accountId)}/totp`);
      expires = Date.now() + cur.validForSeconds * 1000;
      codeEl.textContent = group(cur.code);
      node.classList.remove('err');
    } catch (e) { cur = null; codeEl.textContent = '------'; secs.textContent = e.message; node.classList.add('err'); expires = Date.now() + 5000; }
    finally { fetching = false; }
  }
  function tick() {
    if (stopped) return;
    if (!cur && !fetching && Date.now() < expires) return;
    const left = (expires - Date.now()) / 1000;
    if (left <= 0) { void refresh(); return; }
    if (cur) {
      secs.textContent = t('accounts.totp.secs', '{s} s', { s: Math.ceil(left) });
      fg.setAttribute('stroke-dashoffset', (C * (1 - left / cur.period)).toFixed(2));
      svg.classList.toggle('low', left <= 5);
    }
  }
  copy.addEventListener('click', () => { if (cur) void copySecret(cur.code, t('accounts.authCode', 'Authenticator code'), setStatus); });
  const w = { stop() { stopped = true; if (timer) clearInterval(timer); widgets.delete(w); } };
  widgets.add(w);
  void refresh();
  timer = setInterval(tick, 250);
  return { node, stop: w.stop };
}
