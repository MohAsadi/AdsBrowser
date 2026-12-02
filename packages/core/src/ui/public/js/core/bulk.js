// Chunked bulk runner with a progress dialog and a per-item result report. Used by the bulk bar and folder actions.
// call(ids) must resolve {results:[{id,ok,error?}]} (the /profiles/bulk and /profiles/bulk-run response shape).
import { t, fmtNumber } from './i18n.js';
import { el } from './dom.js';
import { state } from './state.js';
import { api } from './api.js';
import { nameOf, load } from './data.js';
import { watchDialog } from './dialog.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** One request with 429 back-off (the API allows 120 writes/min per client class). */
export async function withRetry(fn, tries = 4) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) { if (e.status !== 429 || i >= tries) throw e; await sleep(2000 * (i + 1)); }
  }
}
export const bulkOp = (ids, op, args) => api('POST', '/profiles/bulk', { ids, op, ...(args || {}) });
export const bulkRun = (ids, action) => api('POST', '/profiles/bulk-run', { ids, action });

export async function runChunked({ title, ids, chunk = 20, call, reload = true }) {
  const bar = el('progress', { max: String(ids.length), value: '0' });
  const status = el('p', { class: 'hint', role: 'status', text: t('core.bulk.progress', '{done} of {total}', { done: fmtNumber(0), total: fmtNumber(ids.length) }) });
  const list = el('ul', { class: 'plain report' });
  const close = el('button', { type: 'button', text: t('core.bulk.close', 'Close'), disabled: '' });
  const d = el('dialog', { class: 'wide', 'aria-label': title }, el('h2', { text: title }), bar, status, list, el('div', { class: 'actions' }, close));
  watchDialog(d); document.body.append(d);
  d.addEventListener('cancel', (e) => { if (close.disabled) e.preventDefault(); });
  close.addEventListener('click', () => { d.close(); d.remove(); });
  d.showModal();
  const all = [];
  for (let i = 0; i < ids.length; i += chunk) {
    const part = ids.slice(i, i + chunk);
    let results;
    try { results = (await withRetry(() => call(part))).results; }
    catch (e) { results = part.map((id) => ({ id, ok: false, error: e.message })); }
    for (const r of results) {
      all.push(r);
      list.append(el('li', { class: r.ok ? 'ok' : 'err' }, el('strong', { text: nameOf(r.id) }), el('span', { text: r.ok ? ' ' + t('core.bulk.done', 'done') : ' ' + t('core.bulk.failed', 'failed: {error}', { error: r.error || t('core.bulk.error', 'error') }) })));
    }
    const n = Math.min(ids.length, i + part.length);
    bar.value = String(n);
    status.textContent = t('core.bulk.progress', '{done} of {total}', { done: fmtNumber(n), total: fmtNumber(ids.length) });
  }
  const bad = all.filter((r) => !r.ok).length;
  status.textContent = bad ? t('core.bulk.summaryBad', '{ok} done, {bad} failed', { ok: fmtNumber(all.length - bad), bad: fmtNumber(bad) }) : t('core.bulk.summaryOk', '{count} done', { count: fmtNumber(all.length) });
  status.className = bad ? 'hint err' : 'hint ok';
  close.disabled = false; close.removeAttribute('disabled'); close.focus();
  state.selected.clear();
  if (reload) await load();
  return all;
}
