// Automation > Cookie robot: site list (with presets), behaviour options, profile selection, parallel run + progress/results.
import { el, btn } from '../../core/dom.js';
import { api } from '../../core/api.js';
import { lines } from '../../core/util.js';
import { getCatalog, field, checkbox, section, errText, profilePicker, runOptions, runMonitor, quietProfiles } from './kit.js';

export const robotTab = {
  id: 'robot', label: 'Cookie robot',
  build(host) {
    const sites = el('textarea', { rows: '8', class: 'mono', spellcheck: 'false', 'aria-label': 'Sites to visit, one per line', placeholder: 'one site per line (domain or full address), up to 50' });
    const presetRow = el('div', { class: 'row' });
    const fraction = el('select', { 'aria-label': 'Share of sites to visit' },
      ...[['all', 'All sites'], ['half', 'Half of them'], ['third', 'A third'], ['random', 'Random 30-80%'], ['custom', 'Custom %...']].map(([v, t]) => el('option', { value: v, text: t })));
    const pct = el('input', { type: 'number', min: '1', max: '100', value: '50', 'aria-label': 'Custom percentage', hidden: '' });
    fraction.addEventListener('change', () => { pct.hidden = fraction.value !== 'custom'; });
    const dmin = el('input', { type: 'number', min: '0', max: '60', value: '3' });
    const dmax = el('input', { type: 'number', min: '0', max: '60', value: '8' });
    const scroll = checkbox('Scroll like a person while on a site', true);
    const media = checkbox('Block images and video (saves proxy traffic)', false);
    const consent = checkbox('Accept cookie-consent banners', true);
    const shuffle = checkbox('Visit in random order', true);
    const picker = profilePicker({ label: 'Robot profiles' });
    const opts = runOptions();
    const mon = runMonitor();
    const err = el('p', { class: 'err', role: 'alert' });
    const go = btn('Run cookie robot', async () => {
      err.textContent = '';
      const list = lines(sites.value);
      if (!list.length) { err.textContent = 'Add at least one site.'; return; }
      const ids = picker.ids();
      if (!ids.length) { err.textContent = 'Pick at least one profile.'; return; }
      const a = Number(dmin.value), b = Number(dmax.value);
      if (!(a >= 0 && b >= a)) { err.textContent = 'Dwell: min must be <= max.'; return; }
      const robot = {
        sites: list, shuffle: shuffle.input.checked, scroll: scroll.input.checked, blockMedia: media.input.checked, acceptConsent: consent.input.checked,
        dwellMs: { min: Math.round(a * 1000), max: Math.round(b * 1000) },
        fractionMode: fraction.value === 'custom' ? Math.min(1, Math.max(0.01, Number(pct.value) / 100)) : fraction.value,
      };
      try {
        go.disabled = true;
        const r = await api('POST', '/runs', { kind: 'robot', robot, profileIds: ids, source: 'ui', ...opts.values() });
        mon.show(r.batchId, r.runs);
      } catch (e) { err.textContent = errText(e); } finally { go.disabled = false; }
    }, 'primary');

    host.append(
      section('Sites',
        el('p', { class: 'hint', text: 'The robot opens each site in the profile, waits a random time and scrolls, so the profile collects normal-looking cookies and history. Only http and https are allowed.' }),
        sites, presetRow),
      section('Behaviour',
        el('div', { class: 'row' }, field('Visit', fraction), pct, field('Time on each site, min (s)', dmin), field('max (s)', dmax)),
        scroll.el, media.el, consent.el, shuffle.el),
      section('Profiles', picker.el, opts.el, err, el('div', { class: 'row' }, go), mon.el));

    return {
      async onShow() {
        const c = await getCatalog();
        presetRow.replaceChildren(el('span', { class: 'hint', text: 'Add a list:' }), ...c.sitePresets.map((p) => btn(p.label, () => {
          const have = new Set(lines(sites.value));
          const add = p.sites.filter((s) => !have.has(s));
          sites.value = (sites.value.trim() ? sites.value.trim() + '\n' : '') + add.join('\n');
        }, 'secondary')), btn('Clear', () => { sites.value = ''; }, 'ghost'));
        await quietProfiles(); await picker.refresh();
      },
    };
  },
};
