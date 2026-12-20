import { read } from './raster.js';
import { coverage } from './coverage.js';
import { shapeContains } from './shapes.js';
import { validRule, validityPolicy } from './validity.js';
import { projectAOIPoint, supportedAOICRS } from './aoi.js';

// Count original pixels once. Keep only maximal, vertically merged runs, never a full raster mask.
const MAX_RUNS = 160000;
export async function scanValid(
  r,
  box = [0, 0, r.w, r.h],
  shape = null,
  collect = false,
  progress = () => {},
  windows = [],
) {
  const [x, y, w, h] = box;
  if (
    ![x, y, w, h].every(Number.isInteger) ||
    x < 0 ||
    y < 0 ||
    w < 1 ||
    h < 1 ||
    x + w > r.w ||
    y + h > r.h ||
    !Number.isSafeInteger(w * h)
  )
    throw Error('Invalid pixel window');
  if (r.hasInternalMask) throw Error('Internal TIFF mask not supported. Convert to explicit NoData or alpha first.');
  const c = coverage(r),
    policy=validityPolicy(r), ref=policy.refIndex,
    compact=ref!==null&&r.fd?.PlanarConfiguration===2,
    ok = compact ? (a,i)=>{const k=i*(policy.ai<0?1:2);return Number.isFinite(a[k])&&a[k]!==(policy.nd??0)&&(policy.ai<0||a[k+1]>0)} : validRule(r),
    bands = compact ? (policy.ai<0?[ref]:[ref,policy.ai]) : Array.from({ length: r.n }, (_, i) => i);
  if (w * r.n > 16 * 1024 * 1024) throw Error('One scanline exceeds the memory limit. Split into columns.');
  const step = Math.max(1, Math.min(512, Math.floor((8 * 1024 ** 2) / (w * r.n))));
  let pixels = 0,
    selectedPixels = 0,
    evaluated = 0,
    rects = [],
    active = new Map(),
    overflow = false;
  const circle = shape?.type === 'circle';
  let lastYield = performance.now();
  for (let row = 0; row < h; row += step) {
    const hh = Math.min(step, h - row),
      a = r.bitmap ? await bitmapValidity(r, x, y + row, w, hh) : await read(r, x, y + row, w, hh, bands);
    if (a.length !== w * hh * (r.bitmap ? 1 : bands.length)) throw Error('Incomplete TIFF window');
    for (let j = 0; j < hh; j++) {
      const yy = y + row + j,
        next = collect && !overflow ? new Map() : null;
      if(!shape&&!windows.length){
        const offset=j*w;
        selectedPixels+=w;
        if(!next){
          if(r.bitmap){for(let i=offset;i<offset+w;i++)if(a[i]>0)pixels++}
          else if(ref!==null&&policy.ai<0&&!compact){
            const nd=policy.nd??0;
            for(let k=offset*r.n+ref;k<(offset+w)*r.n;k+=r.n)if(a[k]!==nd&&Number.isFinite(a[k]))pixels++;
          }else for(let i=offset;i<offset+w;i++)if(ok(a,i))pixels++;
          continue;
        }
        if(!r.bitmap){
          let x1=0;
          const quickBand=ref!==null&&policy.ai<0&&Number.isFinite(policy.nd??0)&&[8,16].includes(r.fd?.BitsPerSample?.[0]);
          const stride=compact?1:r.n, origin=offset*stride+(compact?0:ref), missing=policy.nd??0;
          while(x1<w){
            if(quickBand){while(x1<w&&a[origin+x1*stride]===missing)x1++}else while(x1<w&&!ok(a,offset+x1))x1++;
            if(x1===w)break;
            const l=x1++;
            if(quickBand){while(x1<w&&a[origin+x1*stride]!==missing)x1++}else while(x1<w&&ok(a,offset+x1))x1++;
            pixels+=x1-l;
            if(overflow)continue;
            let rect=active.get(x+l);
            if(rect&&rect[2]===x+x1)rect[3]=yy+1;
            else{rect=[x+l,yy,x+x1,yy+1];rects.push(rect)}
            next.set(x+l,rect);
            if(rects.length>MAX_RUNS){overflow=true;rects=[];next.clear()}
          }
          active=next;continue;
        }
      }
      let start = -1;
      for (let k = 0; k <= w; k++) {
        const xx = x + k,
          i = j * w + k;
        const inside =
          k < w &&
          (!shape ||
            (circle
              ? (xx + 0.5 - shape.cx) ** 2 + (yy + 0.5 - shape.cy) ** 2 <= shape.radius ** 2
              : shapeContains(shape, xx + 0.5, yy + 0.5)));
        if (inside) selectedPixels++;
        if (inside && (r.bitmap ? a[i] > 0 : ok(a, i))) {
          pixels++;
          if (windows.length && windows.some((s) => xx >= s.x && xx < s.x + s.w && yy >= s.y && yy < s.y + s.h))
            evaluated++;
          if (start < 0) start = xx;
        } else if (start >= 0) {
          if (collect && !overflow) {
            let rect = active.get(start);
            if (!rect || rect[2] !== xx) {
              rect = [start, yy, xx, yy + 1];
              rects.push(rect);
            } else rect[3] = yy + 1;
            next.set(start, rect);
            if (rects.length > MAX_RUNS) {
              overflow = true;
              rects = [];
              next.clear();
            }
          }
          start = -1;
        }
      }
      active = next;
    }
    progress((row + hh) / h);
    if (collect && typeof document !== 'undefined' && performance.now() - lastYield > 50) {
      await new Promise((z) => setTimeout(z, 0));
      lastYield = performance.now();
    }
  }
  return {
    pixels,
    gridPixels: w * h,
    selectedPixels,
    outsidePixels: w * h - selectedPixels,
    noDataPixels: selectedPixels - pixels,
    areaKm2: c.pixelAreaM2 == null ? null : (pixels * c.pixelAreaM2) / 1e6,
    pixelAreaM2: c.pixelAreaM2,
    crs: c.crs,
    noDataRule: validityPolicy(r).rule,
    evaluatedValidPixels: windows.length ? evaluated : null,
    rects,
    overflow,
  };
}
async function bitmapValidity(r, x, y, w, h) {
  const c = new OffscreenCanvas(w, h),
    ctx = c.getContext('2d');
  ctx.drawImage(r.bitmap, x, y, w, h, 0, 0, w, h);
  let a = ctx.getImageData(0, 0, w, h).data,
    o = new Uint8Array(w * h);
  for (let i = 0; i < o.length; i++) o[i] = a[i * 4 + 3];
  return o;
}
export function pixelToLonLat(r, x, y) {
  let f = r.fd || {},
    g = r.geo || {},
    code = g.ProjectedCSTypeGeoKey || g.GeographicTypeGeoKey;
  if (!supportedAOICRS(code)) throw Error('Unsupported / missing CRS: WGS84, UTM WGS84 or Web Mercator required');
  let shift = g.GTRasterTypeGeoKey === 2 ? 0.5 : 0;
  x -= shift;
  y -= shift;
  let t = f.ModelTransformation,
    s = f.ModelPixelScale,
    p = f.ModelTiepoint,
    xy;
  if (t?.length >= 16) xy = [t[0] * x + t[1] * y + t[3], t[4] * x + t[5] * y + t[7]];
  else if (s?.length >= 2 && p?.length >= 6) xy = [p[3] + (x - p[0]) * s[0], p[4] - (y - p[1]) * s[1]];
  else throw Error('Missing affine georeferencing');
  return projectAOIPoint(xy, code, 4326);
}

