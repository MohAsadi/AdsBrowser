// FEATURE LOADER. One import line per feature, nothing else lives in this file:
//
//   import './my-feature.js';
//
// A feature is a module under js/features/ that imports from ../registry.js and ../core/*.js and calls
// registerSidebarItem / registerView / registerDialog / registerCardAction / registerKebabItem /
// registerBulkAction / registerProfileTab / registerSettingsPanel at the top level (see js/registry.js).
// Imports here must exist (a repo test checks the module graph) and a feature must not import other features.
