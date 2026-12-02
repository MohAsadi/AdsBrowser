// Shared mutable UI state (one object, imported by reference).
export const state = {
  token: '', view: 'profiles', trash: false, profiles: [], states: {}, selected: new Set(), endpoints: {}, editing: null, extensions: [],
  pw: null, ckProfile: null, lsProfile: null, imXlsx: null, settings: null, mode: 'grid', presets: null, busy: new Set(), checking: new Set(), status: null, sig: '', loaded: false, loadError: '',
};
