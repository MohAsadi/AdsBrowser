import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { deflateRawSync } from 'node:zlib';
import { ProfileStore } from '../src/store/profileStore.js';
import { Launcher } from '../src/launcher/index.js';
import { createApiServer } from '../src/api/index.js';
import { crc32 } from '../src/features/zip.js';
import type { EngineAdapter } from '../src/engine/adapter.js';

const KEY = 'xlsx-key-123';
const adapter: EngineAdapter = { id: 'fake', locate: async () => process.execPath, version: async () => '1', buildLaunchArgs: () => [] };
let dir: string, store: ProfileStore, api: ReturnType<typeof createApiServer>, port: number;

function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [], central: Buffer[] = []; let off = 0;
  for (const [name, c] of Object.entries(files)) {
    const data = Buffer.from(c), comp = deflateRawSync(data), nb = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc32(data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(crc32(data), 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, comp); central.push(ch, nb); off += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}
const inl = (r: string, t: string) => `<c r="${r}" t="inlineStr"><is><t>${t}</t></is></c>`;
const workbook = (rows: string) => zip({
  'xl/workbook.xml': '<workbook><sheets><sheet name="S" sheetId="1"/></sheets></workbook>',
  'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${rows}</sheetData></worksheet>`,
});

function post(path: string, body: unknown) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const data = JSON.stringify(body);
    const r = request({ host: '127.0.0.1', port, method: 'POST', path, headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' } }, (res) => {
      let s = ''; res.on('data', (c) => (s += c)); res.on('end', () => resolve({ status: res.statusCode!, json: s ? JSON.parse(s) : undefined }));
    });
    r.on('error', reject); r.end(data);
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'abx-xlsxapi-'));
  store = new ProfileStore(dir, 'pw');
  const launcher = new Launcher({ store, adapter });
  api = createApiServer({ launcher, store, apiKey: KEY, port: 0, rateLimitPerMin: 100000, state: { dir, password: 'pw' } });
  port = (await api.listen()).port;
}, 30000);
afterAll(async () => { await api.close(); store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

describe('POST /v1/profiles/import with xlsx', () => {
  const rows = `<row r="1">${inl('A1', 'name')}${inl('B1', 'tags')}</row><row r="2">${inl('A2', 'xl-one')}${inl('B2', 'a;b')}</row><row r="3">${inl('A3', 'xl-two')}</row>`;
  it('validates and creates profiles from a base64 workbook', async () => {
    const xlsx = workbook(rows).toString('base64');
    const dry = await post('/v1/profiles/import', { xlsx, dryRun: true });
    expect(dry.status).toBe(200);
    expect(dry.json.created.map((c: any) => c.name)).toEqual(['xl-one', 'xl-two']);
    expect(store.list().length).toBe(0);
    const real = await post('/v1/profiles/import', { xlsx });
    expect(real.status).toBe(200);
    expect(store.list().map((p) => p.name)).toEqual(['xl-one', 'xl-two']);
    expect(store.list()[0]!.tags).toEqual(['a', 'b']);
  });
  it('rejects bad input with 400', async () => {
    expect((await post('/v1/profiles/import', { xlsx: workbook(rows).toString('base64'), text: 'a' })).status).toBe(400);
    expect((await post('/v1/profiles/import', { xlsx: '!!!notbase64' })).status).toBe(400);
    expect((await post('/v1/profiles/import', { xlsx: Buffer.from('not a zip').toString('base64') })).status).toBe(400);
    expect((await post('/v1/profiles/import', { text: 'a', sheet: 'S' })).status).toBe(400);
    expect((await post('/v1/profiles/import', { xlsx: workbook(rows).toString('base64'), sheet: 'Missing' })).status).toBe(400);
    expect((await post('/v1/profiles/import', {})).status).toBe(400);
  });
});
