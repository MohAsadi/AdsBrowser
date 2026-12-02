// Rich bulk bar: launch/stop (3 at a time), move to folder, tags, status, proxy, hardware preset, window mode, notes, colour,
// favorite/pin, export, duplicate. Every action runs through core/bulk.js: chunked requests, a progress dialog and a per-profile report.
import { el } from '../../core/dom.js';
import { state } from '../../core/state.js';
import { api } from '../../core/api.js';
import { enc } from '../../core/util.js';
import { toast } from '../../core/toast.js';
import { loadPresets, OS_LABEL } from '../../core/data.js';
import { askChoice, askConfirm, askText, formDialog } from '../../core/ask.js';
import { runChunked, bulkOp, bulkRun } from '../../core/bulk.js';
import { org, refreshOrganizer } from '../../core/organizer.js';
import { parseTags } from '../../core/util.js';
import { loadCss } from '../../core/css.js';
import { registerBulkAction, openDialog } from '../../registry.js';

loadCss('profiles');
const ops = (title, op, args, chunk = 50) => (ids) => runChunked({ title, ids, chunk, call: (part) => bulkOp(part, op, args) });

registerBulkAction({
  id: 'start', label: 'Start', order: 10, scope: 'normal',
  run: async (ids) => {
    const idle = ids.filter((id) => !(state.states[id] && state.states[id].running));
    if (!idle.length) { toast('ok', 'Everything selected is already running'); return; }
    if (idle.length > 3 && !(await askConfirm('Start profiles', `Start ${idle.length} profiles (3 at a time)? Each opens a browser window. Password-protected profiles are skipped.`, 'Start', false))) return;
    await runChunked({ title: 'Starting profiles', ids: idle, chunk: 3, call: (part) => bulkRun(part, 'start') });
  },
});
registerBulkAction({
  id: 'stop', label: 'Stop', order: 20, scope: 'normal',
  run: async (ids) => {
    const running = ids.filter((id) => state.states[id] && state.states[id].running);
    if (!running.length) { toast('ok', 'None of the selected profiles is running'); return; }
    await runChunked({ title: 'Stopping profiles', ids: running, chunk: 3, call: (part) => bulkRun(part, 'stop') });
  },
});
registerBulkAction({
  id: 'folder', label: 'Move to folder...', order: 30, scope: 'normal',
  run: async (ids) => {
    await refreshOrganizer();
    const options = [{ value: '', label: 'Unfiled' }, ...org.folders.map((f) => ({ value: f.path, label: f.path })), { value: '__new', label: 'New folder...' }];
    let v = await askChoice(`Move ${ids.length} profile(s) to folder`, options, { label: 'Folder', okText: 'Move' });
    if (v === null) return;
    if (v === '__new') { v = await askText('New folder', { label: 'Name (Parent/Child for a subfolder)', okText: 'Create', maxLength: 120 }); if (v === null) return; }
    await ops('Moving profiles', 'move', { folder: v || null })(ids);
  },
});
registerBulkAction({
  id: 'tags', label: 'Tags...', order: 40, scope: 'normal',
  run: async (ids) => {
    await refreshOrganizer();
    const mode = el('select', { 'aria-label': 'Tag action' }, el('option', { value: 'tags-add', text: 'Add these tags' }), el('option', { value: 'tags-remove', text: 'Remove these tags' }), el('option', { value: 'tags-set', text: 'Replace all tags with these' }));
    const input = el('input', { type: 'text', list: 'dl-tags', placeholder: 'comma separated', maxlength: '300' });
    const dl = el('datalist', { id: 'dl-tags' }, ...org.tags.map((t) => el('option', { value: t.tag })));
    const r = await formDialog(`Tags for ${ids.length} profile(s)`, {
      nodes: [el('label', null, 'Action', mode), el('label', null, 'Tags', input), dl], focus: input,
      read: () => { const tags = parseTags(input.value); return tags.length || mode.value === 'tags-set' ? { op: mode.value, tags } : { error: 'Enter at least one tag.' }; },
    }, { okText: 'Apply' });
    if (r) await ops('Updating tags', r.op, { tags: r.tags })(ids);
  },
});
registerBulkAction({
  id: 'status', label: 'Status...', order: 50, scope: 'normal',
  run: async (ids) => {
    await refreshOrganizer();
    if (!org.statuses.length) { toast('warn', 'No statuses defined', 'Create statuses first (Tools > Statuses).'); return; }
    const v = await askChoice(`Set status for ${ids.length} profile(s)`, [{ value: '', label: '(clear status)' }, ...org.statuses.map((s) => ({ value: s, label: s }))], { label: 'Status', okText: 'Apply' });
    if (v !== null) await ops('Setting status', 'status', { status: v || null })(ids);
  },
});
registerBulkAction({ id: 'proxy', label: 'Proxy...', order: 60, scope: 'normal', run: () => openDialog('proxylib', { assign: true }) });
registerBulkAction({
  id: 'noproxy', label: 'Remove proxy', order: 65, scope: 'normal',
  run: async (ids) => { if (await askConfirm('Remove proxy', `Remove the proxy from ${ids.length} profile(s)? They will connect directly.`, 'Remove proxy', true)) await ops('Removing proxies', 'proxy-clear')(ids); },
});
registerBulkAction({
  id: 'preset', label: 'Hardware preset...', order: 70, scope: 'normal',
  run: async (ids) => {
    const presets = await loadPresets();
    if (!presets.length) { toast('warn', 'No hardware presets available from this server'); return; }
    const v = await askChoice(`Change hardware preset of ${ids.length} profile(s)`, presets.map((p) => ({ value: p.id, label: `${OS_LABEL[p.os] || p.os} - ${p.label}` })), { label: 'Preset', okText: 'Apply', hint: 'Keeps each profile seed, timezone, languages, geolocation and WebRTC; hardware overrides are reset to the preset.' });
    if (v !== null) await ops('Changing preset', 'preset', { preset: v })(ids);
  },
});
registerBulkAction({
  id: 'window', label: 'Window mode...', order: 80, scope: 'normal',
  run: async (ids) => {
    const v = await askChoice(`Window mode for ${ids.length} profile(s)`, [{ value: 'natural', label: 'Natural (normal resizable window)' }, { value: 'emulated', label: 'Emulated (fixed preset screen size)' }], { label: 'Mode', okText: 'Apply' });
    if (v !== null) await ops('Setting window mode', 'window-mode', { windowMode: v })(ids);
  },
});
registerBulkAction({
  id: 'notes', label: 'Notes...', order: 90, scope: 'normal',
  run: async (ids) => {
    const text = el('textarea', { rows: '4', maxlength: '20000', 'aria-label': 'Notes' });
    const mode = el('select', null, el('option', { value: 'set', text: 'Replace notes' }), el('option', { value: 'append', text: 'Append to notes' }));
    const r = await formDialog(`Notes for ${ids.length} profile(s)`, { nodes: [el('label', null, 'Action', mode), el('label', null, 'Text', text)], focus: text, read: () => ({ notes: text.value, notesMode: mode.value }) }, { okText: 'Apply' });
    if (r) await ops('Updating notes', 'notes', r)(ids);
  },
});
registerBulkAction({
  id: 'flags', label: 'Star / pin...', order: 100, scope: 'normal',
  run: async (ids) => {
    const v = await askChoice(`Star or pin ${ids.length} profile(s)`, [
      { value: 'favorite:1', label: 'Add to favorites' }, { value: 'favorite:0', label: 'Remove from favorites' }, { value: 'pinned:1', label: 'Pin to top' }, { value: 'pinned:0', label: 'Unpin' },
    ], { label: 'Action', okText: 'Apply' });
    if (v === null) return;
    const [op, val] = v.split(':');
    await ops('Updating profiles', op, { value: val === '1' })(ids);
  },
});
registerBulkAction({ id: 'export', label: 'Export...', order: 110, scope: 'normal', run: () => openDialog('profimport', { export: true }) });
registerBulkAction({
  id: 'duplicate', label: 'Duplicate...', order: 120, scope: 'normal',
  run: async (ids) => {
    if (ids.length === 1) { const p = state.profiles.find((x) => x.id === ids[0]); if (p) openDialog('duplicate', p); return; }
    if (!(await askConfirm('Duplicate profiles', `Create one copy of each of the ${ids.length} selected profiles (new fingerprint seeds; proxies, tags, notes and folders copied)?`, 'Duplicate', false))) return;
    await runChunked({
      title: 'Duplicating profiles', ids, chunk: 1,
      call: async ([id]) => { try { await api('POST', `/profiles/${enc(id)}/duplicate`, {}); return { results: [{ id, ok: true }] }; } catch (e) { return { results: [{ id, ok: false, error: e.message }] }; } },
    });
  },
});
