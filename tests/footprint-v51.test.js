import test from 'node:test';
import assert from 'node:assert/strict';
import { scanValid, makeFootprint } from '../assets/footprint.js';
import { validRule } from '../assets/validity.js';
import { cropTiff, openRaster, read, preflight } from '../assets/raster.js';

function image(n, data, nd = null, extra = []) {
  return {
    w: data.length / n,
    h: 1,
    n,
    fd: {
      ExtraSamples: extra,
      GeoKeyDirectory: [1, 1, 0, 3, 1024, 0, 1, 1, 3072, 0, 1, 32647, 3076, 0, 1, 9001],
      SampleFormat: Array(n).fill(1),
      BitsPerSample: Array(n).fill(16),
      PhotometricInterpretation: n >= 3 ? 2 : 1,
      ModelPixelScale: [0.5, 0.5, 0],
      ModelTiepoint: [0, 0, 0, 500000, 1500000, 0],
    },
    geo: { ProjectedCSTypeGeoKey: 32647, ProjLinearUnitsGeoKey: 9001, GTModelTypeGeoKey: 1 },
    im: { getGDALNoData: () => nd, readRasters: async () => Uint16Array.from(data) },
  };
}
test('THEOS zero rule uses raw DN in all bands, including a non-alpha fourth band', async () => {
  for (const nd of [null, 0]) {
    const r = image(4, [0, 0, 0, 0, 0, 0, 0, 52, 0, 255, 0, 0, 501, 0, 201, 10], nd, [0]);
    const s = await scanValid(r, undefined, null, true);
    assert.equal(s.pixels, 3);
    assert.equal(s.noDataPixels, 1);
    assert.equal(s.areaKm2, 0.75 / 1e6);
    assert.deepEqual(s.rects, [[1, 0, 4, 1]]);
    assert.equal(s.noDataRule, 'all-data-bands-zero');
  }
  assert.equal((await scanValid(image(1, [0, 2, 0]))).pixels, 1);
  assert.equal((await scanValid(image(3, [0, 0, 0, 0, 5, 0]))).pixels, 1);
  const r = image(3, [0, 0, 0, 0, 10, 0]);
  r.noDataMode = 'metadata';
  assert.equal((await scanValid(r)).pixels, 2);
  assert.equal((await scanValid(image(3, [0, 0, 0, 0, 10, 999], 999))).pixels, 1);
  assert.equal((await scanValid(image(4, [0, 0, 0, 255, 10, 0, 0, 0, 1, 0, 0, 255], null, [2]))).pixels, 1);
  assert.equal(validRule({ n: 1, fd: {} })([NaN], 0), false);
});
test('NoData-only scene never becomes a false rectangular footprint', async () => {
  const r = image(1, [0, 0, 0]),
    s = await scanValid(r, undefined, null, true);
  assert.equal(s.pixels, 0);
  assert.equal(s.areaKm2, 0);
  assert.throws(() => makeFootprint(r, s), /No valid pixels/);
  assert.throws(() => makeFootprint(r, { ...s, overflow: true }), /Complex footprint/);
});
const grid = {
  geo: { GeographicTypeGeoKey: 4326 },
  fd: { ModelPixelScale: [1, 1, 0], ModelTiepoint: [0, 0, 0, 0, 3, 0] },
};
function inside(x, y, ring) {
  let hit = false;
  for (let i = 1; i < ring.length; i++) {
    const [a, b] = ring[i - 1],
      [c, d] = ring[i];
    if (b > y != d > y && x < a + ((y - b) * (c - a)) / (d - b)) hit = !hit;
  }
  return hit;
}
test('All 511 nonempty 3×3 masks retain exact cell membership and winding, including holes and diagonal contacts', () => {
  for (let mask = 1; mask < 512; mask++) {
    const rects = [];
    for (let i = 0; i < 9; i++)
      if (mask & (1 << i)) {
        let x = i % 3,
          y = Math.floor(i / 3);
        rects.push([x, y, x + 1, y + 1]);
      }
    const g = makeFootprint(grid, { rects, pixels: rects.length }).features[0].geometry;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
    for (const p of polys)
      p.forEach((ring, j) => {
        assert.deepEqual(ring[0], ring.at(-1));
        let a = 0;
        for (let k = 1; k < ring.length; k++) a += ring[k - 1][0] * ring[k][1] - ring[k - 1][1] * ring[k][0];
        assert.equal(a > 0, j === 0);
      });
    for (let i = 0; i < 9; i++) {
      let x = (i % 3) + 0.5,
        y = 2.5 - Math.floor(i / 3);
      let includes = polys.some((p) => inside(x, y, p[0]) && !p.slice(1).some((r) => inside(x, y, r)));
      assert.equal(includes, !!(mask & (1 << i)), mask + ' cell ' + i);
    }
  }
});
test('More than 20,000 staircase runs dissolve into one polygon', () => {
  const r = image(1, [1]);
  let rects = Array.from({ length: 20001 }, (_, i) => [i % 2, i, 6 + (i % 2), i + 1]);
  const g = makeFootprint(r, { rects, pixels: rects.length * 6 }).features[0].geometry;
  assert.equal(g.type, 'Polygon');
  assert.equal(g.coordinates.length, 1);
});
test('Sequential disk export rewrites only the header, preserves DN and handles BigTIFF', async () => {
  const a = [0, 0, 0, 0, 0, 0, 0, 512, 500, 100, 0, 321],
    src = image(4, a, null, [0]);
  for (const forceBigTIFF of [false, true]) {
    let pos = 0,
      size = 0;
    const sink = new Uint8Array(16384);
    const writer = {
      write(b) {
        sink.set(b, pos);
        pos += b.length;
      },
      seek(x) {
        assert.equal(x, 0);
        pos = x;
      },
      truncate(n) {
        size = n;
      },
    };
    const out = await cropTiff(src, 0, 0, 3, 1, () => {}, { writer, forceBigTIFF });
    assert.equal(out.validPixels, 2);
    assert.equal(out.bigTIFF, forceBigTIFF);
    assert.equal(out.bytes, size);
    assert.equal(out.blob, null);
    const dst = await openRaster(new File([sink.slice(0, size)], 'rt.tif'));
    assert.equal(sink[2], forceBigTIFF ? 43 : 42);
    assert.equal(dst.geo.ProjectedCSTypeGeoKey, 32647);
    assert.deepEqual(Array.from(await read(dst, 0, 0, 3, 1, [0, 1, 2, 3])), a);
    assert.equal((await scanValid(dst)).pixels, 2);
    dst.file = {
      size: 10000000001,
      slice() {
        return new Blob([sink.slice(0, 4)]);
      },
    };
    assert.equal((await preflight(dst)).at(-1)[1], false);
  }
});
test('Custom shape fill keeps untagged black holes excluded after export', async () => {
  const src = image(3, [0, 0, 0, 0, 0, 77, 0, 99, 0, 30, 10, 10]);
  const shape = {
    type: 'polygon',
    points: [
      [0, 0],
      [3, 0],
      [3, 1],
      [0, 1],
    ],
  };
  const out = await cropTiff(src, 0, 0, 4, 1, () => {}, { shape, noData: 65535 });
  const readback = await openRaster(new File([out.blob], 'mask.tif'));
  assert.equal(readback.im.getGDALNoData(), 65535);
  assert.equal(out.validPixels, 2);
  assert.equal((await scanValid(readback)).pixels, 2);
  assert.deepEqual(
    Array.from(await read(readback, 0, 0, 4, 1, [0, 1, 2])),
    [65535, 65535, 65535, 0, 0, 77, 0, 99, 0, 65535, 65535, 65535],
  );
});
test('Cancelled stream never finalizes the output header', async () => {
  const src = image(1, [1, 0, 3]);
  const ctrl = new AbortController();
  let patched = false;
  const writer = {
    write() {
      ctrl.abort();
    },
    seek() {
      patched = true;
    },
    truncate() {
      patched = true;
    },
  };
  await assert.rejects(
    cropTiff(src, 0, 0, 3, 1, () => {}, { writer, signal: ctrl.signal }),
    { name: 'AbortError' },
  );
  assert.equal(patched, false);
});
