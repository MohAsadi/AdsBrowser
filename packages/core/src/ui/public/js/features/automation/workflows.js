// Automation > Workflows: saved library, visual step editor, JSON import/export, validation, run on profiles.
import { el, btn } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { msg } from '../../core/toast.js';
import { enc } from '../../core/util.js';
import { createDialog, copyField } from '../../core/dialog.js';
import { getCatalog, field, fmtTime, table, section, download, guarded, errText, profilePicker, runOptions, runMonitor, quietProfiles } from './kit.js';
import { createStepEditor } from './stepeditor.js';

// ---------- variables rows ----------
function varsEditor() {
  const rows = el('div', { class: 'varrows' });
  const add = (k = '', v = '') => {
    const ki = el('input', { type: 'text', placeholder: 'name', 'aria-label': 'Variable name', spellcheck: 'false' });
    const vi = el('input', { type: 'text', placeholder: 'value', 'aria-label': 'Variable value', spellcheck: 'false' });
    ki.value = k; vi.value = v;
    const row = el('div', { class: 'varrow' }, ki, vi, el('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Remove variable', text: '✕', onclick: () => row.remove() }));
    row.ki = ki; row.vi = vi;
    rows.append(row);
  };
  return {
    el: el('div', null, rows, btn('+ Add variable', () => add(), 'ghost')),
    get() { const o = {}; for (const r of rows.children) if (r.ki.value.trim()) o[r.ki.value.trim()] = r.vi.value; return o; },
    set(obj) { rows.replaceChildren(); for (const [k, v] of Object.entries(obj || {})) add(k, String(v)); },
    add,
  };
}

