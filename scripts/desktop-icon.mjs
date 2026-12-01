// Generates packages/desktop/src/icon.png (256) and icon.ico (PNG entries 16..256): rounded square with an "A" mark. No downloads.
//   node scripts/desktop-icon.mjs [outDir]
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const crcTable = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const t = Buffer.from(type); const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}
function png(w, h, rgba) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4); }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// shapes in a unit square [0,1]^2
function inRoundRect(x, y, r) {
  const m = 0.04; if (x < m || x > 1 - m || y < m || y > 1 - m) return false;
  const cx = Math.min(Math.max(x, m + r), 1 - m - r), cy = Math.min(Math.max(y, m + r), 1 - m - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}
function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay; const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function inA(x, y) {
  const w = 0.075;
  return distSeg(x, y, 0.5, 0.2, 0.25, 0.8) < w || distSeg(x, y, 0.5, 0.2, 0.75, 0.8) < w || distSeg(x, y, 0.355, 0.58, 0.645, 0.58) < w * 0.8;
}
function render(size) {
  const buf = Buffer.alloc(size * size * 4); const S = 4;
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    let a = 0, rr = 0, gg = 0, bb = 0;
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const x = (i + (sx + 0.5) / S) / size, y = (j + (sy + 0.5) / S) / size;
      if (!inRoundRect(x, y, 0.22)) continue;
      a++;
      if (inA(x, y)) { rr += 255; gg += 255; bb += 255; }
      else { const t = y; rr += 70 - 25 * t; gg += 130 - 40 * t; bb += 255 - 40 * t; }
    }
    const o = (j * size + i) * 4; const n = S * S;
    if (a) { buf[o] = Math.round(rr / a); buf[o + 1] = Math.round(gg / a); buf[o + 2] = Math.round(bb / a); buf[o + 3] = Math.round((255 * a) / n); }
  }
  return png(size, size, buf);
}
function ico(sizes) {
  const imgs = sizes.map((s) => render(s));
  const head = Buffer.alloc(6); head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
  let off = 6 + 16 * sizes.length; const dir = [];
  sizes.forEach((s, k) => {
    const e = Buffer.alloc(16); e[0] = s === 256 ? 0 : s; e[1] = s === 256 ? 0 : s; e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6);
    e.writeUInt32LE(imgs[k].length, 8); e.writeUInt32LE(off, 12); off += imgs[k].length; dir.push(e);
  });
  return Buffer.concat([head, ...dir, ...imgs]);
}

const out = resolve(process.argv[2] ?? 'packages/desktop/src');
mkdirSync(out, { recursive: true });
writeFileSync(resolve(out, 'icon.png'), render(256));
writeFileSync(resolve(out, 'icon.ico'), ico([16, 24, 32, 48, 64, 128, 256]));
console.log(`icons written to ${out}`);
