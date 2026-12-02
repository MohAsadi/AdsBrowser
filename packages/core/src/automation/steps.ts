/**
 * ONE schema table for workflow steps. It drives (a) strict API validation (api/validate.ts), (b) per-step
 * {path, message} lint errors for the editor (lintSteps), (c) the generic step forms of the UI (served as the catalog).
 * Paths use the runner's format: "2", "2.then.0" (if branch), "3.1" (loop body).
 */

export type FieldKind = 'text' | 'textarea' | 'code' | 'number' | 'bool' | 'select' | 'ident';
export interface FieldSpec {
  key: string; label: string; kind: FieldKind;
  required?: boolean; min?: number; max?: number; options?: string[];
  placeholder?: string; help?: string;
  /** Value may contain {{variables}}. */
  vars?: boolean;
}
export type StepGroup = 'Navigation' | 'Interaction' | 'Waiting' | 'Data' | 'Tabs' | 'Flow' | 'Advanced';
export interface StepSpec {
  type: string; label: string; group: StepGroup; description: string;
  fields: FieldSpec[];
  /** Nested step lists: loop -> steps, if -> then/else. */
  containers?: string[];
  advanced?: boolean;
  /** At least one of these keys must be set (wait: ms | selector). */
  oneOf?: string[];
}

const SEL = (label = 'CSS selector'): FieldSpec => ({ key: 'selector', label, kind: 'text', required: true, max: 2000, vars: true, placeholder: '#id, .class, button[type=submit]' });
const SHOT_PATH: FieldSpec = { key: 'path', label: 'File (relative, .png/.jpg)', kind: 'text', required: true, max: 260, vars: true, placeholder: 'shots/page.png' };
const SHOT_FMT: FieldSpec = { key: 'format', label: 'Format', kind: 'select', options: ['png', 'jpeg'] };

export const NAMED_KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'] as const;