// Cancel common edges in the integer source grid before projection. This retains holes,
// disconnected areas and diagonal contacts without lengthy repeated GeoJSON properties.
function signedTwice(ring) {
  const [x, y] = ring[0];
  let v = 0;
  for (let i = 1; i < ring.length; i++) {
    const [a, b] = ring[i - 1],
      [c, d] = ring[i];
    v += (a - x) * (d - y) - (b - y) * (c - x);
  }
  return v;
}
function maskPolygons(rects, pixels) {
  const adj = new Map();
  let unit = 1;
  for (const rect of rects) unit = Math.max(unit, rect[2] + 1);
  const xy = (id) => [id % unit, Math.floor(id / unit)];
  const connect = (a, b) => {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a).push(b);
  };
  for (let dim = 0; dim < 2; dim++) {
    const lines = new Map();
    function event(c, start, end, dir) {
      if (!lines.has(c)) lines.set(c, []);
      lines.get(c).push([start, dir], [end, -dir]);
    }
    for (const [x, y, X, Y] of rects) {
      if (dim) {
        event(x, y, Y, -1);
        event(X, y, Y, 1);
      } else {
        event(y, x, X, 1);
        event(Y, x, X, -1);
      }
    }
    for (const [c, items] of lines) {
      items.sort((u, v) => u[0] - v[0]);
      let dir = 0,
        prev = 0;
      for (const [pos, change] of items) {
        if (dir && pos !== prev) {
          const a = dim ? prev * unit + c : c * unit + prev,
            b = dim ? pos * unit + c : c * unit + pos;
          if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || Math.abs(dir) !== 1)
            throw Error('Invalid pixel boundary');
          dir > 0 ? connect(a, b) : connect(b, a);
        }
        dir += change;
        prev = pos;
      }
    }
  }
  const outer = [],
    holes = [];
  let sum = 0;
  function emit(ids) {
    const pts = ids.map(xy),
      ring = pts.filter(([x, y], i) => {
        const a = pts[(i + pts.length - 1) % pts.length],
          b = pts[(i + 1) % pts.length];
        return !((a[0] === x && b[0] === x) || (a[1] === y && b[1] === y));
      });
    ring.push(ring[0]);
    const area = signedTwice(ring);
    if (!area) throw Error('Invalid empty boundary');
    sum += area;
    if (area > 0) {
      const box = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [x, y] of ring) {
        box[0] = Math.min(x, box[0]);
        box[1] = Math.min(y, box[1]);
        box[2] = Math.max(x, box[2]);
        box[3] = Math.max(y, box[3]);
      }
      outer.push({ poly: [ring], area, box });
    } else holes.push(ring);
  }
  // At a corner shared only at one point, turn right to keep 4-connected components separate.
  // Split repeated vertices on the same walk to keep each linear ring simple.
  for (const first of adj.keys()) {
    while (adj.has(first)) {
      let id = first,
        previous = null;
      const seen = new Map(),
        path = [];
      while (true) {
        if (seen.has(id)) {
          const loop = path.splice(seen.get(id));
          emit(loop);
          for (const p of loop) seen.delete(p);
          if (!path.length) break;
        }
        const out = adj.get(id);
        if (!out?.length) throw Error('Open pixel boundary');
        seen.set(id, path.length);
        path.push(id);
        let n = 0;
        if (out.length > 1 && previous !== null) {
          const [x, y] = xy(id),
            [a, b] = xy(previous),
            [c, d] = xy(out[0]);
          if ((x - a) * (d - y) - (y - b) * (c - x) < 0) n = 1;
        }
        previous = id;
        id = out.splice(n, 1)[0];
        if (!out.length) adj.delete(previous);
      }
    }
  }
  if (sum !== pixels * 2 || !outer.length)
    throw Error('Pixel area check failed. No approximate footprint was exported.');
  outer.sort((a, b) => a.area - b.area);
  let work = 0;
  for (const hole of holes) {
    const [[x, y], [X, Y]] = hole;
    const u = (x + X) / 2 + Math.sign(Y - y) * 0.25,
      v = (y + Y) / 2 - Math.sign(X - x) * 0.25;
    let assigned = false;
    for (const { box, poly } of outer) {
      if (++work > 50000000) throw Error('Complex mask. Split into smaller areas.');
      if (u < box[0] || u > box[2] || v < box[1] || v > box[3]) continue;
      const ring = poly[0];
      let inside = false;
      work += ring.length;
      for (let i = 1; i < ring.length; i++) {
        if (ring[i - 1][1] > v !== ring[i][1] > v && u < ring[i][0]) inside = !inside;
      }
      if (inside) {
        poly.push(hole);
        assigned = true;
        break;
      }
    }
    if (!assigned) throw Error('Unmatched interior NoData boundary');
  }
  return outer.map((o) => o.poly);
}
export function makeFootprint(r, scan, props = {}) {
  if (scan.overflow)
    throw Error('Complex footprint (>160,000 pixel runs). Split into smaller areas. Pixel counts remain exact.');
  if (!scan.rects.length) throw Error('No valid pixels. Check NoData or choose another area.');
  const grid = maskPolygons(scan.rects, scan.pixels);
  let vertices = 0,
    minLon = Infinity,
    maxLon = -Infinity;
  const polygons = grid.map((poly) =>
    poly.map((ring, j) => {
      const ll = [];
      for (let i = 1; i < ring.length; i++) {
        const [x, y] = ring[i - 1],
          [X, Y] = ring[i];
        const parts = Math.ceil(Math.max(Math.abs(X - x), Math.abs(Y - y)) / 256);
        for (let k = 0; k < parts; k++) {
          if (++vertices > 600000) throw Error('Footprint has over 600,000 vertices. Split into smaller areas.');
          const p = pixelToLonLat(r, x + ((X - x) * k) / parts, y + ((Y - y) * k) / parts);
          if (!p.every(Number.isFinite) || Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90)
            throw Error('Invalid longitude or latitude. Check CRS.');
          minLon = Math.min(minLon, p[0]);
          maxLon = Math.max(maxLon, p[0]);
          ll.push(p.map((t) => +t.toFixed(11)));
        }
      }
      ll.push(ll[0]);
      const area = signedTwice(ll);
      if (!area) throw Error('Degenerate projection. Check georeferencing.');
      if (area > 0 !== (j === 0)) ll.reverse();
      return ll;
    }),
  );
  if (maxLon - minLon > 180) throw Error('Split the area at the antimeridian first.');
  const geometry =
    polygons.length === 1
      ? { type: 'Polygon', coordinates: polygons[0] }
      : { type: 'MultiPolygon', coordinates: polygons };
  const properties = {
    ...props,
    gridPixels: scan.gridPixels,
    selectedPixels: scan.selectedPixels,
    noDataPixels: scan.noDataPixels,
    outsidePixels: scan.outsidePixels,
    noDataRule: scan.noDataRule,
    validPixels: scan.pixels,
    validAreaKm2: scan.areaKm2,
    pixelAreaM2: scan.pixelAreaM2,
    sourceEPSG: scan.crs,
    grossAreaKm2:scan.pixelAreaM2==null?null:scan.gridPixels*scan.pixelAreaM2/1e6, footprintMethod: 'valid-pixel-edges',
    pixelCountVerified: true,
  };
  return { type: 'FeatureCollection', features: [{ type: 'Feature', properties, geometry }] };
}

