// Rich bulk bar: launch/stop (3 at a time), move to folder, tags, status, proxy, hardware preset, window mode, notes, colour,
// favorite/pin, export, duplicate. Every action runs through core/bulk.js: chunked requests, a progress dialog and a per-profile report.
import { el } from '../../core/dom.js';
import { state } from '../../core/state.js';
import { api } from '../../core/api.js';
import { enc } from '../../core/util.js';
import { toast } from '../../core/toast.js';
import { t, tn } from '../../core/i18n.js';
import { loadPresets, OS_LABEL } from '../../core/data.js';
import { askChoice, askConfirm, askText, formDialog } from '../../core/ask.js';
import { runChunked, bulkOp, bulkRun } from '../../core/bulk.js';
import { org, refreshOrganizer } from '../../core/organizer.js';
import { parseTags } from '../../core/util.js';
import { loadCss } from '../../core/css.js';
import { registerBulkAction, openDialog } from '../../registry.js';

loadCss('profiles');
const ops = (title, op, args, chunk = 50) => (ids) => runChunked({ title, ids, chunk, call: (part) => bulkOp(part, op, args) });
const count = (n) => tn('prof.bulk.nProfiles', n, { one: '{n} profile', other: '{n} profiles' });

registerBulkAction({
  id: 'start', label: () => t('prof.bulk.start', 'Start'), order: 10, scope: 'normal',
  run: async (ids) => {
    const idle = ids.filter((id) => !(state.states[id] && state.states[id].running));
    if (!idle.length) { toast('ok', t('prof.bulk.allRunning', 'Everything selected is already running')); return; }
    if (idle.length > 3 && !(await askConfirm(t('prof.bulk.startTitle', 'Start profiles'), t('prof.bulk.startConfirm', 'Start {count} (3 at a time)? Each opens a browser window. Password-protected profiles are skipped.', { count: count(idle.length) }), t('prof.bulk.start', 'Start'), false))) return;
    await runChunked({ title: t('prof.bulk.starting', 'Starting profiles'), ids: idle, chunk: 3, call: (part) => bulkRun(part, 'start') });
  },
});
registerBulkAction({
  id: 'stop', label: () => t('prof.bulk.stop', 'Stop'), order: 20, scope: 'normal',
  run: async (ids) => {
    const running = ids.filter((id) => state.states[id] && state.states[id].running);
    if (!running.length) { toast('ok', t('prof.bulk.noneRunning', 'None of the selected profiles is running')); return; }
    await runChunked({ title: t('prof.bulk.stopping', 'Stopping profiles'), ids: running, chunk: 3, call: (part) => bulkRun(part, 'stop') });
  },
});
registerBulkAction({
  id: 'folder', label: () => t('prof.bulk.folderLabel', 'Move to folder...'), order: 30, scope: 'normal',
  run: async (ids) => {
    await refreshOrganizer();
    const options = [{ value: '', label: t('prof.bulk.unfiled', 'Unfiled') }, ...org.folders.map((f) => ({ value: f.path, label: f.path })), { value: '__new', label: t('prof.bulk.newFolderOpt', 'New folder...') }];
    let v = await askChoice(t('prof.bulk.moveTitle', 'Move {count} to folder', { count: count(ids.length) }), options, { label: t('prof.bulk.folder', 'Folder'), okText: t('prof.bulk.move', 'Move') });
    if (v === null) return;
    if (v === '__new') { v = await askText(t('prof.bulk.newFolder', 'New folder'), { label: t('prof.bulk.folderName', 'Name (Parent/Child for a subfolder)'), okText: t('prof.bulk.create', 'Create'), maxLength: 120 }); if (v === null) return; }
    await ops(t('prof.bulk.moving', 'Moving profiles'), 'move', { folder: v || null })(ids);
  },
});
registerBulkAction({
  id: 'tags', label: () => t('prof.bulk.tagsLabel', 'Tags...'), order: 40, scope: 'normal',
  run: async (ids) => {
    await refreshOrganizer();
    const mode = el('select', { 'aria-label': t('prof.bulk.tagAction', 'Tag action') }, el('option', { value: 'tags-add', text: t('prof.bulk.tagsAdd', 'Add these tags') }), el('option', { value: 'tags-remove', text: t('prof.bulk.tagsRemove', 'Remove these tags') }), el('option', { value: 'tags-set', text: t('prof.bulk.tagsSet', 'Replace all tags with these') }));
    const input = el('input', { type: 'text', list: 'dl-tags', placeholder: t('prof.bulk.commaSeparated', 'comma separated'), maxlength: '300' });
    const dl = el('datalist', { id: 'dl-tags' }, ...org.tags.map((x) => el('option', { value: x.tag })));
    const r = await formDialog(t('prof.bulk.tagsTitle', 'Tags for {count}', { count: count(ids.length) }), {
      nodes: [el('label', null, t('prof.bulk.action', 'Action'), mode), el('label', null, t('prof.bulk.tags', 'Tags'), input), dl], focus: input,
      read: () => { const tags = parseTags(input.value); return tags.length || mode.value === 'tags-set' ? { op: mode.value, tags } : { error: t('prof.bulk.tagsNeeded', 'Enter at least one tag.') }; },
    }, { okText: t('prof.bulk.apply', 'Apply') });
    if (r) await ops(t('prof.bulk.updatingTags', 'Updating tags'), r.op, { tags: r.tags })(ids);
  },
});
registerBulkAction({
  id: 'status', label: () => t('prof.bulk.statusLabel', 'Status...'), order: 50, scope: 'normal',
  run: async (ids) => {
    await refreshOrganizer();
    if (!org.statuses.length) { toast('warn', t('prof.bulk.noStatuses', 'No statuses defined'), t('prof.bulk.noStatusesHint', 'Create statuses first (Tools > Statuses).')); return; }
    const v = await askChoice(t('prof.bulk.statusTitle', 'Set status for {count}', { count: count(ids.length) }), [{ value: '', label: t('prof.bulk.clearStatus', '(clear status)') }, ...org.statuses.map((s) => ({ value: s, label: s }))], { label: t('prof.bulk.status', 'Status'), okText: t('prof.bulk.apply', 'Apply') });
    if (v !== null) await ops(t('prof.bulk.settingStatus', 'Setting status'), 'status', { status: v || null })(ids);
  },
});
registerBulkAction({ id: 'proxy', label: () => t('prof.bulk.proxyLabel', 'Proxy...'), order: 60, scope: 'normal', run: () => openDialog('proxylib', { assign: true }) });
registerBulkAction({
  id: 'noproxy', label: () => t('prof.bulk.noproxyLabel', 'Remove proxy'), order: 65, scope: 'normal',
  run: async (ids) => { if (await askConfirm(t('prof.bulk.noproxyTitle', 'Remove proxy'), t('prof.bulk.noproxyConfirm', 'Remove the proxy from {count}? They will connect directly.', { count: count(ids.length) }), t('prof.bulk.noproxyLabel', 'Remove proxy'), true)) await ops(t('prof.bulk.removingProxies', 'Removing proxies'), 'proxy-clear')(ids); },
});
registerBulkAction({
  id: 'preset', label: () => t('prof.bulk.presetLabel', 'Hardware preset...'), order: 70, scope: 'normal',
  run: async (ids) => {
    const presets = await loadPresets();
    if (!presets.length) { toast('warn', t('prof.bulk.noPresets', 'No hardware presets available from this server')); return; }
    const v = await askChoice(t('prof.bulk.presetTitle', 'Change hardware preset of {count}', { count: count(ids.length) }), presets.map((p) => ({ value: p.id, label: `${OS_LABEL[p.os] || p.os} - ${p.label}` })), { label: t('prof.bulk.preset', 'Preset'), okText: t('prof.bulk.apply', 'Apply'), hint: t('prof.bulk.presetHint', 'Keeps each profile seed, timezone, languages, geolocation and WebRTC; hardware overrides are reset to the preset.') });
    if (v !== null) await ops(t('prof.bulk.changingPreset', 'Changing preset'), 'preset', { preset: v })(ids);
  },
});
registerBulkAction({
  id: 'window', label: () => t('prof.bulk.windowLabel', 'Window mode...'), order: 80, scope: 'normal',
  run: async (ids) => {
    const v = await askChoice(t('prof.bulk.windowTitle', 'Window mode for {count}', { count: count(ids.length) }), [{ value: 'natural', label: t('prof.bulk.windowNatural', 'Natural (normal resizable window)') }, { value: 'emulated', label: t('prof.bulk.windowEmulated', 'Emulated (fixed preset screen size)') }], { label: t('prof.bulk.mode', 'Mode'), okText: t('prof.bulk.apply', 'Apply') });
    if (v !== null) await ops(t('prof.bulk.settingWindow', 'Setting window mode'), 'window-mode', { windowMode: v })(ids);
  },
});
registerBulkAction({
  id: 'notes', label: () => t('prof.bulk.notesLabel', 'Notes...'), order: 90, scope: 'normal',
  run: async (ids) => {
    const text = el('textarea', { rows: '4', maxlength: '20000', 'aria-label': t('prof.bulk.notes', 'Notes') });
    const mode = el('select', null, el('option', { value: 'set', text: t('prof.bulk.notesReplace', 'Replace notes') }), el('option', { value: 'append', text: t('prof.bulk.notesAppend', 'Append to notes') }));
    const r = await formDialog(t('prof.bulk.notesTitle', 'Notes for {count}', { count: count(ids.length) }), { nodes: [el('label', null, t('prof.bulk.action', 'Action'), mode), el('label', null, t('prof.bulk.text', 'Text'), text)], focus: text, read: () => ({ notes: text.value, notesMode: mode.value }) }, { okText: t('prof.bulk.apply', 'Apply') });
    if (r) await ops(t('prof.bulk.updatingNotes', 'Updating notes'), 'notes', r)(ids);
  },
});
registerBulkAction({
  id: 'flags', label: () => t('prof.bulk.flagsLabel', 'Star / pin...'), order: 100, scope: 'normal',
  run: async (ids) => {
    const v = await askChoice(t('prof.bulk.flagsTitle', 'Star or pin {count}', { count: count(ids.length) }), [
      { value: 'favorite:1', label: t('prof.bulk.favAdd', 'Add to favorites') }, { value: 'favorite:0', label: t('prof.bulk.favRemove', 'Remove from favorites') }, { value: 'pinned:1', label: t('prof.bulk.pin', 'Pin to top') }, { value: 'pinned:0', label: t('prof.bulk.unpin', 'Unpin') },
    ], { label: t('prof.bulk.action', 'Action'), okText: t('prof.bulk.apply', 'Apply') });
    if (v === null) return;
    const [op, val] = v.split(':');
    await ops(t('prof.bulk.updatingProfiles', 'Updating profiles'), op, { value: val === '1' })(ids);
  },
});
registerBulkAction({ id: 'export', label: () => t('prof.bulk.exportLabel', 'Export...'), order: 110, scope: 'normal', run: () => openDialog('profimport', { export: true }) });
registerBulkAction({
  id: 'duplicate', label: () => t('prof.bulk.duplicateLabel', 'Duplicate...'), order: 120, scope: 'normal',
  run: async (ids) => {
    if (ids.length === 1) { const p = state.profiles.find((x) => x.id === ids[0]); if (p) openDialog('duplicate', p); return; }
    if (!(await askConfirm(t('prof.bulk.duplicateTitle', 'Duplicate profiles'), t('prof.bulk.duplicateConfirm', 'Create one copy of each of the {count} selected (new fingerprint seeds; proxies, tags, notes and folders copied)?', { count: count(ids.length) }), t('prof.bulk.duplicate', 'Duplicate'), false))) return;
    await runChunked({
      title: t('prof.bulk.duplicating', 'Duplicating profiles'), ids, chunk: 1,
      call: async ([id]) => { try { await api('POST', `/profiles/${enc(id)}/duplicate`, {}); return { results: [{ id, ok: true }] }; } catch (e) { return { results: [{ id, ok: false, error: e.message }] }; } },
    });
  },
});
