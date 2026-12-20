/**
 * Opens a move file: header -> Argon2id -> authenticated chunks -> inflate -> routed archive reader.
 * Plaintext is only ever handed on after the chunk carrying it authenticated; callers extract into a staging area they discard on error.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflate } from 'node:zlib';
import { Reader } from '../vault/archive.js';
import { MoveError, decryptBody, deriveMoveKey, genericOpenError, readHeader } from './format.js';
import { parseManifest, type Manifest } from './manifest.js';
import { unpackRouted, type UnpackOptions } from './moveArchive.js';

export interface ReadOptions extends Omit<UnpackOptions, 'route'> {
  route: UnpackOptions['route'];
  /** Test hook / cache: skip Argon2 and use this already-derived key (the header is still parsed and authenticated). */
  key?: Buffer;
  /** Refuse files larger than this (default 24 GiB: the 20 GiB data cap + overhead). */
  maxFileBytes?: number;
  signal?: AbortSignal;
  /** Encrypted-file bytes consumed so far / total. */
  onFileProgress?: (read: number, total: number) => void;
}

class Stop extends Error {}
const PASS = new Set(['too-large', 'bad-path', 'io', 'aborted', 'bad-format', 'unsupported-version', 'not-found', 'auth-failed']);

function mapErr(e: unknown): never {
  if (e instanceof MoveError && PASS.has(e.code)) throw e;
  if ((e as { name?: string })?.name === 'AbortError') throw new MoveError('aborted', 'Cancelled');
  throw genericOpenError();
}

export async function readMove(file: string, passphrase: string, o: ReadOptions): Promise<{ files: number; bytes: number; entries: number; stopped: boolean }> {
  const st = await stat(file).catch(() => undefined);
  if (!st || !st.isFile()) throw new MoveError('not-found', 'Move file not found.');
  if (st.size > (o.maxFileBytes ?? 24 * 1024 ** 3)) throw new MoveError('too-large', 'The move file is too large.');
  const total = st.size;
  const rs = createReadStream(file, { highWaterMark: 256 * 1024 });
  let read = 0;
  async function* counted(): AsyncGenerator<Buffer> {
    for await (const c of rs) { read += (c as Buffer).length; o.onFileProgress?.(read, total); yield c as Buffer; }
  }
  try {
    const rd = new Reader(counted());
    const { header, kdf, salt } = await readHeader(rd);
    const key = o.key ?? (await deriveMoveKey(passphrase, salt, kdf));
    let stopped = false;
    let res = { files: 0, bytes: 0, entries: 0 };
    try {
      await pipeline(
        Readable.from(decryptBody(rd, key, header), { objectMode: false }),
        createInflate(),
        async (s: AsyncIterable<Buffer>) => { res = await unpackRouted(s, o); },
        { signal: o.signal },
      );
    } catch (e) {
      if (e instanceof Stop || (e as { cause?: unknown })?.cause instanceof Stop) stopped = true; else throw e;
    }
    return { ...res, stopped };
  } catch (e) { return mapErr(e); } finally { rs.destroy(); }
}

/** Reads only manifest.json (first entry) of the file. `deep` also authenticates the rest of the file (no extraction). */
export async function inspectMove(file: string, passphrase: string, o: { key?: Buffer; deep?: boolean; onFileProgress?: ReadOptions['onFileProgress']; signal?: AbortSignal } = {}): Promise<{ manifest: Manifest; verified: 'manifest' | 'full' }> {
  let manifest: Manifest | undefined;
  const deep = o.deep === true;
  await readMove(file, passphrase, {
    ...(o.key ? { key: o.key } : {}), ...(o.signal ? { signal: o.signal } : {}), ...(o.onFileProgress ? { onFileProgress: o.onFileProgress } : {}),
    onEntry: (p, isDir, i) => { if (i === 0 && (p !== 'manifest.json' || isDir)) throw new MoveError('bad-format', 'The move file has no manifest.'); },
    route: (p) => (p === 'manifest.json' ? { to: 'memory' } : { to: 'skip' }),
    onMemory: (_p, data) => { manifest = parseManifest(data); if (!deep) throw new Stop(); },
  });
  if (!manifest) throw new MoveError('bad-format', 'The move file has no manifest.');
  return { manifest, verified: deep ? 'full' : 'manifest' };
}
