'use strict';
const $ = (id) => document.getElementById(id);
let mode = 'unlock', busy = false;

function setErr(m) { $('err').textContent = m || ''; $('err').hidden = !m; }
function setBusy(b, label) {
  busy = b; $('go').disabled = b;
  $('go').textContent = b ? (label || 'Working...') : (mode === 'create' ? 'Create and open' : 'Unlock');
}
function render(i) {
  mode = i.mode;
  const create = mode === 'create';
  $('title').textContent = create ? 'Create master password' : 'Unlock AdsBrowser';
  $('lead').textContent = create ? 'Choose a master password for your new profile store.' : 'Enter your master password to open your profiles.';
  $('pw2-row').hidden = !create; $('warn').hidden = !create;
  $('banner').hidden = !i.noEngine;
  $('remember-row').hidden = !i.canRemember; $('remember-off').hidden = i.canRemember;
  $('forget').hidden = !i.hasSaved;
  $('go').textContent = create ? 'Create and open' : 'Unlock';
}
async function submit(auto) {
  if (busy) return;
  setErr('');
  const pw = $('pw').value;
  if (!auto) {
    if (mode === 'create') {
      if (pw.length < 8) return setErr('Use at least 8 characters.');
      if (pw !== $('pw2').value) return setErr('The two passwords do not match.');
    } else if (!pw) return setErr('Enter your master password.');
  }
  setBusy(true, mode === 'create' && !auto ? 'Creating...' : 'Unlocking...');
  const r = await window.abx.unlock({ password: pw, remember: $('remember').checked, auto: !!auto });
  $('pw').value = ''; $('pw2').value = '';
  if (!r.ok) {
    setBusy(false);
    setErr(r.code === 'wrong_password' ? 'Wrong master password. Try again.' : (r.message || 'Could not start the backend.'));
    $('pw').focus();
  }
  // on success the main window replaces this one
}
$('form').addEventListener('submit', (e) => { e.preventDefault(); submit(false); });
$('forget').addEventListener('click', async () => { await window.abx.forget(); $('forget').hidden = true; });
$('choose-engine').addEventListener('click', async () => { const i = await window.abx.chooseEngine(); if (i) render(i); });
window.abx.init().then((i) => { render(i); if (i.error) setErr(i.error); if (i.autoUnlock) submit(true); });
