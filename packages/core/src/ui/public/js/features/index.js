// FEATURE LOADER. One import line per feature, nothing else lives in this file:
//
//   import './my-feature.js';
//
// A feature is a module under js/features/ that imports from ../registry.js and ../core/*.js and calls
// registerSidebarItem / registerView / registerDialog / registerCardAction / registerKebabItem /
// registerBulkAction / registerProfileTab / registerSettingsPanel at the top level (see js/registry.js).
// Imports here must exist (a repo test checks the module graph) and a feature must not import other features.
import './profiles/index.js'; // Batch 3: profile management UX (folders, filters, bulk bar, proxy library, import/export, drawer)
import './fingerprint/editor.js';
import './automation/automation.js'; // Batch 2: Automation (workflows + visual editor, cookie robot, synchronizer, schedules, run history)
import './desktop/index.js'; // Batch 6a: desktop shell (API access panel, tray/startup settings); inert outside the Electron app
import './accounts/index.js'; // Batch 4: platform accounts (TOTP, login helper, import), launch-at-start flag
import './import/index.js'; // Batch 7: importers from other products + Check this profile
import './engines/index.js'; // Batch 5: engine management (registry, per-profile engine, install/update with confirmation) + mobile emulation presets
import './migrate/index.js'; // Move to another PC: export/import wizard (encrypted .abxmove with profiles, cookies, passwords)
import './taskrunner/index.js'; // Task Runner: plain-language task on many profiles, staggered + humanized; CAPTCHAs pause for a human, never solved
import './bulkcountry/index.js'; // Bulk profiles by country: counts per country -> one profile each with its OWN library proxy, country locale, typed personas, exit-country + duplicate-IP check