// A planning envelope only. Sample midpoints and split when a side bends
// or a row changes between empty and occupied.
export async function adaptiveEnvelope(r, box, props, progress=()=>{}) {
  if(r.hasInternalMask) throw Error('Internal mask unsupported. Convert to alpha or explicit NoData.');
  const [x,y,w,h]=box, policy=validityPolicy(r), ok=validRule(r);
  if(w*r.n>16777216) throw Error('Scanline too wide. Split the scene.');
  const bands=Array.from({length:r.n},(_,i)=>i), memo=new Map();
  let gaps=false;
  async function edge(j){
    if(memo.has(j))return memo.get(j);
    const a=await read(r,x,y+j,w,1,bands);
    let l=0,u=w;
    while(l<u&&!ok(a,l))l++;
    while(u>l&&!ok(a,u-1))u--;
    if(!gaps)for(let i=l+1;i<u-1;i++)if(!ok(a,i)){gaps=true;break}
    const v=l<u?[x+l,x+u]:null;
    memo.set(j,v);return v;
  }
  async function refine(a,b){
    if(b-a<2)return;
    const m=Math.floor((a+b)/2), A=await edge(a), M=await edge(m), B=await edge(b);
    if(!A&&!B&&!M)return;
    if(A&&B&&M&&M.every((v,i)=>Math.abs(v-A[i]-(B[i]-A[i])*(m-a)/(b-a))<=1))return;
    await refine(a,m);await refine(m,b);
  }
  const step=Math.max(2,Math.min(200,Math.ceil(h/32)));
  await edge(0);
  for(let a=0;a<h-1;a+=step){
    const b=Math.min(h-1,a+step);
    await edge(b);await refine(a,b); progress(b/h);
  }
  const nodes=[...memo].sort((a,b)=>a[0]-b[0]);
  const rects=[];let pixels=0;
  function add(j,l,u){
    const prev=rects.at(-1);
    if(prev&&prev[0]===l&&prev[2]===u&&prev[3]===y+j)prev[3]++;
    else rects.push([l,y+j,u,y+j+1]);
    pixels+=u-l;
    if(rects.length>160000)throw Error('Complex outline. Split into smaller AOIs.');
  }
  for(let i=0;i<nodes.length;i++){
    const [a,A]=nodes[i];if(!A)continue;
    add(a,...A);
    const next=nodes[i+1];if(!next||!next[1])continue;
    const [b,B]=next;
    for(let j=a+1;j<b;j++)add(j,...A.map((v,k)=>Math.round(v+(B[k]-v)*(j-a)/(b-a))));
  }
  if(!pixels)throw Error('No data on sampled rows. Try Exact / ไม่พบข้อมูลในแถวตัวอย่าง ลองใช้ Exact');
  const c=coverage(r), area=c.pixelAreaM2;
  const fc=makeFootprint(r,{rects,pixels},{});
  fc.features[0].properties={
    sourceFilename:r.file.name,sceneId:props.sceneId,satellite:props.satellite,acquisitionTime:props.acquisitionTime,
    cropPixelWindow:box,footprintMethod:'adaptive-row-envelope',planningOnly:true,pixelCountVerified:false,
    metadataVerified:false,validPixels:null,validAreaKm2:null,estimatedPixels:pixels,
    estimatedAreaKm2:area==null?null:pixels*area/1e6,grossAreaKm2:area==null?null:w*h*area/1e6,
    noDataRule:policy.rule,sampledRows:memo.size,sourceEPSG:c.crs,internalGapsObserved:gaps};
  return fc;
}
