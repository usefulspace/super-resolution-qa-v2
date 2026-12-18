import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { acqInstant, planCoverage, tagTake, sphereKm2 } from '../assets/geometry.js';
import { tiffIndex, resolveAsset, archivePortalUrl, archivePreview, fetchChanges } from '../assets/archive.js';
import { scanValid, makeFootprint } from '../assets/footprint.js';
import { cropTiff } from '../assets/raster.js';
import { cropMetadata } from '../assets/registry-support.js';
import { evaluate } from '../assets/qc.js';
import '../assets/vendor/poly.js';
const clip = globalThis.polygonClipping;
const p = {
  jobId: 'input',
  sceneId: 'S1',
  satellite: 'THEOS-2',
  acquisitionTime: '2024-01-22T10:20:43Z',
  validAreaKm2: 16,
};
const box = (x, X, y = 1, Y = 2) => [
  [x, y],
  [X, y],
  [X, Y],
  [x, Y],
  [x, y],
];
const sq = (a, b) => ({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [box(a, b)] } });
const job = (job, start, end, status = 'QC Passed', props = {}) => ({
  job,
  features: [sq(start, end)],
  props: { ...p, jobId: job, status, ...props },
});
const calculate = (records, features = [sq(0, 4)], exclude) =>
  planCoverage({ features, props: p, records, exclude }, clip);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-7, a + ' ≉ ' + b);
test('Overlap union prevents double charging. Processing after completion never subtracts twice.', () => {
  const out = calculate([
    job('1', 0, 2),
    job('2', 1, 2, 'QC Failed'),
    job('3', 1, 3, 'Processing'),
    job('4', 1, 3, 'Reserved'),
  ]);
  assert.equal(out.hits.length, 4);
  near(out.ratios[0], 0.5);
  near(out.ratios[1], 0.25);
  near(out.ratios[2], 0.25);
  assert.equal(out.base, 16);
  assert.ok(out.remaining);
  assert.ok(out.pending);
});
test('UTC instants are exact, including fractions and offsets. Missing and invalid metadata remain unverified.', () => {
  assert.equal(tagTake(p, { ...p, acquisitionTime: '2024-01-22T17:20:43+07:00' }), 'match');
  assert.equal(tagTake(p, { ...p, acquisitionTime: '2024-01-22T10:20:43.001Z' }), 'other');
  assert.equal(tagTake(p, { ...p, satellite: 'Other' }), 'unknown');
  assert.ok(Number.isNaN(acqInstant('2023-02-29T12:00:00Z')));
  assert.ok(Number.isNaN(acqInstant('2024-01-22T10:20:43')));
  assert.equal(cropMetadata('IMG_T2V_20240122102043_ORTHO_sr.tif').sceneId, 'IMG_T2V_20240122102043_ORTHO');
});
test('Different scene, satellite and acquisition never consume this requested area. Touching and self are excluded.', () => {
  const r = calculate(
    [
      job('other1', 0, 4, 'QC Passed', { sceneId: 'S2' }),
      job('other2', 0, 4, 'QC Passed', { satellite: 'THEOS-1' }),
      job('other3', 0, 4, 'QC Passed', { acquisitionTime: '2023-01-22T10:20:43Z' }),
      job('touch', 4, 5),
      job('self', 0, 4),
      job('unknown', 0, 4, 'QC Passed', { sceneId: '' }),
      job('unmapped', 2, 4, 'Cancelled'),
    ],
    undefined,
    'self',
  );
  assert.equal(r.others.length, 3);
  assert.equal(r.unknown.length, 2);
  assert.deepEqual(r.ratios, [0, 0, 1]);
});
test('Holes in previously processed polygons stay available, MultiPolygon and full coverage are supported.', () => {
  const rec = job('1', 0, 4);
  rec.features[0].geometry.coordinates.push(box(1, 3, 1.25, 1.75).reverse());
  const out = calculate([rec]);
  near(out.ratios[2], sphereKm2([[box(1, 3, 1.25, 1.75)]]) / sphereKm2([[box(0, 4)]]));
  const fs = [{ geometry: { type: 'MultiPolygon', coordinates: [[box(0, 1)], [box(2, 3)]] } }];
  assert.equal(calculate([job('multi', 0, 3, 'Pending QC')], fs).remaining, null);
  assert.throws(() => calculate([], [sq(-170, 170)]), /antimeridian/);
});
test('Touching projected strips use common edges and one polygon without sliver holes', () => {
  const raster = {
    geo: { ProjectedCSTypeGeoKey: 32647 },
    fd: { ModelPixelScale: [0.5, 0.5, 0], ModelTiepoint: [0, 0, 0, 530000, 1400000, 0] },
  };
  const { features } = makeFootprint(
    raster,
    {
      rects: [
        [1, 0, 11, 1],
        [0, 1, 12, 2],
        [2, 2, 9, 3],
      ],
      pixels: 29,
    },
    {},
  );
  const out = calculate([], features);
  assert.equal(out.target.geometry.type, 'Polygon');
  assert.equal(out.target.geometry.coordinates.length, 1);
});
test('The offline worker actually contains the polygon library and processes duplicate jobs', () => {
  const ctx = { window: {} },
    state = {};
  runInNewContext(readFileSync(new URL('../assets/area-worker.js', import.meta.url), 'utf8'), ctx);
  state.self = state;
  state.postMessage = (x) => {
    state.msg = x;
  };
  runInNewContext(ctx.window.AREA_SOURCE, state);
  state.onmessage({ data: { props: p, features: [sq(0, 4)], records: [job('dup', 0, 2), job('copy', 0, 2)] } });
  assert.ok(!state.msg.error);
  near(state.msg.value.ratios[0], 0.5);
});
const files = [
  { name: 'a.tif', id: '11', capabilities: { canDownload: true } },
  { name: 'a.tif', id: '22', capabilities: { canDownload: false } },
  { name: 'SR-3.tiff', id: '33', capabilities: { canDownload: true } },
  { name: 'S1.tif', id: '44' },
  { name: 'SR-3.jpg', id: '55', size: 1111, capabilities: { canDownload: true } },
  { name: 'SR-4.tif', id: '66', mimeType: 'application/vnd.google-apps.shortcut' },
];
const index = tiffIndex(files),
  rec = (ref, id = 'SR-3') => ({ job: id, props: { ...p, archiveAsset: ref, jobId: id } });
