// "Bulk profiles by country": a wizard (countries -> naming/personas -> base + proxy rules -> preview -> create -> verify exit country).
import { el } from '../../core/dom.js';
import { t, tn } from '../../core/i18n.js';
import { api } from '../../core/api.js';
import { loadCss } from '../../core/css.js';
import { toast } from '../../core/toast.js';
import { registerSidebarItem, registerView } from '../../registry.js';
import { DEFAULT_TEMPLATE, MAX_TOTAL, VERIFY_CHUNK, buildBody, chunk, cleanCountries, countryTone, createdIds, creatable, ipTone, mergeStatus, mergeVerify, rowTone, shortfallTotal, statusRows, summaryCounts, totalCount } from './logic.js';

loadCss('bulkcountry');

const errText = (e) => (e && e.message) || t('bc.err.generic', 'Something went wrong');
const ROW_STATUS = {
  ready: () => t('bc.row.ready', 'ready'), no_proxy: () => t('bc.row.noProxy', 'no proxy'), refused: () => t('bc.row.refused', 'refused'),
  created: () => t('bc.res.created', 'created'), created_no_proxy: () => t('bc.res.createdNoProxy', 'created without proxy'), failed: () => t('bc.res.failed', 'failed'),
};
const rowStatus = (s) => (ROW_STATUS[s] ? ROW_STATUS[s]() : String(s));
const REASON = {
  no_unused_proxy: () => t('bc.reason.noUnused', 'no unused proxy left for this country'),
  no_proxy_for_country: () => t('bc.reason.noneLabelled', 'no library proxy is labelled for this country'),
  no_proxy: () => t('bc.reason.noProxy', 'profile has no proxy'),
  proxy_blocked: () => t('bc.reason.blocked', 'proxy address not allowed (private/loopback)'),
  lookup_failed: () => t('bc.reason.lookupFailed', 'exit lookup failed'),
  time_budget: () => t('bc.reason.timeBudget', 'not reached in time: run the check again'),
};
const reasonText = (r) => (REASON[r] ? REASON[r]() : r || '');
const COUNTRY_STATUS = {
  verified: () => t('bc.country.verified', 'verified'), mismatch: () => t('bc.country.mismatch', 'mismatch'), unchecked: () => t('bc.country.unchecked', 'unchecked'),
};
const IP_STATUS = {
  unique: () => t('bc.ip.unique', 'unique IP'), duplicate: () => t('bc.ip.duplicate', 'duplicate IP'), shared: () => t('bc.ip.shared', 'shared proxy (your choice)'), unchecked: () => t('bc.ip.unchecked', 'IP not checked'),
};
const chip = (tone, text, extra) => el('span', { class: 'chip ' + tone + (extra ? ' ' + extra : ''), text });

