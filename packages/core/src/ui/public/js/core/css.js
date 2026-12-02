// Load a feature stylesheet from /css/<name>.css once (strict CSP allows same-origin stylesheets).
const loaded = new Set();
export function loadCss(name) {
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(name) || loaded.has(name)) return;
  loaded.add(name);
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.setAttribute('href', '/css/' + name + '.css');
  document.head.append(link);
}