export const STEP_SPECS: StepSpec[] = [
  { type: 'navigate', label: 'Navigate', group: 'Navigation', description: 'Open a web address (http/https only).', fields: [{ key: 'url', label: 'URL', kind: 'text', required: true, max: 2048, vars: true, placeholder: 'https://example.com/' }] },
  { type: 'goBack', label: 'Go back', group: 'Navigation', description: 'History back.', fields: [] },
  { type: 'goForward', label: 'Go forward', group: 'Navigation', description: 'History forward.', fields: [] },
  { type: 'reload', label: 'Reload', group: 'Navigation', description: 'Reload the page and wait for it to load.', fields: [] },
  { type: 'click', label: 'Click', group: 'Interaction', description: 'Click the first element matching the selector (real mouse events).', fields: [SEL()] },
  { type: 'hover', label: 'Hover', group: 'Interaction', description: 'Move the mouse over an element.', fields: [SEL()] },
  { type: 'type', label: 'Type text', group: 'Interaction', description: 'Focus a field and type text. Use {{variables}} for placeholders.', fields: [SEL('Field selector'), { key: 'text', label: 'Text', kind: 'textarea', required: true, max: 10000, vars: true }, { key: 'humanize', label: 'Type like a human (random delays)', kind: 'bool' }] },
  { type: 'pressKey', label: 'Press key', group: 'Interaction', description: 'Press one key (Enter, Tab, Escape, arrows, a letter or digit).', fields: [{ key: 'key', label: 'Key', kind: 'text', required: true, max: 20, placeholder: 'Enter', help: 'Named: ' + NAMED_KEYS.join(', ') + ' or a single letter/digit.' }, { key: 'selector', label: 'Focus this element first (optional)', kind: 'text', max: 2000, vars: true }] },
  { type: 'fillAccount', label: 'Fill platform account', group: 'Interaction', oneOf: ['usernameSelector', 'passwordSelector'], description: 'Type the login and/or password of a stored platform account of this profile into the page. The secrets are typed directly and never appear in the run history, logs or variables. Never submits the form. Refuses a page whose domain differs from the account login URL.', fields: [{ key: 'accountId', label: 'Account id', kind: 'text', required: true, max: 100, placeholder: 'id from the profile Accounts dialog' }, { key: 'usernameSelector', label: 'Username / email field (CSS selector)', kind: 'text', max: 2000, vars: true, placeholder: 'input[type=email], input[name=username]' }, { key: 'passwordSelector', label: 'Password field (CSS selector)', kind: 'text', max: 2000, vars: true, placeholder: 'input[type=password]' }, { key: 'instant', label: 'Type instantly (default: human-like delays)', kind: 'bool' }, { key: 'allowAnyOrigin', label: 'Allow a page of another domain', kind: 'bool' }] },
  { type: 'typeTotp', label: 'Type authenticator code', group: 'Interaction', description: 'Type the current 2FA code (TOTP) of a stored platform account into a field. The code never appears in the run history or logs.', fields: [{ key: 'accountId', label: 'Account id', kind: 'text', required: true, max: 100 }, SEL('Code field (CSS selector)'), { key: 'instant', label: 'Type instantly (default: human-like delays)', kind: 'bool' }, { key: 'allowAnyOrigin', label: 'Allow a page of another domain', kind: 'bool' }] },
  { type: 'selectOption', label: 'Select option', group: 'Interaction', description: 'Choose an option of a <select> dropdown.', fields: [SEL('Select selector'), { key: 'value', label: 'Option value or label', kind: 'text', required: true, max: 1000, vars: true }, { key: 'by', label: 'Match by', kind: 'select', options: ['value', 'label'] }] },
  { type: 'scroll', label: 'Scroll', group: 'Interaction', description: 'Scroll to top/bottom or by an offset.', fields: [{ key: 'to', label: 'Scroll to', kind: 'select', options: ['top', 'bottom'] }, { key: 'x', label: 'Or by X (px)', kind: 'number', min: -1e6, max: 1e6 }, { key: 'y', label: 'Or by Y (px)', kind: 'number', min: -1e6, max: 1e6 }] },
  { type: 'wait', label: 'Wait', group: 'Waiting', description: 'Wait a fixed time or until an element exists.', oneOf: ['ms', 'selector'], fields: [{ key: 'ms', label: 'Milliseconds', kind: 'number', min: 0, max: 120000 }, { key: 'selector', label: 'Or until this selector exists', kind: 'text', max: 2000, vars: true }] },
  { type: 'randomDelay', label: 'Random delay', group: 'Waiting', description: 'Wait a random time between min and max.', fields: [{ key: 'minMs', label: 'Min (ms)', kind: 'number', required: true, min: 0, max: 120000 }, { key: 'maxMs', label: 'Max (ms)', kind: 'number', required: true, min: 0, max: 120000 }] },
  { type: 'waitLoad', label: 'Wait for page load', group: 'Waiting', description: 'Wait until the document has finished loading (polls readyState; safe during navigation).', fields: [] },
  { type: 'waitUrl', label: 'Wait for URL', group: 'Waiting', description: 'Wait until the address contains the text.', fields: [{ key: 'contains', label: 'URL contains', kind: 'text', required: true, max: 500, vars: true, placeholder: '/dashboard' }] },
  { type: 'extract', label: 'Extract into variable', group: 'Data', description: 'Read an element text (or attribute) into a variable. The value is shown in the run result and never written to the log.', fields: [SEL(), { key: 'attr', label: 'Attribute (empty = visible text; "value" = input value)', kind: 'text', max: 100, placeholder: 'href' }, { key: 'saveAs', label: 'Variable name', kind: 'ident', required: true, max: 64 }] },
  { type: 'setVar', label: 'Set variable', group: 'Data', description: 'Store a value in a variable; later steps can use {{name}}.', fields: [{ key: 'name', label: 'Variable name', kind: 'ident', required: true, max: 64 }, { key: 'value', label: 'Value', kind: 'text', required: true, max: 10000, vars: true }] },
  { type: 'screenshot', label: 'Screenshot (page)', group: 'Data', description: 'Save a screenshot of the page into the run folder.', fields: [SHOT_PATH, SHOT_FMT] },
  { type: 'elementScreenshot', label: 'Screenshot (element)', group: 'Data', description: 'Save a screenshot of one element.', fields: [SEL(), SHOT_PATH, SHOT_FMT] },
  { type: 'setCookie', label: 'Set cookie', group: 'Data', description: 'Set a cookie for the current page (or the given URL).', fields: [{ key: 'name', label: 'Name', kind: 'text', required: true, max: 128 }, { key: 'value', label: 'Value', kind: 'text', required: true, max: 4096, vars: true }, { key: 'url', label: 'URL (default: current page)', kind: 'text', max: 2048, vars: true }, { key: 'path', label: 'Path', kind: 'text', max: 200, placeholder: '/' }, { key: 'secure', label: 'Secure', kind: 'bool' }, { key: 'httpOnly', label: 'HttpOnly', kind: 'bool' }, { key: 'expiresInSec', label: 'Expires in (seconds, empty = session)', kind: 'number', min: 1, max: 31536000 }] },
  { type: 'clearCookies', label: 'Clear cookies (this page)', group: 'Data', description: 'Delete the cookies that apply to the current page only (not the whole profile).', fields: [] },
  { type: 'openTab', label: 'Open new tab', group: 'Tabs', description: 'Open a tab and make it the active one.', fields: [{ key: 'url', label: 'URL (optional)', kind: 'text', max: 2048, vars: true }] },
  { type: 'switchTab', label: 'Switch tab', group: 'Tabs', description: 'Switch to a tab opened by this run (0 = the profile\'s first tab).', fields: [{ key: 'index', label: 'Tab index', kind: 'number', required: true, min: 0, max: 20 }] },
  { type: 'closeTab', label: 'Close tab', group: 'Tabs', description: 'Close the active tab (only tabs opened by this run) and go back to the previous one.', fields: [] },
  { type: 'loop', label: 'Loop', group: 'Flow', description: 'Repeat the nested steps. The counter is available as {{i}}.', containers: ['steps'], fields: [{ key: 'count', label: 'Repeat count (number or {{var}})', kind: 'text', required: true, max: 100, vars: true }, { key: 'indexVar', label: 'Counter variable', kind: 'ident', max: 64, placeholder: 'i' }] },
  { type: 'if', label: 'If element exists', group: 'Flow', description: 'Run "then" steps when the element exists, otherwise "else" steps.', containers: ['then', 'else'], fields: [SEL()] },
  { type: 'evaluate', label: 'Run JavaScript', group: 'Advanced', advanced: true, description: 'ADVANCED: runs your JavaScript inside the page. Only use scripts you trust.', fields: [{ key: 'expression', label: 'JavaScript expression', kind: 'code', required: true, max: 10000, vars: true }, { key: 'saveAs', label: 'Save result as variable (optional)', kind: 'ident', max: 64 }] },
];

