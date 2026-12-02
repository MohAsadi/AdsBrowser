// Automation > Workflows: saved library, visual step editor, JSON import/export, validation, run on profiles.
import { el, btn } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { msg } from '../../core/toast.js';
import { enc } from '../../core/util.js';
import { createDialog, copyField } from '../../core/dialog.js';
import { t, tn, getLocale } from '../../core/i18n.js';
import { getCatalog, field, fmtTime, table, section, download, guarded, errText, profilePicker, runOptions, runMonitor, quietProfiles } from './kit.js';
import { createStepEditor } from './stepeditor.js';
import { localizeCatalog } from './stepcatalog.js';

const clone = (v) => JSON.parse(JSON.stringify(v));
const VARS_TPL = '{{name}}'; // the literal template marker shown in hints (not translated)

// ---------- variables rows ----------
function varsEditor() {
  const rows = el('div', { class: 'varrows' });
  const add = (k = '', v = '') => {
    const ki = el('input', { type: 'text', placeholder: t('auto.wf.varNamePh', 'name'), 'aria-label': t('auto.wf.varNameAria', 'Variable name'), spellcheck: 'false' });
    const vi = el('input', { type: 'text', placeholder: t('auto.wf.varValuePh', 'value'), 'aria-label': t('auto.wf.varValueAria', 'Variable value'), spellcheck: 'false' });
    ki.value = k; vi.value = v;
    const row = el('div', { class: 'varrow' }, ki, vi, el('button', { type: 'button', class: 'iconbtn', 'aria-label': t('auto.wf.varRemove', 'Remove variable'), text: '✕', onclick: () => { row.remove(); rows.dispatchEvent(new Event('input', { bubbles: true })); } }));
    row.ki = ki; row.vi = vi;
    rows.append(row);
  };
  const root = el('div', null, rows, btn(t('auto.wf.varAdd', '+ Add variable'), () => add(), 'ghost'));
  return {
    el: root,
    get() { const o = {}; for (const r of rows.children) if (r.ki.value.trim()) o[r.ki.value.trim()] = r.vi.value; return o; },
    set(obj) { rows.replaceChildren(); for (const [k, v] of Object.entries(obj || {})) add(k, String(v)); },
    add,
  };
}

// ---------- run dialog ----------
// Built once per language: after a language switch the old dialog is dropped and the next open builds it again in the new language.
let runDlg = null, runDlgLang = '';
function openRun(getDoc, saved) {
  if (runDlg && runDlgLang !== getLocale()) { runDlg.mon.stop(); runDlg.dialog.remove(); runDlg = null; }
  if (!runDlg) {
    runDlgLang = getLocale();
    runDlg = createDialog({ id: 'dlg-auto-run', title: t('auto.wf.runTitle', 'Run workflow on profiles'), wide: true, build(body, h) {
      h.picker = profilePicker({ label: t('auto.wf.runOn', 'Run on') });
      h.opts = runOptions();
      h.vars = varsEditor();
      h.mon = runMonitor();
      h.info = el('p', { class: 'hint' });
      h.err = el('p', { class: 'err', role: 'alert' });
      h.go = btn(t('auto.wf.run', 'Run'), async () => {
        h.err.textContent = '';
        const ids = h.picker.ids();
        if (!ids.length) { h.err.textContent = t('auto.wf.errProfiles', 'Pick at least one profile.'); return; }
        const doc = h.getDoc();
        const o = h.opts.values();
        const vars = h.vars.get();
        const bodyReq = { kind: 'workflow', profileIds: ids, source: 'ui', ...o, ...(Object.keys(vars).length ? { vars } : {}) };
        if (h.saved) bodyReq.workflowId = h.saved; else bodyReq.workflow = doc;
        try {
          h.go.disabled = true;
          const r = await api('POST', '/runs', bodyReq);
          h.mon.show(r.batchId, r.runs);
        } catch (e) { h.err.textContent = errText(e); } finally { h.go.disabled = false; }
      }, 'primary');
      body.append(h.info, el('h3', { text: t('auto.wf.profiles', 'Profiles') }), h.picker.el, h.opts.el, el('h3', { text: t('auto.wf.runVars', 'Variables for this run (override the workflow defaults)') }), h.vars.el, h.err, el('div', { class: 'row' }, h.go), h.mon.el);
    }, onClose: () => { if (runDlg) { runDlg.mon.stop(); runDlg.vars.set({}); } } });
  }
  const h = runDlg;
  h.getDoc = getDoc; h.saved = saved || null;
  const doc = getDoc();
  h.vars.set(doc.vars || {});
  const name = doc.name || t('auto.wf.unsaved', '(unsaved)');
  h.info.textContent = saved
    ? t('auto.wf.runInfo', 'Workflow: {name}', { name })
    : t('auto.wf.runInfoUnsaved', 'Workflow: {name} (unsaved changes are run as they are; save to keep the history linked to the workflow)', { name });
  h.err.textContent = '';
  h.mon.el.hidden = true; h.mon.stop();
  quietProfiles().then(() => h.picker.refresh());
  return h.open();
}

