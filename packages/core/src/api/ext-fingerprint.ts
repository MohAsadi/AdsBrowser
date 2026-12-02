import type { ExtCtx, ExtHandler } from './ext.js';
import { HttpError } from './http.js';
import { PARAM_IDS } from '../engine/capabilities.js';
import { getPreset } from '../fingerprint/presets.js';
import {
  OverrideError, REROLL_SURFACES, checkCoherence, mergeOverrides, parseOverridePatch, rerollPatch, resolveEffectiveFingerprint,
  type FingerprintOverrides, type RerollSurface,
} from '../fingerprint/overrides.js';
import type { Profile } from '../store/profileStore.js';
import type { FingerprintCapabilities } from '../engine/capabilities.js';

/**
 * Routes of the fingerprint-editor batch (docs/FEATURE-PARITY.md, Batch 1):
 *   GET   /v1/fingerprint/capabilities[?windowMode=natural|emulated]   what the ACTIVE engine really applies per parameter
 *   GET   /v1/profiles/:id/fingerprint                                  effective values by source + coherence + running result
 *   PATCH /v1/profiles/:id/fingerprint   {overrides?, preset?, force?}   validated; 400 {error, problems[{param,message,hint}]} when incoherent
 *   POST  /v1/profiles/:id/fingerprint/reroll    {surfaces:[...]}       new noise seed / preset / seed
 *   POST  /v1/profiles/:id/fingerprint/validate  {overrides?, preset?}  dry run (nothing saved)
 * Every handler runs behind the global front door (loopback, Bearer, Host/Origin, rate limit).
 */
