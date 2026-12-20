// The Electron shell bridge, feature-detected (a feature may not import another feature, so this is a tiny own helper).
// Contract (packages/desktop): moveChooseSave, moveFinishExport, moveChooseOpen, moveStageImport, moveCleanup; each answers {ok:true,data}|{ok:false,message}.
export function hasMove() {
  const b = typeof window !== 'undefined' ? window.abxDesktop : null;
  return !!(b && b.isDesktop === true && typeof b.moveChooseSave === 'function' && typeof b.moveChooseOpen === 'function'
    && typeof b.moveFinishExport === 'function' && typeof b.moveStageImport === 'function');
}
export async function shell(name, arg) {
  const b = window.abxDesktop;
  if (!b || typeof b[name] !== 'function') throw new Error('bridge');
  const r = await b[name](arg);
  if (!r || r.ok !== true) throw new Error((r && r.message) || 'failed');
  return r.data;
}
