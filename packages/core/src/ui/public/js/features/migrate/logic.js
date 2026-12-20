// Pure helpers of the "Move to another PC" panel (no DOM, no i18n: unit-tested in node).

export const MIN_PASSPHRASE = 12;
export const STATE_ITEMS = ['templates', 'workflows', 'schedules', 'proxyLibrary', 'statuses', 'accounts', 'extensions'];

/** Rough passphrase strength 0..4 (mirrors src/migrate/format.ts passphraseStrength; a hint, not a security boundary). */
export function strength(p) {
  if (!p || p.length < MIN_PASSPHRASE) return 0;
  if (/^(.)\1+$/.test(p)) return 0;
  let pool = 0;
  if (/[a-z]/.test(p)) pool += 26;
  if (/[A-Z]/.test(p)) pool += 26;
  if (/[0-9]/.test(p)) pool += 10;
  if (/[^A-Za-z0-9]/.test(p)) pool += 33;
  const uniq = new Set(p).size;
  const bits = Math.log2(Math.max(pool, 2)) * Math.min(p.length, uniq * 2);
  return bits < 50 ? 1 : bits < 70 ? 2 : bits < 95 ? 3 : 4;
}

/** Why the passphrase pair cannot be used yet: 'short' | 'mismatch' | '' (ok). */
export function passphraseProblem(p, confirm) {
  if (!p || p.length < MIN_PASSPHRASE || /^(.)\1+$/.test(p)) return 'short';
  if (p !== confirm) return 'mismatch';
  return '';
}

export const pad2 = (n) => String(n).padStart(2, '0');
export function defaultFileName(d = new Date()) {
  return `adsbrowser-move-${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}.abxmove`;
}
/** Random temp name the desktop shell copies from <exportDir> (never contains user text). */
export function tempName(rand) {
  return `move-${rand}.abxmove`;
}
export function ensureExt(name) { return /\.abxmove$/i.test(name) ? name : name + '.abxmove'; }

export function exportBody(o) {
  const b = { path: o.path, password: o.password, includeSecrets: o.includeSecrets !== false, includeState: o.includeState !== false, includeTrash: o.includeTrash === true };
  if (o.all) b.all = true; else b.ids = [...o.ids];
  return b;
}
export function importBody(o) {
  const state = {};
  for (const k of STATE_ITEMS) if (o.state && o.state[k]) state[k] = true;
  return { path: o.path, password: o.password, mode: 'merge', options: { profiles: o.all ? 'all' : [...o.ids], state, ...(o.applySecrets === false ? { applySecrets: false } : {}) } };
}

/** 0..100 for the progress bar (bytes when known, else profiles). */
export function percent(st) {
  if (st && st.bytesTotal > 0) return Math.max(0, Math.min(100, Math.floor((st.bytes / st.bytesTotal) * 100)));
  if (st && st.profilesTotal > 0) return Math.max(0, Math.min(100, Math.floor((st.profilesDone / st.profilesTotal) * 100)));
  return 0;
}
export const isBusy = (st) => !!(st && st.busy);

/** Counts of an import report. */
export function reportCounts(profiles) {
  const ok = profiles.filter((p) => p.status === 'ok').length;
  return { ok, failed: profiles.length - ok, warnings: profiles.reduce((a, p) => a + (p.warnings ? p.warnings.length : 0), 0) };
}