export const STEP_SPEC = new Map(STEP_SPECS.map((s) => [s.type, s]));
export const STEP_TYPES = STEP_SPECS.map((s) => s.type);
export const COMMON_KEYS = ['type', 'id', 'timeoutMs', 'continueOnError'];
export const IDENT = /^[A-Za-z_][\w-]{0,63}$/;
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
const COOKIE_NAME = /^[^\s;=,]{1,128}$/;

export interface LintError { path: string; message: string }
export interface LintOptions { maxSteps?: number; maxDepth?: number; strictKeys?: boolean }

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Validate one field value; returns an error message or undefined. */
function checkField(f: FieldSpec, v: unknown): string | undefined {
  if (v === undefined) return f.required ? `missing "${f.key}"` : undefined;
  const lbl = `"${f.key}"`;
  switch (f.kind) {
    case 'text': case 'textarea': case 'code': {
      // `type`/`setVar` text may be a number/boolean in stored JSON; only strings are accepted for text kinds.
      if (typeof v !== 'string') return `${lbl} must be a string`;
      if (f.required && v.length === 0 && f.key !== 'text') return `${lbl} must not be empty`;
      if (v.length > (f.max ?? 1000)) return `${lbl} is too long (max ${f.max ?? 1000})`;
      return undefined;
    }
    case 'ident':
      if (typeof v !== 'string' || !IDENT.test(v) || FORBIDDEN.has(v)) return `${lbl} must be an identifier (letters, digits, _ -)`;
      return undefined;
    case 'number':
      if (typeof v !== 'number' || !Number.isFinite(v)) return `${lbl} must be a number`;
      if (f.key !== 'x' && f.key !== 'y' && !Number.isInteger(v)) return `${lbl} must be an integer`;
      if (v < (f.min ?? -Infinity) || v > (f.max ?? Infinity)) return `${lbl} must be between ${f.min} and ${f.max}`;
      return undefined;
    case 'bool': return typeof v === 'boolean' ? undefined : `${lbl} must be true or false`;
    case 'select': return typeof v === 'string' && f.options!.includes(v) ? undefined : `${lbl} must be one of: ${f.options!.join(', ')}`;
  }
}

