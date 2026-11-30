import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../src/features/audit.js';

const key = Buffer.alloc(32, 7);
const tmp = () => mkdtempSync(join(tmpdir(), 'sec2-audit-'));
const lines = (f: string) => readFileSync(f, 'utf8').split('\n').filter(Boolean);

/** Rebuild a plain (unkeyed) SHA-256 chain, as an attacker without the key would. */
function forgeUnkeyed(entries: any[]): string {
  let prev = '0'.repeat(64);
  const canon = (v: any): string => v === null || typeof v !== 'object' ? JSON.stringify(v) ?? 'null' : Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
    : '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return entries.map((e) => {
    const { hash: _h, prev: _p, keyed: _k, ...body } = e;
    const hash = createHash('sha256').update(prev + '\n' + canon(body)).digest('hex');
    const out = { ...body, prev, hash }; prev = hash; return JSON.stringify(out);
  }).join('\n') + '\n';
}

describe('L4 audit anchor', () => {
  it('deleting the log is detected (was: ok with 0 entries)', () => {
    const dir = tmp();
    const a = new AuditLog(dir);
    for (let i = 0; i < 5; i++) a.record('e', { i });
    a.close();
    expect(a.verifyChain().ok).toBe(true);
    rmSync(a.file);
    const r = new AuditLog(dir).verifyChain();
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/truncated or rolled back/);
    // a fresh chain must not erase the evidence by overwriting the anchor
    const again = new AuditLog(dir);
    again.record('fresh'); again.close();
    expect(again.healthy()).toBe(false);
    expect(again.verifyChain().ok).toBe(false);
  });

  it('truncating the tail below the anchored head is detected', () => {
    const dir = tmp();
    const a = new AuditLog(dir, undefined, { anchorEvery: 4 });
    for (let i = 0; i < 10; i++) a.record('e', { i });
    a.close();
    const l = lines(a.file);
    writeFileSync(a.file, l.slice(0, 5).join('\n') + '\n');
    expect(a.verifyChain()).toMatchObject({ ok: false, reason: expect.stringMatching(/truncated or rolled back/) });
    // replacing the anchored entry with a different (self-consistent) one is caught by hash
    writeFileSync(a.file, forgeUnkeyed(l.map((x) => JSON.parse(x)).map((e, i) => (i === 3 ? { ...e, action: 'forged' } : e))));
    expect(a.verifyChain().ok).toBe(false);
  });

  it('records keyedSince: truncating to the unkeyed prefix and appending forged unkeyed entries fails', () => {
    const dir = tmp();
    const a = new AuditLog(dir);
    a.record('old1'); a.record('old2');
    a.setKey(key);
    a.record('new1'); a.record('new2');
    a.close();
    const l = lines(a.file).map((x) => JSON.parse(x));
    expect(l[2].keyed).toBe(true);
    const k = new AuditLog(dir, undefined, { key });
    expect(k.verifyChain()).toMatchObject({ ok: true });
    // attacker rolls back to the pre-keying prefix and forges an unkeyed continuation, longer than the anchor
    const forged = [l[0], l[1], ...[1, 2, 3, 4, 5, 6].map((i) => ({ seq: 2 + i, ts: 1, action: 'forged' + i, prev: '', hash: '' }))];
    writeFileSync(a.file, forgeUnkeyed(forged));
    const r = new AuditLog(dir, undefined, { key }).verifyChain();
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/unkeyed|downgrade|truncated/);
    // same without a key at verification time (anchor still says keyedSince)
    expect(new AuditLog(dir).verifyChain().ok).toBe(false);
  });

  it('a tampered anchor is rejected when a key is set', () => {
    const dir = tmp();
    const a = new AuditLog(dir, undefined, { key });
    for (let i = 0; i < 4; i++) a.record('e'); a.close();
    const anchor = JSON.parse(readFileSync(a.anchorFile, 'utf8'));
    expect(anchor.mac).toBeTruthy();
    writeFileSync(a.anchorFile, JSON.stringify({ ...anchor, headSeq: 1 }));
    expect(new AuditLog(dir, undefined, { key }).verifyChain()).toMatchObject({ ok: false, reason: expect.stringMatching(/anchor invalid/) });
    // stripping the MAC is rejected too
    const { mac: _m, ...nomac } = anchor;
    writeFileSync(a.anchorFile, JSON.stringify(nomac));
    expect(new AuditLog(dir, undefined, { key }).verifyChain().ok).toBe(false);
  });

  it('a missing anchor with existing entries is a warning, not a failure; legacy shape is unchanged', () => {
    const dir = tmp();
    const a = new AuditLog(dir);
    a.record('x'); a.record('y');
    expect(a.verifyChain()).toEqual({ ok: true, entries: 2 });
    rmSync(a.anchorFile);
    const r = a.verifyChain();
    expect(r.ok).toBe(true);
    expect(r.warnings?.[0]).toMatch(/anchor missing/);
  });

  it('crash after renaming the log but before the rotation entry resumes the chain from the archive', () => {
    const dir = tmp();
    const a = new AuditLog(dir, undefined, { key });
    for (let i = 0; i < 6; i++) a.record('e', { i });
    const lastHash = a.head();
    renameSync(a.file, a.file + '.1'); // simulated crash point inside rotation
    expect(existsSync(a.file)).toBe(false);
    const b = new AuditLog(dir, undefined, { key });
    expect(b.head()).toBe(lastHash); // used to restart at genesis
    b.record('after-crash');
    const first = JSON.parse(lines(b.file)[0]!);
    expect(first.action).toBe('audit.rotated');
    expect(first.prev).toBe(lastHash);
    expect(first.seq).toBe(7);
    expect(b.verifyChain()).toMatchObject({ ok: true });
  });

  it('verifies archives and cross-checks the rotation anchor against .1', () => {
    const dir = tmp();
    const f = join(dir, 'r.jsonl');
    const a = new AuditLog('', f, { key, maxBytes: 1500 });
    for (let i = 0; i < 40; i++) a.record('evt', { i, pad: 'x'.repeat(40) });
    expect(existsSync(f + '.2')).toBe(true);
    expect(a.verifyChain().ok).toBe(true);
    // tamper with an old archive: previously never verified
    const arch = lines(f + '.2');
    const t = [...arch]; t[1] = t[1]!.replace('evt', 'EVT');
    writeFileSync(f + '.2', t.join('\n') + '\n');
    const bad = a.verifyChain();
    expect(bad.ok).toBe(false);
    expect(bad.reason).toMatch(/archive \.2/);
    writeFileSync(f + '.2', arch.join('\n') + '\n');
    expect(a.verifyChain().ok).toBe(true);
    // swapping .1 for a self-consistent but different archive breaks the cross-check
    const one = lines(f + '.1').map((x) => JSON.parse(x));
    const swapped = lines(f + '.1').slice(0, -1);
    writeFileSync(f + '.1', swapped.join('\n') + '\n');
    expect(a.verifyChain().ok).toBe(false);
    expect(one.length).toBeGreaterThan(1);
  });

  it('keeps 20 archives', () => {
    const f = join(tmp(), 'k.jsonl');
    const a = new AuditLog('', f, { maxBytes: 300, maxRotationsPerHour: 0 });
    for (let i = 0; i < 90; i++) a.record('evt', { i, pad: 'x'.repeat(150) });
    expect(existsSync(f + '.20')).toBe(true);
    expect(existsSync(f + '.21')).toBe(false);
    expect(a.verifyChain().ok).toBe(true);
  });

  it('maxRotationsPerHour defers rotation so evidence cannot be evicted, but still appends', () => {
    const f = join(tmp(), 'g.jsonl');
    const a = new AuditLog('', f, { maxBytes: 300, maxRotationsPerHour: 3 });
    for (let i = 0; i < 200; i++) a.record('evt', { i, pad: 'x'.repeat(30) });
    expect(existsSync(f + '.3')).toBe(true);
    expect(existsSync(f + '.4')).toBe(false);
    expect(a.rotationsDeferred).toBeGreaterThan(0);
    expect(a.read().at(-1)!.seq).toBe(200 + 3); // every record present (+3 rotation entries)
    expect(a.verifyChain().ok).toBe(true);
  });

  it('surfaces rotation failures via lastError/healthy() and keeps auditing; failClosed throws', () => {
    const f = join(tmp(), 'e.jsonl');
    // block the oldest slot with a non-empty directory so the archive shift cannot complete
    mkdirSync(f + '.20'); writeFileSync(join(f + '.20', 'x'), '');
    const a = new AuditLog('', f, { maxBytes: 200, maxRotationsPerHour: 0 });
    expect(a.healthy()).toBe(true);
    for (let i = 0; i < 6; i++) a.record('evt', { i, pad: 'x'.repeat(40) });
    expect(a.healthy()).toBe(false);
    expect(a.lastError).toMatch(/rotation failed/);
    expect(a.read().length).toBe(6); // auditing was not silently stopped
    expect(a.verifyChain().ok).toBe(true);

    const g = join(tmp(), 'c.jsonl');
    mkdirSync(g + '.20'); writeFileSync(join(g + '.20', 'x'), '');
    const c = new AuditLog('', g, { maxBytes: 200, maxRotationsPerHour: 0, failClosed: true });
    c.record('evt', { pad: 'x'.repeat(300) });
    expect(() => c.record('evt2')).toThrow();
    expect(c.healthy()).toBe(false);
  });

  it('failClosed throws when the log cannot be written', () => {
    const dir = tmp();
    const f = join(dir, 'sub', 'x.jsonl');
    const a = new AuditLog('', f, { failClosed: true });
    rmSync(join(dir, 'sub'), { recursive: true });
    expect(() => a.record('x')).toThrow();
    const soft = new AuditLog('', join(dir, 'sub2', 'y.jsonl'));
    rmSync(join(dir, 'sub2'), { recursive: true });
    expect(() => soft.record('x')).not.toThrow();
    expect(soft.healthy()).toBe(false);
  });
});
