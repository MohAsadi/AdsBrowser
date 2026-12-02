// DOM helpers. Everything is built with createElement/textContent/createElementNS: there is no HTML-string rendering anywhere.

export const $ = (id) => document.getElementById(id);
// ---------- helpers ----------
export function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const k of kids) if (k) n.append(k);
  return n;
}
// ---------- icons (inline SVG built with createElementNS; no external assets) ----------
const SVGNS = 'http://www.w3.org/2000/svg';
const ICONS = {
  logo: { fill: true, d: ['M12 2l8 4.500v9L12 20l-8-4.500v-9z', 'M12 8v8', 'M8.500 10l7 4'] },
  users: { d: ['M17 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2', 'M17 3.100a4 4 0 0 1 0 7.800', 'M21 21v-2a4 4 0 0 0-3-3.900'], c: [[10, 7, 4]] },
  trash: { d: ['M3 6h18', 'M8 6V4h8v2', 'M6 6l1 14h10l1-14', 'M10 10v6', 'M14 10v6'] },
  globe: { d: ['M3 12h18', 'M12 3a14 14 0 0 1 0 18', 'M12 3a14 14 0 0 0 0 18'], c: [[12, 12, 9]] },
  puzzle: { d: ['M4 8h4a2 2 0 1 1 4 0h4v4a2 2 0 1 0 0 4v4H4z'] },
  clock: { d: ['M12 7v5l3 2'], c: [[12, 12, 9]] },
  copy: { d: ['M5 15V5h10'], r: [[9, 9, 11, 11, 2]] },
  shield: { d: ['M12 3l8 3v6c0 5-3.500 8-8 9-4.500-1-8-4-8-9V6z'] },
  upload: { d: ['M12 16V4', 'M7 9l5-5 5 5', 'M4 20h16'] },
  tag: { d: ['M3 12V3h9l9 9-9 9z'], c: [[7.500, 7.500, 1.500]] },
  lock: { d: ['M8 11V8a4 4 0 0 1 8 0v3'], r: [[5, 11, 14, 10, 2]] },
  archive: { d: ['M5 8v12h14V8', 'M10 12h4'], r: [[3, 4, 18, 4, 1]] },
  gear: { d: ['M12 2v3', 'M12 19v3', 'M2 12h3', 'M19 12h3', 'M5 5l2 2', 'M17 17l2 2', 'M19 5l-2 2', 'M7 17l-2 2'], c: [[12, 12, 4]] },
  logout: { d: ['M9 21H5V3h4', 'M16 17l5-5-5-5', 'M21 12H9'] },
  search: { d: ['M20 20l-4-4'], c: [[11, 11, 7]] },
  grid: { r: [[4, 4, 7, 7, 1], [13, 4, 7, 7, 1], [4, 13, 7, 7, 1], [13, 13, 7, 7, 1]] },
  list: { d: ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'] },
  refresh: { d: ['M20 11a8 8 0 1 0-2 6', 'M20 4v7h-7'] },
  plus: { d: ['M12 5v14', 'M5 12h14'] },
  play: { fill: true, d: ['M7 4l13 8-13 8z'] },
  stop: { fill: true, r: [[6, 6, 12, 12, 2]] },
  kebab: { fill: true, c: [[12, 5, 1.800], [12, 12, 1.800], [12, 19, 1.800]] },
  check: { d: ['M5 12l5 5 9-10'] },
  windows: { fill: true, r: [[3, 3, 8.500, 8.500, 0.500], [12.500, 3, 8.500, 8.500, 0.500], [3, 12.500, 8.500, 8.500, 0.500], [12.500, 12.500, 8.500, 8.500, 0.500]] },
  apple: { fill: true, d: ['M16.400 12.600c0-2.300 1.900-3.400 2-3.500-1.100-1.600-2.800-1.800-3.400-1.800-1.400-.1-2.800.9-3.500.9s-1.800-.8-3-.8C6.900 7.500 5.400 8.400 4.600 9.800 3 12.600 4.200 16.700 5.700 19c.8 1.100 1.700 2.300 2.900 2.300 1.100 0 1.600-.7 3-.7s1.800.7 3 .7 2-1.100 2.800-2.200c.9-1.300 1.200-2.500 1.300-2.600-.1 0-2.800-1.100-2.800-4.200z', 'M14.200 5.700c.6-.8 1.100-1.900.9-3-.9 0-2 .6-2.700 1.400-.6.700-1.100 1.800-1 2.900 1 .1 2.100-.5 2.800-1.300z'] },
  linux: { d: ['M12 3a3.500 3.500 0 0 0-3.500 3.500V9L6 15l-1 4 3 1h8l3-1-1-4-2.500-6V6.500A3.500 3.500 0 0 0 12 3z', 'M10 7.500h.01', 'M14 7.500h.01', 'M10.500 10.500h3'] },
};
export function svgIcon(name) {
  const spec = ICONS[name] || ICONS.check;
  const s = document.createElementNS(SVGNS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', 'i'); s.setAttribute('aria-hidden', 'true');
  s.setAttribute('fill', spec.fill ? 'currentColor' : 'none');
  if (!spec.fill) { s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); }
  const mk = (tag, attrs) => { const n = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); s.append(n); };
  for (const d of spec.d || []) mk('path', { d });
  for (const [cx, cy, r] of spec.c || []) mk('circle', { cx, cy, r });
  for (const [x, y, width, height, rx] of spec.r || []) mk('rect', { x, y, width, height, rx });
  return s;
}
export function hydrateIcons() { for (const n of document.querySelectorAll('[data-icon]')) n.replaceChildren(svgIcon(n.dataset.icon)); }
export function emptyArt() {
  const s = document.createElementNS(SVGNS, 'svg');
  s.setAttribute('viewBox', '0 0 220 150'); s.setAttribute('aria-hidden', 'true');
  const mk = (tag, attrs) => { const n = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); s.append(n); };
  mk('rect', { x: 20, y: 22, width: 180, height: 104, rx: 12, fill: 'none', stroke: 'currentColor', 'stroke-width': 3, opacity: 0.35 });
  mk('line', { x1: 20, y1: 46, x2: 200, y2: 46, stroke: 'currentColor', 'stroke-width': 3, opacity: 0.35 });
  for (const [i, c] of ['#ef4444', '#f59e0b', '#22c55e'].entries()) mk('circle', { cx: 36 + i * 14, cy: 34, r: 4, fill: c });
  for (const [i, c] of ['#6366f1', '#14b8a6', '#ec4899'].entries()) {
    mk('circle', { cx: 56 + i * 52, cy: 84, r: 18, fill: c, opacity: 0.85 });
    mk('rect', { x: 36 + i * 52, y: 108, width: 40, height: 6, rx: 3, fill: 'currentColor', opacity: 0.25 });
  }
  return s;
}
export function btn(text, fn, cls) { return el('button', { type: 'button', class: cls || '', onclick: fn, text }); }
export function say(id, text, isErr) { const n = $(id); n.textContent = text || ''; n.className = isErr ? 'err' : ''; }
export function guard(msgId, fn) { return async () => { try { await fn(); } catch (e) { say(msgId, e.message, true); } }; }
export function simpleTable(headers, rows) {
  const head = el('tr', null, ...headers.map((h) => el('th', { scope: 'col', text: h })));
  const body = el('tbody');
  for (const r of rows) body.append(el('tr', null, ...r.map((c) => (c instanceof Node ? el('td', null, c) : el('td', { text: c == null ? '' : String(c) })))));
  return el('table', null, el('thead', null, head), body);
}
export function showTable(containerId, headers, rows, emptyText) {
  const c = $(containerId);
  c.replaceChildren(rows.length ? simpleTable(headers, rows) : el('p', { class: 'hint', text: emptyText }));
}
