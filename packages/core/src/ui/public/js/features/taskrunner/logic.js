// Task Runner: pure helpers (no DOM). Tested in test/task-ui.test.ts.

/** Proxy state of a profile as listed by GET /profiles: { kind: 'none' | 'unchecked' | 'ok' | 'failed', exitIp?, country? }. */
export function proxyStatus(p) {
  if (!p || !p.proxy) return { kind: 'none' };
  const c = p.proxyCheck;
  if (!c) return { kind: 'unchecked' };
  if (c.ok) return { kind: 'ok', exitIp: c.exitIp || '', country: c.country || '' };
  return { kind: 'failed' };
}

export const EXAMPLES = [
  'search "best running shoes" on google, then open example.com, scroll and read, click one internal link',
  'open example.com, scroll and read, wait 5-12 seconds, click a random internal link, go back',
  'search "weather tomorrow" on bing, click the 2nd result, read for 20-40 seconds',
];

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/** Body of POST /tasks/run from the form state. Typo rate is entered in percent. */
export function buildRunBody(f) {
  const min = clamp(Math.round(num(f.startMin, 20)), 0, 3600);
  const max = clamp(Math.round(num(f.startMax, 180)), 0, 3600);
  return {
    prompt: String(f.prompt || '').trim(),
    profileIds: [...f.profileIds],
    options: {
      maxConcurrent: clamp(Math.round(num(f.maxConcurrent, 3)), 1, 10),
      startDelay: { minSec: Math.min(min, max), maxSec: Math.max(min, max) },
      actionPace: ['slow', 'normal', 'fast'].includes(f.pace) ? f.pace : 'normal',
      typoRate: clamp(num(f.typoPercent, 1.2), 0, 20) / 100,
      allowNoProxy: f.allowNoProxy === true,
      keepOpen: f.keepOpen === true,
    },
  };
}

/** Whole seconds left until `at` (epoch ms), or null. */
export function secondsUntil(at, now) { return typeof at === 'number' ? Math.max(0, Math.ceil((at - now) / 1000)) : null; }

export function fmtCountdown(sec) {
  if (sec === null || sec === undefined) return '';
  if (sec < 60) return sec + 's';
  const m = Math.floor(sec / 60), s = sec % 60;
  return m + ':' + String(s).padStart(2, '0');
}

export const isFinished = (run) => !!run && (run.status === 'finished' || run.status === 'aborted');
export const needsHumanList = (run) => (run && run.profiles ? run.profiles.filter((p) => p.status === 'needs_human') : []);
export const TERMINAL = ['done', 'failed', 'skipped', 'aborted'];
export const isTerminal = (p) => TERMINAL.includes(p.status);

/** Endpoint for a run-level or per-profile control. */
export function controlPath(runId, action, profileId) {
  const base = '/tasks/runs/' + encodeURIComponent(runId);
  return profileId ? base + '/profiles/' + encodeURIComponent(profileId) + '/' + action : base + '/' + action;
}

/** Which row buttons make sense for a profile status. */
export function rowActions(p) {
  if (isTerminal(p)) return [];
  if (p.status === 'needs_human') return ['resume', 'abort'];
  if (p.status === 'paused') return ['resume', 'abort'];
  if (p.status === 'running') return ['pause', 'abort'];
  return ['abort'];
}

/**
 * Polls one run until it finishes. Dependencies are injected (api, timers) so it is testable. stop() is idempotent;
 * after stop() or a finished run no more requests are made.
 */
export function createPoller({ api, runId, onView, onError, ms = 2000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let stopped = false, timer = null, busy = false;
  async function tick() {
    if (stopped || busy) return;
    busy = true;
    try {
      const v = await api('GET', '/tasks/runs/' + encodeURIComponent(runId));
      if (stopped) return;
      onView(v);
      if (isFinished(v)) { stopped = true; return; }
    } catch (e) { if (onError) onError(e); }
    finally { busy = false; }
    if (!stopped) timer = setTimer(tick, ms);
  }
  return { start() { stopped = false; return tick(); }, stop() { stopped = true; if (timer !== null) clearTimer(timer); timer = null; }, get stopped() { return stopped; } };
}
