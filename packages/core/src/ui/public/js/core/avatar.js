// Profile avatars and colors.
import { t } from './i18n.js';
import { el } from './dom.js';

// ---------- avatars / colors ----------
export const SWATCHES = ['#ef4444', '#f97316', '#f59e0b', '#84cc16', '#22c55e', '#14b8a6', '#06b6d4', '#3b82f6', '#6366f1', '#8b5cf6', '#d946ef', '#ec4899'];
export function hashStr(s) { let h = 2166136261; for (const ch of String(s)) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
export function colorFor(p) {
  if (p && /^#[0-9a-f]{6}$/i.test(p.color || '')) return p.color;
  return `hsl(${hashStr((p && p.name) || '') % 360} 55% 42%)`;
}
export function initials(name) {
  const w = String(name || '').trim().split(/[\s._-]+/).filter(Boolean);
  if (!w.length) return '?';
  const s = w.length === 1 ? [...w[0]].slice(0, 2).join('') : [...w[0]][0] + [...w[1]][0];
  return s.toUpperCase();
}
export function avatar(p, cls, running) {
  const a = el('div', { class: 'avatar' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true', text: initials(p.name) });
  a.style.setProperty('--av', colorFor(p));
  if (running !== undefined) a.append(el('span', { class: 'dot' + (running ? ' on' : ''), title: running ? t('core.avatar.running', 'Running') : t('core.avatar.stopped', 'Stopped') }));
  return a;
}