// ---------- run dialog ----------
let runDlg = null;
function openRun(getDoc, saved) {
  if (!runDlg) {
    runDlg = createDialog({ id: 'dlg-auto-run', title: 'Run workflow on profiles', wide: true, build(body, h) {
      h.picker = profilePicker({ label: 'Run on' });
      h.opts = runOptions();
      h.vars = varsEditor();
      h.mon = runMonitor();
      h.info = el('p', { class: 'hint' });
      h.err = el('p', { class: 'err', role: 'alert' });
      h.go = btn('Run', async () => {
        h.err.textContent = '';
        const ids = h.picker.ids();
        if (!ids.length) { h.err.textContent = 'Pick at least one profile.'; return; }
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
      body.append(h.info, el('h3', { text: 'Profiles' }), h.picker.el, h.opts.el, el('h3', { text: 'Variables for this run (override the workflow defaults)' }), h.vars.el, h.err, el('div', { class: 'row' }, h.go), h.mon.el);
    }, onClose: () => { if (runDlg) { runDlg.mon.stop(); runDlg.vars.set({}); } } });
  }
  const h = runDlg;
  h.getDoc = getDoc; h.saved = saved || null;
  const doc = getDoc();
  h.vars.set(doc.vars || {});
  h.info.textContent = 'Workflow: ' + (doc.name || '(unsaved)') + (saved ? '' : ' (unsaved changes are run as they are; save to keep the history linked to the workflow)');
  h.err.textContent = '';
  h.mon.el.hidden = true; h.mon.stop();
  quietProfiles().then(() => h.picker.refresh());
  return h.open();
}

// ---------- the tab ----------
export const workflowsTab = {
  id: 'workflows', label: 'Workflows',
  build(host) {
    let catalog = null, items = [], editing = null, dirty = false;
    const libHost = el('div');
    const editHost = el('div', { hidden: '' });
    host.append(libHost, editHost);

    const nameIn = el('input', { type: 'text', maxlength: '100', placeholder: 'Workflow name' });
    const descIn = el('input', { type: 'text', maxlength: '500', placeholder: 'What does it do? (optional)' });
    const vars = varsEditor();
    let editor = null;
    const jsonArea = el('textarea', { class: 'mono', rows: '16', spellcheck: 'false', 'aria-label': 'Workflow JSON' });
    const jsonErr = el('p', { class: 'err', role: 'alert' });
    const status = el('p', { class: 'hint', role: 'status' });
    const visual = el('div');
    const jsonBox = el('div', { hidden: '' }, jsonArea, jsonErr);
    let mode = 'visual';

    const doc = () => ({ name: nameIn.value.trim() || 'Untitled workflow', ...(descIn.value.trim() ? { description: descIn.value.trim() } : {}), ...(Object.keys(vars.get()).length ? { vars: vars.get() } : {}), steps: editor.getSteps() });
    const mark = () => { dirty = true; status.textContent = 'Unsaved changes'; };

    function setMode(m) {
      if (m === 'json') { jsonArea.value = JSON.stringify(doc(), null, 2); jsonErr.textContent = ''; }
      else if (mode === 'json' && !applyJson()) return;
      mode = m; visual.hidden = m === 'json'; jsonBox.hidden = m !== 'json';
      toggle.textContent = m === 'json' ? 'Back to visual editor' : 'JSON view / import / export';
    }
    function applyJson() {
      try {
        const o = JSON.parse(jsonArea.value);
        const d = Array.isArray(o) ? { steps: o } : o;
        if (!d || !Array.isArray(d.steps)) throw new Error('Expected {"steps": [...]} or a list of steps');
        if (d.name !== undefined) nameIn.value = String(d.name);
        if (d.description !== undefined) descIn.value = String(d.description);
        vars.set(d.vars || {});
        editor.setSteps(d.steps);
        mark(); jsonErr.textContent = '';
        return true;
      } catch (e) { jsonErr.textContent = 'Invalid JSON: ' + errText(e); return false; }
    }
    async function validate(show = true) {
      if (mode === 'json' && !applyJson()) return false;
      const d = doc();
      const r = await api('POST', '/workflows/validate', { steps: d.steps, ...(d.vars ? { vars: d.vars } : {}) });
      editor.setErrors(r.errors);
      if (show) status.textContent = r.ok ? 'Valid: no problems found.' : r.errors.length + ' problem(s); see the highlighted steps.';
      if (!r.ok) status.className = 'err'; else status.className = 'hint';
      return r.ok;
    }
    async function save() {
      if (!(await validate(false))) { status.textContent = 'Fix the highlighted steps first.'; status.className = 'err'; return; }
      const d = doc();
      try {
        const saved = editing ? await api('PATCH', '/workflows/' + enc(editing), d) : await api('POST', '/workflows', d);
        editing = saved.id; dirty = false;
        status.textContent = 'Saved.'; status.className = 'ok';
        msg('Workflow saved');
        await loadList();
      } catch (e) { status.textContent = errText(e); status.className = 'err'; }
    }
    const toggle = btn('JSON view / import / export', () => setMode(mode === 'json' ? 'visual' : 'json'), 'secondary');
    const fileIn = el('input', { type: 'file', accept: '.json,application/json', 'aria-label': 'Import a workflow JSON file' });
    fileIn.addEventListener('change', async () => {
      const f = fileIn.files && fileIn.files[0];
      if (!f) return;
      if (f.size > 2 * 1024 * 1024) { jsonErr.textContent = 'File too large'; return; }
      jsonArea.value = await f.text(); applyJson(); fileIn.value = '';
    });
    jsonBox.append(el('div', { class: 'row' }, btn('Apply JSON', () => { applyJson(); }, 'primary'), btn('Copy', () => copyField(jsonArea)), btn('Download', () => download((nameIn.value.trim() || 'workflow') + '.json', JSON.stringify(doc(), null, 2))), el('label', { class: 'inline' }, el('span', { text: 'Import file' }), fileIn)));

    const actions = el('div', { class: 'row' },
      btn('Validate', () => guarded(() => validate(true)), 'secondary'),
      btn('Save', save, 'primary'),
      btn('Run on profiles...', async () => { if (!(await validate(false))) { status.textContent = 'Fix the highlighted steps first.'; status.className = 'err'; return; } await openRun(doc, !dirty && editing ? editing : null); }, 'primary'),
      toggle,
      btn('Close editor', () => { if (dirty && !confirm('Discard unsaved changes?')) return; closeEditor(); }, 'ghost'));
    editHost.append(section('Workflow',
      el('div', { class: 'row' }, field('Name', nameIn), field('Description', descIn)),
      el('h3', { text: 'Variables (defaults; use {{name}} in steps)' }), vars.el,
      el('h3', { text: 'Steps' }), visual, jsonBox, status, actions));

    function openEditor(w) {
      editing = w ? w.id : null; dirty = false;
      nameIn.value = w ? w.name : ''; descIn.value = (w && w.description) || '';
      vars.set((w && w.vars) || {});
      if (!editor) { editor = createStepEditor(catalog, { onChange: mark }); visual.append(editor.el); }
      editor.setSteps(w ? JSON.parse(JSON.stringify(w.steps)) : []);
      mode = 'visual'; visual.hidden = false; jsonBox.hidden = true; toggle.textContent = 'JSON view / import / export';
      status.textContent = ''; status.className = 'hint';
      editHost.hidden = false; nameIn.focus();
    }
    function closeEditor() { editHost.hidden = true; editing = null; dirty = false; }
    function startFromTemplate(t) {
      openEditor(null);
      nameIn.value = t.workflow.name || t.name; descIn.value = t.description;
      vars.set(t.workflow.vars || {});
      editor.setSteps(JSON.parse(JSON.stringify(t.workflow.steps)));
      mark();
    }

    async function loadList() {
      const d = await api('GET', '/workflows');
      items = d.workflows;
      const tpl = el('select', { 'aria-label': 'Template' }, ...catalog.templates.map((t) => el('option', { value: t.id, text: t.name })));
      const tplDesc = el('span', { class: 'hint' });
      const showDesc = () => { const t = catalog.templates.find((x) => x.id === tpl.value); tplDesc.textContent = t ? t.description : ''; };
      tpl.addEventListener('change', showDesc); showDesc();
      libHost.replaceChildren(
        section('Saved workflows',
          el('div', { class: 'row' }, btn('New workflow', () => openEditor(null), 'primary'),
            el('label', { class: 'inline' }, el('span', { text: 'Template' }), tpl),
            btn('Use template', () => startFromTemplate(catalog.templates.find((t) => t.id === tpl.value)), 'secondary'), tplDesc),
          table(['Name', 'Steps', 'Variables', 'Updated', ''], items.map((w) => [
            el('span', null, el('strong', { text: w.name }), w.description ? el('span', { class: 'hint', text: ' ' + w.description }) : null),
            w.stepCount, w.varNames.join(', '), fmtTime(w.updatedAt),
            el('div', { class: 'rowactions' },
              btn('Edit', () => guarded(async () => openEditor(await api('GET', '/workflows/' + enc(w.id))))),
              btn('Run...', () => guarded(async () => { const full = await api('GET', '/workflows/' + enc(w.id)); await openRun(() => ({ name: full.name, ...(full.vars ? { vars: full.vars } : {}), steps: full.steps }), w.id); })),
              btn('Duplicate', () => guarded(async () => {
                const full = await api('GET', '/workflows/' + enc(w.id));
                await api('POST', '/workflows', { name: (full.name + ' copy').slice(0, 100), description: full.description, vars: full.vars, steps: full.steps });
                await loadList();
              })),
              btn('Delete', () => guarded(async () => { if (!confirm('Delete workflow "' + w.name + '"?')) return; await api('DELETE', '/workflows/' + enc(w.id)); if (editing === w.id) closeEditor(); await loadList(); }), 'danger')),
          ]), 'No workflows yet. Create one or start from a template.')));
    }

    return {
      async onShow() {
        try { catalog = await getCatalog(); await loadList(); } catch (e) { msg(errText(e), true); }
      },
    };
  },
};
