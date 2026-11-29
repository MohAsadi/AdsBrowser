export type HistoryAction =
  | 'created' | 'started' | 'stopped' | 'renamed' | 'trashed' | 'restored'
  | 'cookies_imported' | 'cookies_exported' | 'localstorage_imported' | 'localstorage_exported'
  | 'proxy_changed' | 'status_changed' | 'tags_changed' | 'notes_changed' | 'group_changed';

export interface HistoryEvent {
  seq: number;
  ts: number;
  profileId: string;
  user: string;
  action: HistoryAction;
  before?: unknown;
  after?: unknown;
  /** Free-form extra data, e.g. { count: 12 } for cookie imports. Never put cookie values here. */
  details?: Record<string, unknown>;
}

export interface HistoryInput {
  profileId: string;
  action: HistoryAction;
  user?: string;
  before?: unknown;
  after?: unknown;
  details?: Record<string, unknown>;
}

export interface HistoryQuery {
  profileId?: string;
  user?: string;
  action?: HistoryAction | HistoryAction[];
  /** Inclusive epoch ms bounds. */
  from?: number;
  to?: number;
}

const ACTIONS = new Set<string>(['created', 'started', 'stopped', 'renamed', 'trashed', 'restored', 'cookies_imported', 'cookies_exported', 'localstorage_imported', 'localstorage_exported', 'proxy_changed', 'status_changed', 'tags_changed', 'notes_changed', 'group_changed']);
const SECRET_KEYS = /^(password|pass|token|secret|apikey)$/i;

/** Deep copy with secret-looking fields masked, so history never stores plaintext proxy passwords/tokens. */
function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = SECRET_KEYS.test(k) && x ? '***' : redact(x);
    return o;
  }
  return v;
}

/** Append-only in-memory per-profile event log. There is deliberately no update/delete API. */
export class HistoryLog {
  private events: HistoryEvent[] = [];
  constructor(private readonly clock: () => number = Date.now) {}

  record(input: HistoryInput): HistoryEvent {
    if (!input.profileId) throw new Error('profileId required');
    if (!ACTIONS.has(input.action)) throw new Error(`Unknown action ${input.action}`);
    const e: HistoryEvent = {
      seq: this.events.length + 1, ts: this.clock(), profileId: input.profileId, user: input.user ?? 'local', action: input.action,
      ...(input.before !== undefined ? { before: redact(input.before) } : {}),
      ...(input.after !== undefined ? { after: redact(input.after) } : {}),
      ...(input.details ? { details: redact(input.details) as Record<string, unknown> } : {}),
    };
    this.events.push(e);
    return structuredClone(e);
  }

  query(q: HistoryQuery = {}): HistoryEvent[] {
    const actions = q.action === undefined ? undefined : new Set(Array.isArray(q.action) ? q.action : [q.action]);
    return this.events
      .filter((e) => (q.profileId === undefined || e.profileId === q.profileId)
        && (q.user === undefined || e.user === q.user)
        && (!actions || actions.has(e.action))
        && (q.from === undefined || e.ts >= q.from)
        && (q.to === undefined || e.ts <= q.to))
      .map((e) => structuredClone(e));
  }

  forProfile(profileId: string): HistoryEvent[] { return this.query({ profileId }); }
  get size(): number { return this.events.length; }

  serialize(): string { return JSON.stringify({ v: 1, events: this.events }); }

  static load(json: string, clock?: () => number): HistoryLog {
    let d: any;
    try { d = JSON.parse(json); } catch { throw new Error('Invalid history JSON'); }
    if (!d || d.v !== 1 || !Array.isArray(d.events)) throw new Error('Unsupported history file');
    const log = new HistoryLog(clock);
    d.events.forEach((e: any, i: number) => {
      if (!e || e.seq !== i + 1 || typeof e.ts !== 'number' || typeof e.profileId !== 'string' || typeof e.user !== 'string' || !ACTIONS.has(e.action)) {
        throw new Error(`Malformed history event at index ${i}`);
      }
      log.events.push(e as HistoryEvent);
    });
    return log;
  }
}
