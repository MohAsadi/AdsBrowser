'use strict';
// Tray menu template (pure: handlers are injected, no electron import) so it can be unit tested and inspected by the e2e test hook.

/** @param {{running:number, handlers:{show:Function,newProfile:Function,lock:Function,quit:Function}}} o  running: -1 = unknown */
function trayTemplate({ running, handlers }) {
  const label = running < 0 ? 'Running profiles: unknown' : running === 0 ? 'No running profiles' : running === 1 ? '1 running profile' : `${running} running profiles`;
  return [
    { id: 'show', label: 'Show AdsBrowser', click: () => handlers.show() },
    { id: 'running', label, enabled: false },
    { type: 'separator' },
    { id: 'newProfile', label: 'New profile…', click: () => handlers.newProfile() },
    { id: 'lock', label: 'Lock app', click: () => handlers.lock() },
    { type: 'separator' },
    { id: 'quit', label: 'Quit', click: () => handlers.quit() },
  ];
}

module.exports = { trayTemplate };
