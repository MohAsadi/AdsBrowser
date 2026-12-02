// Localized text for the API step catalog. The server sends English labels/descriptions/help for every step form;
// this module maps those exact English strings to t() lookups (static keys, so the completeness tool sees them) and
// returns a copy of the catalog with translated text. Unknown strings (a newer server) fall back to the server English.
// Step TYPE ids, field keys, option values and template ids are never touched.
import { t } from '../../core/i18n.js';

// English text sent by the server -> translated text. Built on demand (never at import time) so a language switch applies.
function dict() {
  return {
    // groups
    'Navigation': t('auto.steps.group.navigation', 'Navigation'),
    'Interaction': t('auto.steps.group.interaction', 'Interaction'),
    'Waiting': t('auto.steps.group.waiting', 'Waiting'),
    'Data': t('auto.steps.group.data', 'Data'),
    'Tabs': t('auto.steps.group.tabs', 'Tabs'),
    'Flow': t('auto.steps.group.flow', 'Flow'),
    'Advanced': t('auto.steps.group.advanced', 'Advanced'),
    // step labels
    'Navigate': t('auto.steps.navigate.label', 'Navigate'),
    'Go back': t('auto.steps.goBack.label', 'Go back'),
    'Go forward': t('auto.steps.goForward.label', 'Go forward'),
    'Reload': t('auto.steps.reload.label', 'Reload'),
    'Click': t('auto.steps.click.label', 'Click'),
    'Hover': t('auto.steps.hover.label', 'Hover'),
    'Type text': t('auto.steps.type.label', 'Type text'),
    'Press key': t('auto.steps.pressKey.label', 'Press key'),
    'Select option': t('auto.steps.selectOption.label', 'Select option'),
    'Scroll': t('auto.steps.scroll.label', 'Scroll'),
    'Wait': t('auto.steps.wait.label', 'Wait'),
    'Random delay': t('auto.steps.randomDelay.label', 'Random delay'),
    'Wait for page load': t('auto.steps.waitLoad.label', 'Wait for page load'),
    'Wait for URL': t('auto.steps.waitUrl.label', 'Wait for URL'),
    'Extract into variable': t('auto.steps.extract.label', 'Extract into variable'),
    'Set variable': t('auto.steps.setVar.label', 'Set variable'),
    'Screenshot (page)': t('auto.steps.screenshot.label', 'Screenshot (page)'),
    'Screenshot (element)': t('auto.steps.elementScreenshot.label', 'Screenshot (element)'),
    'Set cookie': t('auto.steps.setCookie.label', 'Set cookie'),
    'Clear cookies (this page)': t('auto.steps.clearCookies.label', 'Clear cookies (this page)'),
    'Open new tab': t('auto.steps.openTab.label', 'Open new tab'),
    'Switch tab': t('auto.steps.switchTab.label', 'Switch tab'),
    'Close tab': t('auto.steps.closeTab.label', 'Close tab'),
    'Loop': t('auto.steps.loop.label', 'Loop'),
    'If element exists': t('auto.steps.if.label', 'If element exists'),
    'Run JavaScript': t('auto.steps.evaluate.label', 'Run JavaScript'),
    // step descriptions
    'Open a web address (http/https only).': t('auto.steps.navigate.desc', 'Open a web address (http/https only).'),
    'History back.': t('auto.steps.goBack.desc', 'History back.'),
    'History forward.': t('auto.steps.goForward.desc', 'History forward.'),
    'Reload the page and wait for it to load.': t('auto.steps.reload.desc', 'Reload the page and wait for it to load.'),
    'Click the first element matching the selector (real mouse events).': t('auto.steps.click.desc', 'Click the first element matching the selector (real mouse events).'),
    'Move the mouse over an element.': t('auto.steps.hover.desc', 'Move the mouse over an element.'),
    'Focus a field and type text. Use {{variables}} for placeholders.': t('auto.steps.type.desc', 'Focus a field and type text. Use {tpl} for placeholders.', { tpl: '{{variables}}' }),
    'Press one key (Enter, Tab, Escape, arrows, a letter or digit).': t('auto.steps.pressKey.desc', 'Press one key (Enter, Tab, Escape, arrows, a letter or digit).'),
    'Choose an option of a <select> dropdown.': t('auto.steps.selectOption.desc', 'Choose an option of a dropdown list.'),
    'Scroll to top/bottom or by an offset.': t('auto.steps.scroll.desc', 'Scroll to top/bottom or by an offset.'),
    'Wait a fixed time or until an element exists.': t('auto.steps.wait.desc', 'Wait a fixed time or until an element exists.'),
    'Wait a random time between min and max.': t('auto.steps.randomDelay.desc', 'Wait a random time between min and max.'),
    'Wait until the document has finished loading (polls readyState; safe during navigation).': t('auto.steps.waitLoad.desc', 'Wait until the document has finished loading (polls readyState; safe during navigation).'),
    'Wait until the address contains the text.': t('auto.steps.waitUrl.desc', 'Wait until the address contains the text.'),
    'Read an element text (or attribute) into a variable. The value is shown in the run result and never written to the log.': t('auto.steps.extract.desc', 'Read an element text (or attribute) into a variable. The value is shown in the run result and never written to the log.'),
    'Store a value in a variable; later steps can use {{name}}.': t('auto.steps.setVar.desc', 'Store a value in a variable; later steps can use {tpl}.', { tpl: '{{name}}' }),
    'Save a screenshot of the page into the run folder.': t('auto.steps.screenshot.desc', 'Save a screenshot of the page into the run folder.'),
    'Save a screenshot of one element.': t('auto.steps.elementScreenshot.desc', 'Save a screenshot of one element.'),
    'Set a cookie for the current page (or the given URL).': t('auto.steps.setCookie.desc', 'Set a cookie for the current page (or the given URL).'),
    'Delete the cookies that apply to the current page only (not the whole profile).': t('auto.steps.clearCookies.desc', 'Delete the cookies that apply to the current page only (not the whole profile).'),
    'Open a tab and make it the active one.': t('auto.steps.openTab.desc', 'Open a tab and make it the active one.'),
    "Switch to a tab opened by this run (0 = the profile's first tab).": t('auto.steps.switchTab.desc', "Switch to a tab opened by this run (0 = the profile's first tab)."),
    'Close the active tab (only tabs opened by this run) and go back to the previous one.': t('auto.steps.closeTab.desc', 'Close the active tab (only tabs opened by this run) and go back to the previous one.'),
    'Repeat the nested steps. The counter is available as {{i}}.': t('auto.steps.loop.desc', 'Repeat the nested steps. The counter is available as {tpl}.', { tpl: '{{i}}' }),
    'Run "then" steps when the element exists, otherwise "else" steps.': t('auto.steps.if.desc', 'Run "then" steps when the element exists, otherwise "else" steps.'),
    'ADVANCED: runs your JavaScript inside the page. Only use scripts you trust.': t('auto.steps.evaluate.desc', 'ADVANCED: runs your JavaScript inside the page. Only use scripts you trust.'),
    // field labels
    'URL': t('auto.steps.fld.url', 'URL'),
    'CSS selector': t('auto.steps.fld.cssSelector', 'CSS selector'),
    'Field selector': t('auto.steps.fld.fieldSelector', 'Field selector'),
    'Select selector': t('auto.steps.fld.selectSelector', 'Select selector'),
    'Text': t('auto.steps.fld.text', 'Text'),
    'Type like a human (random delays)': t('auto.steps.fld.humanize', 'Type like a human (random delays)'),
    'Key': t('auto.steps.fld.key', 'Key'),
    'Focus this element first (optional)': t('auto.steps.fld.focusFirst', 'Focus this element first (optional)'),
    'Option value or label': t('auto.steps.fld.optionValue', 'Option value or label'),
    'Match by': t('auto.steps.fld.matchBy', 'Match by'),
    'Scroll to': t('auto.steps.fld.scrollTo', 'Scroll to'),
    'Or by X (px)': t('auto.steps.fld.byX', 'Or by X (px)'),
    'Or by Y (px)': t('auto.steps.fld.byY', 'Or by Y (px)'),
    'Milliseconds': t('auto.steps.fld.ms', 'Milliseconds'),
    'Or until this selector exists': t('auto.steps.fld.untilSelector', 'Or until this selector exists'),
    'Min (ms)': t('auto.steps.fld.minMs', 'Min (ms)'),
    'Max (ms)': t('auto.steps.fld.maxMs', 'Max (ms)'),
    'URL contains': t('auto.steps.fld.urlContains', 'URL contains'),
    'Attribute (empty = visible text; "value" = input value)': t('auto.steps.fld.attr', 'Attribute (empty = visible text; "value" = input value)'),
    'Variable name': t('auto.steps.fld.varName', 'Variable name'),
    'Value': t('auto.steps.fld.value', 'Value'),
    'File (relative, .png/.jpg)': t('auto.steps.fld.file', 'File (relative, .png/.jpg)'),
    'Format': t('auto.steps.fld.format', 'Format'),
    'Name': t('auto.steps.fld.name', 'Name'),
    'URL (default: current page)': t('auto.steps.fld.urlDefault', 'URL (default: current page)'),
    'Path': t('auto.steps.fld.path', 'Path'),
    'Secure': t('auto.steps.fld.secure', 'Secure'),
    'HttpOnly': t('auto.steps.fld.httpOnly', 'HttpOnly'),
    'Expires in (seconds, empty = session)': t('auto.steps.fld.expires', 'Expires in (seconds, empty = session)'),
    'URL (optional)': t('auto.steps.fld.urlOptional', 'URL (optional)'),
    'Tab index': t('auto.steps.fld.tabIndex', 'Tab index'),
    'Repeat count (number or {{var}})': t('auto.steps.fld.repeat', 'Repeat count (number or {tpl})', { tpl: '{{var}}' }),
    'Counter variable': t('auto.steps.fld.counter', 'Counter variable'),
    'JavaScript expression': t('auto.steps.fld.expression', 'JavaScript expression'),
    'Save result as variable (optional)': t('auto.steps.fld.saveResult', 'Save result as variable (optional)'),
    // common fields
    'Step timeout (ms)': t('auto.steps.common.timeout', 'Step timeout (ms)'),
    'Continue if this step fails': t('auto.steps.common.continueOnError', 'Continue if this step fails'),
    // templates
    'Open sites & scroll (warm-up)': t('auto.tpl.warmup.name', 'Open sites & scroll (warm-up)'),
    'Visits a few sites, scrolls like a person and waits a random time on each.': t('auto.tpl.warmup.desc', 'Visits a few sites, scrolls like a person and waits a random time on each.'),
    'Login form fill (placeholders)': t('auto.tpl.login.name', 'Login form fill (placeholders)'),
    'Fills a login form from variables. Put your own address and selectors in; pass the password as a run variable (it is never stored in the run history).': t('auto.tpl.login.desc', 'Fills a login form from variables. Put your own address and selectors in; pass the password as a run variable (it is never stored in the run history).'),
    'Screenshot a page': t('auto.tpl.screenshot.name', 'Screenshot a page'),
    'Opens a page, waits for it to load and saves a screenshot to the run.': t('auto.tpl.screenshot.desc', 'Opens a page, waits for it to load and saves a screenshot to the run.'),
    'Search and click': t('auto.tpl.search.name', 'Search and click'),
    'Types a query into a search box, submits and clicks the first result (adjust the selectors for your site).': t('auto.tpl.search.desc', 'Types a query into a search box, submits and clicks the first result (adjust the selectors for your site).'),
    // site presets
    'News': t('auto.preset.news', 'News'),
    'Shopping': t('auto.preset.shopping', 'Shopping'),
    'General': t('auto.preset.general', 'General'),
    'Tech': t('auto.preset.tech', 'Tech'),
  };
}