test('No unsafe scene fallback, no ambiguous names, no folders URL, no shortcuts or inaccessible file guesses', () => {
  assert.equal(index.list.length, 4);
  for (let [name, state] of [
    ['a.tif', 'ambiguous'],
    ['11', 'ready'],
    ['https://drive.google.com/file/d/22/view', 'restricted'],
    ['44', 'unknown'],
    ['https://evil.example/file/d/11/view', 'missing'],
    ['https://drive.google.com/drive/folders/11', 'missing'],
    ['missing.tif', 'missing'],
  ])
    assert.equal(resolveAsset(rec(name), index).state, state);
  assert.equal(resolveAsset(rec('', 'S1'), index).state, 'unlinked');
  assert.equal(resolveAsset(rec('a.tif'), index, '11').file.id, '11');
  assert.equal(resolveAsset(rec(''), index).file.id, '33');
  assert.equal(archivePreview(rec(''), index).id, '55');
});
test('Only allow Google results for the selected file. Never trust links from record properties.', () => {
  const view = 'https://drive.google.com/file/d/11/view';
  for (let u of [
    'javascript:alert(1)',
    'https://drive.google.com.invalid/download?id=11',
    'https://drive.google.com/uc?id=22',
  ])
    assert.equal(archivePortalUrl({ ...files[0], webContentLink: u }, true), view);
  const u = 'https://drive.usercontent.google.com/download?id=11&export=download';
  assert.equal(archivePortalUrl({ ...files[0], webContentLink: u }, true), u);
});
test('Cache reuses unchanged records, removes deletions, bounds concurrency and does not commit partial failures', async () => {
  let active = 0,
    max = 0,
    reads = 0;
  let input = Array.from({ length: 13 }, (_, i) => ({
    id: String(i),
    name: i + '.geojson',
    version: 1,
    modifiedTime: '2025-01-01T00:00:00Z',
  }));
  const read = async (f) => {
    reads++;
    max = Math.max(max, ++active);
    await new Promise((r) => setTimeout(r, 2));
    active--;
    return [f.id];
  };
  const first = await fetchChanges(input, new Map(), read);
  assert.equal(max, 4);
  assert.equal(reads, 13);
  input.pop();
  input[0].version++;
  let second = await fetchChanges(input, first.cache, read);
  assert.equal(reads, 14);
  assert.equal(second.records.length, 12);
  assert.ok(!second.cache.has('12'));
  input[1].version++;
  await assert.rejects(
    fetchChanges(input, second.cache, async () => {
      throw Error('denied');
    }),
    /denied/,
  );
  assert.equal(JSON.parse(second.cache.get('1').stamp).at(-1), 1);
});
test('The exported crop valid count agrees with all-band QC, preserving legitimate zero DN', async () => {
  const values = Uint16Array.from([0, 1, 2, 5, 6, 99, 8, 9, 10, 14, 99, 16]);
  const r = {
    n: 3,
    w: 2,
    h: 2,
    geo: {},
    fd: { GDAL_NODATA: '99', BitsPerSample: [16, 16, 16], SampleFormat: [1, 1, 1], PhotometricInterpretation: 2 },
    im: { getGDALNoData: () => 99, readRasters: async () => values },
  };
  let crop = await cropTiff(r, 0, 0, 2, 2);
  assert.equal(crop.validPixels, 2);
  assert.equal((await scanValid(r)).pixels, crop.validPixels);
});
test('Five overlapping QC windows use the exact union of valid pixels, including explicit NoData', async () => {
  const w = 1050,
    h = 210;
  const r = {
    n: 1,
    w,
    h,
    geo: {},
    fd: { GDAL_NODATA: '0', BitsPerSample: [8], SampleFormat: [1], PhotometricInterpretation: 1 },
    im: {
      getGDALNoData: () => 0,
      readRasters: async ({ window: [x, y, X, Y] }) =>
        Uint8Array.from({ length: (X - x) * (Y - y) }, (_, i) =>
          (i % (X - x)) + x === 300 ? 0 : 1 + (((i + x + y) * 31) % 253),
        ),
    },
  };
  let crop = await cropTiff(r, 0, 0, w, h);
  const model = JSON.parse(readFileSync(new URL('../data/trained.json', import.meta.url), 'utf8'));
  const row = await evaluate(
    new File([crop.blob], 'sample.tif'),
    { bands: [1], cutoff: 1000, seed: 42, required: 2, thresholds: [5.5, 45, 40] },
    model,
  );
  assert.equal(row.samples.length, 5);
  assert.equal(row.pixels, (w - 1) * h);
  const xs = row.samples.map((s) => s.x);
  assert.equal(row.evaluatedValidPixels, (Math.max(...xs) + 1024 - Math.min(...xs) - 1) * h);
});
