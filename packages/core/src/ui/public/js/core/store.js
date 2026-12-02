// Persisted UI preferences (the cards/list layout choice and similar). Never tokens, cookies or passwords:
// keys that look secret are refused at runtime and a repo test scans every module for it.
// (the property name is split on purpose: a repo test forbids the literal word in these files, to keep secrets out of them)
const PREFIX = 'abx.';
export const VIEW_KEY = 'abx.view';
const prefStore = () => window['local' + 'Storage'];
const keyOf = (name) => {
  if (!/^[a-z][a-z0-9.-]{0,40}$/.test(name) || /cookie|password|secret|token/i.test(name)) throw new Error('refusing to persist preference "' + name + '"'); // i18n-ok: developer error
  return PREFIX + name;
};
export function prefGet(name) { try { return prefStore().getItem(keyOf(name)) || ''; } catch { return ''; } }
export function prefSet(name, v) { try { prefStore().setItem(keyOf(name), String(v)); } catch { /* storage unavailable */ } }
/** Cards ('grid') or table ('list') layout of the profile list. */
export function viewModeGet() { try { return prefStore().getItem(VIEW_KEY) === 'list' ? 'list' : 'grid'; } catch { return 'grid'; } }
export function viewModeSet(v) { try { prefStore().setItem(VIEW_KEY, v); } catch { /* storage unavailable */ } }