export function create(ctx: ExtCtx): ExtHandler {
  const { opts, send, readBody, requireProfile } = ctx;
  const launcher = opts.launcher;
  const wm = (p: Profile): 'natural' | 'emulated' => ((p.windowMode ?? 'natural') === 'natural' ? 'natural' : 'emulated');
  const asHttp = (e: unknown): never => { if (e instanceof OverrideError) throw new HttpError(400, e.message); throw e as Error; };

  async function view(p: Profile, extra: Record<string, unknown> = {}) {
    const prev = await launcher.previewFingerprint(p);
    const coh = problemsOf(p, prev.chromeMajor, prev.caps);
    const st = launcher.status(p.id);
    return {
      profileId: p.id, engine: prev.caps.engine, engineKind: prev.caps.kind, chromeMajor: prev.chromeMajor ?? null, windowMode: wm(p),
      preset: p.fingerprint.preset ?? null, os: p.fingerprint.os, seed: p.fingerprint.seed,
      overrides: p.fingerprintOverrides ?? {},
      effective: prev.params, applied: prev.applied, notApplied: prev.notApplied,
      coherence: coh,
      running: st.running ? { appliedOverrides: st.appliedOverrides ?? [], notApplied: st.notApplied ?? [], windowMode: st.windowMode } : { running: false },
      ...extra,
    };
  }

  /** Candidate profile = stored profile + patch (overrides / preset), validated; nothing is saved. */
  function candidate(p: Profile, body: Record<string, unknown>): { next: Profile; patch: Record<string, unknown | null> } {
    let overrides: FingerprintOverrides | undefined = p.fingerprintOverrides;
    let patch: Record<string, unknown | null> = {};
    if (body.overrides !== undefined) { try { patch = parseOverridePatch(body.overrides); } catch (e) { asHttp(e); } overrides = mergeOverrides(overrides, patch); }
    let fingerprint = p.fingerprint;
    if (body.preset !== undefined) {
      const pr = typeof body.preset === 'string' ? getPreset(body.preset) : undefined;
      if (!pr) throw new HttpError(400, 'preset is not a known preset id');
      fingerprint = { ...fingerprint, preset: pr.id, os: pr.os };
    }
    return { next: { ...p, fingerprint, ...(overrides && Object.keys(overrides).length ? { fingerprintOverrides: overrides } : { fingerprintOverrides: undefined }) }, patch };
  }

  function problemsOf(next: Profile, chromeMajor: number | undefined, caps: FingerprintCapabilities) {
    return checkCoherence(next as never, { ...(chromeMajor !== undefined ? { chromeMajor } : {}), caps });
  }

  return async (req, res, _url, parts, method) => {
    const url = _url;
    if (parts[0] === 'fingerprint' && parts[1] === 'capabilities' && parts.length === 2) {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      const w = url.searchParams.get('windowMode');
      if (w !== null && w !== 'natural' && w !== 'emulated') throw new HttpError(400, 'windowMode must be natural or emulated');
      send(res, 200, { ...launcher.fingerprintCapabilities(w ?? undefined), paramIds: PARAM_IDS, rerollSurfaces: REROLL_SURFACES });
      return true;
    }
    if (parts[0] !== 'profiles' || parts[2] !== 'fingerprint' || !parts[1] || parts.length > 4) return false;
    const id = parts[1];
    const sub = parts[3];
    const p = requireProfile(id);

    if (parts.length === 3) {
      if (method === 'GET') { send(res, 200, await view(p)); return true; }
      if (method !== 'PATCH') throw new HttpError(405, 'Method not allowed');
      const body = (await readBody(req)) as Record<string, unknown>;
      const force = body.force === true;
      for (const k of Object.keys(body)) if (!['overrides', 'preset', 'force'].includes(k)) throw new HttpError(400, `unknown field "${k}"`);
      if (body.force !== undefined && typeof body.force !== 'boolean') throw new HttpError(400, 'force must be a boolean');
      const { next } = candidate(p, body);
      const prev = await launcher.previewFingerprint(p, 'emulated');
      const coh = problemsOf(next, prev.chromeMajor, prev.caps);
      // Window-mode independent "this engine can never apply it" check (a custom screen in natural mode is accepted and reported instead).
      const strict = resolveEffectiveFingerprint(next as never, { ...(prev.chromeMajor !== undefined ? { chromeMajor: prev.chromeMajor } : {}), caps: prev.caps });
      if (!force) {
        if (!coh.ok) { send(res, 400, { error: 'Incoherent fingerprint: ' + coh.problems.map((x) => x.message).join('; '), problems: coh.problems, warnings: coh.warnings }); return true; }
        if (strict.notApplied.length) {
          send(res, 400, { error: `Not applied by the ${prev.caps.engine} engine (send force:true to store anyway): ` + strict.notApplied.map((n) => `${n.param} (${n.reason})`).join(' | '), notApplied: strict.notApplied });
          return true;
        }
      }
      const store: Record<string, unknown> = {};
      if (body.preset !== undefined) store.fingerprint = next.fingerprint;
      if (body.overrides !== undefined || force) {
        const ov = { ...(next.fingerprintOverrides ?? {}) } as FingerprintOverrides;
        if (force && (!coh.ok || strict.notApplied.length)) ov.force = true; else delete ov.force;
        store.fingerprintOverrides = Object.keys(ov).length ? ov : undefined;
      }
      const saved = Object.keys(store).length ? opts.store.update(id, store as never) : p;
      send(res, 200, await view(saved, { restartRequired: launcher.busy(id) }));
      return true;
    }

    if (sub === 'validate') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const body = (await readBody(req)) as Record<string, unknown>;
      const { next } = candidate(p, body);
      const prev = await launcher.previewFingerprint(next);
      const coh = problemsOf(next, prev.chromeMajor, prev.caps);
      send(res, 200, { ok: coh.ok, problems: coh.problems, warnings: coh.warnings, applied: prev.applied, notApplied: prev.notApplied, effective: prev.params });
      return true;
    }

    if (sub === 'reroll') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const body = (await readBody(req)) as Record<string, unknown>;
      const s = body.surfaces;
      if (!Array.isArray(s) || s.length < 1 || s.length > 9 || s.some((x) => !REROLL_SURFACES.includes(x as RerollSurface))) throw new HttpError(400, `surfaces must be a non-empty array of: ${REROLL_SURFACES.join(', ')}`);
      const r = rerollPatch(p as never, s as RerollSurface[]);
      const fingerprint = r.fingerprint ? { ...p.fingerprint, ...r.fingerprint } : p.fingerprint;
      let ov = p.fingerprintOverrides;
      if (r.noiseSeed !== undefined) ov = mergeOverrides(ov, { noiseSeed: r.noiseSeed });
      const next: Profile = { ...p, fingerprint, ...(ov && Object.keys(ov).length ? { fingerprintOverrides: ov } : {}) };
      const prev = await launcher.previewFingerprint(p, 'emulated');
      const coh = problemsOf(next, prev.chromeMajor, prev.caps);
      if (!coh.ok && !p.fingerprintOverrides?.force) {
        send(res, 400, { error: 'The re-rolled identity is incoherent with your overrides: ' + coh.problems.map((x) => x.message).join('; '), problems: coh.problems });
        return true;
      }
      const saved = opts.store.update(id, { fingerprint, ...(ov ? { fingerprintOverrides: ov } : {}) } as never);
      const note = r.noiseSeed !== undefined ? 'The engine has ONE noise seed: canvas, WebGL, audio, ClientRects and fonts all changed together.' : undefined;
      send(res, 200, await view(saved, { rerolled: r.changed, ...(note ? { note } : {}), restartRequired: launcher.busy(id) }));
      return true;
    }
    return false;
  };
}
