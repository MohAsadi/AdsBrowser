// UI extension registry. The ONLY place where views, dialogs, menus, tabs and panels are plugged together.
// Pure data structures: no DOM access here, so it can be loaded (and tested) anywhere.
//
// Built-ins and features register themselves by importing this file and calling a register* function:
//
//   registerSidebarItem({ id, label, icon, order, section, domId?, view? | dialog? | onClick?, render?(btn) })
//        section: 'views' | 'tools' (any other string creates a new group); view = id of a registered view,
//        dialog = id of a registered dialog to open, onClick = custom handler.
//   registerView({ id, elId?, topbar?, newButton?, init?(), mount?(container), show() })
//        elId = an existing element of index.html that holds the view; without it a <section id="view-<id>"> is created
//        and mount(container) is called once. topbar:true shows the profile search/filter controls (profiles + trash).
//   registerDialog({ id, open(arg), init?() })           opened with openDialog(id, arg)
//   registerCardAction({ id, order, build(p, ctx) })     a button in each profile card / list row; return null to skip
//   registerKebabItem({ id, order, build(p, ctx) })      a "..." menu entry: { label, fn, disabled?, title?, danger?, separatorBefore? } or null
//   registerBulkAction({ id, label, order, scope, danger?, run(ids) })  scope: 'normal' | 'trash' | 'both'
//   registerProfileTab({ id, label, order, build(container, profile) })  tabs of the (future) profile editor
//   registerSettingsPanel({ id, label, order, build(container), onOpen?(), onSave?() })  a fieldset inside Settings
//   (every `label` above may be a string or a () => string; read it with labelOf(def) so a language switch relabels it)
//   registerInit(fn)                                      run once at startup, after the DOM is ready
//
// Ids are unique per kind: registering the same id twice throws (so two developers cannot silently clobber each other).

const sidebar = new Map();
const views = new Map();
const dialogs = new Map();
const cardActions = new Map();
const kebabItems = new Map();
const bulkActions = new Map();
const profileTabs = new Map();
const settingsPanels = new Map();
const initFns = [];
let initDone = false;

function put(map, kind, def) {
  if (!def || typeof def.id !== 'string' || !def.id) throw new Error(`register ${kind}: "id" is required`); // i18n-ok: developer error
  if (map.has(def.id)) throw new Error(`register ${kind}: duplicate id "${def.id}"`); // i18n-ok
  const full = { order: 100, ...def };
  map.set(def.id, full);
  return full;
}
const byOrder = (map) => [...map.values()].sort((a, b) => a.order - b.order);

export function registerSidebarItem(def) { return put(sidebar, 'sidebar item', { section: 'tools', ...def }); }
export function registerView(def) { return put(views, 'view', { elId: 'view-' + def.id, ...def }); }
export function registerDialog(def) { return put(dialogs, 'dialog', def); }
export function registerCardAction(def) { return put(cardActions, 'card action', def); }
export function registerKebabItem(def) { return put(kebabItems, 'kebab item', def); }
export function registerBulkAction(def) { return put(bulkActions, 'bulk action', { scope: 'normal', ...def }); }
export function registerProfileTab(def) { return put(profileTabs, 'profile tab', def); }
export function registerSettingsPanel(def) { return put(settingsPanels, 'settings panel', def); }
export function registerInit(fn) { if (typeof fn !== 'function') throw new Error('registerInit: function required'); initFns.push(fn); } // i18n-ok

/** A registered label may be a string or a function returning one (use a function + t() so a language switch relabels it). */
export const labelOf = (def) => (typeof def.label === 'function' ? def.label() : def.label == null ? '' : String(def.label));
export const sidebarItems = (section) => byOrder(sidebar).filter((i) => !section || i.section === section);
export const sidebarSections = () => [...new Set(byOrder(sidebar).map((i) => i.section))];
export const listViews = () => [...views.values()];
export const getView = (id) => views.get(id);
export const getDialog = (id) => dialogs.get(id);
export const bulkActionList = () => byOrder(bulkActions);
export const profileTabList = () => byOrder(profileTabs);
export const settingsPanelList = () => byOrder(settingsPanels);

export function openDialog(id, arg) {
  const d = dialogs.get(id);
  if (!d) throw new Error(`unknown dialog "${id}"`); // i18n-ok
  return d.open(arg);
}

/** Card/list-row buttons for profile p (nulls skipped). ctx: { trash, small }. */
export function cardActionsFor(p, ctx) {
  return byOrder(cardActions).map((a) => a.build(p, ctx)).filter(Boolean);
}

/** Menu entries for profile p, with '-' separators. */
export function kebabItemsFor(p, ctx) {
  const out = [];
  for (const k of byOrder(kebabItems)) {
    const it = k.build(p, ctx || {});
    if (!it) continue;
    if (it.separatorBefore && out.length) out.push('-');
    out.push(it);
  }
  return out;
}

/** Runs every init hook exactly once (views, dialogs, settings panels, registerInit functions), in registration order. */
export function runInits() {
  if (initDone) return;
  initDone = true;
  for (const map of [views, dialogs, settingsPanels]) for (const d of map.values()) if (typeof d.init === 'function') d.init();
  for (const f of initFns) f();
}
