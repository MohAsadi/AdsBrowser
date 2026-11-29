export class MacroError extends Error {
  constructor(message: string) { super(message); this.name = 'MacroError'; }
}

export interface MacroContext {
  /** Value for {{COUNT.ID}}. */
  counter: number;
  now?: Date;
  /** {{AUTH.LOGIN}} */
  login?: string;
  /** Full email; {{EMAIL.LOGIN}} = local part, {{EMAIL.DOMAIN}} = domain. */
  email?: string;
}

export const MACROS = ['COUNT.ID', 'DATE', 'AUTH.LOGIN', 'EMAIL.LOGIN', 'EMAIL.DOMAIN'] as const;

/** Expand {{MACRO}} tokens. Unknown macros, or macros whose data is missing, throw MacroError. */
export function expandMacros(tpl: string, ctx: MacroContext): string {
  return tpl.replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (_m, raw: string) => {
    const key = raw.toUpperCase();
    switch (key) {
      case 'COUNT.ID': return String(ctx.counter);
      case 'DATE': return (ctx.now ?? new Date()).toISOString().slice(0, 10);
      case 'AUTH.LOGIN':
        if (!ctx.login) throw new MacroError('{{AUTH.LOGIN}} used but no login value');
        return ctx.login;
      case 'EMAIL.LOGIN': case 'EMAIL.DOMAIN': {
        const email = ctx.email ?? (ctx.login?.includes('@') ? ctx.login : undefined);
        const at = email ? email.lastIndexOf('@') : -1;
        if (!email || at <= 0) throw new MacroError(`{{${key}}} used but no valid email value`);
        return key === 'EMAIL.LOGIN' ? email.slice(0, at) : email.slice(at + 1);
      }
      default: throw new MacroError(`Unknown macro {{${raw}}}`);
    }
  });
}