// The editor draft lives at module level so a re-mount (language switch) does not lose what the user is typing.
let draft = null;

// ---------- the tab ----------
export const workflowsTab = {
  id: 'workflows', label: () => t('auto.wf.tab', 'Workflows'),
  build(host) {
    let catalog = null, items = [], editing = null, dirty = false;
    const libHost = el('div');
    const editHost = el('div', { hidden: '' });
    host.append(libHost, editHost);

    const nameIn = el('input', { type: 'text', maxlength: '100', placeholder: t('auto.wf.namePh', 'Workflow name') });
    const descIn = el('input', { type: 'text', maxlength: '500', placeholder: t('auto.wf.descPh', 'What does it do? (optional)') });
    const vars = varsEditor();
    let editor = null;
    const jsonArea = el('textarea', { class: 'mono', rows: '16', spellcheck: 'false', 'aria-label': t('auto.wf.jsonAria', 'Workflow JSON') });
    const jsonErr = el('p', { class: 'err', role: 'alert' });
    const status = el('p', { class: 'hint', role: 'status' });
    const visual = el('div');
    const jsonBox = el('div', { hidden: '' }, jsonArea, jsonErr);
    let mode = 'visual';

    const doc = () => ({ name: nameIn.value.trim() || t('auto.wf.untitled', 'Untitled workflow'), ...(descIn.value.trim() ? { description: descIn.value.trim() } : {}), ...(Object.keys(vars.get()).length ? { vars: vars.get() } : {}), steps: editor.getSteps() });
    const snapshot = () => {
      if (editHost.hidden || !editor) { draft = null; return; }
      draft = { editing, dirty, name: nameIn.value, desc: descIn.value, vars: vars.get(), steps: clone(editor.getSteps()) };
    };
    const mark = () => { dirty = true; status.textContent = t('auto.wf.unsavedChanges', 'Unsaved changes'); snapshot(); };
    nameIn.addEventListener('input', snapshot); descIn.addEventListener('input', snapshot); vars.el.addEventListener('input', snapshot);

    function setMode(m) {
      if (m === 'json') { jsonArea.value = JSON.stringify(doc(), null, 2); jsonErr.textContent = ''; }
      else if (mode === 'json' && !applyJson()) return;
      mode = m; visual.hidden = m === 'json'; jsonBox.hidden = m !== 'json';
      toggle.textContent = m === 'json' ? t('auto.wf.backToVisual', 'Back to visual editor') : t('auto.wf.jsonView', 'JSON view / import / export');
    }
    function applyJson() {
      try {
        const o = JSON.parse(jsonArea.value);
        const d = Array.isArray(o) ? { steps: o } : o;
        if (!d || !Array.isArray(d.steps)) throw new Error(t('auto.wf.errExpected', 'Expected {"steps": [...]} or a list of steps')); // i18n-ok
        if (d.name !== undefined) nameIn.value = String(d.name);
        if (d.description !== undefined) descIn.value = String(d.description);
        vars.set(d.vars || {});
        editor.setSteps(d.steps);
        mark(); jsonErr.textContent = '';
        return true;
      } catch (e) { jsonErr.textContent = t('auto.wf.invalidJson', 'Invalid JSON: {error}', { error: errText(e) }); return false; }
    }
    async function validate(show = true) {
      if (mode === 'json' && !applyJson()) return false;
      const d = doc();
      const r = await api('POST', '/workflows/validate', { steps: d.steps, ...(d.vars ? { vars: d.vars } : {}) });
      editor.setErrors(r.errors);
      if (show) status.textContent = r.ok ? t('auto.wf.valid', 'Valid: no problems found.') : tn('auto.wf.problems', r.errors.length, { one: '{n} problem; see the highlighted steps.', other: '{n} problems; see the highlighted steps.' });
      if (!r.ok) status.className = 'err'; else status.className = 'hint';
      return r.ok;
    }
    async function save() {
      if (!(await validate(false))) { status.textContent = t('auto.wf.fixFirst', 'Fix the highlighted steps first.'); status.className = 'err'; return; }
      const d = doc();
      try {
        const saved = editing ? await api('PATCH', '/workflows/' + enc(editing), d) : await api('POST', '/workflows', d);
        editing = saved.id; dirty = false; snapshot();
        status.textContent = t('auto.wf.saved', 'Saved.'); status.className = 'ok';
        msg(t('auto.wf.savedToast', 'Workflow saved'));
        await loadList();
      } catch (e) { status.textContent = errText(e); status.className = 'err'; }
    }
    const toggle = btn(t('auto.wf.jsonView', 'JSON view / import / export'), () => setMode(mode === 'json' ? 'visual' : 'json'), 'secondary');
    const fileIn = el('input', { type: 'file', accept: '.json,application/json', 'aria-label': t('auto.wf.importAria', 'Import a workflow JSON file') });
    fileIn.addEventListener('change', async () => {
      const f = fileIn.files && fileIn.files[0];
      if (!f) return;
      if (f.size > 2 * 1024 * 1024) { jsonErr.textContent = t('auto.wf.tooLarge', 'File too large'); return; }
      jsonArea.value = await f.text(); applyJson(); fileIn.value = '';
    });
    jsonBox.append(el('div', { class: 'row' }, btn(t('auto.wf.applyJson', 'Apply JSON'), () => { applyJson(); }, 'primary'), btn(t('auto.wf.copy', 'Copy'), () => copyField(jsonArea)), btn(t('auto.wf.download', 'Download'), () => download((nameIn.value.trim() || 'workflow') + '.json', JSON.stringify(doc(), null, 2))), el('label', { class: 'inline' }, el('span', { text: t('auto.wf.importFile', 'Import file') }), fileIn)));

    const actions = el('div', { class: 'row' },
      btn(t('auto.wf.validate', 'Validate'), () => guarded(() => validate(true)), 'secondary'),
      btn(t('auto.wf.save', 'Save'), save, 'primary'),
      btn(t('auto.wf.runOnProfiles', 'Run on profiles...'), async () => { if (!(await validate(false))) { status.textContent = t('auto.wf.fixFirst', 'Fix the highlighted steps first.'); status.className = 'err'; return; } await openRun(doc, !dirty && editing ? editing : null); }, 'primary'),
      toggle,
      btn(t('auto.wf.closeEditor', 'Close editor'), () => { if (dirty && !confirm(t('auto.wf.discard', 'Discard unsaved changes?'))) return; closeEditor(); }, 'ghost'));
    editHost.append(section(t('auto.wf.secWorkflow', 'Workflow'),
      el('div', { class: 'row' }, field(t('auto.wf.name', 'Name'), nameIn), field(t('auto.wf.description', 'Description'), descIn)),
      el('h3', { text: t('auto.wf.varsTitle', 'Variables (defaults; use {tpl} in steps)', { tpl: VARS_TPL }) }), vars.el,
      el('h3', { text: t('auto.wf.steps', 'Steps') }), visual, jsonBox, status, actions));

    function ensureEditor() {
      if (!editor) { editor = createStepEditor(catalog, { onChange: mark }); visual.append(editor.el); }
    }
    function openEditor(w) {
      editing = w ? w.id : null; dirty = false;
      nameIn.value = w ? w.name : ''; descIn.value = (w && w.description) || '';
      vars.set((w && w.vars) || {});
      ensureEditor();
      editor.setSteps(w ? clone(w.steps) : []);
      mode = 'visual'; visual.hidden = false; jsonBox.hidden = true; toggle.textContent = t('auto.wf.jsonView', 'JSON view / import / export');
      status.textContent = ''; status.className = 'hint';
      editHost.hidden = false; nameIn.focus();
      snapshot();
    }
    function restoreDraft(d) {
      ensureEditor();
      editing = d.editing; dirty = d.dirty;
      nameIn.value = d.name; descIn.value = d.desc; vars.set(d.vars);
      editor.setSteps(clone(d.steps));
      mode = 'visual'; visual.hidden = false; jsonBox.hidden = true;
      status.textContent = dirty ? t('auto.wf.unsavedChanges', 'Unsaved changes') : ''; status.className = 'hint';
      editHost.hidden = false;
    }
    function closeEditor() { editHost.hidden = true; editing = null; dirty = false; draft = null; }
    function startFromTemplate(tpl) {
      openEditor(null);
      nameIn.value = tpl.workflow.name || tpl.name; descIn.value = tpl.description;
      vars.set(tpl.workflow.vars || {});
      editor.setSteps(clone(tpl.workflow.steps));
      mark();
    }

    async function loadList() {
      const d = await api('GET', '/workflows');
      items = d.workflows;
      const tpl = el('select', { 'aria-label': t('auto.wf.template', 'Template') }, ...catalog.templates.map((x) => el('option', { value: x.id, text: x.name })));
      const tplDesc = el('span', { class: 'hint' });
      const showDesc = () => { const x = catalog.templates.find((y) => y.id === tpl.value); tplDesc.textContent = x ? x.description : ''; };
      tpl.addEventListener('change', showDesc); showDesc();
      libHost.replaceChildren(
        section(t('auto.wf.savedList', 'Saved workflows'),
          el('div', { class: 'row' }, btn(t('auto.wf.new', 'New workflow'), () => openEditor(null), 'primary'),
            el('label', { class: 'inline' }, el('span', { text: t('auto.wf.template', 'Template') }), tpl),
            btn(t('auto.wf.useTemplate', 'Use template'), () => startFromTemplate(catalog.templates.find((x) => x.id === tpl.value)), 'secondary'), tplDesc),
          table([t('auto.wf.colName', 'Name'), t('auto.wf.steps', 'Steps'), t('auto.wf.colVars', 'Variables'), t('auto.wf.colUpdated', 'Updated'), ''], items.map((w) => [
            el('span', null, el('strong', { text: w.name }), w.description ? el('span', { class: 'hint', text: ' ' + w.description }) : null),
            w.stepCount, w.varNames.join(', '), fmtTime(w.updatedAt),
            el('div', { class: 'rowactions' },
              btn(t('auto.wf.edit', 'Edit'), () => guarded(async () => openEditor(await api('GET', '/workflows/' + enc(w.id))))),
              btn(t('auto.wf.runDots', 'Run...'), () => guarded(async () => { const full = await api('GET', '/workflows/' + enc(w.id)); await openRun(() => ({ name: full.name, ...(full.vars ? { vars: full.vars } : {}), steps: full.steps }), w.id); })),
              btn(t('auto.wf.duplicate', 'Duplicate'), () => guarded(async () => {
                const full = await api('GET', '/workflows/' + enc(w.id));
                await api('POST', '/workflows', { name: t('auto.wf.copyName', '{name} copy', { name: full.name }).slice(0, 100), description: full.description, vars: full.vars, steps: full.steps });
                await loadList();
              })),
              btn(t('auto.wf.delete', 'Delete'), () => guarded(async () => { if (!confirm(t('auto.wf.deleteConfirm', 'Delete workflow "{name}"?', { name: w.name }))) return; await api('DELETE', '/workflows/' + enc(w.id)); if (editing === w.id) closeEditor(); await loadList(); }), 'danger')),
          ]), t('auto.wf.empty', 'No workflows yet. Create one or start from a template.'))));
    }

    return {
      async onShow() {
        try {
          catalog = localizeCatalog(await getCatalog());
          if (draft && editHost.hidden) restoreDraft(draft);
          await loadList();
        } catch (e) { msg(errText(e), true); }
      },
    };
  },
};