function mount(container) {
  container.classList.add('bulkcountry');
  const st = { countries: [], templates: [], rows: [{ code: 'US', count: 5 }, { code: 'CA', count: 5 }], plan: null, planBody: null, result: null, batchId: '' };

  // ---------- 1. countries ----------
  const rowsHost = el('div', { id: 'bc-rows', class: 'bcrows' });
  const totalHost = el('p', { class: 'hint', id: 'bc-total' });
  function renderRows() {
    rowsHost.replaceChildren(...st.rows.map((r, i) => {
      const sel = el('select', { 'aria-label': t('bc.country', 'Country'), 'data-row': String(i), class: 'bc-code' },
        ...st.countries.map((c) => el('option', { value: c.code, text: c.code + ' ' + c.name + ' (' + c.proxies.unused + '/' + c.proxies.labelled + ')' })));
      sel.value = r.code;
      sel.addEventListener('change', () => { r.code = sel.value; });
      const cnt = el('input', { type: 'number', min: '1', max: String(MAX_TOTAL), value: String(r.count), 'aria-label': t('bc.count', 'How many profiles'), class: 'bc-count' });
      cnt.addEventListener('input', () => { r.count = Number(cnt.value) || 0; renderTotal(); });
      return el('div', { class: 'row nowrap bcrow' }, sel, cnt,
        el('button', { type: 'button', class: 'ghost bc-remove', 'aria-label': t('bc.removeRow', 'Remove this country'), text: t('bc.remove', 'Remove'), onclick: () => { st.rows.splice(i, 1); renderRows(); } }));
    }));
    renderTotal();
  }
  function renderTotal() {
    const n = totalCount(cleanCountries(st.rows));
    totalHost.textContent = tn('bc.total', n, { one: '{n} profile in total (max {max} per run)', other: '{n} profiles in total (max {max} per run)' }, { n, max: MAX_TOTAL });
    totalHost.className = n > MAX_TOTAL ? 'taskerr' : 'hint';
  }
  const addRow = el('button', { type: 'button', class: 'ghost', id: 'bc-add', text: t('bc.add', 'Add country'), onclick: () => { const used = new Set(st.rows.map((r) => r.code)); const c = st.countries.find((x) => !used.has(x.code)); st.rows.push({ code: c ? c.code : 'US', count: 1 }); renderRows(); } });

  // ---------- 2. naming + personas ----------
  const tplIn = el('input', { type: 'text', id: 'bc-template', value: DEFAULT_TEMPLATE, maxlength: '120', 'aria-label': t('bc.nameTemplate', 'Name template') });
  const padSel = el('select', { id: 'bc-pad', 'aria-label': t('bc.pad', 'Zero padding') }, ...[0, 2, 3, 4].map((n) => el('option', { value: String(n), text: n === 0 ? t('bc.pad.none', 'no padding (1, 2, 3)') : t('bc.pad.n', '{n} digits', { n }) })));
  const startIn = el('input', { type: 'number', id: 'bc-start', min: '0', max: '1000000', value: '1', 'aria-label': t('bc.startAt', 'First number') });
  const personas = el('textarea', { id: 'bc-personas', rows: '4', maxlength: '60000', 'aria-label': t('bc.personas', 'Persona names (one per line)'), placeholder: t('bc.personas.ph', 'Paul Smith\nAnn Lee') });

  // ---------- 3. base + proxy rules ----------
  const baseSel = el('select', { id: 'bc-base', 'aria-label': t('bc.base', 'Base template') });
  const osSel = el('select', { id: 'bc-os', 'aria-label': t('bc.os', 'Operating system') }, ...[['', t('bc.os.default', 'from the template (Windows if none)')], ['windows', 'Windows'], ['macos', 'macOS'], ['linux', 'Linux']].map(([v, l]) => el('option', { value: v, text: l })));
  const presetSel = el('select', { id: 'bc-preset', 'aria-label': t('bc.preset', 'Hardware preset') }, el('option', { value: '', text: t('bc.preset.none', 'none (from the template / random)') }));
  const cb = (id, label, checked) => { const i = el('input', { type: 'checkbox', id }); i.checked = !!checked; return { i, row: el('label', { class: 'inline' }, i, el('span', { text: label })) }; };
  const noProxy = cb('bc-allow-noproxy', t('bc.allowNoProxy', 'If a country has too few proxies, create the extra profiles WITHOUT a proxy (marked “no proxy”)'));
  const share = cb('bc-share', t('bc.share', 'Share proxies between profiles. This BREAKS IP isolation: profiles will have the same exit IP.'));
  share.row.classList.add('bcshare');
  const folders = cb('bc-folders', t('bc.folders', 'Put each country in its own folder'), true);
  const parentIn = el('input', { type: 'text', id: 'bc-parent', maxlength: '60', 'aria-label': t('bc.folderParent', 'Parent folder (optional)'), placeholder: t('bc.folderParent', 'Parent folder (optional)') });
  const spread = cb('bc-spread', t('bc.spread', 'Spread time zones of large countries (otherwise the first zone)'));
  const verifyAfter = cb('bc-verify', t('bc.verifyAfter', 'Check the exit country and IP of every new profile right after creating (contacts the same geo services as a launch, through each profile’s proxy)'), true);

  function form() {
    return { rows: st.rows, nameTemplate: tplIn.value, pad: padSel.value, startAt: startIn.value, personas: personas.value, baseTemplateId: baseSel.value, os: osSel.value, preset: presetSel.value, allowNoProxy: noProxy.i.checked, shareProxies: share.i.checked, spreadTimezones: spread.i.checked, createFolders: folders.i.checked, folderParent: parentIn.value };
  }

  // ---------- 4. preview ----------
  const planHost = el('div', { id: 'bc-plan', 'aria-live': 'polite' });
  const createBtn = el('button', { type: 'button', id: 'bc-create', text: t('bc.create', 'Create profiles'), disabled: 'disabled' });
  const previewBtn = el('button', { type: 'button', id: 'bc-preview', text: t('bc.preview', 'Preview plan') });

  function th(...labels) { return el('thead', null, el('tr', null, ...labels.map((x) => el('th', { text: x })))); }
  function renderPlan(plan) {
    planHost.replaceChildren();
    if (!plan) return;
    const short = shortfallTotal(plan);
    if (short) {
      planHost.append(el('div', { class: 'bcalert', id: 'bc-shortfall' },
        el('strong', { text: tn('bc.shortfall', short, { one: '{n} profile cannot get its own proxy from your library:', other: '{n} profiles cannot get their own proxy from your library:' }, { n: short }) }),
        el('ul', null, ...plan.countries.filter((c) => c.shortfall > 0).map((c) => el('li', { text: t('bc.shortfall.row', '{cc}: {want} requested, {have} proxies available, short by {n}', { cc: c.code, want: c.requested, have: c.assigned, n: c.shortfall }) }))),
        el('span', { class: 'hint', text: plan.options.allowNoProxy ? t('bc.shortfall.noproxy', 'They will be created WITHOUT a proxy because you allowed it.') : t('bc.shortfall.refuse', 'They will NOT be created. Add proxies labelled for the country to the proxy library, or allow creating without a proxy.') })));
    }
    planHost.append(el('table', { class: 'tasktable bctable', id: 'bc-plan-table' }, th(t('bc.col.status', 'Status'), t('bc.col.name', 'Name'), t('bc.col.country', 'Country'), t('bc.col.persona', 'Persona'), t('bc.col.proxy', 'Proxy'), t('bc.col.locale', 'Locale')),
      el('tbody', null, ...plan.rows.map((r) => el('tr', { class: r.status === 'refused' ? 'rowbad' : '', 'data-name': r.name },
        el('td', null, chip(rowTone(r.status), rowStatus(r.status)), r.reason ? el('div', { class: 'hint', text: reasonText(r.reason) }) : null),
        el('td', { text: r.name }), el('td', { text: r.country }), el('td', { text: r.persona || '' }),
        el('td', { text: r.proxy ? r.proxy.label + ' (' + r.proxy.host + ':' + r.proxy.port + ')' : '' }, r.proxy && r.proxy.shared ? chip('warn', t('bc.sharedTag', 'shared')) : null),
        el('td', { class: 'hint', text: r.locale.timezone + ' · ' + r.locale.languages.join(', ') }))))));
    if (plan.warnings.length) planHost.append(el('ul', { class: 'taskwarn', id: 'bc-warnings' }, ...plan.warnings.filter((w) => w.code !== 'shortfall').map((w) => el('li', { text: w.message }))));
    planHost.append(el('p', { class: 'hint', id: 'bc-plan-summary', text: t('bc.plan.summary', '{ready} ready, {none} without proxy, {refused} refused', { ready: plan.summary.ready, none: plan.summary.noProxy, refused: plan.summary.refused }) }));
  }

  async function preview() {
    st.result = null; resultHost.replaceChildren();
    const body = buildBody(form());
    st.plan = null; st.planBody = null; createBtn.disabled = true;
    if (!body.countries.length) { planHost.replaceChildren(el('p', { class: 'taskerr', text: t('bc.pickCountry', 'Add at least one country with a count.') })); return null; }
    try {
      const plan = await api('POST', '/profiles/bulk-country/plan', body);
      st.plan = plan; st.planBody = body; renderPlan(plan); createBtn.disabled = !creatable(plan); return plan;
    } catch (e) { st.plan = null; st.planBody = null; createBtn.disabled = true; planHost.replaceChildren(el('p', { class: 'taskerr', text: errText(e) })); return null; }
  }
  previewBtn.addEventListener('click', () => { void preview(); });
  // Create only ever sends the body that was previewed: any later change to the form (or a finished create) invalidates the preview.
  function invalidate() {
    if (!st.plan) return;
    st.plan = null; st.planBody = null; createBtn.disabled = true;
    planHost.replaceChildren(el('p', { class: 'taskwarn', id: 'bc-stale', text: t('bc.stale', 'The form changed since the preview: preview the plan again before creating.') }));
  }
  container.addEventListener('input', invalidate);
  container.addEventListener('change', invalidate);
  container.addEventListener('click', (ev) => { const b = ev.target && ev.target.closest ? ev.target.closest('button') : null; if (b && (b.id === 'bc-add' || b.classList.contains('bc-remove'))) invalidate(); });

  // ---------- 5. results + verification ----------
  const resultHost = el('div', { id: 'bc-result', 'aria-live': 'polite' });
  const resultNote = el('p', { class: 'hint', id: 'bc-progress', 'aria-live': 'polite' });
  function renderResult(rows, note) {
    resultHost.replaceChildren();
    if (note) resultHost.append(el('p', { class: 'hint', id: 'bc-result-note', text: note }));
    const sum = summaryCounts(rows);
    resultHost.append(el('table', { class: 'tasktable bctable', id: 'bc-result-table' }, th(t('bc.col.name', 'Name'), t('bc.col.country', 'Country'), t('bc.col.result', 'Result'), t('bc.col.proxy', 'Proxy'), t('bc.col.exitCountry', 'Exit country'), t('bc.col.uniqueIp', 'Unique IP')),
      el('tbody', null, ...rows.map((r) => el('tr', { 'data-name': r.name, class: r.status === 'failed' || r.status === 'refused' ? 'rowbad' : '' },
        el('td', { text: r.name }), el('td', { text: r.country }),
        el('td', null, chip(r.status === 'failed' || r.status === 'refused' ? 'bad' : r.status === 'created_no_proxy' ? 'warn' : 'ok', rowStatus(r.status)), r.error || r.reason ? el('div', { class: 'hint', text: r.error || reasonText(r.reason) }) : null),
        el('td', { text: r.proxyLabel || '' }),
        el('td', null, r.ok === false || r.status === 'refused' ? null : chip(countryTone(r.countryStatus || 'unchecked'), (COUNTRY_STATUS[r.countryStatus || 'unchecked'] || COUNTRY_STATUS.unchecked)() + (r.exitCountry ? ' (' + r.exitCountry + ')' : '')),
          r.verifyError ? el('div', { class: 'hint', text: reasonText(r.verifyError) }) : null),
        el('td', null, r.ok === false || r.status === 'refused' ? null : chip(ipTone(r.ipStatus || 'unchecked'), (IP_STATUS[r.ipStatus || 'unchecked'] || IP_STATUS.unchecked)()),
          r.sharedWith && r.sharedWith.length ? el('div', { class: 'taskerr', text: t('bc.sharedWith', 'same IP as: {names}', { names: r.sharedWith.join(', ') }) }) : null))))));
    resultHost.append(el('p', { class: 'hint', id: 'bc-verify-summary', text: t('bc.verify.summary', '{ok} verified, {bad} mismatch, {dup} duplicate IP, {uni} unique IP', { ok: sum.verified, bad: sum.mismatch, dup: sum.duplicate, uni: sum.unique }) }));
  }
  const verifyBtn = el('button', { type: 'button', class: 'ghost', id: 'bc-verify-batch', text: t('bc.verify', 'Verify exit country'), disabled: 'disabled' });
  const verifyAllBtn = el('button', { type: 'button', class: 'ghost', id: 'bc-verify-all', text: t('bc.verifyAll', 'Verify all bulk-country profiles') });
  const statusBtn = el('button', { type: 'button', class: 'ghost', id: 'bc-status', text: t('bc.status', 'Show existing') });

  async function create() {
    if (!st.plan || !st.planBody) { toast('err', t('bc.previewFirst', 'Preview the plan first, then press Create.')); return; }
    const body = st.planBody;
    st.plan = null; st.planBody = null; createBtn.disabled = true; // one create per preview
    try {
      const r = await api('POST', '/profiles/bulk-country/create', body);
      st.result = r; st.batchId = r.batchId; verifyBtn.disabled = createdIds(r).length === 0;
      renderResult(r.results, tn('bc.created', r.created, { one: 'Created {n} profile.', other: 'Created {n} profiles.' }, { n: r.created }) + (r.warnings && r.warnings.length ? ' ' + r.warnings.join(' ') : ''));
      toast('ok', tn('bc.created', r.created, { one: 'Created {n} profile.', other: 'Created {n} profiles.' }, { n: r.created }));
      if (verifyAfter.i.checked && createdIds(r).length) await verifyIds(createdIds(r));
    } catch (e) {
      const d = e && e.data;
      if (d && d.results) { st.result = d; renderResult(d.results, d.error); } else toast('err', errText(e));
    }
  }
  createBtn.addEventListener('click', () => { void create(); });

  // Verify in short requests (VERIFY_CHUNK profiles each) and show the table filling in; a failed lookup is shown as unchecked, never as verified.
  async function verifyIds(ids) {
    const parts = chunk(ids, VERIFY_CHUNK);
    for (let i = 0; i < parts.length; i++) {
      resultNote.textContent = t('bc.verifying', 'Checking exit country and IP: {done} of {total}...', { done: Math.min(ids.length, i * VERIFY_CHUNK), total: ids.length });
      try {
        const v = await api('POST', '/profiles/bulk-country/verify', { profileIds: parts[i] });
        st.result = { ...st.result, results: mergeVerify(st.result.results, v) };
        renderResult(st.result.results, '');
      } catch (e) { toast('err', errText(e)); break; }
    }
    // duplicate-IP flags of EARLIER chunks only appear once later chunks were looked up: refresh from the stored snapshot
    try { st.result = { ...st.result, results: mergeStatus(st.result.results, statusRows(await api('GET', '/profiles/bulk-country/status?batchId=' + encodeURIComponent(st.batchId)))) }; } catch { /* keep what we have */ }
    resultNote.textContent = '';
    renderResult(st.result.results, t('bc.verify.note', 'Snapshot taken just now. Rotating proxies can give a different IP later.'));
  }

  async function verify(sel, label) {
    verifyBtn.disabled = true; verifyAllBtn.disabled = true;
    try {
      if (st.result && sel.batchId) { await verifyIds(createdIds(st.result)); }
      else {
        const ids = (await api('GET', '/profiles/bulk-country/status')).profiles.map((p) => p.profileId);
        const parts = chunk(ids, VERIFY_CHUNK);
        for (let i = 0; i < parts.length; i++) {
          resultNote.textContent = t('bc.verifying', 'Checking exit country and IP: {done} of {total}...', { done: Math.min(ids.length, i * VERIFY_CHUNK), total: ids.length });
          await api('POST', '/profiles/bulk-country/verify', { profileIds: parts[i] });
        }
        resultNote.textContent = '';
        renderResult(statusRows(await api('GET', '/profiles/bulk-country/status')), label);
      }
    } catch (e) { toast('err', errText(e)); }
    finally { verifyBtn.disabled = !(st.result && createdIds(st.result).length); verifyAllBtn.disabled = false; }
  }
  verifyBtn.addEventListener('click', () => { void verify({ batchId: st.batchId }, t('bc.verify.note', 'Snapshot taken just now. Rotating proxies can give a different IP later.')); });
  verifyAllBtn.addEventListener('click', () => { void verify({ all: true }, t('bc.verify.note', 'Snapshot taken just now. Rotating proxies can give a different IP later.')); });
  statusBtn.addEventListener('click', async () => { try { renderResult(statusRows(await api('GET', '/profiles/bulk-country/status')), ''); } catch (e) { toast('err', errText(e)); } });

  async function load() {
    try {
      st.countries = (await api('GET', '/profiles/bulk-country/countries')).countries;
      st.templates = (await api('GET', '/templates')).templates;
    try { const ps = (await api('GET', '/presets')).presets; presetSel.replaceChildren(el('option', { value: '', text: t('bc.preset.none', 'none (from the template / random)') }), ...ps.map((p) => el('option', { value: p.id, text: p.label || p.id }))); } catch { /* the preset list is optional */ }
    } catch (e) { planHost.replaceChildren(el('p', { class: 'taskerr', text: errText(e) })); return; }
    baseSel.replaceChildren(el('option', { value: '', text: t('bc.base.none', 'none (plain profile)') }), ...st.templates.map((x) => el('option', { value: x.id, text: x.name })));
    renderRows();
  }

  container.append(
    el('h2', { text: t('bc.title', 'Bulk profiles by country') }),
    el('p', { class: 'taskrule', id: 'bc-rule', text: t('bc.rule', 'Each profile gets its OWN proxy from your proxy library, one that you labelled for that country (library country field or a tag such as US). The label is yours: a provider can still route an IP elsewhere, so only “Verify exit country” (an exit lookup through the proxy) shows the real country and whether two profiles ended up on the same IP. Rotating or backconnect proxies can change IP over time: the check is a snapshot. Persona names are only the names you type; nothing is generated and nothing is signed up anywhere.') }),
    el('h3', { text: t('bc.step1', '1. Countries and counts') }), rowsHost, el('div', { class: 'row nowrap' }, addRow), totalHost,
    el('h3', { text: t('bc.step2', '2. Names and personas') }),
    el('label', { class: 'taskopt' }, el('span', { text: t('bc.nameTemplate', 'Name template') }), tplIn),
    el('p', { class: 'hint', text: t('bc.nameHelp', 'Tokens: {CC} country code, {cc} lower case, {country} name, {n} running number. Numbers continue after names that already exist.') }),
    el('div', { class: 'row nowrap' }, el('label', { class: 'taskopt' }, el('span', { text: t('bc.pad', 'Zero padding') }), padSel), el('label', { class: 'taskopt' }, el('span', { text: t('bc.startAt', 'First number') }), startIn)),
    el('label', { class: 'taskopt' }, el('span', { text: t('bc.personas', 'Persona names (one per line)') })), personas,
    el('p', { class: 'hint', text: t('bc.personasHelp', 'Optional, typed by you, assigned in order and saved in each profile’s notes as “Persona: …”.') }),
    el('h3', { text: t('bc.step3', '3. Base profile and proxies') }),
    el('label', { class: 'taskopt' }, el('span', { text: t('bc.base', 'Base template') }), baseSel), el('label', { class: 'taskopt' }, el('span', { text: t('bc.os', 'Operating system') }), osSel), el('label', { class: 'taskopt' }, el('span', { text: t('bc.preset', 'Hardware preset') }), presetSel),
    noProxy.row, share.row, el('p', { class: 'hint', text: t('bc.shareHelp', 'Off by default. Leave it off to guarantee one proxy per profile; the plan then refuses profiles that would have to share.') }),
    folders.row, el('label', { class: 'taskopt' }, el('span', { text: t('bc.folderParent', 'Parent folder (optional)') }), parentIn), spread.row, verifyAfter.row,
    el('div', { class: 'row nowrap' }, previewBtn, createBtn), planHost,
    el('h3', { text: t('bc.step4', '4. Result and exit check') }), el('div', { class: 'row nowrap' }, verifyBtn, verifyAllBtn, statusBtn), resultNote, resultHost);
  container.reload = load;
}

registerView({
  id: 'bulkcountry', elId: 'view-bulkcountry', newButton: false, mount,
  show() { const c = document.getElementById('view-bulkcountry'); if (c && c.reload) void c.reload(); },
});
registerSidebarItem({ id: 'bulkcountry', label: () => t('bc.nav', 'Bulk by country'), icon: 'globe', order: 76, section: 'views', view: 'bulkcountry' });