/** Translates one server-side English string (unknown strings are returned unchanged). */
export function tr(english) {
  if (typeof english !== 'string' || !english) return english;
  const m = /^Named: (.*) or a single letter\/digit\.$/.exec(english);
  if (m) return t('auto.steps.keyHelp', 'Named: {keys} or a single letter/digit.', { keys: m[1] });
  const d = dict();
  return Object.prototype.hasOwnProperty.call(d, english) ? d[english] : english;
}

const field = (f) => ({ ...f, label: tr(f.label), ...(f.help ? { help: tr(f.help) } : {}) });
/** Copy of the API catalog with translated steps, groups (kept as ids in `groupIds`), common fields, templates and site presets. */
export function localizeCatalog(cat) {
  return {
    ...cat,
    groupIds: cat.groups,
    groupLabels: Object.fromEntries(cat.groups.map((g) => [g, tr(g)])),
    steps: cat.steps.map((s) => ({ ...s, label: tr(s.label), description: tr(s.description), fields: s.fields.map(field) })),
    common: cat.common.map(field),
    templates: (cat.templates || []).map((x) => ({ ...x, name: tr(x.name), description: tr(x.description), workflow: { ...x.workflow, name: tr(x.workflow.name) } })),
    sitePresets: (cat.sitePresets || []).map((p) => ({ ...p, label: tr(p.label) })),
  };
}
