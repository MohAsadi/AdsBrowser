// Visual workflow step editor. Forms are generated from the API step catalog (no step knowledge lives here).
// The model is a plain array of step objects (the exact JSON the API stores); every edit calls onChange().
import { el, btn } from '../../core/dom.js';
import { t } from '../../core/i18n.js';

const MAX_DEPTH = 6;

function defaultStep(spec) {
  const s = { type: spec.type };
  for (const f of spec.fields) {
    if (!f.required) continue;
    if (f.kind === 'number') s[f.key] = f.min != null ? Math.max(0, f.min) : 0;
    else if (f.kind === 'bool') s[f.key] = false;
    else if (f.kind === 'select') s[f.key] = f.options[0];
    else s[f.key] = '';
  }
  if (spec.type === 'loop') s.count = 3;
  if (spec.type === 'pressKey') s.key = 'Enter';
  if (spec.type === 'randomDelay') { s.minMs = 500; s.maxMs = 1500; }
  for (const c of spec.containers || []) if (c !== 'else') s[c] = [];
  return s;
}
const clone = (v) => JSON.parse(JSON.stringify(v));

export function createStepEditor(catalog, { onChange } = {}) {
  const specs = new Map(catalog.steps.map((s) => [s.type, s]));
  let steps = [];
  let errors = new Map(); // path -> [messages]
  const root = el('div', { class: 'stepeditor' });
  const changed = () => { if (onChange) onChange(); };

  function palette(list, rerender, isNested) {
    const sel = el('select', { 'aria-label': t('auto.step.typeToAdd', 'Step type to add') });
    for (const g of catalog.groups) {
      const og = el('optgroup', { label: (catalog.groupLabels && catalog.groupLabels[g]) || g });
      for (const s of catalog.steps.filter((x) => x.group === g)) og.append(el('option', { value: s.type, text: s.advanced ? t('auto.step.optAdvanced', '{label} (advanced)', { label: s.label }) : s.label }));
      if (og.children.length) sel.append(og);
    }
    const add = btn(t('auto.step.add', '+ Add step'), () => { list.push(defaultStep(specs.get(sel.value))); rerender(); }, 'secondary');
    return el('div', { class: 'palette' + (isNested ? ' nested' : '') }, sel, add);
  }

  function fieldInput(step, f, rerenderSummary) {
    const set = (v) => { if (v === undefined) delete step[f.key]; else step[f.key] = v; rerenderSummary(); changed(); };
    const id = 'sf-' + Math.random().toString(36).slice(2, 9);
    let input;
    if (f.kind === 'bool') {
      input = el('input', { type: 'checkbox', id });
      input.checked = step[f.key] === true;
      input.addEventListener('change', () => set(input.checked ? true : undefined));
      return el('label', { class: 'inline', for: id }, input, el('span', { text: f.label }));
    }
    if (f.kind === 'select') {
      input = el('select', { id }, el('option', { value: '', text: f.required ? '' : t('auto.step.default', '(default)') }), ...f.options.map((o) => el('option', { value: o, text: o })));
      input.value = step[f.key] === undefined ? (f.required ? f.options[0] : '') : step[f.key];
      input.addEventListener('change', () => set(input.value === '' ? undefined : input.value));
    } else if (f.kind === 'number') {
      input = el('input', { type: 'number', id, ...(f.min != null && Math.abs(f.min) < 1e5 ? { min: String(f.min) } : {}), ...(f.max != null && Math.abs(f.max) < 1e7 ? { max: String(f.max) } : {}) });
      input.value = step[f.key] === undefined ? '' : String(step[f.key]);
      input.addEventListener('input', () => set(input.value === '' ? undefined : Number(input.value)));
    } else if (f.kind === 'textarea' || f.kind === 'code') {
      input = el('textarea', { id, rows: f.kind === 'code' ? '5' : '3', class: f.kind === 'code' ? 'mono' : '', spellcheck: 'false' });
      input.value = step[f.key] === undefined ? '' : String(step[f.key]);
      input.addEventListener('input', () => set(input.value === '' && !f.required ? undefined : input.value));
    } else {
      input = el('input', { type: 'text', id, spellcheck: 'false', autocomplete: 'off', ...(f.placeholder ? { placeholder: f.placeholder } : {}) });
      input.value = step[f.key] === undefined ? '' : String(step[f.key]);
      const isLoopCount = step.type === 'loop' && f.key === 'count';
      input.addEventListener('input', () => {
        const v = input.value;
        if (isLoopCount) set(/^\d+$/.test(v.trim()) ? Number(v.trim()) : v);
        else set(v === '' && !f.required ? undefined : v);
      });
    }
    const wrap = el('label', { class: 'af', for: id }, el('span', { text: f.label + (f.required ? ' *' : '') }), input);
    if (f.help) wrap.append(el('span', { class: 'hint', text: f.help }));
    if (f.vars) wrap.append(el('span', { class: 'hint', text: t('auto.step.supportsVars', 'Supports {tpl}', { tpl: '{{variables}}' }) }));
    return wrap;
  }

  function summary(step, spec) {
    const f = spec.fields.find((x) => step[x.key] !== undefined && step[x.key] !== '' && typeof step[x.key] !== 'boolean');
    if (!f) return '';
    const v = String(step[f.key]);
    return v.length > 60 ? v.slice(0, 57) + '...' : v;
  }

  function renderList(list, prefix, depth, container) {
    container.replaceChildren();
    list.forEach((step, i) => {
      const path = prefix ? prefix + '.' + i : String(i);
      const spec = specs.get(step.type);
      const node = el('div', { class: 'step' + (errors.has(path) ? ' haserr' : '') + (spec && spec.advanced ? ' advanced' : ''), 'data-path': path });
      const sum = el('span', { class: 'sum' });
      const upd = () => { sum.textContent = spec ? summary(step, spec) : ''; };
      upd();
      const rerender = () => { renderList(list, prefix, depth, container); changed(); };
      const move = (d) => () => { const j = i + d; if (j < 0 || j >= list.length) return; [list[i], list[j]] = [list[j], list[i]]; rerender(); };
      const head = el('div', { class: 'stephead' },
        el('span', { class: 'idx', text: path }),
        el('strong', { text: spec ? spec.label : step.type }),
        spec && spec.advanced ? el('span', { class: 'chip warn', text: t('auto.step.advanced', 'advanced') }) : null,
        sum,
        el('span', { class: 'grow' }),
        el('button', { type: 'button', class: 'iconbtn', title: t('auto.step.moveUp', 'Move up'), 'aria-label': t('auto.step.moveUpAria', 'Move step {path} up', { path }), text: '↑', onclick: move(-1) }),
        el('button', { type: 'button', class: 'iconbtn', title: t('auto.step.moveDown', 'Move down'), 'aria-label': t('auto.step.moveDownAria', 'Move step {path} down', { path }), text: '↓', onclick: move(1) }),
        el('button', { type: 'button', class: 'iconbtn', title: t('auto.step.duplicate', 'Duplicate'), 'aria-label': t('auto.step.duplicateAria', 'Duplicate step {path}', { path }), text: '⧉', onclick: () => { list.splice(i + 1, 0, clone(step)); rerender(); } }),
        el('button', { type: 'button', class: 'iconbtn', title: t('auto.step.delete', 'Delete'), 'aria-label': t('auto.step.deleteAria', 'Delete step {path}', { path }), text: '✕', onclick: () => { list.splice(i, 1); rerender(); } }));
      node.append(head);
      for (const m of errors.get(path) || []) node.append(el('p', { class: 'err', role: 'alert', text: m }));
      if (!spec) { node.append(el('p', { class: 'err', text: t('auto.step.unknown', 'Unknown step type. Edit it in the JSON view.') })); container.append(node); return; }
      if (spec.advanced) node.append(el('p', { class: 'warn-box', text: spec.description }));
      else if (spec.description) node.append(el('p', { class: 'hint', text: spec.description }));
      const body = el('div', { class: 'stepbody' });
      for (const f of spec.fields) body.append(fieldInput(step, f, upd));
      const adv = el('details', { class: 'more' }, el('summary', { text: t('auto.step.options', 'Step options') }));
      for (const f of catalog.common) adv.append(fieldInput(step, f, upd));
      body.append(adv);
      node.append(body);
      for (const c of spec.containers || []) {
        if (step[c] === undefined) { if (c === 'else') { node.append(btn(t('auto.step.addElse', '+ Add "else" branch'), () => { step.else = []; rerender(); }, 'ghost')); } continue; }
        const label = c === 'steps' ? t('auto.step.repeat', 'Repeat these steps') : c === 'then' ? t('auto.step.then', 'Then') : t('auto.step.else', 'Else');
        const sub = el('div', { class: 'substeps' });
        const inner = el('div');
        renderList(step[c], c === 'steps' ? path : path + '.' + c, depth + 1, inner);
        sub.append(el('div', { class: 'row' }, el('strong', { text: label }), c === 'else' ? btn(t('auto.step.removeBranch', 'Remove branch'), () => { delete step.else; rerender(); }, 'ghost') : null), inner);
        if (depth + 1 < MAX_DEPTH) sub.append(palette(step[c], () => { renderList(step[c], c === 'steps' ? path : path + '.' + c, depth + 1, inner); changed(); }, true));
        node.append(sub);
      }
      container.append(node);
    });
    if (!list.length && depth === 0) container.append(el('p', { class: 'hint', text: t('auto.step.empty', 'No steps yet. Pick a step type below and press "Add step", or start from a template.') }));
  }

  const listHost = el('div');
  function draw() {
    renderList(steps, '', 0, listHost);
  }
  root.append(listHost);
  // the palette keeps a reference to the array it was created with: rebind on setSteps
  const palHost = el('div');
  function drawPalette() { palHost.replaceChildren(palette(steps, () => { draw(); changed(); }, false)); }
  root.append(palHost);
  drawPalette(); draw();
  return {
    el: root,
    getSteps: () => steps,
    setSteps(next) { steps = Array.isArray(next) ? next : []; errors = new Map(); draw(); drawPalette(); },
    setErrors(list) {
      errors = new Map();
      for (const e of list || []) { const k = e.path === undefined ? '' : e.path; errors.set(k, [...(errors.get(k) || []), e.message]); }
      draw();
    },
    refresh: draw,
  };
}
