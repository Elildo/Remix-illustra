import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

import {
  buildRasterTileChunks,
  encodeRgbaProviderToPngBlobChunked,
  patchSvgRootDimensions,
} from './pngExporter.js';

function parsePngChunks(buf) {
  assert.deepEqual(buf.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const chunks = [];
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const payload = buf.subarray(offset + 8, offset + 8 + len);
    chunks.push({ type, len, payload });
    if (type === 'IEND') break;
    offset += 12 + len;
  }
  return chunks;
}

test('patchSvgRootDimensions scales only root <svg> dimensions while keeping viewBox intact', () => {
  const raw = '<svg xmlns="http://www.w3.org/2000/svg" width="800px" height="600px" viewBox="0 0 800 600"><rect width="100" height="50"/></svg>';
  const patched = patchSvgRootDimensions(raw, 2400, 1800);
  assert.ok(patched.includes('width="2400"'));
  assert.ok(patched.includes('height="1800"'));
  assert.ok(patched.includes('viewBox="0 0 800 600"'));
  assert.ok(patched.includes('<rect width="100" height="50"/>'));
});

test('buildRasterTileChunks covers full area with non-overlapping tiles', () => {
  const tiles = buildRasterTileChunks(1100, 700, 512);
  assert.equal(tiles.length, 6);
  const coveredArea = tiles.reduce((acc, t) => acc + t.width * t.height, 0);
  assert.equal(coveredArea, 1100 * 700);
  assert.deepEqual(tiles[0], { x: 0, y: 0, width: 512, height: 512 });
  assert.deepEqual(tiles[5], { x: 1024, y: 512, width: 76, height: 188 });
});

test('encodeRgbaProviderToPngBlobChunked streams RGBA strips into valid compressed PNG bytes and supports abort', async () => {
  const w = 120;
  const h = 90;
  const progressEvents = [];
  const blob = await encodeRgbaProviderToPngBlobChunked(
    w,
    h,
    (yStart, rows) => {
      const strip = new Uint8Array(w * rows * 4);
      for (let r = 0; r < rows; r++) {
        const y = yStart + r;
        for (let x = 0; x < w; x++) {
          const i = (r * w + x) * 4;
          strip[i] = (x * 2) & 0xff;
          strip[i + 1] = (y * 2) & 0xff;
          strip[i + 2] = 200;
          strip[i + 3] = 255;
        }
      }
      return strip;
    },
    {
      stripRows: 25,
      onProgress: (ev) => progressEvents.push(ev.progress),
    }
  );

  assert.equal(blob.type, 'image/png');
  assert.ok(progressEvents.length >= 4);
  assert.equal(progressEvents[progressEvents.length - 1], 1);

  const buf = Buffer.from(await blob.arrayBuffer());
  const chunks = parsePngChunks(buf);
  assert.equal(chunks[0].type, 'IHDR');
  assert.equal(chunks[0].payload.readUInt32BE(0), w);
  assert.equal(chunks[0].payload.readUInt32BE(4), h);
  assert.equal(chunks[chunks.length - 1].type, 'IEND');

  const idatAll = Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.payload));
  const raw = zlib.inflateSync(idatAll);
  const stride = 1 + w * 4;
  assert.equal(raw.length, stride * h);
  // Spot check pixel (37, 62)
  const pOff = 62 * stride + 1 + 37 * 4;
  assert.equal(raw[pOff], (37 * 2) & 0xff);
  assert.equal(raw[pOff + 1], (62 * 2) & 0xff);
  assert.equal(raw[pOff + 2], 200);
  assert.equal(raw[pOff + 3], 255);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    encodeRgbaProviderToPngBlobChunked(w, h, () => new Uint8Array(w * 4), { signal: ac.signal }),
    { name: 'AbortError' }
  );
});
