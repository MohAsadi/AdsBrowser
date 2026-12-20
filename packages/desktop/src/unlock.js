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
  $('restore-link').hidden = !i.canRestore;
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

// ---- restore from a move file (first-run screen only; main re-checks that no store exists) ----
let rtoken = '', rbusy = false;
const rshow = (id, t) => { $(id).textContent = t || ''; $(id).hidden = !t; };
function restoreView(v) { $('form').hidden = v !== 'form'; $('restore').hidden = v === 'form'; $('restore-form').hidden = v !== 'ask'; $('rdone').hidden = v !== 'done'; }
$('restore-link').addEventListener('click', async () => {
  const r = await window.abx.restorePick();
  if (!r.ok) { setErr(r.message || 'Cannot restore here.'); return; }
  if (!r.chosen) return;
  rtoken = r.token; setErr(''); rshow('rerr', ''); rshow('rmsg', ''); $('rprog').hidden = true; $('rpass').value = '';
  $('restore-file').textContent = r.name; restoreView('ask'); $('rpass').focus();
});
$('rcancel').addEventListener('click', () => { if (!rbusy) { rtoken = ''; $('rpass').value = ''; restoreView('form'); } });
window.abx.onRestoreProgress((p) => {
  if (!p || !p.total) return;
  $('rprog').hidden = false; $('rprog').value = Math.min(100, Math.round((p.read / p.total) * 100));
  rshow('rmsg', p.phase === 'committing' ? 'Finishing...' : 'Restoring... ' + $('rprog').value + '%');
});
$('restore-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (rbusy) return;
  const pass = $('rpass').value;
  if (!pass) return rshow('rerr', 'Enter the passphrase of the move file.');
  rbusy = true; $('rgo').disabled = true; rshow('rerr', ''); rshow('rmsg', 'Opening the move file...');
  const r = await window.abx.restoreRun({ token: rtoken, passphrase: pass });
  $('rpass').value = ''; rbusy = false; $('rgo').disabled = false; $('rprog').hidden = true;
  if (!r.ok) { rshow('rmsg', ''); rshow('rerr', r.message || 'Restore failed.'); return; }
  rtoken = '';
  const d = r.data;
  $('rsum').textContent = d.profiles + ' profile(s) restored.' + (d.pendingSecrets && d.pendingSecrets.profiles ? ' Cookies and saved passwords of ' + d.pendingSecrets.profiles + ' profile(s) will be applied the first time each one starts.' : '');
  const ul = $('rnotes'); ul.textContent = '';
  for (const n of [...(d.warnings || []), ...(d.notCarried || [])]) { const li = document.createElement('li'); li.textContent = n; ul.append(li); }
  restoreView('done');
  render(r.info);
});
$('rback').addEventListener('click', () => { restoreView('form'); $('pw').focus(); });
