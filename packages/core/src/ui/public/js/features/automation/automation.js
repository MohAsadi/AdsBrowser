// FEATURE: Automation (workflows + visual editor, cookie robot, synchronizer, schedules, run history).
// The tab implementations live next to this entry (a feature may import its own subfolder).
import { el } from '../../core/dom.js';
import { registerView, registerSidebarItem } from '../../registry.js';
import { workflowsTab } from './workflows.js';
import { robotTab } from './robot.js';
import { syncTab } from './sync.js';
import { schedulesTab } from './schedules.js';
import { runsTab } from './runs.js';

const TABS = [workflowsTab, robotTab, syncTab, schedulesTab, runsTab];

function mount(container) {
  container.classList.add('automation');
  const bar = el('div', { class: 'autotabs', role: 'tablist', 'aria-label': 'Automation sections' });
  const panels = new Map();
  const api = new Map();
  let current = null;
  const buttons = new Map();
  function select(id) {
    current = id;
    for (const [tid, b] of buttons) { b.setAttribute('aria-selected', String(tid === id)); b.tabIndex = tid === id ? 0 : -1; }
    for (const [tid, p] of panels) p.hidden = tid !== id;
    const t = api.get(id);
    if (t && t.onShow) t.onShow();
  }
  TABS.forEach((t, i) => {
    const b = el('button', { type: 'button', role: 'tab', id: 'autotab-' + t.id, 'aria-controls': 'autopanel-' + t.id, 'aria-selected': 'false', class: 'autotab', text: t.label });
    b.addEventListener('click', () => select(t.id));
    b.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!d) return;
      const next = TABS[(i + d + TABS.length) % TABS.length];
      select(next.id); buttons.get(next.id).focus();
    });
    buttons.set(t.id, b); bar.append(b);
    const panel = el('div', { role: 'tabpanel', id: 'autopanel-' + t.id, 'aria-labelledby': 'autotab-' + t.id, hidden: '' });
    panels.set(t.id, panel);
    api.set(t.id, t.build(panel));
  });
  container.append(el('h2', { class: 'autotitle', text: 'Automation' }), bar, ...panels.values());
  container.selectTab = select;
  container.currentTab = () => current;
}

registerView({
  id: 'automation', elId: 'view-automation', newButton: false, mount,
  show() {
    const c = document.getElementById('view-automation');
    c.selectTab(c.currentTab() || 'workflows');
  },
});
registerSidebarItem({ id: 'automation', label: 'Automation', icon: 'play', order: 70, section: 'views', view: 'automation' });
