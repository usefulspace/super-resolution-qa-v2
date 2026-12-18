// Analysis uses original WGS84 coordinates. Display projection is never used for area.
export function acqInstant(s) {
  const text = String(s ?? '').trim();
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/i.test(text)) return NaN;
  const day = new Date(text.slice(0, 10) + 'T00:00:00Z');
  return Number.isFinite(+day) && day.toISOString().slice(0, 10) === text.slice(0, 10) ? Date.parse(text) : NaN;
}
export function tagTake(a, b) {
  const key = (x) => String(x ?? '').trim();
  const t = acqInstant(a.acquisitionTime),
    u = acqInstant(b.acquisitionTime);
  if (Number.isFinite(t) && Number.isFinite(u) && t !== u) return 'other';
  if (
    !Number.isFinite(t) ||
    !Number.isFinite(u) ||
    !key(a.sceneId) ||
    !key(b.sceneId) ||
    !key(a.satellite) ||
    !key(b.satellite) ||
    [a.satellite, b.satellite].includes('Other')
  )
    return 'unknown';
  return key(a.sceneId) === key(b.sceneId) && key(a.satellite) === key(b.satellite) ? 'match' : 'other';
}
export function scanBounds(fs) {
  let x = Infinity,
    y = Infinity,
    X = -Infinity,
    Y = -Infinity;
  for (const f of fs) {
    const g = f.geometry;
    for (const poly of g.type === 'Polygon' ? [g.coordinates] : g.coordinates)
      for (const ring of poly)
        for (const v of ring) {
          x = Math.min(x, v[0]);
          y = Math.min(y, v[1]);
          X = Math.max(X, v[0]);
          Y = Math.max(Y, v[1]);
        }
  }
  return [x, y, X, Y];
}
export function bboxHit(a, b) {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}
export function sphereKm2(multi) {
  // Local origin avoids cancellation for small polygons. Holes subtract, independent of winding.
  const rad = Math.PI / 180,
    r = 6371.0088;
  const ringArea = (ring) => {
    let sum = 0,
      mid = Math.sin(ring[0][1] * rad);
    for (let i = 1; i < ring.length; i++) {
      let a = ring[i - 1],
        b = ring[i];
      sum += (b[0] - a[0]) * rad * (Math.sin(a[1] * rad) + Math.sin(b[1] * rad) - 2 * mid);
    }
    return Math.abs((sum * r * r) / 2);
  };
  return multi.reduce((n, poly) => n + poly.reduce((s, ring, i) => s + (i ? -1 : 1) * ringArea(ring), 0), 0);
}
export function planCoverage(input, lib) {
  const { features, props, records, exclude } = input;
  const selectedBox = scanBounds(features);
  if (selectedBox[2] - selectedBox[0] > 180) throw Error('Split the area at the antimeridian first.');
  const geometry = (multi) =>
    multi.length
      ? {
          type: 'Feature',
          properties: {},
          geometry:
            multi.length === 1
              ? { type: 'Polygon', coordinates: multi[0] }
              : { type: 'MultiPolygon', coordinates: multi },
        }
      : null;
  const merge = (polygons) => {
    if (!polygons.length) return [];
    let a = polygons;
    while (a.length > 48) {
      const batch = [];
      for (let i = 0; i < a.length; i += 48) batch.push(lib.union(...a.slice(i, i + 48)));
      a = batch;
    }
    return lib.union(...a);
  };
  const join = (fs) => merge(fs.map((f) => f.geometry.coordinates));
  const target = join(features),
    area = sphereKm2(target);
  if (!(area > 0)) throw Error('Empty or invalid footprint.');
  if(input.summary)return {area};
  const done = [],
    held = [],
    hits = [],
    others = [],
    unknown = [];
  for (const row of records) {
    if (row.job === exclude || !bboxHit(selectedBox, row.box || scanBounds(row.features))) continue;
    const take = tagTake(props, row.props);
    const recordBox = row.box || scanBounds(row.features);
    if (recordBox[2] - recordBox[0] > 180) throw Error('Split registry polygons at the antimeridian.');
    const polygons = join(row.features);
    const section = polygons.length ? lib.intersection(target, polygons) : [];
    const size = sphereKm2(section);
    if (!(size > 0)) continue;
    const item = { job: row.job, ratio: Math.min(size / area, 1) };
    if (take === 'other') {
      others.push(item);
      continue;
    }
    let key = ['QC Passed', 'QC Failed', 'Pending QC'].includes(row.props.status)
      ? 'done'
      : ['Reserved', 'Processing'].includes(row.props.status)
        ? 'held'
        : 'unknown';
    if (take === 'unknown' || key === 'unknown') {
      unknown.push(item);
      continue;
    }
    hits.push({ ...item, key });
    (key === 'done' ? done : held).push(section);
  }
  // Prior processed area takes precedence. Count active jobs only outside that union.
  const covered = merge(done),
    pending = merge(held);
  const active = covered.length && pending.length ? lib.difference(pending, covered) : pending;
  const exclusions = [covered, active].filter((x) => x.length);
  const rest = exclusions.length ? lib.difference(target, ...exclusions) : target;
  const areas = [covered, active, rest].map(sphereKm2);
  const sum = areas.reduce((a, n) => a + n, 0);
  if (!Number.isFinite(sum) || sum <= 0 || Math.abs(sum - area) > Math.max(area * 0.001, 1e-11))
    throw Error('Geometry check failed. Inspect the source polygons.');
  const valid = Number.isFinite(props.validAreaKm2) && props.validAreaKm2 > 0 ? props.validAreaKm2 : area;
  return {
    hits,
    others,
    unknown,
    base: valid,
    estimated: valid === area,
    ratios: areas.map((n) => n / sum),
    feature: geometry(covered),
    pending: geometry(active),
    remaining: geometry(rest),
    target: geometry(target),
  };
}
