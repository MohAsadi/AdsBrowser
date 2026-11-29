import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfileStore } from '../src/store/profileStore.js';
import { FingerprintChromiumAdapter } from '../src/engine/fingerprintChromium.js';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'abx-')); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const sample = { name: 'secret-shop-1', tags: ['a'], fingerprint: { seed: 42, os: 'windows' as const } };

describe('ProfileStore', () => {
  it('round-trips and isolates user-data-dirs', () => {
    const s = new ProfileStore(tmp(), 'pw');
    const a = s.create(sample), b = s.create({ ...sample, name: 'two' });
    expect(s.get(a.id)?.name).toBe('secret-shop-1');
    expect(s.userDataDir(a.id)).not.toBe(s.userDataDir(b.id));
    s.close();
  });
  it('is encrypted at rest and rejects wrong password', () => {
    const root = tmp();
    const s = new ProfileStore(root, 'pw'); s.create(sample); s.close();
    expect(readFileSync(join(root, 'store.db')).includes(Buffer.from('secret-shop-1'))).toBe(false);
    expect(() => new ProfileStore(root, 'bad')).toThrow('Wrong master password');
  });
  it('trash/restore/purge removes data dir', () => {
    const s = new ProfileStore(tmp(), 'pw');
    const p = s.create(sample);
    s.trash(p.id); expect(s.list()).toHaveLength(0); expect(s.list({ trash: true })).toHaveLength(1);
    s.restore(p.id); expect(s.list()).toHaveLength(1);
    s.purge(p.id); expect(existsSync(s.userDataDir(p.id))).toBe(false); expect(s.get(p.id)).toBeUndefined();
    s.close();
  });
});

describe('FingerprintChromiumAdapter', () => {
  it('keeps proxy credentials off the command line and is deterministic', () => {
    const ad = new FingerprintChromiumAdapter('x');
    const spec = { profileId: '1', userDataDir: 'd', fingerprint: sample.fingerprint,
      proxy: { type: 'socks5' as const, host: 'h', port: 1, username: 'u', password: 'SECRETPW' } };
    const args = ad.buildLaunchArgs(spec);
    expect(args.join(' ')).not.toContain('SECRETPW');
    expect(ad.buildLaunchArgs(spec)).toEqual(args);
  });
});
