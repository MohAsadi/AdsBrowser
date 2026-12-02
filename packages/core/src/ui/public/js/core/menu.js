// Generic popup menu ('...' button on a card/row). Entries come from the registry (registerKebabItem).
import { t } from './i18n.js';
import { el, svgIcon } from './dom.js';
import { registerInit, kebabItemsFor } from '../registry.js';

export function kebab(p, host) {
  const b = el('button', { type: 'button', class: 'kebab', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': t('core.menu.more', 'More actions for {name}', { name: p.name }) });
  b.append(svgIcon('kebab'));
  b.addEventListener('click', (ev) => { ev.stopPropagation(); toggleMenu(b, host, kebabItemsFor(p)); });
  return b;
}
export function closeMenu(refocus) {
  const m = document.querySelector('.menu');
  if (!m) return;
  m.remove();
  for (const k of document.querySelectorAll('.kebab[aria-expanded="true"]')) { k.setAttribute('aria-expanded', 'false'); if (refocus) k.focus(); }
}
export function toggleMenu(btnEl, host, items) {
  const was = btnEl.getAttribute('aria-expanded') === 'true';
  closeMenu(false);
  if (was) return;
  const menu = el('div', { class: 'menu', role: 'menu' });
  for (const it of items) {
    if (it === '-') { menu.append(el('hr')); continue; }
    const mi = el('button', { type: 'button', role: 'menuitem', class: it.danger ? 'danger' : '', text: it.label, ...(it.title ? { title: it.title } : {}) });
    mi.disabled = !!it.disabled;
    mi.addEventListener('click', () => { closeMenu(false); it.fn(); });
    menu.append(mi);
  }
  menu.addEventListener('keydown', (ev) => {
    const els = [...menu.querySelectorAll('button:not(:disabled)')];
    const i = els.indexOf(document.activeElement);
    if (ev.key === 'ArrowDown') { ev.preventDefault(); els[(i + 1) % els.length].focus(); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); els[(i - 1 + els.length) % els.length].focus(); }
    else if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeMenu(true); }
    else if (ev.key === 'Tab') closeMenu(false);
  });
  host.append(menu);
  btnEl.setAttribute('aria-expanded', 'true');
  const first = menu.querySelector('button:not(:disabled)');
  if (first) first.focus();
}

registerInit(() => document.addEventListener('click', (ev) => { if (!ev.target.closest || !ev.target.closest('.menu')) closeMenu(false); }));