/** Collect every problem of a step list (does not throw). */
export function lintSteps(steps: unknown, o: LintOptions = {}): LintError[] {
  const errs: LintError[] = [];
  const maxSteps = o.maxSteps ?? 500, maxDepth = o.maxDepth ?? 6;
  let count = 0;
  const walk = (list: unknown, prefix: string, depth: number, where: string) => {
    if (!Array.isArray(list)) { errs.push({ path: prefix, message: `${where}: steps must be an array` }); return; }
    if (depth > maxDepth) { errs.push({ path: prefix, message: 'workflow is nested too deeply' }); return; }
    list.forEach((raw, i) => {
      const path = prefix ? `${prefix}.${i}` : String(i);
      const err = (message: string) => errs.push({ path, message });
      if (++count > maxSteps) { if (count === maxSteps + 1) err(`workflow has more than ${maxSteps} steps`); return; }
      if (!isObj(raw)) return err('step must be an object');
      const spec = typeof raw.type === 'string' ? STEP_SPEC.get(raw.type) : undefined;
      if (!spec) return err(`unknown step type ${JSON.stringify(typeof raw.type === 'string' ? raw.type.slice(0, 40) : raw.type)}`);
      if (o.strictKeys !== false) {
        const allowed = new Set([...COMMON_KEYS, ...spec.fields.map((f) => f.key), ...(spec.containers ?? [])]);
        for (const k of Object.keys(raw)) if (!allowed.has(k)) err(`${spec.type}: unknown field "${k.slice(0, 40)}"`);
      }
      if (raw.id !== undefined && (typeof raw.id !== 'string' || raw.id.length > 100)) err('"id" must be a string (max 100)');
      if (raw.timeoutMs !== undefined && (typeof raw.timeoutMs !== 'number' || !Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 1 || raw.timeoutMs > 120000)) err('"timeoutMs" must be an integer between 1 and 120000');
      if (raw.continueOnError !== undefined && typeof raw.continueOnError !== 'boolean') err('"continueOnError" must be true or false');
      for (const f of spec.fields) {
        if (spec.type === 'loop' && f.key === 'count') continue;
        if (spec.type === 'setVar' && f.key === 'value') continue;
        // wait: the pair is "ms or selector"; required flags are checked by oneOf
        const m = checkField(f, raw[f.key]);
        if (m) err(`${spec.type}: ${m}`);
      }
      if (spec.oneOf && spec.oneOf.every((k) => raw[k] === undefined)) err(`${spec.type}: needs ${spec.oneOf.map((k) => `"${k}"`).join(' or ')}`);
      switch (spec.type) {
        case 'navigate': case 'openTab': {
          const u = raw.url;
          if (typeof u === 'string' && u && !/^https?:\/\//i.test(u) && !u.startsWith('{{') && u !== 'about:blank') err(`${spec.type}: url must be http(s)`);
          break;
        }
        case 'setCookie': {
          if (typeof raw.name === 'string' && !COOKIE_NAME.test(raw.name)) err('setCookie: invalid cookie name');
          const u = raw.url;
          if (typeof u === 'string' && u && !/^https?:\/\//i.test(u) && !u.startsWith('{{')) err('setCookie: url must be http(s)');
          break;
        }
        case 'setVar': {
          if (!['string', 'number', 'boolean'].includes(typeof raw.value)) err('setVar: value must be a string, number or boolean');
          else if (typeof raw.value === 'string' && raw.value.length > 10000) err('setVar: value too long');
          break;
        }
        case 'loop': {
          if (typeof raw.count === 'number') { if (!Number.isInteger(raw.count) || raw.count < 0 || raw.count > 1000) err('loop: "count" must be an integer between 0 and 1000'); }
          else if (typeof raw.count === 'string') { if (raw.count.length < 1 || raw.count.length > 100) err('loop: "count" is too long'); }
          else err('loop: missing "count"');
          break;
        }
        case 'randomDelay':
          if (typeof raw.minMs === 'number' && typeof raw.maxMs === 'number' && raw.minMs > raw.maxMs) err('randomDelay: "minMs" must be <= "maxMs"');
          break;
        case 'pressKey':
          if (typeof raw.key === 'string' && !(NAMED_KEYS as readonly string[]).includes(raw.key) && !/^[A-Za-z0-9]$/.test(raw.key)) err(`pressKey: unsupported key (use ${NAMED_KEYS.join(', ')} or one letter/digit)`);
          break;
        case 'screenshot': case 'elementScreenshot':
          break;
        case 'extract':
          if (typeof raw.attr === 'string' && raw.attr && !/^[A-Za-z_:][\w:.-]{0,99}$/.test(raw.attr)) err('extract: invalid attribute name');
          break;
      }
      for (const c of spec.containers ?? []) {
        if (raw[c] === undefined) { if (c === 'else') continue; err(`${spec.type}: missing "${c}"`); continue; }
        walk(raw[c], c === 'steps' ? path : `${path}.${c}`, depth + 1, `${spec.type}.${c}`);
      }
    });
  };
  walk(steps, '', 0, 'steps');
  return errs;
}

/** JSON-able catalog for the UI (forms are generated from this; the UI contains no step knowledge). */
export function stepCatalog() {
  return {
    steps: STEP_SPECS,
    common: [
      { key: 'timeoutMs', label: 'Step timeout (ms)', kind: 'number', min: 1, max: 120000 },
      { key: 'continueOnError', label: 'Continue if this step fails', kind: 'bool' },
    ] as FieldSpec[],
    groups: ['Navigation', 'Interaction', 'Waiting', 'Data', 'Tabs', 'Flow', 'Advanced'] as StepGroup[],
  };
}
