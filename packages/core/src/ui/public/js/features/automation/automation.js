// FEATURE: Automation (workflows + visual editor, cookie robot, synchronizer, schedules, run history).
// The tab implementations live next to this entry (a feature may import its own subfolder).
import { el } from '../../core/dom.js';
import { t } from '../../core/i18n.js';
import { registerView, registerSidebarItem } from '../../registry.js';
import { workflowsTab } from './workflows.js';
import { robotTab } from './robot.js';
import { syncTab } from './sync.js';
import { schedulesTab } from './schedules.js';
import { runsTab } from './runs.js';

const TABS = [workflowsTab, robotTab, syncTab, schedulesTab, runsTab];
let lastTab = null; // survives a re-mount (language switch), so the user stays on the same tab

// mount() may run again after a language switch (the host is emptied first): everything here is local to the host.
function mount(container) {
  container.classList.add('automation');
  const bar = el('div', { class: 'autotabs', role: 'tablist', 'aria-label': t('auto.main.sections', 'Automation sections') });
  const panels = new Map();
  const api = new Map();
  let current = null;
  const buttons = new Map();
  function select(id) {
    current = id; lastTab = id;
    for (const [tid, b] of buttons) { b.setAttribute('aria-selected', String(tid === id)); b.tabIndex = tid === id ? 0 : -1; }
    for (const [tid, p] of panels) p.hidden = tid !== id;
    const tab = api.get(id);
    if (tab && tab.onShow) tab.onShow();
  }
  TABS.forEach((tab, i) => {
    const b = el('button', { type: 'button', role: 'tab', id: 'autotab-' + tab.id, 'aria-controls': 'autopanel-' + tab.id, 'aria-selected': 'false', class: 'autotab', text: tab.label() });
    b.addEventListener('click', () => select(tab.id));
    b.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!d) return;
      const next = TABS[(i + d + TABS.length) % TABS.length];
      select(next.id); buttons.get(next.id).focus();
    });
    buttons.set(tab.id, b); bar.append(b);
    const panel = el('div', { role: 'tabpanel', id: 'autopanel-' + tab.id, 'aria-labelledby': 'autotab-' + tab.id, hidden: '' });
    panels.set(tab.id, panel);
    api.set(tab.id, tab.build(panel));
  });
  container.append(el('h2', { class: 'autotitle', text: t('auto.main.title', 'Automation') }), bar, ...panels.values());
  container.selectTab = select;
  container.currentTab = () => current || lastTab;
}

registerView({
  id: 'automation', elId: 'view-automation', newButton: false, mount,
  show() {
    const c = document.getElementById('view-automation');
    c.selectTab(c.currentTab() || 'workflows');
  },
});
registerSidebarItem({ id: 'automation', label: () => t('auto.main.nav', 'Automation'), icon: 'play', order: 70, section: 'views', view: 'automation' });
