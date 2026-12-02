// View router + sidebar: both are generated from the registry (registerView / registerSidebarItem).
import { state } from './state.js';
import { $, el } from './dom.js';
import { msg } from './toast.js';
import { getView, listViews, sidebarItems, sidebarSections, openDialog, labelOf } from '../registry.js';
import { getLocale } from './i18n.js';

const topbarControls = () => [document.querySelector('.search'), $('f-group'), $('f-tag'), $('f-sort'), document.querySelector('.seg'), $('btn-refresh'), $('btn-quick')];

/** Creates the container of every view that has no markup in index.html (and calls its mount()). */
export function mountViews() {
  for (const v of listViews()) {
    let host = $(v.elId);
    if (!host) {
      host = el('section', { id: v.elId, hidden: '' });
      v.created = true; // this host holds only mount() output, so it can be rebuilt after a language switch
      $('main').append(host);
    }
    if (typeof v.mount === 'function' && !v.mounted) { v.mounted = true; v.mountedLang = getLocale(); v.mount(host); }
  }
}

function navButton(it) {
  const isView = !!it.view;
  const b = el('button', { type: 'button', id: it.domId || 'nav-' + it.id, class: 'navbtn' + (isView ? ' tab' : ''), ...(isView ? { 'aria-pressed': String(it.view === state.view) } : {}) },
    el('span', { class: 'ico', 'data-icon': it.icon || 'check' }), el('span', { class: 'lbl', text: labelOf(it) }));
  if (typeof it.render === 'function') it.render(b);
  b.addEventListener('click', () => {
    if (isView) showView(it.view);
    else if (it.dialog) openDialog(it.dialog);
    else if (typeof it.onClick === 'function') it.onClick();
  });
  it.el = b;
  return b;
}

/** Fills the sidebar navs (#nav-views, #nav-tools; any other section gets its own group). */
export function buildSidebar() {
  for (const section of sidebarSections()) {
    let nav = $('nav-' + section);
    if (!nav) {
      const title = section.charAt(0).toUpperCase() + section.slice(1);
      nav = el('nav', { class: 'nav', id: 'nav-' + section, 'aria-label': title });
      document.querySelector('.sidebar').insertBefore(nav, document.querySelector('.sidefoot'));
      nav.before(el('p', { class: 'navhead', text: title }));
    }
    nav.replaceChildren(...sidebarItems(section).map(navButton));
  }
}

/** opts.keepSelection: re-render the same view (language switch) without dropping the selected profiles. */
export function showView(id, opts) {
  const view = getView(id) || getView('profiles');
  id = view.id;
  state.view = id; state.trash = id === 'trash'; if (!(opts && opts.keepSelection)) state.selected.clear();
  for (const it of sidebarItems()) if (it.view && it.el) it.el.setAttribute('aria-pressed', String(it.view === id));
  for (const n of topbarControls()) n.hidden = !view.topbar;
  $('topbar').hidden = false;
  for (const eid of new Set(listViews().map((v) => v.elId))) $(eid).hidden = eid !== view.elId;
  $('btn-new').hidden = view.newButton === false;
  msg('');
  // a view built by mount() is rebuilt in the new language the next time it is shown (mount() must therefore be re-runnable)
  if (view.created && view.mounted && view.mountedLang !== getLocale() && typeof view.mount === 'function') {
    const host = $(view.elId);
    host.replaceChildren();
    view.mountedLang = getLocale();
    view.mount(host);
  }
  view.show();
}
