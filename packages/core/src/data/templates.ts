import { randomInt, randomUUID } from 'node:crypto';
import type { ProfileData } from '../store/profileStore.js';
import type { FingerprintConfig, ProxyConfig } from '../engine/adapter.js';
import { expandMacros, type MacroContext } from './macros.js';
import { MAX_NAME_LENGTH, MAX_START_TABS } from './bulkImport.js';

export interface TemplateLimits { maxTemplates: number; maxTags: number; maxStartUrls: number }
export const DEFAULT_TEMPLATE_LIMITS: TemplateLimits = { maxTemplates: 50, maxTags: 50, maxStartUrls: MAX_START_TABS };

export interface TemplateInput {
  name: string;
  /** Profile name pattern with macros. Default "Profile {{COUNT.ID}}". */
  namePattern?: string;
  group?: string;
  tags?: string[];
  notes?: string;
  proxy?: ProxyConfig;
  /** Fingerprint defaults; `seed` is ignored (every profile gets its own). */
  fingerprint?: Partial<Omit<FingerprintConfig, 'seed'>>;
  startUrls?: string[];
}
export interface Template extends TemplateInput { id: string; createdAt: number; tags: string[]; startUrls: string[] }

export class TemplateError extends Error {
  constructor(message: string) { super(message); this.name = 'TemplateError'; }
}

export class TemplateStore {
  private items = new Map<string, Template>();
  constructor(private readonly limits: TemplateLimits = DEFAULT_TEMPLATE_LIMITS, private readonly clock: () => number = Date.now) {}

  private validate(input: TemplateInput, ignoreId?: string): void {
    const name = input.name?.trim();
    if (!name) throw new TemplateError('Template name required');
    if (name.length > MAX_NAME_LENGTH) throw new TemplateError('Template name too long');
    for (const t of this.items.values()) {
      if (t.id !== ignoreId && t.name.toLowerCase() === name.toLowerCase()) throw new TemplateError(`Template ${JSON.stringify(name)} already exists`);
    }
    if ((input.tags?.length ?? 0) > this.limits.maxTags) throw new TemplateError(`Too many tags (max ${this.limits.maxTags})`);
    if ((input.startUrls?.length ?? 0) > this.limits.maxStartUrls) throw new TemplateError(`Too many start URLs (max ${this.limits.maxStartUrls})`);
  }

  create(input: TemplateInput): Template {
    if (this.items.size >= this.limits.maxTemplates) throw new TemplateError(`Template limit reached (${this.limits.maxTemplates})`);
    this.validate(input);
    const { fingerprint, proxy, ...rest } = input;
    const t: Template = {
      ...rest, name: input.name.trim(), id: randomUUID(), createdAt: this.clock(),
      tags: [...(input.tags ?? [])], startUrls: [...(input.startUrls ?? [])],
      ...(fingerprint ? { fingerprint: { ...fingerprint } } : {}), ...(proxy ? { proxy: { ...proxy } } : {}),
    };
    this.items.set(t.id, t);
    return structuredClone(t);
  }

  get(id: string): Template | undefined { const t = this.items.get(id); return t && structuredClone(t); }
  list(): Template[] { return [...this.items.values()].sort((a, b) => a.createdAt - b.createdAt).map((t) => structuredClone(t)); }

  update(id: string, patch: Partial<TemplateInput>): Template {
    const cur = this.items.get(id);
    if (!cur) throw new TemplateError('No such template');
    const next = { ...cur, ...patch } as Template;
    this.validate(next, id);
    next.name = next.name.trim();
    next.tags = [...(next.tags ?? [])]; next.startUrls = [...(next.startUrls ?? [])];
    this.items.set(id, next);
    return structuredClone(next);
  }

  delete(id: string): boolean { return this.items.delete(id); }

  serialize(): string { return JSON.stringify({ v: 1, templates: this.list() }); }

  static load(json: string, limits: TemplateLimits = DEFAULT_TEMPLATE_LIMITS): TemplateStore {
    let d: any;
    try { d = JSON.parse(json); } catch { throw new TemplateError('Invalid template JSON'); }
    if (!d || d.v !== 1 || !Array.isArray(d.templates)) throw new TemplateError('Unsupported template file');
    const s = new TemplateStore(limits);
    if (d.templates.length > limits.maxTemplates) throw new TemplateError('Template limit exceeded');
    for (const t of d.templates) {
      if (!t || typeof t.id !== 'string' || typeof t.name !== 'string' || typeof t.createdAt !== 'number') throw new TemplateError('Malformed template entry');
      s.items.set(t.id, { ...t, tags: t.tags ?? [], startUrls: t.startUrls ?? [] });
    }
    return s;
  }
}

export interface ApplyOverrides extends Partial<Pick<MacroContext, 'login' | 'email' | 'now'>> {
  /** {{COUNT.ID}} value (default 1). */
  counter?: number;
  /** Explicit name; bypasses the template pattern. */
  name?: string;
  seed?: number;
  os?: FingerprintConfig['os'];
  existingNames?: Iterable<string>;
}

/** Build a new-profile payload from a template. Throws TemplateError if the name collides with existing names. */
export function applyTemplate(t: Template, o: ApplyOverrides = {}): { data: ProfileData; startTabs: string[] } {
  const ctx: MacroContext = { counter: o.counter ?? 1, now: o.now, login: o.login, email: o.email };
  const name = (o.name ?? expandMacros(t.namePattern ?? 'Profile {{COUNT.ID}}', ctx)).trim();
  if (!name || name.length > MAX_NAME_LENGTH) throw new TemplateError('Invalid profile name from template');
  for (const n of o.existingNames ?? []) {
    if (n.trim().toLowerCase() === name.toLowerCase()) throw new TemplateError(`Profile name ${JSON.stringify(name)} already exists`);
  }
  const fp: FingerprintConfig = {
    ...(t.fingerprint as object), os: o.os ?? t.fingerprint?.os ?? 'windows', seed: o.seed ?? randomInt(1, 2 ** 31 - 1),
  } as FingerprintConfig;
  const data: ProfileData = {
    name, tags: [...t.tags], fingerprint: structuredClone(fp),
    ...(t.group ? { group: t.group } : {}),
    ...(t.notes ? { notes: expandMacros(t.notes, ctx) } : {}),
    ...(t.proxy ? { proxy: { ...t.proxy } } : {}),
  };
  return { data, startTabs: [...t.startUrls] };
}
