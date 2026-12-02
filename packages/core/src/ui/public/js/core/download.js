// Client-side file download from text/base64 (Blob + anchor; no inline handlers, no navigation).
function save(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.setAttribute('href', url);
  a.setAttribute('download', filename);
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
export function downloadText(filename, mime, text) { save(new Blob([text], { type: mime + ';charset=utf-8' }), filename); }
export function downloadBase64(filename, mime, b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  save(new Blob([bytes], { type: mime }), filename);
}
