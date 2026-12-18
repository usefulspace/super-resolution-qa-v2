import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { tiffIndex, archivePreview, readPreviewBytes } from '../assets/archive.js';
import { catalogRaster, rangedTiff, autoTiffBytes } from '../assets/catalog-preview.js';

// One strip per IFD, with an optional second IFD for a reduced resolution scene.
// Large files are virtual. Only the tested ranges are synthesized.
function sample({ w = 96, h = 64, le = true, overview = false, compress = false } = {}) {
  const header = new ArrayBuffer(4096),
    d = new DataView(header);
  const set16 = (o, v) => d.setUint16(o, v, le),
    set32 = (o, v) => d.setUint32(o, v, le);
  set16(0, le ? 0x4949 : 0x4d4d);
  set16(2, 42);
  set32(4, 8);
  const start = 65536,
    smallBase = 40960,
    bytes = w * h * 6;
  function directory(base, width, height, offset, count, reduced = false, codec = 1) {
    const items = [
      [254, 4, +reduced],
      [256, 4, width],
      [257, 4, height],
      [258, 3, base + 210, 3],
      [259, 3, codec],
      [262, 3, 2],
      [273, 4, offset],
      [277, 3, 3],
      [278, 4, height],
      [279, 4, count],
      [284, 3, 1],
    ];
    set16(base, items.length);
    items.forEach(([tag, t, value, n = 1], i) => {
      const k = base + 2 + i * 12;
      set16(k, tag);
      set16(k + 2, t);
      set32(k + 4, n);
      if (t === 3 && n === 1) set16(k + 8, value);
      else set32(k + 8, value);
    });
    set32(base + 2 + items.length * 12, !reduced && overview ? 512 : 0);
    for (let j = 0; j < 3; j++) set16(base + 210 + j * 2, 16);
  }
  const rgb = (length, offset = 0) => {
    const data = new Uint8Array(length);
    const dv = new DataView(data.buffer);
    for (let i = 0; i < length - 1; i += 2) {
      const pix = Math.floor((offset + i) / 6),
        column = pix % w,
        row = Math.floor(pix / w);
      dv.setUint16(
        i,
        50 + (((offset + i) % 6 === 0 ? column : (offset + i) % 6 === 2 ? row : row + column) % 1000),
        le,
      );
    }
    return data;
  };
  let packed = compress ? deflateSync(rgb(bytes)) : null;
  directory(8, w, h, start, packed?.length || bytes, false, compress ? 8 : 1);
  if (overview) directory(512, 64, 48, smallBase, 64 * 48 * 6, true);
  const size = start + (packed?.length || bytes),
    calls = [];
  async function read(a, b) {
    calls.push([a, b]);
    assert.ok(b - a < 16 * 1024 ** 2);
    if (a === 0) {
      const x = new Uint8Array(b);
      x.set(new Uint8Array(header));
      if (b > start) x.set(packed || rgb(b - start), start);
      return new Blob([x]);
    }
    return new Blob([rgb(b - a, Math.max(0, a - start))]);
  }
  return { size, read, calls };
}
test('Preview decodes TIFF pixels without a sidecar, preserving both byte orders and 16-bit contrast', async () => {
  const results = [];
  for (const props of [{}, { le: false }, { compress: true }]) {
    const { size, read } = sample(props),
      frame = await catalogRaster(size, read);
    assert.equal(frame.kind, 'tiff');
    assert.equal(frame.width, 96);
    assert.equal(frame.height, 64);
    assert.equal(frame.rgba[3], 255);
    assert.ok(frame.rgba[4 * 95] > 200);
    assert.equal(frame.rgba[4 * 95 + 1], 0);
    results.push(frame.rgba);
  }
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[0], results[2]);
});
test('10000 by 10000 SR image fetches two bounded ranges, never its entire 600 MB payload', async () => {
  const { size, read, calls } = sample({ w: 10000, h: 10000 });
  const frame = await catalogRaster(size, read);
  assert.equal(frame.kind, 'detail');
  assert.equal(calls.length, 2);
  const [[a, b], [l, r]] = calls;
  assert.ok(b - a + r - l <= autoTiffBytes);
  assert.ok(l < size / 2 && r > size / 2);
  assert.ok(frame.width > 96 && frame.height >= 90 && frame.rgba[3] === 255);
});
test('Large TIFF with embedded overview uses it instead of an arbitrary crop', async () => {
  const { size, read, calls } = sample({ w: 10000, h: 7500, overview: true });
  const frame = await catalogRaster(size, read);
  assert.equal(frame.kind, 'overview');
  assert.equal(frame.width, 64);
  assert.equal(frame.height, 48);
  assert.ok(calls.every(([, end]) => end <= 65536));
});
test('Explicit full preview reads a full file only on request, and remains bounded', async () => {
  const { size, read, calls } = sample({ w: 1400, h: 1200 });
  const frame = await catalogRaster(size, read, true);
  assert.equal(frame.kind, 'tiff');
  assert.equal(frame.width, 512);
  assert.deepEqual(calls, [[0, size]]);
  await assert.rejects(catalogRaster(2 ** 31, read, true), /LIMIT/);
  assert.equal(calls.length, 1);
});
test('Range adapter refuses invalid, malformed and oversized bodies, including ignored ranges', async () => {
  const src = rangedTiff(40 * 1024 ** 2, () => {
    throw Error('unexpected IO');
  });
  await assert.rejects(src.slice(0, 9 * 1024 ** 2).arrayBuffer(), /BUDGET/);
  await assert.rejects(src.slice(-2, 100).arrayBuffer(), /BOUNDS/);
  await assert.rejects(readPreviewBytes(new Response('abcd'), 4, 8, 9, 8), /RANGE/);
  await assert.rejects(
    readPreviewBytes(
      new Response('abcd', { status: 206, headers: { 'Content-Range': 'bytes 1-4/9' } }),
      4,
      8,
      9,
      8,
    ),
    /RANGE/,
  );
  await assert.rejects(readPreviewBytes(new Response('ab', { status: 206 }), 4, 8, 9, 8), /TRUNCATED/);
  await assert.rejects(readPreviewBytes(new Response('abcdef', { status: 206 }), 4, 8, 9, 8), /BOUNDS/);
  const ok = await readPreviewBytes(new Response('abcd', { status: 206 }), 4, 8, 9, 8);
  assert.equal(await ok.text(), 'abcd');
});
test('Both catalog modes support exact matching and reject ambiguous or restricted previews', () => {
  const item = (id, name, allow = true) => ({ id, name, size: 6400, capabilities: { canDownload: allow } });
  const file = item('T', 'IMG_2567_crop_sr.tif'),
    side = item('P', 'IMG_2567_crop_sr.jpg'),
    job = item('J', 'JOB.jpg');
  const rec = { props: { sceneId: 'IMG_2567_crop_sr', jobId: 'JOB' } };
  assert.equal(archivePreview(null, tiffIndex([file, side]), file).id, 'P');
  assert.equal(archivePreview(rec, tiffIndex([file, side]), file).id, 'P');
  assert.equal(archivePreview(rec, tiffIndex([file, job]), file).id, 'J');
  assert.equal(archivePreview(rec, tiffIndex([file, job]), file, true), null);
  assert.equal(archivePreview(null, tiffIndex([file, side, item('P2', side.name)]), file), null);
  assert.equal(archivePreview(null, tiffIndex([file, side, item('T2', file.name)]), file), null);
  assert.equal(archivePreview(null, tiffIndex([file, side]), item('T', file.name, false)), null);
  assert.equal(archivePreview(null, tiffIndex([file, item('P', side.name, false)]), file), null);
});
