'use strict';
// Native TIFF reader: classic/BigTIFF, tiled/stripped, unsigned/signed 8/16-bit,
// LZW (TIFF early change), none, Deflate, horizontal predictor. Local Blob reads.
const TYPES = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
  13: 4,
  16: 8,
  17: 8,
  18: 8,
};
const NAMES = {
  254: 'NewSubfileType',
  256: 'ImageWidth',
  257: 'ImageLength',
  258: 'BitsPerSample',
  259: 'Compression',
  262: 'PhotometricInterpretation',
  273: 'StripOffsets',
  277: 'SamplesPerPixel',
  278: 'RowsPerStrip',
  279: 'StripByteCounts',
  284: 'PlanarConfiguration',
  317: 'Predictor',
  322: 'TileWidth',
  323: 'TileLength',
  324: 'TileOffsets',
  325: 'TileByteCounts',
  338: 'ExtraSamples',
  339: 'SampleFormat',
  33550: 'ModelPixelScale',
  33922: 'ModelTiepoint',
  34264: 'ModelTransformation',
  34735: 'GeoKeyDirectory',
  34736: 'GeoDoubleParams',
  34737: 'GeoAsciiParams',
  42113: 'GDAL_NODATA',
  340: 'SMinSampleValue',
  341: 'SMaxSampleValue',
};
const ARR = new Set([258, 273, 279, 324, 325, 338, 339, 340, 341, 33550, 33922, 34264, 34735, 34736]);
function lzw(input, expected) {
  let pos = 0,
    bits = 9,
    next = 258,
    prev = -1,
    out = new Uint8Array(expected),
    oi = 0,
    prefix = new Int16Array(4096),
    suffix = new Uint8Array(4096),
    stack = new Uint8Array(4097);
  function code() {
    if (pos + bits > input.length * 8) return -1;
    let c = 0;
    for (let i = 0; i < bits; i++, pos++) c = (c << 1) | ((input[pos >> 3] >> (7 - (pos & 7))) & 1);
    return c;
  }
  function emit(c) {
    let n = 0;
    while (c >= 258) {
      if (c >= next || n >= 4096) throw Error('Invalid LZW chain');
      stack[n++] = suffix[c];
      c = prefix[c];
    }
    if (c > 255 || c < 0) throw Error('Invalid LZW literal');
    stack[n++] = c;
    let first = c;
    while (n) {
      if (oi >= out.length) throw Error('LZW block too long');
      out[oi++] = stack[--n];
    }
    return first;
  }
  while (oi < expected) {
    let c = code();
    if (c < 0 || c === 257) break;
    if (c === 256) {
      bits = 9;
      next = 258;
      prev = -1;
      continue;
    }
    let first;
    if (c === next && prev >= 0) {
      first = emit(prev);
      if (oi >= expected) throw Error('LZW special code overflow');
      out[oi++] = first;
    } else first = emit(c);
    if (prev >= 0 && next < 4096) {
      prefix[next] = prev;
      suffix[next] = first;
      next++;
      if (next === (1 << bits) - 1 && bits < 12) bits++;
    }
    prev = c;
  }
  if (oi !== expected) throw Error('Incomplete LZW decoded block (' + oi + '/' + expected + ')');
  return out;
}
async function fromBlob(blob, options = {}) {
  async function buf(off, n) {
    if (!Number.isSafeInteger(off) || off < 0 || off + n > blob.size) throw Error('TIFF offset outside file');
    return new DataView(await blob.slice(off, off + n).arrayBuffer());
  }
  let h = await buf(0, 16),
    le = h.getUint8(0) === 73 && h.getUint8(1) === 73,
    be = h.getUint8(0) === 77 && h.getUint8(1) === 77;
  if (!le && !be) throw Error('Invalid TIFF byte order');
  let magic = h.getUint16(2, le),
    big = magic === 43;
  if (magic !== 42 && !big) throw Error('Invalid TIFF magic');
  if (big && (h.getUint16(4, le) !== 8 || h.getUint16(6, le) !== 0)) throw Error('Unsupported BigTIFF offset size');
  const u64 = (v, p) => {
    let n = Number(v.getBigUint64(p, le));
    if (!Number.isSafeInteger(n)) throw Error('TIFF offset exceeds JS safe integer');
    return n;
  };
  const offset = (v, p) => (big ? u64(v, p) : v.getUint32(p, le));
  let ifd = offset(h, big ? 8 : 4),
    images = [],
    seen = new Set();
  while (ifd && images.length < 64) {
    if (seen.has(ifd)) throw Error('Circular TIFF IFD');
    seen.add(ifd);
    let count = big ? u64(await buf(ifd, 8), 0) : (await buf(ifd, 2)).getUint16(0, le);
    if (count > 4096) throw Error('Too many TIFF tags');
    let countBytes = big ? 8 : 2,
      entryBytes = big ? 20 : 12,
      inline = big ? 8 : 4,
      table = await buf(ifd + countBytes, count * entryBytes + inline),
      fd = {};
    for (let i = 0; i < count; i++) {
      let p = i * entryBytes,
        tag = table.getUint16(p, le),
        type = table.getUint16(p + 2, le),
        c = big ? u64(table, p + 4) : table.getUint32(p + 4, le);
      if (!NAMES[tag] || !TYPES[type]) continue;
      let size = c * TYPES[type],
        vp = p + (big ? 12 : 8);
      if (options.preview && c > 300000) throw Error('LAYOUT');
      if (size > 64 * 1024 ** 2) throw Error('Excessive TIFF tag');
      let v, at;
      if (size <= inline) {
        v = table;
        at = vp;
      } else {
        v = await buf(offset(table, vp), size);
        at = 0;
      }
      let values = [];
      for (let j = 0; j < c; j++) {
        let k = at + j * TYPES[type],
          n;
        switch (type) {
          case 1:
          case 2:
          case 7:
            n = v.getUint8(k);
            break;
          case 3:
            n = v.getUint16(k, le);
            break;
          case 4:
          case 13:
            n = v.getUint32(k, le);
            break;
          case 6:
            n = v.getInt8(k);
            break;
          case 8:
            n = v.getInt16(k, le);
            break;
          case 9:
            n = v.getInt32(k, le);
            break;
          case 11:
            n = v.getFloat32(k, le);
            break;
          case 12:
            n = v.getFloat64(k, le);
            break;
          case 16:
          case 18:
            n = u64(v, k);
            break;
          case 17:
            n = Number(v.getBigInt64(k, le));
            break;
          case 5:
            n = v.getUint32(k, le) / v.getUint32(k + 4, le);
            break;
          case 10:
            n = v.getInt32(k, le) / v.getInt32(k + 4, le);
            break;
          default:
            continue;
        }
        values.push(n);
      }
      fd[NAMES[tag]] =
        type === 2 ? new TextDecoder().decode(Uint8Array.from(values)) : ARR.has(tag) ? values : values[0];
    }
    images.push(makeImage(fd));
    ifd = offset(table, count * entryBytes);
  }
  function makeImage(fd) {
    let w = fd.ImageWidth,
      h = fd.ImageLength,
      n = fd.SamplesPerPixel || 1,
      bits = fd.BitsPerSample || [1],
      fmt = fd.SampleFormat || [1],
      b = bits[0] / 8;
    let tiled = !!fd.TileOffsets,
      tw = tiled ? fd.TileWidth : w,
      th = tiled ? fd.TileLength : Math.min(fd.RowsPerStrip || h, h),
      offsets = tiled ? fd.TileOffsets : fd.StripOffsets,
      counts = tiled ? fd.TileByteCounts : fd.StripByteCounts,
      planar = fd.PlanarConfiguration || 1,
      nx = Math.ceil(w / tw),
      ny = Math.ceil(h / th),
      geo = {};
    let gd = fd.GeoKeyDirectory || [],
      map = {
        1024: 'GTModelTypeGeoKey',
        1025: 'GTRasterTypeGeoKey',
        2048: 'GeographicTypeGeoKey',
        3072: 'ProjectedCSTypeGeoKey',
        3076: 'ProjLinearUnitsGeoKey',
      };
    for (let i = 4; i + 3 < gd.length; i += 4) if (map[gd[i]] && gd[i + 1] === 0) geo[map[gd[i]]] = gd[i + 3];
    let cache = new Map(),
      cacheBytes = 0;
    async function tile(tx, ty, band) {
      let idx = ty * nx + tx + (planar === 2 ? band * nx * ny : 0);
      if (cache.has(idx)) return cache.get(idx);
      let bh = tiled ? th : Math.min(th, h - ty * th),
        c = planar === 2 ? 1 : n,
        expected = tw * bh * c * b;
      if (
        options.preview &&
        (!Number.isSafeInteger(counts[idx]) ||
          counts[idx] < 1 ||
          counts[idx] > 64 * 1024 ** 2 ||
          !Number.isSafeInteger(offsets[idx]) ||
          offsets[idx] + counts[idx] > blob.size)
      )
        throw Error('BLOCK');
      if (expected > 256 * 1024 ** 2) throw Error('TIFF strip/tile exceeds browser safety limit');
      if (
        !Number.isSafeInteger(expected) ||
        !Number.isSafeInteger(offsets[idx]) ||
        offsets[idx] < 1 ||
        !Number.isSafeInteger(counts[idx]) ||
        counts[idx] < 1 ||
        counts[idx] > 268435456 ||
        offsets[idx] + counts[idx] > blob.size
      )
        throw Error('Invalid or oversized TIFF block');
      let bytes = new Uint8Array(await blob.slice(offsets[idx], offsets[idx] + counts[idx]).arrayBuffer()),
        compression = fd.Compression || 1;
      if (compression === 5) bytes = lzw(bytes, expected);
      else if (compression === 8 || compression === 32946) {
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
        {
          const reader = stream.getReader(),
            out = new Uint8Array(expected);
          let pos = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (pos + value.length > expected) {
              await reader.cancel();
              throw Error('BLOCK');
            }
            out.set(value, pos);
            pos += value.length;
          }
          bytes = out.subarray(0, pos);
        }
      } else if (compression === 32773) {
        let out = new Uint8Array(expected),
          i = 0,
          j = 0;
        while (i < bytes.length && j < expected) {
          let k = (bytes[i++] << 24) >> 24;
          if (k >= 0) {
            let n = k + 1;
            if (i + n > bytes.length || j + n > expected) throw Error('Invalid PackBits');
            out.set(bytes.subarray(i, i + n), j);
            i += n;
            j += n;
          } else if (k !== -128) {
            let n = 1 - k;
            if (i >= bytes.length || j + n > expected) throw Error('Invalid PackBits');
            out.fill(bytes[i++], j, j + n);
            j += n;
          }
        }
        if (j !== expected) throw Error('Incomplete PackBits');
        bytes = out;
      } else if (compression !== 1) throw Error('Unsupported TIFF compression ' + compression);
      if (bytes.length < expected) throw Error('Truncated TIFF tile');
      let data =
          b === 1
            ? new Uint8Array(tw * bh * c)
            : fmt[0] === 2
              ? new Int16Array(tw * bh * c)
              : new Uint16Array(tw * bh * c),
        dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i < data.length; i++)
        data[i] = b === 1 ? dv.getUint8(i) : fmt[0] === 2 ? dv.getInt16(i * 2, le) : dv.getUint16(i * 2, le);
      if (fd.Predictor === 2) {
        for (let y = 0; y < bh; y++) for (let i = c; i < tw * c; i++) data[y * tw * c + i] += data[y * tw * c + i - c];
      } else if ((fd.Predictor || 1) !== 1) throw Error('Unsupported TIFF predictor');
      while (
        cache.size &&
        (cache.size >= (options.preview ? 1 : 128) || cacheBytes + data.byteLength > 48 * 1024 ** 2)
      ) {
        const old = cache.keys().next().value;
        cacheBytes -= cache.get(old).byteLength;
        cache.delete(old);
      }
      cacheBytes += data.byteLength;
      cache.set(idx, data);
      return data;
    }
    return {
      littleEndian: le,
      bigTIFF: big,
      getWidth: () => w,
      getHeight: () => h,
      getSamplesPerPixel: () => n,
      getFileDirectory: () => fd,
      getGeoKeys: () => geo,
      getGDALNoData: () => (fd.GDAL_NODATA == null ? null : Number(fd.GDAL_NODATA.replace(/\0/g, ''))),
      readRasters: async ({
        window = [0, 0, w, h],
        samples = Array.from({ length: n }, (_, i) => i),
        width = window[2] - window[0],
        height = window[3] - window[1],
      }) => {
        if (
          ![1, 2].includes(b) ||
          !bits.every((x) => x === b * 8) ||
          !fmt.every((x) => x === fmt[0] && (x === 1 || x === 2)) ||
          ![1, 2].includes(planar) ||
          !offsets ||
          !counts
        )
          throw Error('Unsupported TIFF band layout or sample format');
        if (b === 1 && fmt[0] === 2) throw Error('Signed 8-bit TIFF unsupported');
        let [x0, y0, x1, y1] = window;
        if (x0 < 0 || y0 < 0 || x1 > w || y1 > h || x1 <= x0 || y1 <= y0) throw Error('Invalid raster window');
        if (
          ![width, height, n, tw, th, w, h].every((v) => Number.isSafeInteger(v) && v > 0) ||
          !window.every(Number.isInteger) ||
          samples.some((v) => !Number.isInteger(v) || v < 0 || v >= n)
        )
          throw Error('Invalid TIFF dimensions or band selection');
        const Typed = b === 1 ? Uint8Array : fmt[0] === 2 ? Int16Array : Uint16Array;
        // Coalesce consecutive raw strips, including one-row THEOS products. Read subsets
        // of long uncompressed strips without allocating their full decoded size.
        if (
          !options.preview &&
          !tiled &&
          planar === 1 &&
          (fd.Compression ?? 1) === 1 &&
          (fd.Predictor ?? 1) === 1 &&
          (b === 1 || le === (new Uint8Array(Uint16Array.of(1).buffer)[0] === 1))
        ) {
          const rowBytes = w * n * b,
            rowSize = width * n * b,
            all = samples.length === n && samples.every((v, i) => v === i);
          const native = width === x1 - x0 && height === y1 - y0;
          const aligned = all && native && x0 === 0 && width === w;
          let dest = null;
          const lineAt = (sy) => {
            const id = Math.floor(sy / th),
              offset = offsets[id],
              size = counts[id],
              rel = (sy % th) * rowBytes;
            if (
              !Number.isSafeInteger(offset) ||
              offset < 1 ||
              !Number.isSafeInteger(size) ||
              rel + rowBytes > size ||
              offset + size > blob.size
            )
              throw Error('Invalid TIFF strip bounds');
            return offset + rel;
          };
          for (let dy = 0; dy < height; ) {
            const sy = y0 + Math.floor(((dy + 0.5) * (y1 - y0)) / height);
            let first = lineAt(sy) + x0 * n * b,
              last = first + (x1 - x0) * n * b,
              rows = 1;
            if (native && (width * 3 >= w || w <= 4096)) {
              while (
                dy + rows < height &&
                last + rowBytes - first <= 16 * 1024 ** 2 &&
                lineAt(sy + rows) + x0 * n * b === first + rows * rowBytes
              ) {
                last += rowBytes;
                rows++;
              }
            }
            const block = new Typed((await buf(first, last - first)).buffer);
            if (block.byteLength !== last - first) throw Error('Truncated TIFF strip');
            if (aligned && dy === 0 && rows === height) return block;
            dest ??= new Typed(width * height * samples.length);
            for (let q = 0; q < rows; q++) {
              const base = q * w * n,
                target = (dy + q) * width * samples.length;
              if (native && all) dest.set(block.subarray(base, base + rowSize / b), target);
              else
                for (let i = 0; i < width; i++) {
                  const k = base + Math.floor(((i + 0.5) * (x1 - x0)) / width) * n;
                  for (let j = 0; j < samples.length; j++)
                    dest[target + i * samples.length + j] = block[k + samples[j]];
                }
            }
            dy += rows;
          }
          return dest;
        }
        let out =
          b === 1
            ? new Uint8Array(width * height * samples.length)
            : fmt[0] === 2
              ? new Int16Array(width * height * samples.length)
              : new Uint16Array(width * height * samples.length);
        // Group output columns/rows by tile and decode each intersecting tile once.
        let groupsX = new Map(),
          groupsY = new Map();
        for (let x = 0; x < width; x++) {
          let sx = x0 + Math.min(x1 - x0 - 1, Math.floor(((x + 0.5) * (x1 - x0)) / width)),
            tx = Math.floor(sx / tw);
          if (!groupsX.has(tx)) groupsX.set(tx, []);
          groupsX.get(tx).push([x, sx % tw]);
        }
        for (let y = 0; y < height; y++) {
          let sy = y0 + Math.min(y1 - y0 - 1, Math.floor(((y + 0.5) * (y1 - y0)) / height)),
            ty = Math.floor(sy / th);
          if (!groupsY.has(ty)) groupsY.set(ty, []);
          groupsY.get(ty).push([y, sy % th]);
        }
        for (let [ty, ys] of groupsY)
          for (let [tx, xs] of groupsX) {
            if (planar === 1) {
              let d = await tile(tx, ty, 0);
              for (let [y, sy] of ys)
                for (let [x, sx] of xs) {
                  let off = (sy * tw + sx) * n,
                    di = (y * width + x) * samples.length;
                  for (let j = 0; j < samples.length; j++) out[di + j] = d[off + samples[j]];
                }
            } else
              for (let j = 0; j < samples.length; j++) {
                let d = await tile(tx, ty, samples[j]);
                for (let [y, sy] of ys)
                  for (let [x, sx] of xs) out[(y * width + x) * samples.length + j] = d[sy * tw + sx];
              }
          }
        return out;
      },
    };
  }
  return {
    getImage: async (i = 0) => {
      if (!images[i]) throw Error('TIFF image not found');
      return images[i];
    },
    getImageCount: async () => images.length,
  };
}

// Original raster pixel coordinates, evaluated at pixel centres.
function shapeBounds(s){
 if(s.type==='aoi')return s.bounds.slice();
 let p=s.type==='circle'?[[s.cx-s.radius,s.cy-s.radius],[s.cx+s.radius,s.cy+s.radius]]:s.points;
 let xs=p.map(v=>v[0]),ys=p.map(v=>v[1]),x=Math.floor(Math.min(...xs)),y=Math.floor(Math.min(...ys)),xe=Math.ceil(Math.max(...xs)),ye=Math.ceil(Math.max(...ys));return [x,y,xe-x,ye-y];
}
function shapeArea(s){
 if(s.type==='aoi')return null; // imported union area is only counted during mask export
 if(s.type==='circle')return Math.PI*s.radius*s.radius;
 return Math.abs(s.points.reduce((a,p,i)=>{let q=s.points[(i+1)%s.points.length];return a+p[0]*q[1]-p[1]*q[0]},0))/2;
}
const aoiScanCache=new WeakMap();
function aoiIntervals(s,y){let cache=aoiScanCache.get(s);if(cache?.y===y)return cache.intervals;let intervals=[];for(const poly of s.polygons){let cross=[];for(const r of poly)for(let i=0,j=r.length-1;i<r.length;j=i++){let [a,b]=r[i],[c,d]=r[j];if((b>y)!==(d>y))cross.push((c-a)*(y-b)/(d-b)+a)}cross.sort((a,b)=>a-b);for(let i=0;i+1<cross.length;i+=2)intervals.push([cross[i],cross[i+1]])}intervals.sort((a,b)=>a[0]-b[0]);let merged=[];for(const v of intervals){let last=merged.at(-1);if(last&&v[0]<=last[1])last[1]=Math.max(last[1],v[1]);else merged.push(v)}aoiScanCache.set(s,{y,intervals:merged});return merged}
function aoiHasPixels(s){let [x,y,w,h]=s.bounds;for(let row=y;row<y+h;row++){if(aoiIntervals(s,row+.5).some(([a,b])=>Math.max(x,Math.ceil(a-.5))<Math.min(x+w,Math.ceil(b-.5))))return true}return false}
function shapeContains(s,x,y){
 if(s.type==='aoi'){const a=aoiIntervals(s,y);let l=0,h=a.length;while(l<h){let m=(l+h)>>1;if(a[m][1]<=x)l=m+1;else h=m}return l<a.length&&a[l][0]<=x&&x<a[l][1]}
 if(s.type==='circle')return (x-s.cx)**2+(y-s.cy)**2<=s.radius**2;
 let inside=false,p=s.points;for(let i=0,j=p.length-1;i<p.length;j=i++){let [a,b]=p[i],[c,d]=p[j];if((b>y)!==(d>y)&&x<(c-a)*(y-b)/(d-b)+a)inside=!inside}return inside;
}
function validPolygon(p){
 if(p.length<3||p.length>500||p.some(v=>!v.every(Number.isFinite))||new Set(p.map(v=>v.join(','))).size!==p.length||shapeArea({type:'polygon',points:p})<=0)return false;
 const orient=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
 const on=(a,b,c)=>Math.min(a[0],b[0])<=c[0]&&c[0]<=Math.max(a[0],b[0])&&Math.min(a[1],b[1])<=c[1]&&c[1]<=Math.max(a[1],b[1]);
 for(let i=0;i<p.length;i++)for(let j=i+1;j<p.length;j++){if(j===i+1||(i===0&&j===p.length-1))continue;let a=p[i],b=p[(i+1)%p.length],c=p[j],d=p[(j+1)%p.length],u=orient(a,b,c),v=orient(a,b,d),w=orient(c,d,a),z=orient(c,d,b);if((u*v<0&&w*z<0)||(!u&&on(a,b,c))||(!v&&on(a,b,d))||(!w&&on(c,d,a))||(!z&&on(c,d,b)))return false}return true;
}

// A DN is a raw sample. Never infer the mask from preview colour, stretch or only the displayed RGB.
function validityPolicy(r, mode = r.noDataMode || 'theos') {
  const extra = Array.from(r.fd?.ExtraSamples || []);
  const alpha = extra.findIndex((v) => v === 1 || v === 2);
  const ai = alpha < 0 ? -1 : r.n - extra.length + alpha;
  if (alpha >= 0 && (ai < 0 || r.n < 2)) throw Error('Invalid alpha band');
  const nd = r.im?.getGDALNoData?.() ?? null;
  if (r.fd?.GDAL_NODATA !== undefined && (nd === null || (Number.isNaN(nd) && !/nan/i.test(String(r.fd.GDAL_NODATA)))))
    throw Error('Unrecognized NoData');
  // A nonzero sentinel prescribed by the product takes priority.
  const ref = !r.bitmap && /^single:(\d+)$/.exec(mode);
  const refIndex = ref ? +ref[1]-1 : null;
  if(ref && (refIndex<0||refIndex>=r.n||refIndex===ai))throw Error('Invalid reference band. Choose an existing data band.');
  const zero = (mode === 'theos' || !!ref) && (nd === null || nd === 0);
  const rule = r.bitmap
    ? 'bitmap-alpha'
    : zero
      ? 'all-data-bands-zero'
      : nd === null
        ? 'metadata-only'
        : 'any-band-equals-' + nd;
  return { nd, ai, zero, rule:ref?'band-'+(1+refIndex)+'-exclude-'+(nd??0):rule, mode, refIndex };
}
function validRule(r, mode) {
  const { nd, ai, zero, refIndex } = validityPolicy(r, mode);
  if(refIndex!==null)return (a,i)=>{const k=i*r.n,v=a[k+refIndex];return Number.isFinite(v)&&v!==(nd??0)&&(ai<0||a[k+ai]>0)};
  const n = r.n;
  if (
    zero &&
    ai === -1 &&
    r.fd?.BitsPerSample?.every((b) => b === 8 || b === 16) &&
    (!r.fd.SampleFormat || r.fd.SampleFormat.every((f) => f === 1 || f === 2))
  ) {
    // The TIFF reader provides integer arrays only. Use all bands, including undefined extras (e.g. NIR).
    if (n === 4)
      return (a, i) => {
        const k = i * 4;
        return (a[k] | a[k + 1] | a[k + 2] | a[k + 3]) !== 0;
      };
    if (n === 3)
      return (a, i) => {
        const k = i * 3;
        return (a[k] | a[k + 1] | a[k + 2]) !== 0;
      };
    if (n === 1) return (a, i) => a[i] !== 0;
  }
  return (a, i) => {
    let keep = !zero;
    for (let j = 0; j < n; j++) {
      const v = a[i * n + j];
      if (!Number.isFinite(v)) return false;
      if (j === ai) {
        if (v <= 0) return false;
        continue;
      }
      if (!zero && nd !== null && v === nd) return false;
      if (v !== 0) keep = true;
    }
    return keep;
  };
}




const TIFF = /\.tiff?$/i;
async function openRaster(file) {
  if (TIFF.test(file.name)) {
    let t = await fromBlob(file),
      im = await t.getImage();
    let hasInternalMask = false;
    for (let i = 1; i < (await t.getImageCount()); i++) {
      if ((await t.getImage(i)).getFileDirectory().NewSubfileType & 4) hasInternalMask = true;
    }
    return {
      im,
      hasInternalMask,
      w: im.getWidth(),
      h: im.getHeight(),
      n: im.getSamplesPerPixel(),
      fd: im.getFileDirectory(),
      geo: im.getGeoKeys(),
      file,
    };
  }
  let bitmap = await createImageBitmap(file);
  return { bitmap, w: bitmap.width, h: bitmap.height, n: 3, file };
}
async function read(r, x, y, w, h, bands, width = w, height = h) {
  if (r.im)
    return await r.im.readRasters({
      window: [x, y, x + w, y + h],
      samples: bands,
      interleave: true,
      width,
      height,
      resampleMethod: 'nearest',
    });
  let c = new OffscreenCanvas(width, height),
    ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(r.bitmap, x, y, w, h, 0, 0, width, height);
  let a = ctx.getImageData(0, 0, width, height).data,
    o = new Uint8Array(width * height * bands.length);
  for (let i = 0; i < width * height; i++)
    for (let j = 0; j < bands.length; j++) o[i * bands.length + j] = a[i * 4 + bands[j]];
  return o;
}
function geoInfo(r) {
  let f = r.fd || {},
    g = r.geo || {},
    scale = f.ModelPixelScale,
    trans = f.ModelTransformation,
    area = trans ? Math.abs(trans[0] * trans[5] - trans[1] * trans[4]) : scale ? Math.abs(scale[0] * scale[1]) : 0;
  let projected =
    g.GTModelTypeGeoKey === 1 &&
    (g.ProjLinearUnitsGeoKey === 9001 ||
      (!g.ProjLinearUnitsGeoKey && g.ProjectedCSTypeGeoKey >= 32601 && g.ProjectedCSTypeGeoKey <= 32760));
  return {
    area,
    projected,
    crs: g.ProjectedCSTypeGeoKey || g.GeographicTypeGeoKey || 'Unknown',
    bits: Array.from(f.BitsPerSample || (r.bitmap ? [8, 8, 8] : [])),
    format: Array.from(f.SampleFormat || [1]),
    alpha: Array.from(f.ExtraSamples || []).some((v) => v === 1 || v === 2) || !!((f.NewSubfileType || 0) & 4),
  };
}
async function preflight(r) {
  let f = r.fd || {},
    g = geoInfo(r),
    head = new Uint8Array(await r.file.slice(0, 4).arrayBuffer());
  return [
    ['GeoTIFF', !!r.im && !!((f.ModelTiepoint && f.ModelPixelScale) || f.ModelTransformation) && g.area > 0],
    ['Little endian', head[0] === 73 && head[1] === 73],
    ['Uncompressed', (f.Compression ?? 1) === 1],
    ['Stripped', !!f.StripOffsets && !f.TileOffsets],
    ['Pixel-interleaved', (f.PlanarConfiguration ?? 1) === 1],
    ['16 bit', g.bits.length > 0 && g.bits.every((x) => x === 16)],
    ['No alpha or internal mask', !g.alpha && !r.hasInternalMask],
    ['Projected metres', g.projected],
    ['Grid > 1 km² (before NoData)', g.projected && g.area * r.w * r.h > 1e6],
    ['File ≤ 10 GB', r.file.size <= 1e10],
  ];
}
// Small downloads use a Blob. For larger crops the caller supplies a transactional
// writable file. Write data once and patch the reserved header after finding exact DN extrema.
const MEMORY_CROP_LIMIT = 512 * 1024 ** 2;
function cropBytes(r, w, h, depth) {
  const bytes = w * h * r.n * (depth === '8' ? 1 : depth === '16' ? 2 : geoInfo(r).bits[0] / 8);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw Error('Invalid output size');
  return bytes;
}
async function cropTiff(r, x, y, w, h, onProgress = () => {}, options = {}) {
  if (r.hasInternalMask) throw Error('Internal TIFF mask detected. Convert to explicit NoData first.');
  let geo = geoInfo(r),
    f = r.fd;
  if (
    !r.im ||
    geo.alpha ||
    !geo.bits.length ||
    ![8, 16].includes(geo.bits[0]) ||
    !geo.bits.every((b) => b === geo.bits[0]) ||
    !geo.format.every((v) => v === 1 || v === 2) ||
    new Set(geo.format).size > 1 ||
    (geo.bits[0] === 8 && geo.format[0] === 2)
  )
    throw Error('Requires unsigned 8-bit or unsigned/signed 16-bit TIFF, without alpha.');
  let bit = options.outputDepth === '8' ? 8 : options.outputDepth === '16' || options.promote16 ? 16 : geo.bits[0],
    bpp = bit / 8,
    reduce = bit === 8 && geo.bits[0] === 16,
    format = reduce ? 1 : geo.format[0];
  if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w < 1 || h < 1 || x + w > r.w || y + h > r.h)
    throw Error('Crop outside source.');
  if (options.naraStrict && (!geo.projected || !geo.area || w * h * geo.area <= 1e6 || bit !== 16))
    throw Error('NaraSpace requires projected metres, >1 km² and 16-bit.');
  const writer = options.writer,
    rawBytes = cropBytes(r, w, h, String(bit));
  if (!writer && rawBytes > MEMORY_CROP_LIMIT)
    throw Error(
      'Large TIFF export needs direct disk access. Use a current desktop Chrome or Edge browser on HTTPS, or export GeoJSON only.',
    );
  if (w * r.n * bpp > 32 * 1024 ** 2) throw Error('Output scanline too large. Select a narrower crop.');
  const policy = validityPolicy(r),measure=validRule(r),
    valid=policy.refIndex==null?measure:validRule(r,'theos');
  const big = rawBytes >= 2 ** 32 - 1024 ** 2 || !!options.forceBigTIFF;
  let mask = options.shape,
    fill = options.noData ?? 0,
    maskedPixels = 0,
    validPixels = 0,
    originalNoData = r.im.getGDALNoData?.();
  if (mask && Number.isInteger(originalNoData) && originalNoData !== fill) throw Error('Preserve source NoData value.');
  if (
    mask &&
    !reduce &&
    (!Number.isInteger(fill) ||
      fill < (geo.format[0] === 2 ? -32768 : 0) ||
      fill > (geo.format[0] === 2 ? 32767 : 2 ** bit - 1))
  )
    throw Error('NoData outside output sample range');
  let reserve = reduce && (mask || policy.zero || f.GDAL_NODATA !== undefined);
  if (reduce && f.GDAL_NODATA !== undefined && !Number.isFinite(originalNoData))
    throw Error('Cannot convert unrecognized source NoData.');
  const sr = Math.max(1, Math.floor((4 * 1024 ** 2) / (w * r.n * bpp))),
    counts = Array.from({ length: Math.ceil(h / sr) }, (_, i) => Math.min(sr, h - i * sr) * w * r.n * bpp),
    parts = [],
    mins = Array(r.n).fill(Infinity),
    maxs = Array(r.n).fill(-Infinity),
    samples = Array.from({ length: r.n }, (_, i) => i);
  const makeHeader = () => {
    let tags = [];
    let add = (tag, type, values) =>
      tags.push({
        tag,
        type,
        values: typeof values === 'string' ? Array.from(new TextEncoder().encode(values + '\0')) : Array.from(values),
      });
    add(256, 4, [w]);
    add(257, 4, [h]);
    add(258, 3, Array(r.n).fill(bit));
    add(259, 3, [1]);
    let photo = f.PhotometricInterpretation === 2 && r.n >= 3 ? 2 : f.PhotometricInterpretation === 0 ? 0 : 1;
    if (f.PhotometricInterpretation === 3) throw Error('Palette TIFF crop export requires color table support.');
    add(262, 3, [photo]);
    add(
      273,
      big ? 16 : 4,
      counts.map(() => 0),
    );
    add(277, 3, [r.n]);
    add(278, 4, [sr]);
    add(279, 4, counts);
    add(284, 3, [1]);
    add(339, 3, Array(r.n).fill(format));
    if (r.n > (photo === 2 ? 3 : 1)) add(338, 3, Array(r.n - (photo === 2 ? 3 : 1)).fill(0));
    add(340, format === 2 ? 8 : 3, mins);
    add(341, format === 2 ? 8 : 3, maxs);
    if (f.ModelTransformation) {
      let a = Array.from(f.ModelTransformation);
      for (let j = 0; j < 4; j++) a[j * 4 + 3] += a[j * 4] * x + a[j * 4 + 1] * y;
      add(34264, 12, a);
    } else if (f.ModelPixelScale && f.ModelTiepoint) {
      let t = Array.from(f.ModelTiepoint);
      for (let j = 0; j < t.length; j += 6) {
        t[j] -= x;
        t[j + 1] -= y;
      }
      add(33550, 12, f.ModelPixelScale);
      add(33922, 12, t);
    }
    if (f.GeoKeyDirectory) add(34735, 3, f.GeoKeyDirectory);
    if (f.GeoDoubleParams) add(34736, 12, f.GeoDoubleParams);
    if (f.GeoAsciiParams)
      add(
        34737,
        2,
        typeof f.GeoAsciiParams === 'string' ? f.GeoAsciiParams.replace(/\0$/, '') : f.GeoAsciiParams.join(''),
      );
    if (mask || f.GDAL_NODATA !== undefined || reserve)
      add(42113, 2, String(reduce ? 0 : mask ? fill : f.GDAL_NODATA).replace(/\0$/, ''));
    // Preserve multi-band structure without declaring alpha. Vendor should confirm multi-band photometric requirements.
    tags.sort((a, b) => a.tag - b.tag);
    const sizes = { 2: 1, 3: 2, 4: 4, 8: 2, 12: 8, 16: 8 };
    const inline = big ? 8 : 4,
      entry = big ? 20 : 12,
      ifd = big ? 16 : 8,
      first = ifd + (big ? 8 : 2);
    let off = first + tags.length * entry + inline;
    for (const t of tags) {
      t.bytes = t.values.length * sizes[t.type];
      if (t.bytes > inline) {
        off = Math.ceil(off / 8) * 8;
        t.offset = off;
        off += t.bytes;
      }
    }
    const start = Math.ceil(off / 8) * 8;
    let position = start;
    tags.find((t) => t.tag === 273).values = counts.map((c) => {
      let current = position;
      position += c;
      return current;
    });
    if (!Number.isSafeInteger(position) || (!big && position >= 2 ** 32)) throw Error('TIFF output size overflow');
    const out = new Uint8Array(start),
      dv = new DataView(out.buffer);
    const addr = (pos, v) => (big ? dv.setBigUint64(pos, BigInt(v), true) : dv.setUint32(pos, v, true));
    out[0] = out[1] = 73;
    dv.setUint16(2, big ? 43 : 42, true);
    if (big) dv.setUint16(4, 8, true);
    addr(big ? 8 : 4, ifd);
    if (big) addr(ifd, tags.length);
    else dv.setUint16(ifd, tags.length, true);
    tags.forEach((t, i) => {
      const pos = first + entry * i;
      dv.setUint16(pos, t.tag, true);
      dv.setUint16(pos + 2, t.type, true);
      addr(pos + 4, t.values.length);
      let dest = pos + 4 + inline;
      if (t.bytes > inline) {
        addr(dest, t.offset);
        dest = t.offset;
      }
      t.values.forEach((v, j) => {
        const p = dest + j * sizes[t.type];
        if (t.type === 2) dv.setUint8(p, v);
        else if (t.type === 3) dv.setUint16(p, v, true);
        else if (t.type === 8) dv.setInt16(p, v, true);
        else if (t.type === 4) dv.setUint32(p, v, true);
        else if (t.type === 16) dv.setBigUint64(p, BigInt(v), true);
        else dv.setFloat64(p, v, true);
      });
    });
    return out;
  };
  const size = makeHeader().length;
  if (writer) await writer.write(new Uint8Array(size));
  for (let row = 0; row < h; row += sr) {
    if (options.signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    const lines = Math.min(sr, h - row),
      a = await read(r, x, y + row, w, lines, samples);
    if (a.length !== w * lines * r.n) throw Error('Incomplete raster window');
    const native = !mask && !reduce && a.BYTES_PER_ELEMENT === bpp && new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;
    const data = native ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength) : new Uint8Array(a.length * bpp);
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (let k = 0, idx = 0; k < w * lines; k++, idx += r.n) {
      const outside = mask && !shapeContains(mask, x + (k % w) + 0.5, y + row + Math.floor(k / w) + 0.5);
      const keep = !outside && valid(a, k);
      if (outside) maskedPixels++;
      if (!outside && measure(a,k)) validPixels++;
      for (let j = 0; j < r.n; j++) {
        const i = idx + j;
        if (mask && !reduce && !outside && a[i] === fill && originalNoData !== fill && !(policy.zero && fill === 0))
          throw Error('NoData value collides with original DN. Choose another mask value.');
        // If the requested fill changes the TIFF sentinel, carry existing all-zero
        // holes across as well. Otherwise reopening this export would inflate its area.
        let v = outside || (mask && policy.zero && !keep) ? fill : a[i];
        if (reduce) {
          const min = geo.format[0] === 2 ? -32768 : 0;
          v = !keep ? 0 : Math.round(((v - min) / 65535) * (reserve ? 254 : 255)) + (reserve ? 1 : 0);
        }
        if (v < mins[j]) mins[j] = v;
        if (v > maxs[j]) maxs[j] = v;
        if (native) continue;
        if (bit === 8) dv.setUint8(i, v);
        else if (format === 2) dv.setInt16(i * 2, v, true);
        else dv.setUint16(i * 2, v, true);
      }
    }
    if (writer) await writer.write(data);
    else parts.push(data);
    onProgress((row + lines) / h);
  }
  if (mask && maskedPixels === w * h) throw Error('Shape contains no pixel centres. Draw a larger region.');
  const header = makeHeader();
  if (header.length !== size) throw Error('Header size changed during export');
  if (options.signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
  if (writer) {
    await writer.seek(0);
    await writer.write(header);
    await writer.truncate(rawBytes + size);
  }
  return {
    blob: writer ? null : new Blob([header, ...parts], { type: 'image/tiff' }),
    mins,
    maxs,
    maskedPixels,
    validPixels,
    bytes: rawBytes + size,
    bigTIFF: big,
    noDataRule: policy.rule,
  };
}

async function previewRaster(r, bands, w, h) {
  if (!r.im) return read(r, 0, 0, r.w, r.h, bands, w, h);
  // Reader groups sampled rows by tile/strip; decode each block once per preview.
  return read(r, 0, 0, r.w, r.h, bands, w, h);
}

async function cropBitmap(r, x, y, w, h, shape = null) {
  if (
    !r.bitmap ||
    ![x, y, w, h].every(Number.isInteger) ||
    x < 0 ||
    y < 0 ||
    w < 1 ||
    h < 1 ||
    x + w > r.w ||
    y + h > r.h
  )
    throw Error('Invalid crop window');
  if (w * h * 4 > 512 * 1024 ** 2) throw Error('Browser export safety limit');
  let c = new OffscreenCanvas(w, h),
    ctx = c.getContext('2d');
  if (shape) {
    ctx.beginPath();
    if (shape.type === 'circle') ctx.arc(shape.cx - x, shape.cy - y, shape.radius, 0, Math.PI * 2);
    else {
      shape.points.forEach(([px, py], i) => (i ? ctx.lineTo(px - x, py - y) : ctx.moveTo(px - x, py - y)));
      ctx.closePath();
    }
    ctx.clip();
  }
  ctx.drawImage(r.bitmap, x, y, w, h, 0, 0, w, h);
  return c.convertToBlob({ type: 'image/png' });
}

// Preview rendering only: source DN never modified.
function previewRanges(a,n,nodata=null,percent=2){
 let lists=Array.from({length:n},()=>[]),step=Math.max(1,Math.floor(a.length/n/120000));
 for(let i=0;i<a.length/n;i+=step){let allZero=true,allNoData=nodata!=null;for(let j=0;j<n;j++){let v=a[i*n+j];if(v!==0)allZero=false;if(v!==nodata)allNoData=false}if(allZero||allNoData)continue;for(let j=0;j<n;j++){let v=a[i*n+j];if(Number.isFinite(v))lists[j].push(v)}}
 return lists.map(v=>{v.sort((a,b)=>a-b);if(!v.length)return [0,1];let lo=v[Math.floor((v.length-1)*percent/100)],hi=v[Math.floor((v.length-1)*(100-percent)/100)];return [lo,hi>lo?hi:lo+1]})
}
function renderPreview(a,n,ranges,gamma=1,brightness=0,nodata=null){let out=new Uint8ClampedArray(a.length/n*4);for(let i=0;i<a.length/n;i++){let allZero=true,allNoData=nodata!=null;for(let j=0;j<n;j++){if(a[i*n+j]!==0)allZero=false;if(a[i*n+j]!==nodata)allNoData=false}for(let j=0;j<3;j++){let k=n===1?0:j,v=a[i*n+k],range=ranges[k],x=Math.max(0,Math.min(1,(v-range[0])/(range[1]-range[0])));out[i*4+j]=allZero||allNoData||!Number.isFinite(v)?0:255*Math.max(0,Math.min(1,Math.pow(x,1/gamma)+brightness/100))}out[i*4+3]=255}return out}
function viewTransform(W,H,w,h,zoom,cx,cy){let s=Math.min(W/w,H/h)*zoom;return {s,tx:W/2-cx*s,ty:H/2-cy*s}}
function imagePoint(px,py,tr,w,h){return [Math.max(0,Math.min(w,(px-tr.tx)/tr.s)),Math.max(0,Math.min(h,(py-tr.ty)/tr.s))]}
function zoomAround(view,next,px,py,W,H,w,h){let t=viewTransform(W,H,w,h,view.zoom,view.cx,view.cy),[x,y]=imagePoint(px,py,t,w,h),s=Math.min(W/w,H/h)*next;return {zoom:next,cx:Math.max(0,Math.min(w,x-(px-W/2)/s)),cy:Math.max(0,Math.min(h,y-(py-H/2)/s))}}

// Visible source window and bounded screen-resolution read. At >=1 canvas pixel
// per source pixel, never resample: all visible source pixels are requested.
function visibleDetail(W,H,w,h,{s,tx,ty}){
 if(![W,H,w,h,s,tx,ty].every(Number.isFinite)||s<=0)return null;
 const x=Math.max(0,Math.floor(-tx/s)),y=Math.max(0,Math.floor(-ty/s));
 const right=Math.min(w,Math.ceil((W-tx)/s)),bottom=Math.min(h,Math.ceil((H-ty)/s));
 const aw=right-x,ah=bottom-y;if(aw<=0||ah<=0)return null;
 return {x,y,w:aw,h:ah,pw:Math.min(aw,Math.max(1,Math.ceil(aw*s))),ph:Math.min(ah,Math.max(1,Math.ceil(ah*s)))};
}
function compareTransform(W,H,w,h,zoom,dx,dy){
 const s=Math.min(W/w,H/h)*zoom;
 return {s,tx:(W-w*s)/2+dx,ty:(H-h*s)/2+dy};
}

// Load public pretrained model data only. No image or file details are transmitted.
const MODEL_URLS={
 niqe:['https://raw.githubusercontent.com/xinntao/EDVR/master/basicsr/metrics/niqe_pris_params.npz','https://cdn.jsdelivr.net/gh/xinntao/EDVR@master/basicsr/metrics/niqe_pris_params.npz'],
 svm:['https://raw.githubusercontent.com/opencv/opencv_contrib/4.x/modules/quality/samples/brisque_model_live.yml','https://cdn.jsdelivr.net/gh/opencv/opencv_contrib@4.x/modules/quality/samples/brisque_model_live.yml'],
 range:['https://raw.githubusercontent.com/opencv/opencv_contrib/4.x/modules/quality/samples/brisque_range_live.yml','https://cdn.jsdelivr.net/gh/opencv/opencv_contrib@4.x/modules/quality/samples/brisque_range_live.yml']
};
function validModels(m){const fin=a=>Array.isArray(a)&&a.every(Number.isFinite),n=m?.niqe,v=m?.brisque;return !!(fin(n?.mu)&&n.mu.length===36&&Array.isArray(n.cov)&&n.cov.length===36&&n.cov.every(a=>fin(a)&&a.length===36)&&fin(v?.coef)&&v.coef.length&&Array.isArray(v.sv)&&v.sv.length===v.coef.length&&v.sv.every(a=>fin(a)&&a.length===36)&&fin(v.lo)&&fin(v.hi)&&v.lo.length===36&&v.hi.length===36&&v.hi.every((x,i)=>x>v.lo[i])&&Number.isFinite(v.rho)&&Number.isFinite(v.gamma)&&v.gamma>0)}
function parseNpy(bytes){let d=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);if(bytes.length<10||bytes[0]!==0x93||new TextDecoder().decode(bytes.subarray(1,6))!=='NUMPY')throw Error('Invalid NPY');let major=bytes[6],start=major===1?10:12,len=major===1?d.getUint16(8,true):d.getUint32(8,true),h=new TextDecoder().decode(bytes.subarray(start,start+len)),type=h.match(/['"]descr['"]\s*:\s*['"]([<>|=]f[48])['"]/)?.[1],shape=h.match(/['"]shape['"]\s*:\s*\(([^)]*)\)/)?.[1]?.match(/\d+/g)?.map(Number),fortran=/['"]fortran_order['"]\s*:\s*True/.test(h);if(!type||!shape?.length||shape.length>2)throw Error('Unsupported NPY array');let count=shape.reduce((a,b)=>a*b,1),size=+type[2],at=start+len;if(count>100000||at+count*size>bytes.length)throw Error('Invalid NPY length');let values=Array.from({length:count},(_,i)=>size===8?d.getFloat64(at+i*size,type[0]!=='>'):d.getFloat32(at+i*size,type[0]!=='>'));if(fortran&&shape.length===2){let [r,c]=shape;values=Array.from({length:count},(_,i)=>values[(i%c)*r+Math.floor(i/c)])}return {values,shape}}
async function parseNpz(bytes){let d=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),end=-1;for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65557);i--)if(d.getUint32(i,true)===0x06054b50){end=i;break}if(end<0)throw Error('Invalid NPZ archive');let n=d.getUint16(end+10,true),p=d.getUint32(end+16,true),files={};for(let i=0;i<n;i++){if(d.getUint32(p,true)!==0x02014b50)throw Error('Invalid NPZ directory');let method=d.getUint16(p+10,true),size=d.getUint32(p+20,true),rawSize=d.getUint32(p+24,true),nl=d.getUint16(p+28,true),extra=d.getUint16(p+30,true),comment=d.getUint16(p+32,true),offset=d.getUint32(p+42,true),name=new TextDecoder().decode(bytes.subarray(p+46,p+46+nl));p+=46+nl+extra+comment;if(!/^(mu_pris_param|cov_pris_param)\.npy$/.test(name))continue;if(rawSize>100000||d.getUint32(offset,true)!==0x04034b50)throw Error('Invalid NPZ member');let at=offset+30+d.getUint16(offset+26,true)+d.getUint16(offset+28,true),body=bytes.subarray(at,at+size);if(method===8)body=new Uint8Array(await new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());else if(method!==0)throw Error('Unsupported NPZ compression');if(body.length!==rawSize)throw Error('NPZ length mismatch');files[name]=parseNpy(body)}let mu=files['mu_pris_param.npy'],cov=files['cov_pris_param.npy'];if(mu?.values.length!==36||cov?.shape.join(',')!=='36,36')throw Error('NIQE parameter dimensions invalid');return {mu:mu.values,cov:Array.from({length:36},(_,i)=>cov.values.slice(i*36,(i+1)*36))}}
function parseBrisque(s,r){const nums=t=>Array.from(t?.matchAll(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g)||[],m=>Number(m[0]));let sec=s.split('support_vectors:')[1]?.split('decision_functions:')[0];if(!sec)throw Error('Missing SVM support vectors');let vectors=Array.from(sec.matchAll(/\[([^\]]+)\]/gs),m=>nums(m[1]));let df=s.split('decision_functions:')[1]||'',coef=nums(df.match(/alpha:\s*\[([^\]]+)\]/s)?.[1]),idx=nums(df.match(/index:\s*\[([^\]]+)\]/s)?.[1]);if(!idx.length)idx=coef.map((_,i)=>i);let ranges=nums(r.match(/data:\s*\[([^\]]+)\]/s)?.[1]),rho=nums(df.match(/rho:\s*([^\n]+)/)?.[1])[0],gamma=nums(s.match(/gamma:\s*([^\n]+)/)?.[1])[0];if(ranges.length!==72||!vectors.length||vectors.some(x=>x.length!==36)||coef.length!==idx.length||idx.some(i=>!Number.isInteger(i)||i<0||i>=vectors.length))throw Error('BRISQUE model dimensions invalid');return {sv:idx.map(i=>vectors[i]),coef,rho,gamma,lo:ranges.slice(0,36),hi:ranges.slice(36)}}
async function modelHash(bytes){try{let h=await crypto.subtle.digest('SHA-256',bytes);return [...new Uint8Array(h)].map(x=>x.toString(16).padStart(2,'0')).join('')}catch{return null}}
async function fetchModelAsset(key,signal){let errors=[];for(let url of MODEL_URLS[key]){if(signal?.aborted)throw Error('Model loading cancelled');let controller=new AbortController(),stop=()=>controller.abort(),timer=setTimeout(stop,12000);signal?.addEventListener('abort',stop,{once:true});try{let res=await fetch(url,{signal:controller.signal,credentials:'omit',referrerPolicy:'no-referrer',cache:'force-cache'});if(!res.ok)throw Error('HTTP '+res.status);let b=new Uint8Array(await res.arrayBuffer());if(!b.length||b.length>5e6)throw Error('Invalid model file size');return {b,url,sha256:await modelHash(b)}}catch(e){errors.push(new URL(url).hostname+': '+e.message)}finally{clearTimeout(timer);signal?.removeEventListener('abort',stop)}}throw Error(key.toUpperCase()+' download failed: '+errors.join(' / '))}
async function downloadModels(signal){let [n,s,r]=await Promise.all(['niqe','svm','range'].map(k=>fetchModelAsset(k,signal))),dec=new TextDecoder(),model={niqe:await parseNpz(n.b),brisque:parseBrisque(dec.decode(s.b),dec.decode(r.b)),sources:Object.fromEntries([['niqe',n],['svm',s],['range',r]].map(([k,v])=>[k,{url:v.url,sha256:v.sha256}]))};if(!validModels(model))throw Error('Invalid pretrained model parameters');return model}

// Nominal raster grid area; not a polygon union or NoData-excluded footprint.
function coverage(r){
 const pixels=Number.isSafeInteger(r.w*r.h)&&r.w>0&&r.h>0?r.w*r.h:null;
 const f=r.fd||{},g=r.geo||{},epsg=g.ProjectedCSTypeGeoKey,unit=g.ProjLinearUnitsGeoKey;
 const utm=(epsg>=32601&&epsg<=32660)||(epsg>=32701&&epsg<=32760);
 const metre=g.GTModelTypeGeoKey===1&&(unit===9001||(!unit&&utm));
 const t=f.ModelTransformation,s=f.ModelPixelScale;
 const cell=t?.length>=16?Math.abs(t[0]*t[5]-t[1]*t[4]):s?.length>=2&&f.ModelTiepoint?Math.abs(s[0]*s[1]):null;
 const ok=metre&&Number.isFinite(cell)&&cell>0&&pixels!==null;
 return {pixels,areaKm2:ok?pixels*cell/1e6:null,pixelAreaM2:ok?cell:null,crs:epsg||g.GeographicTypeGeoKey||null};
}
function coverageTotals(rows){
 const p=rows.filter(r=>Number.isFinite(r.pixels)),a=rows.filter(r=>Number.isFinite(r.areaKm2));
 return {pixels:p.reduce((s,r)=>s+r.pixels,0),pixelKnown:p.length,areaKm2:a.reduce((s,r)=>s+r.areaKm2,0),areaKnown:a.length,count:rows.length};
}

// Count the union of evaluated pixel windows within each raster; never double-count overlapping windows.
function assessedPixels(row){
 if(Object.hasOwn(row,"evaluatedValidPixels"))return row.evaluatedValidPixels;
 const a=(row.samples||[]).filter(s=>[s.x,s.y,s.w,s.h].every(Number.isFinite)&&s.w>0&&s.h>0);
 if(!a.length)return null;
 const xs=[...new Set(a.flatMap(s=>[s.x,s.x+s.w]))].sort((a,b)=>a-b);let total=0;
 for(let i=1;i<xs.length;i++){let left=xs[i-1],right=xs[i],ys=a.filter(s=>s.x<right&&s.x+s.w>left).map(s=>[s.y,s.y+s.h]).sort((a,b)=>a[0]-b[0]);let end=-Infinity,len=0;for(let [y,z] of ys){len+=Math.max(0,z-Math.max(y,end));end=Math.max(end,z)}total+=(right-left)*len}
 return total;
}
function assessedCoverageTotals(rows){
 return coverageTotals(rows.map(r=>{let pixels=assessedPixels(r);return {pixels,areaKm2:Number.isFinite(pixels)&&Number.isFinite(r.pixelAreaM2)?pixels*r.pixelAreaM2/1e6:null}}));
}



const quicklookSizes={compact:22,standard:30,large:36};
function quicklookDimensions(w,h,max=480){
 if(!Number.isFinite(w)||!Number.isFinite(h)||w<=0||h<=0)throw Error('Invalid image dimensions');
 let scale=Math.min(1,max/Math.max(w,h));return [Math.max(1,Math.round(w*scale)),Math.max(1,Math.round(h*scale))];
}
// Use the exact assessed File, not a filename lookup or a generated substitute.
async function createQuicklook(file,row){
 let raster;
 try{
  raster=await openRaster(file);
  if(raster.w!==row.w||raster.h!==row.h)throw Error('Source dimensions do not match QC row');
  const bands=raster.n===1?[0]:row.settings.bands.map(x=>x-1);
  if(![1,3].includes(bands.length)||bands.some(b=>!Number.isInteger(b)||b<0||b>=raster.n)||new Set(bands).size!==bands.length)throw Error('Invalid assessed bands');
  const [w,h]=quicklookDimensions(raster.w,raster.h),raw=await previewRaster(raster,bands,w,h),nd=raster.im?.getGDALNoData()??null;
  const canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
  const rgba=renderPreview(raw,bands.length,previewRanges(raw,bands.length,nd,2),1.25,0,nd);
  canvas.getContext('2d').putImageData(new ImageData(rgba,w,h),0,0);
  const data=canvas.toDataURL('image/jpeg',0.82);
  if(!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(data))throw Error('Quicklook JPEG encoding failed');
  return data;
 }finally{raster?.bitmap?.close()}
}



function makeReport(rows,opts,recommend=()=>[]){
 const th=opts.lang==='TH',l=(e,t)=>th?t:e, h=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const n=(v,d=0)=>Number.isFinite(v)?v.toLocaleString('en-US',{minimumFractionDigits:d,maximumFractionDigits:d}):'—';
 const cov=coverageTotals(rows),evaluated=assessedCoverageTotals(rows),metrics=['NIQE','BRISQUE','PIQE'],status=s=>({PASS:l('PASS','ผ่าน'),FAIL:l('FAIL','ไม่ผ่าน'),ERROR:l('ERROR','ผิดพลาด')}[s]||s);
 const counts=['PASS','FAIL','ERROR'].map(s=>rows.filter(r=>r.status===s).length);
 const title=opts.title?.trim()||l('THEOS Super-Resolution Quality Assessment Report','รายงานการประเมินคุณภาพภาพ THEOS Super Resolution');
 const acceptance=[...new Set(rows.map(r=>r.settings.required??3))].join(' / ');
 const date=opts.date||'—',now=new Date().toISOString(),rules=[...new Set(rows.map(r=>r.settings.thresholds.join(' / ')))];
 const table=(heads,body,foot='')=>'<table><thead><tr>'+heads.map(x=>'<th>'+h(x)+'</th>').join('')+'</tr></thead><tbody>'+body.map(c=>'<tr>'+c.map(x=>'<td>'+x+'</td>').join('')+'</tr>').join('')+'</tbody>'+foot+'</table>';
 const badge=s=>'<span class="'+s+'">'+h(status(s))+'</span>';
 const block=(name,body)=>'<section><h2>'+h(name)+'</h2>'+body+'</section>';
 const cards=(items)=>'<div class="cards">'+items.map(([name,value])=>'<div><small>'+h(name)+'</small><strong>'+h(value)+'</strong></div>').join('')+'</div>';
 const note=s=>'<p class="note">'+h(s)+'</p>';
 const epsg=r=>r.crs?'EPSG:'+h(r.crs):'—';
 let body='';
 if(opts.summary){
  body+=block(l('Executive summary','บทสรุปผู้บริหาร'),cards([[l('Images assessed','จำนวนภาพ'),n(rows.length)],...['PASS','FAIL','ERROR'].map((s,i)=>[status(s),n(counts[i])])])+table([l('Metric','ดัชนี'),l('Mean','ค่าเฉลี่ย'),l('Calculated / total','คำนวณได้ / ทั้งหมด'),l('Pass / fail','ผ่าน / ไม่ผ่าน')],metrics.map((m,i)=>{let a=rows.filter(r=>Number.isFinite(r.values[i])),p=rows.filter(r=>r.flags[i]===true).length,f=rows.filter(r=>r.flags[i]===false).length;return [m,n(a.length?a.reduce((s,r)=>s+r.values[i],0)/a.length:null,4),a.length+' / '+rows.length,p+' / '+f]}))+ '<p class="distribution">'+[3,2,1,0].map(i=>i+'/3: <b>'+rows.filter(r=>r.status!=='ERROR'&&r.passed===i).length+'</b>').join(' &nbsp; | &nbsp; ')+ ' &nbsp; | &nbsp; '+h(status('ERROR'))+': <b>'+counts[2]+'</b></p>'+note(l('Acceptance: minimum ','เกณฑ์ผ่าน: อย่างน้อย ')+acceptance+'/3 · '+l('All three scores required.','ต้องคำนวณครบทั้งสามดัชนี'))+(opts.coverage?note(l('Valid data area sum: ','ผลรวมพื้นที่ข้อมูลจริง: ')+(cov.areaKnown?n(cov.areaKm2,6):'—')+' km² ('+cov.areaKnown+'/'+cov.count+') · '+l('Valid evaluated windows: ','พื้นที่ข้อมูลจริงที่ประเมิน: ')+(evaluated.areaKnown?n(evaluated.areaKm2,6):'—')+' km² ('+evaluated.areaKnown+'/'+cov.count+')'):'') );
 }
 if(opts.coverage&&rows.some(r=>r.estimatedPixels)){
 const vals=rows.filter(r=>Number.isFinite(r.estimatedAreaKm2));
 body+=block(l('Planning estimate · includes NoData','ค่าประมาณกริดรวมขอบดำ'),'<p>≈ '+n(rows.reduce((s,r)=>s+(r.estimatedPixels||0),0))+' px · '+(vals.length?'≈ '+n(vals.reduce((s,r)=>s+r.estimatedAreaKm2,0),6):'—')+' km² ('+vals.length+'/'+rows.length+')</p>');
 }
 if(opts.coverage){
  const pixelTotal=cov.pixelKnown?n(cov.pixels):'—',areaTotal=cov.areaKnown?n(cov.areaKm2,6):'—';
  body+=block(l('Image inventory & valid data area','บัญชีภาพและพื้นที่ข้อมูลจริง'),cards([[l('Total known pixels','พิกเซลรวมที่ทราบ'),pixelTotal],[l('Sum of known areas (km²)','ผลรวมพื้นที่ที่ทราบ (ตร.กม.)'),areaTotal],[l('Area available / total','ภาพที่ทราบพื้นที่ / ทั้งหมด'),cov.areaKnown+' / '+cov.count]])+table(['#',l('Image file','ชื่อไฟล์ภาพ'),l('Dimensions (px)','ขนาด (px)'),l('Pixels','พิกเซล'),'CRS',l('Area (km²)','พื้นที่ (ตร.กม.)')],rows.map((r,i)=>[i+1,h(r.name),r.w&&r.h?n(r.w)+' × '+n(r.h):'—',(r.estimatedPixels?'≈ '+n(r.estimatedPixels):n(r.pixels)),epsg(r),(r.estimatedAreaKm2?'≈ '+n(r.estimatedAreaKm2,6):n(r.areaKm2,6))]),'<tfoot><tr><td colspan="3">'+h(l('Known subtotal','ผลรวมเฉพาะข้อมูลที่ทราบ'))+'</td><td>'+pixelTotal+'</td><td>—</td><td>'+areaTotal+'</td></tr></tfoot>')+note(l('Valid pixels exclude NoData, non-finite samples and transparent alpha. Active rules · '+h([...new Set(rows.map(r=>r.noDataRule||'file tags'))].join(', '))+'. Area = valid pixels × affine cell area / 1,000,000 for projected metre grids. Evaluated valid windows count overlap once per image; totals across images may overlap. — means unavailable, not zero.','นับเฉพาะพิกเซลที่มีข้อมูลจริง ไม่รวม NoData ค่าที่ไม่เป็นจำนวน และ Alpha โปร่งใส เกณฑ์ที่ใช้ · '+h([...new Set(rows.map(r=>r.noDataRule||'file tags'))].join(', '))+' พื้นที่ใช้พื้นที่เซลล์ของกริดพิกัดเมตร หน้าต่างที่ซ้อนกันนับครั้งเดียวต่อภาพ ผลรวมระหว่างภาพอาจซ้ำ — หมายถึงไม่มีข้อมูล ไม่ใช่ศูนย์')));
 }
 if(opts.results){
  const size=Object.hasOwn(quicklookSizes,opts.quicklook)?opts.quicklook:null;
  const show=!!size,thumbWidth=show?{compact:13,standard:17.5,large:21}[size]:0;
  const widths=[3.5,...(show?[thumbWidth]:[]),100-3.5-thumbWidth-30-6-7.5-(opts.time?6.5:0),10,10,10,6,7.5,...(opts.time?[6.5]:[])];
  const headers=['#',...(show?[l('Quicklook','ภาพย่อ')]:[]),l('Image file','ชื่อไฟล์ภาพ'),...metrics,l('Passed','ผ่าน'),l('QC','ผล QC'),...(opts.time?[l('Time','เวลา')]:[])];
  const shared=rules.length===1,limits=shared?l('Lower is better · limits shown in column headers','ยิ่งต่ำยิ่งดี · เกณฑ์แสดงในหัวคอลัมน์'):l('Thresholds indicated per row','แสดงเกณฑ์ในแต่ละแถว');
  const resultPill=s=>'<span class="q-pill '+s+'">'+h(status(s))+'</span>';
  const quick=r=>typeof r.quicklook==='string'&&/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(r.quicklook)?'<img class="quicklook-img" src="'+r.quicklook+'" alt="'+h(l('Quicklook of ','ภาพย่อของ ')+r.name)+'">':'<span class="quicklook-missing">'+h(l('Unavailable','ไม่มีภาพย่อ'))+'</span>';
  const cells=rows.map((r,i)=>'<tr><td class="q-index">'+(i+1)+'</td>'+(show?'<td class="q-thumb">'+quick(r)+'</td>':'')+'<td class="q-file">'+h(r.name).replace(/_/g,'_<wbr>')+(opts.coverage?'<small class="q-meta">'+(r.estimatedPixels?'≈ '+n(r.estimatedPixels):n(r.pixels))+' px · '+(r.estimatedAreaKm2?'≈ '+n(r.estimatedAreaKm2,6):n(r.areaKm2,6))+' km²</small>':'')+'</td>'+r.values.map((v,j)=>'<td class="q-score"><span class="q-value">'+n(v,4)+'</span><small class="q-status">'+(!shared?'<span class="q-row-limit">'+h('≤ '+r.settings.thresholds[j])+'</span>':'')+resultPill(r.flags[j]===null?'ERROR':r.flags[j]?'PASS':'FAIL')+'</small></td>').join('')+'<td class="q-center">'+r.passed+'/3</td><td class="q-center q-overall">'+resultPill(r.status)+'</td>'+(opts.time?'<td class="q-time">'+n(r.seconds,2)+'</td>':'')+'</tr>').join('');
  body+=block(l('Per-image quality results','ผลการตรวจสอบคุณภาพรายภาพ'),'<p class="q-basis">'+h(l('Acceptance: minimum ','เกณฑ์ผ่าน: อย่างน้อย ')+acceptance+'/3 · '+limits)+'</p><div class="quality-wrap"><table class="quality-table"'+(show?' style="--quicklook-width:'+quicklookSizes[size]+'mm"':'')+'><colgroup>'+widths.map(w=>'<col style="width:'+w+'%">').join('')+'</colgroup><thead><tr>'+headers.map((v,i)=>'<th class="'+(i===0?'q-index':i===1&&show?'q-thumb':i===(show?2:1)?'q-file':'q-center')+'">'+h(v)+'</th>').join('')+'</tr><tr class="q-limit-row">'+headers.map((v,i)=>'<th class="q-header-limit" scope="col">'+(shared&&metrics.includes(v)?h('≤ '+rows[0].settings.thresholds[metrics.indexOf(v)]):opts.time&&i===headers.length-1?h(l('(s)','(วินาที)')):'&nbsp;')+'</th>').join('')+'</tr></thead><tbody>'+cells+'</tbody></table></div><div class="q-result-summary"><strong>'+h(l('QC summary','สรุปผล QC'))+'</strong><span>'+h(l('Images','ภาพ'))+' <b>'+n(rows.length)+'</b></span>'+['PASS','FAIL','ERROR'].map((label,i)=>'<span class="q-summary-count '+label+'">'+h(status(label))+' <b>'+n(counts[i])+'</b></span>').join('')+'</div>'+(show?'<p class="q-caption">'+h(l('Quicklooks are full-scene, display-stretched previews from the assessed files; not representative of all defects or original radiometry.','ภาพย่อเต็มฉากจากไฟล์ที่ตรวจสอบ ปรับความสว่างเพื่อแสดงผล ไม่ได้แสดงข้อบกพร่องทั้งหมดหรือค่ารังสีต้นฉบับ'))+'</p>':''));
 }
 if(opts.time&&!opts.results)body+=block(l('Processing time','เวลาประมวลผล'),table(['#',l('Image file','ชื่อไฟล์ภาพ'),l('Time (s)','เวลา (วินาที)')],rows.map((r,i)=>[i+1,h(r.name),n(r.seconds,2)])));
 if(opts.method)body+=block(l('Method and diagnostic records','วิธีประเมินและบันทึกข้อผิดพลาด'),table(['#',l('Image file','ชื่อไฟล์ภาพ'),l('Method / parameters','วิธี / พารามิเตอร์'),l('Errors (original diagnostics)','ข้อผิดพลาด (ข้อความต้นฉบับ)')],rows.map((r,i)=>[i+1,h(r.name),h(l(r.method,r.method==='Full scene'?'เต็มภาพ':r.method==='5-crop'?'สุ่ม 5 ส่วน':r.method)+'; seed='+r.settings.seed+'; bands='+r.settings.bands+'; cutoff='+r.settings.cutoff),h(r.errors.join('; ')||'—')])));
 if(opts.guidance)body+=block(l('Review guidance','ข้อแนะนำการตรวจทาน'),table(['#',l('Image file','ชื่อไฟล์ภาพ'),l('Guidance','ข้อแนะนำ')],rows.filter(r=>r.status!=='PASS'||r.flags.includes(false)).map(r=>[rows.indexOf(r)+1,h(r.name),recommend(r,opts.lang).map(h).join('<br>')||'—'])));
 if(opts.sign)body+=block(l('Review and approval','การตรวจทานและรับรอง'),'<div class="sign"><div>'+h(l('Prepared by','ผู้จัดทำ'))+'<p>'+h(opts.author||'___________________')+'</p>'+h(l('Signature / date','ลายมือชื่อ / วันที่'))+' __________________</div><div>'+h(l('Reviewed by','ผู้ตรวจทาน'))+'<p>'+h(opts.reviewer||'___________________')+'</p>'+h(l('Signature / date','ลายมือชื่อ / วันที่'))+' __________________</div></div>');
 return '<!doctype html><html lang="'+(th?'th':'en')+'"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+h(title)+'</title><style>'+REPORT_CSS+'</style></head><body><div class="toolbar"><button onclick="window.print()">'+h(l('Print / Save as PDF','พิมพ์ / บันทึก PDF'))+'</button></div><main><header><div class="brand">GISTDA / RELIs <span>CALIBRATION & VALIDATION</span></div><div class="kicker">THEOS · EARTH OBSERVATION · QUALITY CONTROL</div><h1>'+h(title)+'</h1><div class="meta"><div>'+h(l('Report date (YYYY-MM-DD)','วันที่รายงาน (ปี-เดือน-วัน)'))+'<b>'+h(date)+'</b></div><div>'+h(l('Report reference','เลขที่รายงาน'))+'<b>'+h(opts.ref||'—')+'</b></div><div>'+h(l('Prepared by','ผู้จัดทำ'))+'<b>'+h(opts.author||'—')+'</b></div></div></header>'+body+'<section class="basis"><h2>'+h(l('Assessment basis','หลักเกณฑ์การประเมิน'))+'</h2><p>'+h(l('Thresholds (NIQE / BRISQUE / PIQE; lower is better): ','เกณฑ์ (NIQE / BRISQUE / PIQE; ยิ่งต่ำยิ่งดี): ')+rules.join('; '))+'</p><p>'+h(l('PASS: the selected minimum number of metrics pass, with all metrics calculated. ERROR: incomplete calculation; excluded from the pass-count distribution. Means use available finite values only.','ผ่าน: ผ่านตามจำนวนดัชนีขั้นต่ำที่เลือกและคำนวณครบทุกดัชนี ERROR: คำนวณไม่ครบ ไม่นับในกลุ่มจำนวนดัชนีที่ผ่าน ค่าเฉลี่ยใช้เฉพาะค่าที่คำนวณได้'))+' · '+h(l('Applied minimum: ','ขั้นต่ำที่ใช้: ')+acceptance+'/3')+'</p>'+note(l('Independent browser implementation; equivalence with NaraSpace remains to be validated. No-reference scores do not establish geometric or radiometric accuracy. Not final product certification.','วิธีคำนวณในเบราว์เซอร์ยังต้องยืนยันความเทียบเท่ากับ NaraSpace ดัชนีแบบไม่ใช้ภาพอ้างอิงไม่ได้ยืนยันความถูกต้องทางเรขาคณิตหรือรังสี ไม่ใช่การรับรองผลิตภัณฑ์ขั้นสุดท้าย'))+'</section><footer>© GISTDA / RELIs · THEOS SR Quality Portal v6.4.0 · '+h(l('Generated (UTC)','สร้างเมื่อ (UTC)'))+' '+h(now)+' · '+h(l('Full audit: JSON export','ข้อมูลตรวจสอบฉบับเต็ม: ส่งออก JSON'))+'</footer></main></body></html>';
}
const REPORT_CSS="/* Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/\nUpstream-Name: Noto\nUpstream-Contact: https://github.com/googlei18n/noto-fonts/issues\n http://groups.google.com/group/noto-font\nSource: https://github.com/googlei18n/noto-fonts\n\nFiles: *\nCopyright:\n  2010,2012-2020, Google Inc.\n  2015-2020, Google LLC.\nLicense-Grant:\n This Font Software is licensed under the SIL Open Font License,\n Version 1.1.\nLicense: OFL-1.1\n\nFiles:\n debian/*\nCopyright:\n  2013-2020, Jonas Smedegaard <dr@jones.dk>\n  2020, Purism, SPC\n  2013, Vasudev Kamath <kamathvasudev@gmail.com>\nLicense-Grant:\n This program is free software;\n you can redistribute it and/or modify it\n under the terms of the GNU General Public License\n as published by the Free Software Foundation;\n either version 3, or (at your option) any later version.\nLicense: GPL-3+\n\nFiles:\n debian/NotoMono/NotoMono-Regular.ttf\nCopyright:\n  2007, Google Inc.\nLicense-Grant:\n This Font Software is licensed under the SIL Open Font License,\n Version 1.1.\nLicense: OFL-1.1\n\nLicense: OFL-1.1\n PREAMBLE\n .\n The goals of the Open Font License (OFL) are to stimulate\n worldwide development of collaborative font projects,\n to support the font creation efforts\n of academic and linguistic communities,\n and to provide a free and open framework\n in which fonts may be shared and improved\n in partnership with others.\n .\n The OFL allows the licensed fonts to be used, studied,\n modified and redistributed freely\n as long as they are not sold by themselves.\n The fonts, including any derivative works,\n can be bundled, embedded,\n redistributed and/or sold with any software\n provided that any reserved names are not used\n by derivative works.\n The fonts and derivatives, however,\n cannot be released under any other type of license.\n The requirement for fonts to remain under this license\n does not apply to any document\n created using the fonts or their derivatives.\n .\n DEFINITIONS\n .\n \"Font Software\" refers to the set of files\n released by the Copyright Holder(s) under this license\n and clearly marked as such.\n This may include source files, build scripts and documentation.\n .\n \"Reserved Font Name\" refers to any names specified as such\n after the copyright statement(s).\n .\n \"Original Version\" refers to the collection\n of Font Software components\n as distributed by the Copyright Holder(s).\n .\n \"Modified Version\" refers to any derivative\n made by adding to, deleting, or substituting --\n in part or in whole --\n any of the components of the Original Version,\n by changing formats\n or by porting the Font Software to a new environment.\n .\n \"Author\" refers to any designer, engineer, programmer,\n technical writer or other person\n who contributed to the Font Software.\n .\n PERMISSION & CONDITIONS\n .\n Permission is hereby granted, free of charge,\n to any person obtaining a copy of the Font Software,\n to use, study, copy, merge, embed, modify, redistribute,\n and sell modified and unmodified copies of the Font Software,\n subject to the following conditions:\n .\n 1) Neither the Font Software nor any of its individual components,\n in Original or Modified Versions,\n may be sold by itself.\n .\n 2) Original or Modified Versions of the Font Software\n may be bundled, redistributed and/or sold with any software,\n provided that each copy contains the above copyright notice\n and this license.\n These can be included either as stand-alone text files,\n human-readable headers or in the appropriate\n machine-readable metadata fields within text or binary files\n as long as those fields can be easily viewed by the user.\n .\n 3) No Modified Version of the Font Software may use\n the Reserved Font Name(s)\n unless explicit written permission is granted\n by the corresponding Copyright Holder.\n This restriction only applies to the primary font name\n as presented to the users.\n .\n 4) The name(s) of the Copyright Holder(s)\n or the Author(s) of the Font Software\n shall not be used to promote,\n endorse or advertise any Modified Version,\n except to acknowledge the contribution(s)\n of the Copyright Holder(s) and the Author(s)\n or with their explicit written permission.\n .\n 5) The Font Software,\n modified or unmodified, in part or in whole,\n must be distributed entirely under this license,\n and must not be distributed under any other license.\n The requirement for fonts to remain under this license\n does not apply to any document\n created using the Font Software.\n .\n TERMINATION\n .\n This license becomes null and void\n if any of the above conditions are not met.\n .\n DISCLAIMER\n .\n THE FONT SOFTWARE IS PROVIDED \"AS IS\",\n WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,\n INCLUDING BUT NOT LIMITED TO\n ANY WARRANTIES OF MERCHANTABILITY,\n FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT\n OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT.\n IN NO EVENT SHALL THE COPYRIGHT HOLDER BE LIABLE\n FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,\n INCLUDING ANY GENERAL, SPECIAL, INDIRECT,\n INCIDENTAL, OR CONSEQUENTIAL DAMAGES,\n WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,\n ARISING FROM, OUT OF THE USE OR INABILITY TO USE\n THE FONT SOFTWARE OR FROM OTHER DEALINGS IN THE FONT SOFTWARE.\n\nLicense: GPL-3+\nLicense-Reference: /usr/share/common-licenses/GPL-3\n */\n@font-face{font-family:ReportThai;font-weight:400 500;src:url(data:font/ttf;base64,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AHQAbwAgAGkAcwAgAGEAIAB0AHIAYQBkAGUAbQBhAHIAawAgAG8AZgAgAEcAbwBvAGcAbABlACAASQBuAGMALgBNAG8AbgBvAHQAeQBwAGUAIABJAG0AYQBnAGkAbgBnACAASQBuAGMALgBNAG8AbgBvAHQAeQBwAGUAIABEAGUAcwBpAGcAbgAgAFQAZQBhAG0ARABlAHMAaQBnAG4AZQBkACAAYgB5ACAATQBvAG4AbwB0AHkAcABlACAAZABlAHMAaQBnAG4AIAB0AGUAYQBtAC4AaAB0AHQAcAA6AC8ALwB3AHcAdwAuAGcAbwBvAGcAbABlAC4AYwBvAG0ALwBnAGUAdAAvAG4AbwB0AG8ALwBoAHQAdABwADoALwAvAHcAdwB3AC4AbQBvAG4AbwB0AHkAcABlAC4AYwBvAG0ALwBzAHQAdQBkAGkAbwBUAGgAaQBzACAARgBvAG4AdAAgAFMAbwBmAHQAdwBhAHIAZQAgAGkAcwAgAGwAaQBjAGUAbgBzAGUAZAAgAHUAbgBkAGUAcgAgAHQAaABlACAAUwBJAEwAIABPAHAAZQBuACAARgBvAG4AdAAgAEwAaQBjAGUAbgBzAGUALAAgAFYAZQByAHMAaQBvAG4AIAAxAC4AMQAuACAAVABoAGkAcwAgAEYAbwBuAHQAIABTAG8AZgB0AHcAYQByAGUAIABpAHMAIABkAGkAcwB0AHIAaQBiAHUAdABlAGQAIABvAG4AIABhAG4AIAAiAEEAUwAgAEkAUwAiACAAQgBBAFMASQBTACwAIABXAEkAVABIAE8AVQBUACAAVwBBAFIAUgBBAE4AVABJAEUAUwAgAE8AUgAgAEMATwBOAEQASQBUAEkATwBOAFMAIABPAEYAIABBAE4AWQAgAEsASQBOAEQALAAgAGUAaQB0AGgAZQByACAAZQB4AHAAcgBlAHMAcwAgAG8AcgAgAGkAbQBwAGwAaQBlAGQALgAgAFMAZQBlACAAdABoAGUAIABTAEkATAAgAE8AcABlAG4AIABGAG8AbgB0ACAATABpAGMAZQBuAHMAZQAgAGYAbwByACAAdABoAGUAIABzAHAAZQBjAGkAZgBpAGMAIABsAGEAbgBnAHUAYQBnAGUALAAgAHAAZQByAG0AaQBzAHMAaQBvAG4AcwAgAGEAbgBkACAAbABpAG0AaQB0AGEAdABpAG8AbgBzACAAZwBvAHYAZQByAG4AaQBuAGcAIAB5AG8AdQByACAAdQBzAGUAIABvAGYAIAB0AGgAaQBzACAARgBvAG4AdAAgAFMAbwBmAHQAdwBhAHIAZQAuAGgAdAB0AHAAOgAvAC8AcwBjAHIAaQBwAHQAcwAuAHMAaQBsAC4AbwByAGcALwBPAEYATAACAAAAAAAA/5wAMgAAAAAAAAAAAAAAAAAAAAAAAAAAAIwAAAECAQMBBAEFAQYBBwEIAQkBCgELAQwBDQEOAQ8BEAERARIBEwEUARUAEAEWARcBGAEZARoBGwEcAR0BHgEfASABIQEiASMBJAElASYBJwEoASkBKgErASwBLQEuAS8BMAExATIBMwE0ATUBNgE3ATgBOQE6ATsBPAE9AT4BPwFAAUEBQgFDAUQBRQFGAUcBSAFJAUoBSwFMAU0BTgFPAVABUQFSAVMBVAFVAVYBVwFYAVkBWgFbAVwBXQFeAV8BYAFhAWIBYwFkAWUBZgFnAWgBaQFqAWsBbAFtAW4AAwFvAXABcQFyAXMBdAF1AXYBdwF4AXkBegF7AXwBfQF+AX8BgAGBAYIBgwGEAYUBhgGHAYgBiQGKAkNSBE5VTEwHdW5pMEU1QQd1bmkwRTNGB3VuaTBFMUEHdW5pMEUwOAd1bmkwRTBBB3VuaTBFMDkHdW5pMEUwQwd1bmkwRTBFDXVuaTBFMEUuc2hvcnQHdW5pMEUxNAd1bmkwRTU4B3VuaTBFNTUHdW5pMEUxRAd1bmkwRTFGB3VuaTBFNEYHdW5pMEU1NAd1bmkwRTJCB3VuaTBFMkUHdW5pMjAxMAd1bmkwRTAyB3VuaTBFMDUHdW5pMEUwMwd1bmkwRTA0B3VuaTBFMDYHdW5pMEU1Qgd1bmkwRTAxB3VuaTBFNDUHdW5pMEUyQw11bmkwRTJDLnNob3J0B3VuaTBFMjUHdW5pMEUyNg11bmkwRTI2LnNob3J0C3VuaTBFMjYwRTQ1B3VuaTAzMzELdW5pMDMzMS5hbHQHdW5pMEU0Qg51bmkwRTRCLm5hcnJvdw11bmkwRTRCLnNtYWxsB3VuaTBFNDgOdW5pMEU0OC5uYXJyb3cNdW5pMEU0OC5zbWFsbAd1bmkwRTMxDnVuaTBFMzEubmFycm93B3VuaTBFNDkOdW5pMEU0OS5uYXJyb3cNdW5pMEU0OS5zbWFsbAd1bmkwRTRBDnVuaTBFNEEubmFycm93DXVuaTBFNEEuc21hbGwHdW5pMEU0Nw51bmkwRTQ3Lm5hcnJvdwd1bmkwRTQ2B3VuaTBFMjEHdW5pMDBBMAd1bmkwRTA3B3VuaTBFNEQOdW5pMEU0RC5uYXJyb3cYbmlraGFoaXRfbWFpQ2hhdHRhd2F0aGFpH25pa2hhaGl0X21haUNoYXR0YXdhdGhhaS5uYXJyb3cSbmlraGFoaXRfbWFpRWt0aGFpGW5pa2hhaGl0X21haUVrdGhhaS5uYXJyb3cTbmlraGFoaXRfbWFpVGhvdGhhaRpuaWtoYWhpdF9tYWlUaG90aGFpLm5hcnJvdxNuaWtoYWhpdF9tYWlUcml0aGFpGm5pa2hhaGl0X21haVRyaXRoYWkubmFycm93B3VuaTBFNTkHdW5pMEUxMwd1bmkwRTE5B3VuaTBFMkQHdW5pMEU1MQd1bmkwRTJGB3VuaTBFM0ENdW5pMEUzQS5zbWFsbAd1bmkwRTFFB3VuaTBFMUMHdW5pMEUyMAd1bmkwRTFCB3VuaTBFMjMHdW5pMEUyNA11bmkwRTI0LnNob3J0C3VuaTBFMjQwRTQ1B3VuaTBFMzAHdW5pMEUzMgd1bmkwRTQxB3VuaTBFNDQHdW5pMEU0Mwd1bmkwRTMzB3VuaTBFNDAHdW5pMEUzNA51bmkwRTM0Lm5hcnJvdwd1bmkwRTM1DnVuaTBFMzUubmFycm93B3VuaTBFNDIHdW5pMEUzOA11bmkwRTM4LnNtYWxsB3VuaTBFMzYOdW5pMEUzNi5uYXJyb3cHdW5pMEUzNw51bmkwRTM3Lm5hcnJvdwd1bmkwRTM5DXVuaTBFMzkuc21hbGwHdW5pMEU1Nwd1bmkwRTU2B3VuaTBFMjkHdW5pMEUyOAd1bmkwRTBCB3VuaTBFMkEHdW5pMEU0Qw51bmkwRTRDLm5hcnJvdw11bmkwRTRDLnNtYWxsB3VuaTBFMTEHdW5pMEUxMgd1bmkwRTE3B3VuaTBFMTAMdW5pMEUxMC5sZXNzB3VuaTBFMTgHdW5pMEUxNgd1bmkwRTUzCXRpbGRlY29tYgd1bmkwRTBGDXVuaTBFMEYuc2hvcnQHdW5pMEUxNQd1bmkwRTUyB3VuaTAyQkMHdW5pMDJENwd1bmkyMDBCB3VuaTIwMEMHdW5pMjAwRAd1bmkyNUNDB3VuaTBFMjcHdW5pMEU0RQd1bmkwRTIyB3VuaTBFMEQMdW5pMEUwRC5sZXNzB3VuaTBFNTAAAQAB//8ADwABAAIADgAAAAAAAACcAAIAFwAFAAwAAQAPABAAAQATABQAAQAXABsAAQAdAB0AAQAfACMAAQAlADYAAwA4ADgAAQA6ADoAAQA7AEQAAwBGAEgAAQBLAEwAAwBNAFMAAQBcAF8AAwBhAGgAAwBrAG4AAQBwAHIAAwBzAHkAAQB7AHsAAwB8AH4AAQCFAIYAAQCHAIcAAwCIAIoAAQABAAIAAAAMAAAAIAABAAgAJQAmAEsATABhAGIAZwBoAAIABwAnADYAAAA7ADwAEABcAF8AEgBjAGYAFgBwAHIAGgB7AHsAHQCHAIcAHgAAAAEAAAAKACgAUAACREZMVAAOdGhhaQAOAAQAAAAA//8AAwAAAAEAAgADa2VybgAUbWFyawAabWttawAgAAAAAQAAAAAAAQABAAAAAgACAAMABAAKAbYFxgZ4AAIACAACAAoAfAABAB4ABAAAAAoANgA2ADwAbABWAFYAVgBWAFYAbAABAAoADgASAEUASQBXAFgAWQBbAGAAiwABAA3/9gAGAA3/9gAO//YAEv/2AEn/9gBqAAoAi//2AAUAOv/YAFH/9gB4/+wAhv/2AIj/4gABAGr/7AACAEQABAAAAFYAZgACAA0AAP/x//T/9f/2/+3/9v/jAAD/9v/2//b/+gAAAAAAAAAAAAAAAAAAAAD/7AAAAAAAAAAAAAEABwAOABIAVwBYAFkAWwBgAAEADgAFAAEAAAAAAAAAAQACACEABQAFAAMABgAGAAcABwAHAAIACAAIAAMACQAJAAEADAAMAAYAEAAQAAUAFAAUAAoAFwAXAAIAGAAYAAQAGQAZAAIAGgAaAAQAGwAbAAkAHwAfAAUAIQAhAAsARgBGAAEARwBHAAwASABIAAoASQBJAAgATQBNAAUAUABQAAMAUgBUAAEAawBrAAMAbABsAAQAbQBtAAIAbgBuAAsAcwBzAAkAdAB0AAYAdgB3AAcAeQB5AAEAfgB+AAYAiQCKAAEAiwCLAAgABAAAAAEACAABAAwAQAACAJ4BPAACAAgAJQA2AAAAOwA8ABIASwBMABQAXABfABYAYQBoABoAcAByACIAewB7ACUAhwCHACYAAgAPAAUADAAAAA8AEAAIABMAFAAKABcAGwAMAB0AHQARAB8AIwASADgAOAAXADoAOgAYAEYASAAZAE0AUwAcAGsAbgAjAHMAeQAnAHwAfgAuAIUAhgAxAIgAigAzACcAAAPGAAADzAABBSoAAQUSAAEFzgABBSoAAQUMAAEFzgABBSoAAQUYAAEFKgABBQYAAQXOAAEFKgABBQwAAQXOAAEFKgABBRIAAQUqAAEFDAAAA94AAAPSAAEFKgABBRIAAQUqAAEFEgAAA94AAAPYAAEFKgABBRIAAQUqAAEFGAAAA94AAAPkAAEFKgABBR4AAQXOAAEFJAABBSoANgHEAUYCTgDaASIA4AH6Aq4A5gDsAmwCfgJ4An4A8gD4AbIA/gEEAQoBEAEWARwBOgEiASgBLgIAATQBOgFAAUYBTAI8AVIBWAFeAAABZAFqAhIBpgJsAn4CeAFwAXYBfAGCAYgBjgK6AZQBmgGgAaYChAGsAbIBuAG+AnIBxAHKAdAB1gHcAeIB6AKuAe4B9AH6AgACBgIMAhICGAIeAiQCKgIwAjYCPAJCAkgCTgJUAloCYAJmAn4CbAJyAngCfgKEAooCkAKWApwCogKoAq4CtAK6AsACxgABAcQCGAABAd0CFgABAyQAAAABAzgCGAABAhcAAAABAg8CGAABAZQCGAABAicAAAABAd0CGAABAgYAAAABAgkCGAABAcYAAAABAb0AAAABAdECGAABAhsAAAABAcAAAAABAdQCGAABAhUAAAABAgoCGAABAfIAAAABAggAAAABAf0CGAABAhoAAAABAhEAAAABAigCGAABAgECHQABAf8AAAABAhUCGAABAYsAAAABAbcCGAABAzQAAAABAgwAAAABAgwCGAABAbcAAAABAdsCGAABAmQCGAABAjAAAAABAjACGAABAgoAAAABAfYAAAABAXoCGAABAY8AAAABAcACGAABAgn/QwABAfgCGAABAgn/XgABAfoAAAABAhkCGAABAgsAAAABAhACGAABAcQAAAABAe0CGAABAeoAAAABAeoCGAABAiMAAAABAhgCGAABAz8AAAABA1ICGAABAhAAAAABAgUCGAABAc3/QwABAdICGAABAasAAAABAd8CGAABAb4AAAABAdgCGAABAgkAAAABAgr/QwABAf8CGAABAgr/XgABAf4CGAABAisAAAABAh8CGAABAiIAAAABAiICGAABAWkAAAABAZ0CGAABAesAAAABAgECGAABAwD/XwABAzQCGAABAxgAAAABAyoCGAAGABAAAQAKAAAAAQAMACAAAQAwAHYAAQAIACUAJgBLAEwAYQBiAGcAaAABAAYASwBMAGEAYgBnAGgACAAAACIAAAAoAAAAOgAAAC4AAAA6AAAANAAAADoAAABAAAH/3QAAAAH/yAAAAAH/r/9eAAH/r/9dAAH/pwAAAAH/sP9dAAYADgAUABoAIAAmACwAAf+n/0YAAf+w/qkAAf+n/vEAAf+v/lkAAf+n/vcAAf+w/lkABgAQAAEACgABAAEADAA6AAEAYgEKAAIABwAnADYAAAA7ADwAEABcAF8AEgBjAGYAFgBwAHIAGgB7AHsAHQCHAIcAHgACAAYAJwA2AAAAOwA8ABAAXABfABIAYwBmABYAcAByABoAhwCHAB0AHwAAAKIAAACKAAABRgAAAKIAAACEAAABRgAAAKIAAACQAAAAogAAAH4AAAFGAAAAogAAAIQAAAFGAAAAogAAAIoAAACiAAAAhAAAAKIAAACKAAAAogAAAIoAAACiAAAAigAAAKIAAACQAAAAogAAAJYAAAFGAAAAnAAAAKIAAf8cAhkAAf8cAhgAAf8dAhgAAf8eAhgAAf7jAhgAAf+yAhgAAf+nAhgAHgA+AEQAegBKAFAAegBWAFwAYgBoAHoAbgB0AHoAgACGAKQAjACSAJgAngCqAKQAqgCwALYAvADCAMgAzgAB/2ADTQAB/tADTAAB/6cDTQAB/wADTAAB/8UCywAB/uwC3AAB/0ADTQAB/uoDTQAB/zgDTQAB/qwDTQAB/6cD8QAB/zwDTQAB/sMDOAAB/toDBAAB/6cCyQAB/x0CyQAB/6cDBAAB/4oDBAAB/x0DBAAB/2YDBAAB/uEDBAAB/5QDAwAB/tACzQAB/6cD8gAB/5cC/gABAAAACgA2AGIAAkRGTFQADnRoYWkAHAAEAAAAAP//AAIAAAACAAQAAAAA//8AAwAAAAEAAgADYWFsdAAUY2NtcAAcbGlnYQAmAAAAAgAAAAEAAAADAAIAAwAEAAAAAQAJAAoAFgBUAIoApgDwAooDBAMuAzwDWAABAAAAAQAIAAEABgABAAEAFgAKAB8AIgAlAC0ANQA7AD0APwBBAEMASwBSAFwAXgBhAGMAZQBnAHYAfACJAAMAAAABAAgAAQLuAAUAEAAWABwAIgAoAAIAKAApAAIAKwAsAAIAMAAxAAIAMwA0AAIAcQByAAIAAAABAAgAAQAIAAEADgABAAEAWgACADsAVgAEAAAAAQAIAAEANgAEAA4AGAAiACwAAQAEAD0AAgA7AAEABAA/AAIAOwABAAQAQQACADsAAQAEAEMAAgA7AAEABAAnACoALwAyAAYAAAAKABoAPABaAJgAzgDgAP4BHgFGAXgAAwAAAAEAEgABARgAAQAAAAUAAQAGAAoAIgBSAHYAfACJAAMAAQASAAEA9gAAAAEAAAAFAAEABAALACMAUwB9AAMAAQASAAECAAAAAAEAAAAFAAEAFAAnACoALQAuAC8AMgA1ADYAOwA8AFwAXQBeAF8AYwBkAGUAZgBwAIcAAwAAAAEAEgABABgAAQAAAAUAAQABAB8AAQANACcAKgAtAC8AMgA1ADsAXABeAGMAZQBwAIcAAwABAG4AAQFUAAAAAQAAAAYAAwABAFwAAQASAAAAAQAAAAUAAQAEAD0APwBBAEMAAwABABIAAQFcAAAAAQAAAAcAAQAFACgAKwAwADMAcQADAAIAFAAeAAEBPAAAAAEAAAAIAAEAAwBLAGEAZwABAAMADwAQAFAAAwABABIAAQAiAAAAAQAAAAUAAQAGAC4ANgBdAF8AZABmAAEABgAtADUAXABeAGMAZQADAAEAEgABABwAAAABAAAABQABAAMACQBGAHQAAQABACUAAQAAAAEACAACADoAGgALACAAIwAmACkALAAuADEANAA2AD4AQABCAEQATABTAF0AXwBiAGQAZgBoAHIAdwB9AIoAAQAaAAoAHwAiACUAJwAqAC0ALwAyADUAPQA/AEEAQwBLAFIAXABeAGEAYwBlAGcAcAB2AHwAiQABAAAAAQAIAAEABgABAAEADAAnACoALQAvADIANQA7AFwAXgBjAGUAcAABAAAAAQAIAAEAFAACAAEAAAABAAgAAQAGAAEAAQAFACcAKgAvADIAcAAEAAAAAQAIAAEAHgACAAoAFAABAAQAJAACAB4AAQAEAFQAAgAeAAEAAgAiAFIAAAABAAAAAA==) format(\"truetype\");unicode-range:U+0E00-0E7F}\n@font-face{font-family:ReportThai;font-weight:600 900;src:url(data:font/ttf;base64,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AG8AUwBhAG4AcwBUAGgAYQBpAC0AQgBvAGwAZABOAG8AdABvACAAaQBzACAAYQAgAHQAcgBhAGQAZQBtAGEAcgBrACAAbwBmACAARwBvAG8AZwBsAGUAIABJAG4AYwAuAE0AbwBuAG8AdAB5AHAAZQAgAEkAbQBhAGcAaQBuAGcAIABJAG4AYwAuAE0AbwBuAG8AdAB5AHAAZQAgAEQAZQBzAGkAZwBuACAAVABlAGEAbQBEAGUAcwBpAGcAbgBlAGQAIABiAHkAIABNAG8AbgBvAHQAeQBwAGUAIABkAGUAcwBpAGcAbgAgAHQAZQBhAG0ALgBoAHQAdABwADoALwAvAHcAdwB3AC4AZwBvAG8AZwBsAGUALgBjAG8AbQAvAGcAZQB0AC8AbgBvAHQAbwAvAGgAdAB0AHAAOgAvAC8AdwB3AHcALgBtAG8AbgBvAHQAeQBwAGUALgBjAG8AbQAvAHMAdAB1AGQAaQBvAFQAaABpAHMAIABGAG8AbgB0ACAAUwBvAGYAdAB3AGEAcgBlACAAaQBzACAAbABpAGMAZQBuAHMAZQBkACAAdQBuAGQAZQByACAAdABoAGUAIABTAEkATAAgAE8AcABlAG4AIABGAG8AbgB0ACAATABpAGMAZQBuAHMAZQAsACAAVgBlAHIAcwBpAG8AbgAgADEALgAxAC4AIABUAGgAaQBzACAARgBvAG4AdAAgAFMAbwBmAHQAdwBhAHIAZQAgAGkAcwAgAGQAaQBzAHQAcgBpAGIAdQB0AGUAZAAgAG8AbgAgAGEAbgAgACIAQQBTACAASQBTACIAIABCAEEAUwBJAFMALAAgAFcASQBUAEgATwBVAFQAIABXAEEAUgBSAEEATgBUAEkARQBTACAATwBSACAAQwBPAE4ARABJAFQASQBPAE4AUwAgAE8ARgAgAEEATgBZACAASwBJAE4ARAAsACAAZQBpAHQAaABlAHIAIABlAHgAcAByAGUAcwBzACAAbwByACAAaQBtAHAAbABpAGUAZAAuACAAUwBlAGUAIAB0AGgAZQAgAFMASQBMACAATwBwAGUAbgAgAEYAbwBuAHQAIABMAGkAYwBlAG4AcwBlACAAZgBvAHIAIAB0AGgAZQAgAHMAcABlAGMAaQBmAGkAYwAgAGwAYQBuAGcAdQBhAGcAZQAsACAAcABlAHIAbQBpAHMAcwBpAG8AbgBzACAAYQBuAGQAIABsAGkAbQBpAHQAYQB0AGkAbwBuAHMAIABnAG8AdgBlAHIAbgBpAG4AZwAgAHkAbwB1AHIAIAB1AHMAZQAgAG8AZgAgAHQAaABpAHMAIABGAG8AbgB0ACAAUwBvAGYAdAB3AGEAcgBlAC4AaAB0AHQAcAA6AC8ALwBzAGMAcgBpAHAAdABzAC4AcwBpAGwALgBvAHIAZwAvAE8ARgBMAAIAAAAAAAD/nAAyAAAAAAAAAAAAAAAAAAAAAAAAAAAAjAAAAQIBAwEEAQUBBgEHAQgBCQEKAQsBDAENAQ4BDwEQAREBEgETARQBFQAQARYBFwEYARkBGgEbARwBHQEeAR8BIAEhASIBIwEkASUBJgEnASgBKQEqASsBLAEtAS4BLwEwATEBMgEzATQBNQE2ATcBOAE5AToBOwE8AT0BPgE/AUABQQFCAUMBRAFFAUYBRwFIAUkBSgFLAUwBTQFOAU8BUAFRAVIBUwFUAVUBVgFXAVgBWQFaAVsBXAFdAV4BXwFgAWEBYgFjAWQBZQFmAWcBaAFpAWoBawFsAW0BbgADAW8BcAFxAXIBcwF0AXUBdgF3AXgBeQF6AXsBfAF9AX4BfwGAAYEBggGDAYQBhQGGAYcBiAGJAYoCQ1IETlVMTAd1bmkwRTVBB3VuaTBFM0YHdW5pMEUxQQd1bmkwRTA4B3VuaTBFMEEHdW5pMEUwOQd1bmkwRTBDB3VuaTBFMEUNdW5pMEUwRS5zaG9ydAd1bmkwRTE0B3VuaTBFNTgHdW5pMEU1NQd1bmkwRTFEB3VuaTBFMUYHdW5pMEU0Rgd1bmkwRTU0B3VuaTBFMkIHdW5pMEUyRQd1bmkyMDEwB3VuaTBFMDIHdW5pMEUwNQd1bmkwRTAzB3VuaTBFMDQHdW5pMEUwNgd1bmkwRTVCB3VuaTBFMDEHdW5pMEU0NQd1bmkwRTJDDXVuaTBFMkMuc2hvcnQHdW5pMEUyNQd1bmkwRTI2DXVuaTBFMjYuc2hvcnQLdW5pMEUyNjBFNDUHdW5pMDMzMQt1bmkwMzMxLmFsdAd1bmkwRTRCDnVuaTBFNEIubmFycm93DXVuaTBFNEIuc21hbGwHdW5pMEU0OA51bmkwRTQ4Lm5hcnJvdw11bmkwRTQ4LnNtYWxsB3VuaTBFMzEOdW5pMEUzMS5uYXJyb3cHdW5pMEU0OQ51bmkwRTQ5Lm5hcnJvdw11bmkwRTQ5LnNtYWxsB3VuaTBFNEEOdW5pMEU0QS5uYXJyb3cNdW5pMEU0QS5zbWFsbAd1bmkwRTQ3DnVuaTBFNDcubmFycm93B3VuaTBFNDYHdW5pMEUyMQd1bmkwMEEwB3VuaTBFMDcHdW5pMEU0RA51bmkwRTRELm5hcnJvdxhuaWtoYWhpdF9tYWlDaGF0dGF3YXRoYWkfbmlraGFoaXRfbWFpQ2hhdHRhd2F0aGFpLm5hcnJvdxJuaWtoYWhpdF9tYWlFa3RoYWkZbmlraGFoaXRfbWFpRWt0aGFpLm5hcnJvdxNuaWtoYWhpdF9tYWlUaG90aGFpGm5pa2hhaGl0X21haVRob3RoYWkubmFycm93E25pa2hhaGl0X21haVRyaXRoYWkabmlraGFoaXRfbWFpVHJpdGhhaS5uYXJyb3cHdW5pMEU1OQd1bmkwRTEzB3VuaTBFMTkHdW5pMEUyRAd1bmkwRTUxB3VuaTBFMkYHdW5pMEUzQQ11bmkwRTNBLnNtYWxsB3VuaTBFMUUHdW5pMEUxQwd1bmkwRTIwB3VuaTBFMUIHdW5pMEUyMwd1bmkwRTI0DXVuaTBFMjQuc2hvcnQLdW5pMEUyNDBFNDUHdW5pMEUzMAd1bmkwRTMyB3VuaTBFNDEHdW5pMEU0NAd1bmkwRTQzB3VuaTBFMzMHdW5pMEU0MAd1bmkwRTM0DnVuaTBFMzQubmFycm93B3VuaTBFMzUOdW5pMEUzNS5uYXJyb3cHdW5pMEU0Mgd1bmkwRTM4DXVuaTBFMzguc21hbGwHdW5pMEUzNg51bmkwRTM2Lm5hcnJvdwd1bmkwRTM3DnVuaTBFMzcubmFycm93B3VuaTBFMzkNdW5pMEUzOS5zbWFsbAd1bmkwRTU3B3VuaTBFNTYHdW5pMEUyOQd1bmkwRTI4B3VuaTBFMEIHdW5pMEUyQQd1bmkwRTRDDnVuaTBFNEMubmFycm93DXVuaTBFNEMuc21hbGwHdW5pMEUxMQd1bmkwRTEyB3VuaTBFMTcHdW5pMEUxMAx1bmkwRTEwLmxlc3MHdW5pMEUxOAd1bmkwRTE2B3VuaTBFNTMJdGlsZGVjb21iB3VuaTBFMEYNdW5pMEUwRi5zaG9ydAd1bmkwRTE1B3VuaTBFNTIHdW5pMDJCQwd1bmkwMkQ3B3VuaTIwMEIHdW5pMjAwQwd1bmkyMDBEB3VuaTI1Q0MHdW5pMEUyNwd1bmkwRTRFB3VuaTBFMjIHdW5pMEUwRAx1bmkwRTBELmxlc3MHdW5pMEU1MAABAAH//wAPAAEAAgAOAAAAAAAAAJwAAgAXAAUADAABAA8AEAABABMAFAABABcAGwABAB0AHQABAB8AIwABACUANgADADgAOAABADoAOgABADsARAADAEYASAABAEsATAADAE0AUwABAFwAXwADAGEAaAADAGsAbgABAHAAcgADAHMAeQABAHsAewADAHwAfgABAIUAhgABAIcAhwADAIgAigABAAEAAgAAAAwAAAAgAAEACAAlACYASwBMAGEAYgBnAGgAAgAHACcANgAAADsAPAAQAFwAXwASAGMAZgAWAHAAcgAaAHsAewAdAIcAhwAeAAAAAQAAAAoAKABQAAJERkxUAA50aGFpAA4ABAAAAAD//wADAAAAAQACAANrZXJuABRtYXJrABpta21rACAAAAABAAAAAAABAAEAAAACAAIAAwAEAAoBtgXYBooAAgAIAAIACgB8AAEAHgAEAAAACgA2ADYAPABsAFYAVgBWAFYAVgBsAAEACgAOABIARQBJAFcAWABZAFsAYACLAAEADf/2AAYADf/2AA7/9gAS//YASf/2AGoACgCL//YABQA6/+QAUf/8AHj/8gCG//wAiP/uAAEAav/sAAIARAAEAAAAVgBmAAIADQAA//n/4P/5//b/8v/2//kAAP/2//z//P/6AAAAAAAAAAAAAAAAAAAAAP/2AAAAAAAAAAAAAQAHAA4AEgBXAFgAWQBbAGAAAQAOAAUAAQAAAAAAAAABAAIAIQAFAAUAAwAGAAYABwAHAAcAAgAIAAgAAwAJAAkAAQAMAAwABgAQABAABQAUABQACgAXABcAAgAYABgABAAZABkAAgAaABoABAAbABsACQAfAB8ABQAhACEACwBGAEYAAQBHAEcADABIAEgACgBJAEkACABNAE0ABQBQAFAAAwBSAFQAAQBrAGsAAwBsAGwABABtAG0AAgBuAG4ACwBzAHMACQB0AHQABgB2AHcABwB5AHkAAQB+AH4ABgCJAIoAAQCLAIsACAAEAAAAAQAIAAEADABAAAIAngE8AAIACAAlADYAAAA7ADwAEgBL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AAEAAAABAAgAAQAGAAEAAQAWAAoAHwAiACUALQA1ADsAPQA/AEEAQwBLAFIAXABeAGEAYwBlAGcAdgB8AIkAAwAAAAEACAABAu4ABQAQABYAHAAiACgAAgAoACkAAgArACwAAgAwADEAAgAzADQAAgBxAHIAAgAAAAEACAABAAgAAQAOAAEAAQBaAAIAOwBWAAQAAAABAAgAAQA2AAQADgAYACIALAABAAQAPQACADsAAQAEAD8AAgA7AAEABABBAAIAOwABAAQAQwACADsAAQAEACcAKgAvADIABgAAAAoAGgA8AFoAmADOAOAA/gEeAUYBeAADAAAAAQASAAEBGAABAAAABQABAAYACgAiAFIAdgB8AIkAAwABABIAAQD2AAAAAQAAAAUAAQAEAAsAIwBTAH0AAwABABIAAQIAAAAAAQAAAAUAAQAUACcAKgAtAC4ALwAyADUANgA7ADwAXABdAF4AXwBjAGQAZQBmAHAAhwADAAAAAQASAAEAGAABAAAABQABAAEAHwABAA0AJwAqAC0ALwAyADUAOwBcAF4AYwBlAHAAhwADAAEAbgABAVQAAAABAAAABgADAAEAXAABABIAAAABAAAABQABAAQAPQA/AEEAQwADAAEAEgABAVwAAAABAAAABwABAAUAKAArADAAMwBxAAMAAgAUAB4AAQE8AAAAAQAAAAgAAQADAEsAYQBnAAEAAwAPABAAUAADAAEAEgABACIAAAABAAAABQABAAYALgA2AF0AXwBkAGYAAQAGAC0ANQBcAF4AYwBlAAMAAQASAAEAHAAAAAEAAAAFAAEAAwAJAEYAdAABAAEAJQABAAAAAQAIAAIAOgAaAAsAIAAjACYAKQAsAC4AMQA0ADYAPgBAAEIARABMAFMAXQBfAGIAZABmAGgAcgB3AH0AigABABoACgAfACIAJQAnACoALQAvADIANQA9AD8AQQBDAEsAUgBcAF4AYQBjAGUAZwBwAHYAfACJAAEAAAABAAgAAQAGAAEAAQAMACcAKgAtAC8AMgA1ADsAXABeAGMAZQBwAAEAAAABAAgAAQAUAAIAAQAAAAEACAABAAYAAQABAAUAJwAqAC8AMgBwAAQAAAABAAgAAQAeAAIACgAUAAEABAAkAAIAHgABAAQAVAACAB4AAQACACIAUgAAAAEAAAAA) format(\"truetype\");unicode-range:U+0E00-0E7F}\n" + `
@page{size:A4 portrait;margin:14mm 12mm 15mm}*{box-sizing:border-box}body{margin:0;background:#e8edf3;color:#18334c;font:11px/1.5 ReportThai,"Segoe UI",Tahoma,Arial,sans-serif}main{max-width:210mm;margin:12px auto;background:white;padding:14mm;box-shadow:0 3px 18px #152d4620}.toolbar{max-width:210mm;margin:12px auto;text-align:right}.toolbar button{background:#075c78;color:white;padding:10px 20px;border:0;border-radius:5px;font-weight:bold;cursor:pointer}header{border-top:5px solid #12344e;padding-top:13px;border-bottom:1px solid #97adbf;margin-bottom:19px}.brand{font-weight:800;color:#153a58;font-size:16px;letter-spacing:.6px}.brand span{font-size:8px;margin-left:10px;color:#536e81}.kicker{font-size:8px;letter-spacing:1.2px;color:#08748a;margin:15px 0 3px}h1{font-size:23px;line-height:1.25;margin:0 0 14px;overflow-wrap:anywhere}.meta{display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;background:#f0f5f8;padding:11px;margin-bottom:10px;font-size:9px;color:#526b7c}.meta b{display:block;color:#18334c;font-size:11px;overflow-wrap:anywhere}section{margin:17px 0}h2{font-size:14px;line-height:1.35;color:#123a56;border-left:3px solid #138399;padding-left:8px;margin:0 0 10px;break-after:avoid}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:7px;margin:0 0 12px;break-inside:avoid}.cards div{border:1px solid #c9d9e5;border-top:3px solid #137d91;border-radius:3px;padding:10px;background:#f6f9fb}.cards small{display:block;color:#536b7e;font-size:9px}.cards strong{display:block;font-size:17px;color:#12344e;overflow-wrap:anywhere;margin-top:4px;font-variant-numeric:tabular-nums}table{border-collapse:collapse;width:100%;table-layout:auto;font-size:9.5px;line-height:1.4;font-variant-numeric:tabular-nums}thead{display:table-header-group}th{text-align:left;background:#183d58;color:#fff;padding:7px 5px;font-weight:600}td{padding:7px 5px;border-bottom:1px solid #d2dee6;vertical-align:top;overflow-wrap:anywhere;word-break:break-word}td:nth-child(2){min-width:70px}tbody tr:nth-child(even){background:#f2f6f9}tr,tfoot{break-inside:avoid}tfoot{font-weight:bold;border-top:2px solid #164660;background:#eaf2f7}td .metric{display:block;color:#52697b;font-size:8px;white-space:normal}.PASS{color:#006747;font-weight:bold}.FAIL{color:#a51f35;font-weight:bold}.ERROR{color:#895600;font-weight:bold}.note{font-size:9px;color:#526778;line-height:1.55;background:#f2f6f9;border-left:2px solid #91aab9;padding:8px 10px;break-inside:avoid}.distribution{font-size:10px}.sign{display:grid;grid-template-columns:1fr 1fr;gap:22px;break-inside:avoid}.sign div{border:1px solid #c9d9e5;padding:12px;overflow-wrap:anywhere}.sign p{margin:16px 0}.basis p{margin:5px 0}footer{border-top:1px solid #9eb0bf;color:#526b7e;font-size:8px;padding:9px 0;overflow-wrap:anywhere}@media print{body{background:white}main{max-width:none;margin:0;padding:0;box-shadow:none}.toolbar{display:none}*{print-color-adjust:exact;-webkit-print-color-adjust:exact}}@media screen and (max-width:600px){main{margin:0;padding:14px}.meta,.sign{grid-template-columns:1fr}.cards{grid-template-columns:repeat(2,minmax(0,1fr))}table{font-size:8px}}
.q-basis{margin:0 0 8px;color:#526b7c;font-size:9px;line-height:1.5;break-after:avoid}
.quality-table{table-layout:fixed;font-size:8.5pt;line-height:1.35}
.quality-table th,.quality-table td{padding:7px 4px;vertical-align:middle;word-break:normal;overflow-wrap:anywhere}
.quality-table th{font-size:7.7pt;line-height:1.25}
.quality-table td:nth-child(2){min-width:0}
.quality-table .q-index,.quality-table .q-thumb,.quality-table .q-center{text-align:center}
.quality-table .q-file{text-align:left;font-size:8pt;line-height:1.5}
.quality-table .q-meta{display:block;font-size:7pt;color:#52697b;margin-top:4px;font-variant-numeric:tabular-nums}
.quality-table .q-score{text-align:center;font-variant-numeric:tabular-nums}
.quality-table .q-value{display:block;white-space:nowrap;font-weight:500;font-size:8.5pt}
.quality-table .q-status{display:block;margin-top:3px;font-size:7pt;line-height:1.3}
.quality-table .q-time{text-align:right;white-space:nowrap;padding-right:6px}
.quicklook-img{display:block;width:var(--quicklook-width,30mm);height:calc(var(--quicklook-width,30mm)*.72);max-width:100%;object-fit:contain;background:#102b3b;border:1px solid #b8c9d2;border-radius:2px;margin:auto}
.quicklook-missing{display:flex;align-items:center;justify-content:center;width:100%;min-height:14mm;background:#e9eff3;color:#627b8a;font-size:7pt}
.q-caption{font-size:8px;color:#526b7c;margin:7px 0 0;line-height:1.5}
@media screen and (max-width:650px){.quality-wrap{overflow-x:auto}.quality-table{min-width:650px}}
@media print{.quality-table tr{break-inside:avoid;page-break-inside:avoid}.quality-table thead{display:table-header-group}.quality-table th,.quality-table td{padding-top:6px;padding-bottom:6px}.quality-table{width:100%}}
.quality-table .q-header-limit{display:block;margin-top:4px;font-size:7pt;font-weight:400;color:#e0edf4;white-space:nowrap}
.quality-table .q-value{font-weight:600;font-size:9pt;line-height:1.35}
.quality-table .q-status{margin-top:5px;display:block;line-height:1.15}
.quality-table .q-row-limit{display:block;margin-bottom:3px;color:#536b7c;font-size:6.8pt}
.quality-table .q-pill{display:inline-block;min-width:30px;max-width:100%;padding:3px 4px;border:1px solid currentColor;border-radius:3px;font-size:6.8pt;font-weight:700;line-height:1.15;text-align:center;overflow-wrap:anywhere}
.quality-table .q-pill.PASS{background:#e5f4ed;color:#176642;border-color:#9bcbb1}
.quality-table .q-pill.FAIL{background:#fff0f0;color:#a51f35;border-color:#dfb4be}
.quality-table .q-pill.ERROR{background:#fff4de;color:#805600;border-color:#dfc28a}
.quality-table .q-overall .q-pill{font-size:7.2pt;font-weight:800;border-width:1.5px}
/* Two-tier table header: labels align on a single baseline, limits sit in a quieter secondary band. */
.quality-table thead tr:first-child th{padding:8px 4px 5px;font-size:7.8pt;line-height:1.2;vertical-align:middle;white-space:nowrap;overflow-wrap:normal}
.quality-table thead .q-file{padding-left:5px}
.quality-table thead .q-limit-row th{display:table-cell;background:#214b64;border-top:1px solid #41677c;color:#deebf2;text-align:center;padding:3px 4px 4px;font-size:6.5pt;font-weight:400;line-height:1.2;white-space:normal}
.quality-table .q-value{font-size:9.4pt;font-weight:600}
.quality-table .q-status{margin-top:4px}
.quality-table .q-score .q-pill{font-size:6pt;font-weight:600;min-width:25px;padding:2px 4px;border-radius:3px}
.quality-table .q-overall .q-pill{font-size:7.3pt;font-weight:800;padding:3px 4px;min-width:30px}
.quality-table .q-score .q-pill.PASS{background:#f0f8f4;border-color:#c0d9cc}
.quality-table .q-score .q-pill.FAIL{background:#fdf4f5;border-color:#e8c7ce}
.q-result-summary{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px 14px;font-size:8pt;line-height:1.5;padding:8px 4px 4px;color:#526b7c;break-inside:avoid}
.q-result-summary strong{margin-right:auto;color:#183d58;font-weight:600}
.q-result-summary b{font-size:9pt;margin-left:2px;font-variant-numeric:tabular-nums}
@media print{.quality-table thead tr:first-child th{padding:7px 4px 5px}.quality-table thead .q-limit-row th{padding:3px 4px 4px}}
`;

// Local vector import. GeoJSON/KML use longitude, latitude (WGS84). No network.
const AOI_MAX=100000;
function aoiRing(r){if(!Array.isArray(r)||r.length<3)throw Error('Invalid polygon ring');let p=r.map(v=>{if(!Array.isArray(v)||!Number.isFinite(v[0])||!Number.isFinite(v[1]))throw Error('Invalid coordinate');return [v[0],v[1]]});if(p.length>3&&p[0][0]===p.at(-1)[0]&&p[0][1]===p.at(-1)[1])p.pop();if(p.length<3)throw Error('Invalid polygon ring');return p}
function aoiValidate(polys){if(!polys.length)throw Error('No Polygon or MultiPolygon found');let count=0;const p=polys.map(poly=>{if(!poly.length)throw Error('Empty polygon');return poly.map(r=>{count+=r.length;if(count>AOI_MAX)throw Error('AOI exceeds 100,000 vertices; simplify in GIS first');return aoiRing(r)})});return p}
function parseGeoJSON(text){let obj=JSON.parse(text),out=[];function walk(g){if(!g)return;if(g.type==='FeatureCollection')g.features.forEach(walk);else if(g.type==='Feature')walk(g.geometry);else if(g.type==='GeometryCollection')g.geometries.forEach(walk);else if(g.type==='Polygon')out.push(g.coordinates);else if(g.type==='MultiPolygon')out.push(...g.coordinates)}walk(obj);let epsg=4326;if(obj.crs){let name=obj.crs.properties?.name||'',m=name.match(/EPSG(?::|::|\/0\/)(\d+)$/i);if(/CRS84$/i.test(name))epsg=4326;else if(m)epsg=+m[1];else throw Error('Unsupported GeoJSON CRS')}return {polygons:aoiValidate(out),epsg}}
function parseKML(text){const doc=new DOMParser().parseFromString(text,'application/xml');if(doc.getElementsByTagName('parsererror').length||doc.querySelector('parsererror'))throw Error('Invalid KML XML');const elements=(node,name)=>Array.from(node.getElementsByTagNameNS('*',name));const ring=node=>{let c=elements(node,'coordinates')[0];if(!c)throw Error('KML ring has no coordinates');return c.textContent.trim().split(/\s+/).map(s=>s.split(',').slice(0,2).map(Number))};let polys=elements(doc,'Polygon').map(p=>{let outer=elements(p,'outerBoundaryIs')[0];if(!outer)throw Error('KML polygon has no outer ring');return [ring(outer),...elements(p,'innerBoundaryIs').map(ring)]});return {polygons:aoiValidate(polys),epsg:4326}}
function aoiSigned(r){let x=r[0][0],y=r[0][1];return r.reduce((s,p,i)=>{let q=r[(i+1)%r.length];return s+(p[0]-x)*(q[1]-y)-(p[1]-y)*(q[0]-x)},0)/2}
function aoiInside(r,x,y){let inside=false;for(let i=0,j=r.length-1;i<r.length;j=i++){const [a,b]=r[i],[c,d]=r[j];if((b>y)!==(d>y)&&x<(c-a)*(y-b)/(d-b)+a)inside=!inside}return inside}
// ESRI Polygon/PolygonZ/PolygonM; parts classified by nesting, including holes and islands.
function parseShapefile(buffer){const d=new DataView(buffer);if(d.byteLength<100||d.getInt32(0)!==9994||d.getInt32(28,true)!==1000)throw Error('Invalid SHP header');let type=d.getInt32(32,true);if(![5,15,25].includes(type))throw Error('Only polygon Shapefiles are accepted');let out=[],count=0;
 for(let pos=100;pos<d.byteLength;){if(pos+8>d.byteLength)throw Error('Truncated SHP record');let bytes=d.getInt32(pos+4)*2,start=pos+8,end=start+bytes;if(bytes<4||end>d.byteLength)throw Error('Invalid SHP record length');pos=end;let t=d.getInt32(start,true);if(t===0)continue;if(t!==type||bytes<44)throw Error('Invalid polygon record');let parts=d.getInt32(start+36,true),points=d.getInt32(start+40,true);if(parts<1||points<3||points>AOI_MAX-count||44+parts*4+points*16>bytes)throw Error('Invalid or oversized SHP geometry');count+=points;let base=start+44+parts*4,rings=[];
 for(let j=0;j<parts;j++){let a=d.getInt32(start+44+j*4,true),b=j+1<parts?d.getInt32(start+48+j*4,true):points;if(a<0||b>points||b-a<3||(j===0&&a!==0))throw Error('Invalid SHP part');let ring=[];for(let k=a;k<b;k++)ring.push([d.getFloat64(base+k*16,true),d.getFloat64(base+k*16+8,true)]);rings.push(aoiRing(ring))}
 if(rings.length>2000)throw Error('Too many polygon parts; simplify the AOI');
 let sorted=rings.map(r=>({r,area:Math.abs(aoiSigned(r)),parent:null,depth:0,poly:null})).sort((a,b)=>b.area-a.area);
 for(let i=0;i<sorted.length;i++){let q=sorted[i];if(!q.area)throw Error('Zero-area SHP ring');for(let j=i-1;j>=0;j--){let p=sorted[j];if(p.area>q.area&&aoiInside(p.r,...q.r[0])){q.parent=p;q.depth=p.depth+1;break}}if(q.depth%2===0){q.poly=[q.r];out.push(q.poly)}else q.parent.poly.push(q.r)}
 }return aoiValidate(out)}
function supportedAOICRS(code){return code===4326||code===3857||(code>=32601&&code<=32660)||(code>=32701&&code<=32760)}
function parsePrj(text){let t=text.trim(),m=t.match(/(?:AUTHORITY|ID)\s*\[\s*"EPSG"\s*,\s*"?(\d+)"?\s*\]\s*\]\s*$/i);if(m&&supportedAOICRS(+m[1]))return +m[1];if(/(?:WGS[ _]?(?:19)?84|WGS_1984)/i.test(t)){let z=t.match(/UTM[_ ]+Zone[_ ]*(\d{1,2})[_ ]*([NS])/i);if(z&&+z[1]>=1&&+z[1]<=60)return (z[2].toUpperCase()==='N'?32600:32700)+ +z[1];if(/^GEOG(?:CS|CRS)\s*\[/i.test(t))return 4326;if(/(?:Pseudo[_ -]?Mercator|Web[_ -]?Mercator|Auxiliary[_ -]?Sphere)/i.test(t))return 3857}throw Error('Unsupported or unknown .prj CRS; use WGS84 / UTM WGS84 / Web Mercator or provide verified EPSG')}
const AOI_A=6378137,AOI_E=0.0066943799901413165,AOI_K=.9996,AOI_RAD=Math.PI/180;
function aoiUTMForward(lon,lat,code){let zone=code%100,phi=lat*AOI_RAD,lam=(lon-(zone*6-183))*AOI_RAD;if(lat < -80||lat >84||Math.abs(lam)>Math.PI/6)throw Error('Coordinates outside supported UTM projection extent');let e=AOI_E,ep=e/(1-e),N=AOI_A/Math.sqrt(1-e*Math.sin(phi)**2),T=Math.tan(phi)**2,C=ep*Math.cos(phi)**2,A=Math.cos(phi)*lam,M=AOI_A*((1-e/4-3*e**2/64-5*e**3/256)*phi-(3*e/8+3*e**2/32+45*e**3/1024)*Math.sin(2*phi)+(15*e**2/256+45*e**3/1024)*Math.sin(4*phi)-35*e**3/3072*Math.sin(6*phi));return [500000+AOI_K*N*(A+(1-T+C)*A**3/6+(5-18*T+T*T+72*C-58*ep)*A**5/120),(code>=32700?10000000:0)+AOI_K*(M+N*Math.tan(phi)*(A*A/2+(5-T+9*C+4*C*C)*A**4/24+(61-58*T+T*T+600*C-330*ep)*A**6/720))]}
function aoiUTMInverse(x,y,code){let e=AOI_E,ep=e/(1-e),M=(y-(code>=32700?10000000:0))/AOI_K,mu=M/(AOI_A*(1-e/4-3*e**2/64-5*e**3/256)),e1=(1-Math.sqrt(1-e))/(1+Math.sqrt(1-e)),p=mu+(3*e1/2-27*e1**3/32)*Math.sin(2*mu)+(21*e1**2/16-55*e1**4/32)*Math.sin(4*mu)+151*e1**3/96*Math.sin(6*mu)+1097*e1**4/512*Math.sin(8*mu),N=AOI_A/Math.sqrt(1-e*Math.sin(p)**2),R=AOI_A*(1-e)/(1-e*Math.sin(p)**2)**1.5,T=Math.tan(p)**2,C=ep*Math.cos(p)**2,D=(x-500000)/(N*AOI_K);return [code%100*6-183+(D-(1+2*T+C)*D**3/6+(5-2*C+28*T-3*C*C+8*ep+24*T*T)*D**5/120)/Math.cos(p)/AOI_RAD,(p-N*Math.tan(p)/R*(D*D/2-(5+3*T+10*C-4*C*C-9*ep)*D**4/24+(61+90*T+298*C+45*T*T-252*ep-3*C*C)*D**6/720))/AOI_RAD]}
function projectAOIPoint(p,from,to){if(!supportedAOICRS(from)||!supportedAOICRS(to))throw Error('Unsupported CRS: '+from+' → '+to);if(from===to)return p.slice();let ll=from===4326?p:from===3857?[p[0]/AOI_A/AOI_RAD,(2*Math.atan(Math.exp(p[1]/AOI_A))-Math.PI/2)/AOI_RAD]:aoiUTMInverse(...p,from);if(!ll.every(Number.isFinite)||Math.abs(ll[0])>180||Math.abs(ll[1])>90)throw Error('Invalid geographic coordinates; check EPSG and coordinate order');if(to===4326)return ll.slice();if(to===3857){if(Math.abs(ll[1])>85.05112878)throw Error('Outside Web Mercator extent');return [AOI_A*ll[0]*AOI_RAD,AOI_A*Math.log(Math.tan(Math.PI/4+ll[1]*AOI_RAD/2))]}return aoiUTMForward(...ll,to)}
function aoiToRaster(polygons,source,r){const f=r.fd||{},g=r.geo||{},target=g.GTModelTypeGeoKey===1?g.ProjectedCSTypeGeoKey:g.GTModelTypeGeoKey===2?g.GeographicTypeGeoKey:null;if(!supportedAOICRS(target))throw Error('Image CRS missing or unsupported; use georeferenced WGS84, WGS84 UTM, or EPSG:3857 GeoTIFF');let a,b,c,d,e,h,t=f.ModelTransformation,s=f.ModelPixelScale,tp=f.ModelTiepoint;if(t?.length>=16){[a,b,,c,d,e,,h]=t}else if(s?.length>=2&&tp?.length>=6){a=s[0];b=0;d=0;e=-s[1];c=tp[3]-a*tp[0];h=tp[4]-e*tp[1]}else throw Error('Image has no affine georeferencing');let det=a*e-b*d;if(!Number.isFinite(det)||det===0)throw Error('Invalid image affine');let shift=g.GTRasterTypeGeoKey===2?.5:0;let loX=Infinity,loY=Infinity,hiX=-Infinity,hiY=-Infinity;
 let pp=aoiValidate(polygons).map(poly=>poly.map(ring=>ring.map(p=>{let [x,y]=projectAOIPoint(p,source,target);x-=c;y-=h;let u=(e*x-b*y)/det+shift,v=(-d*x+a*y)/det+shift;if(!Number.isFinite(u)||!Number.isFinite(v))throw Error('AOI transformation failed');loX=Math.min(loX,u);hiX=Math.max(hiX,u);loY=Math.min(loY,v);hiY=Math.max(hiY,v);return [u,v]})));
 let x=Math.max(0,Math.floor(loX)),y=Math.max(0,Math.floor(loY)),xe=Math.min(r.w,Math.ceil(hiX)),ye=Math.min(r.h,Math.ceil(hiY));if(xe<=x||ye<=y)throw Error('AOI does not overlap this image');let shape={type:'aoi',polygons:pp,bounds:[x,y,xe-x,ye-y]};return shape}

// Bilingual, local contextual help. No changes to calculation or input values.
const parameterHints={
linkQL:['After saving the link, reuse a matching image or create a small JPEG in the Archive folder.','หลังบันทึกลิงก์ ระบบจะใช้ภาพย่อที่มีอยู่หรือสร้าง JPEG ขนาดเล็กในโฟลเดอร์ Archive'], 
cropMethod:['Auto estimates full scenes and scans cropped areas. Select Exact for registration.','Auto ประมาณภาพเต็มและตรวจกรอบตัดจริง เลือก Exact เพื่อลงทะเบียน'],
srMethod:['Choose interpolation or load trained weights.','เลือกวิธีประมาณค่าหรือโมเดลที่ฝึกแล้ว'],
dataset6:['Root of the restricted six-folder dataset.','ใช้โฟลเดอร์แม่ที่มีชุดฝึกครบทั้งหกโฟลเดอร์'],
route6:['Local is the default. Send only approved TIFFs to your own server.','ค่าเริ่มต้นคำนวณในเครื่อง ส่งเฉพาะภาพที่ได้รับอนุญาต'],
api6:['Enter an approved HTTPS origin with no path.','กรอกต้นทาง HTTPS ที่อนุมัติแล้วโดยไม่มีพาธ'],
key6:['Temporary key from your private server administrator.','ใช้รหัสที่ผู้ดูแลเซิร์ฟเวอร์ออกให้เท่านั้น'],

fpNoData:["Single checks the selected band. Precision excludes all-zero data bands including NIR. A nonzero NoData tag takes priority. Tags only keeps untagged zeros.","THEOS ตัดพิกเซลที่ทุกแบนด์รวม NIR เป็นศูนย์ ถ้าไฟล์กำหนด NoData ค่าอื่นจะใช้ค่าที่กำหนดก่อน เลือกเฉพาะค่าที่ระบุในไฟล์เพื่อเก็บศูนย์ที่ไม่มีแท็ก"],
cropNoDataRule:["Single checks the selected band. Precision excludes all-zero data bands including NIR. A nonzero NoData tag takes priority. Tags only keeps untagged zeros.","THEOS ตัดพิกเซลที่ทุกแบนด์รวม NIR เป็นศูนย์ ถ้าไฟล์กำหนด NoData ค่าอื่นจะใช้ค่าที่กำหนดก่อน เลือกเฉพาะค่าที่ระบุในไฟล์เพื่อเก็บศูนย์ที่ไม่มีแท็ก"],
qcNoDataRule:["Fast estimates the full grid including borders. Single checks the selected band. Precision excludes all-zero data bands including NIR. A nonzero NoData tag takes priority. Tags only keeps untagged zeros.","THEOS ตัดพิกเซลที่ทุกแบนด์รวม NIR เป็นศูนย์ ถ้าไฟล์กำหนด NoData ค่าอื่นจะใช้ค่าที่กำหนดก่อน เลือกเฉพาะค่าที่ระบุในไฟล์เพื่อเก็บศูนย์ที่ไม่มีแท็ก"],

fpKind:['Adaptive samples outer edges. Exact traces valid pixels. Corners include the full grid.','สแกนเต็มภาพเพื่อตัดขอบดำ กรอบด่วนใช้วางแผนและรวมพื้นที่ไม่มีข้อมูล'],
fpRole:['Source creates a Reserved draft. SR output creates a Pending QC draft linked by filename.','ภาพต้นฉบับสร้างร่างจองพื้นที่ ผลลัพธ์ SR สร้างร่างรอตรวจ QC พร้อมชื่อไฟล์ในคลัง'],

budget:["Optional area budget to compare against the per-job sum. Local only.","ใส่โควตาพื้นที่เพื่อเทียบกับผลรวมรายงาน เก็บเฉพาะในหน้าต่างนี้"],
pickFilter:["Search files listed directly inside the connected Archive folder.","ค้นหาเฉพาะไฟล์ที่อยู่ในโฟลเดอร์ Archive ที่เชื่อมต่อ"],
driveClient:["Google Cloud OAuth web client ID, not a secret.", "OAuth client ID จาก Google Cloud ไม่ใช่รหัสลับ"],
driveRegistry:["Private registry folder URL or ID.", "URL หรือ ID โฟลเดอร์ GeoJSON ส่วนตัว"],
driveArchive:["Private archive folder URL or ID.", "URL หรือ ID โฟลเดอร์ภาพส่วนตัว"],
regSearch:["Search job, source scene or satellite.", "ค้นหางาน ฉาก หรือดาวเทียม"],
regFrom:["Inclusive acquisition start date UTC.", "วันเริ่มต้นถ่ายภาพ UTC"],
regTo:["Inclusive acquisition end date UTC.", "วันสิ้นสุดถ่ายภาพ UTC"],
regFilter:["Filter displayed status only. Overlap checks all loaded records.", "กรองเฉพาะแผนที่ ตรวจซ้ำจากรายการทั้งหมด"],
regJob:["Stable unique job ID. Reuse ID to update status.", "รหัสงานไม่ซ้ำ ใช้รหัสเดิมเมื่ออัปเดตสถานะ"],
regScene:["Verify exact original scene ID, not crop filename.", "ตรวจรหัสฉากต้นฉบับ ไม่ใช่ชื่อไฟล์ตัด"],
regDate:["Original acquisition time in UTC, not processing date.", "เวลาถ่ายต้นฉบับ UTC ไม่ใช่วันประมวลผล"],
regSatellite:["Select the original acquisition satellite.", "เลือกดาวเทียมที่ถ่ายภาพต้นฉบับ"],
regModel:["Record SR model and scale if known.", "ระบุโมเดลและอัตราขยายถ้าทราบ"],
regStatus:["Job status; QC Passed requires actual QC result.", "สถานะงาน ผ่าน QC ต้องมีผลตรวจจริง"],
regAsset:["Exact unique archive filename or file ID.", "ชื่อไฟล์ในคลังที่ไม่ซ้ำหรือ ID ไฟล์"],
catSearch:["Search product or source scene.", "ค้นหาผลิตภัณฑ์หรือฉาก"],
catFrom:["Acquisition start date UTC.", "วันเริ่มถ่าย UTC"],
catTo:["Acquisition end date UTC.", "วันสิ้นสุดถ่าย UTC"],
catQC:["Show all jobs by default, or filter by QC, status or download availability.","เริ่มจากงานทั้งหมด เลือกคัดตาม QC สถานะงาน หรือความพร้อมดาวน์โหลด"],

 required:['The default requires all three metrics. The optional 2/3 rule still needs three scores.','ค่าเริ่มต้นผ่านครบสามเกณฑ์ ทางเลือก 2/3 ต้องคำนวณได้ครบทั้งสามตัว'], 
 compareSplit:['Drag the divider to reveal more of either image.','ลากเส้นแบ่งเพื่อดูภาพก่อนและหลังมากขึ้น'],
 compareFormat:['Export rendered 8-bit previews without georeferencing. PNG is lossless; JPEG is lossy.','ส่งออกภาพแสดงผล 8 บิตไม่มีพิกัด PNG ไม่สูญเสียข้อมูลภาพแสดงผล JPEG มีการบีบอัดสูญเสีย'],

 niqe:['Naturalness Image Quality Evaluator: compares image statistics with a pristine-image model. Lower is better. Default maximum 5.5; a higher score can indicate unnatural texture, noise or artefacts. Not proof of geometric or radiometric accuracy.','ดัชนีความเป็นธรรมชาติของภาพ เปรียบเทียบสถิติภาพกับโมเดลภาพคุณภาพดี ยิ่งต่ำยิ่งดี ค่าเกณฑ์เริ่มต้นไม่เกิน 5.5 คะแนนสูงอาจบ่งชี้พื้นผิวไม่เป็นธรรมชาติ สัญญาณรบกวน หรือสิ่งแปลกปลอม ไม่ใช่หลักฐานความถูกต้องทางเรขาคณิตหรือรังสี'],
 brisque:['Blind/Referenceless Image Spatial Quality Evaluator: estimates perceptual distortion using natural-scene statistics and a trained model. Lower is better. Default maximum 45.','ประเมินความผิดเพี้ยนทางการรับรู้โดยใช้สถิติภาพธรรมชาติและโมเดลที่ฝึกไว้ ยิ่งต่ำยิ่งดี ค่าเกณฑ์เริ่มต้นไม่เกิน 45'],
 piqe:['Perception-based Image Quality Evaluator: measures local distortions in active image blocks without a reference image. Lower is better (typically 0–100). Default maximum 40.','ประเมินความผิดเพี้ยนเฉพาะบริเวณในบล็อกภาพที่มีรายละเอียดโดยไม่ใช้ภาพอ้างอิง ยิ่งต่ำยิ่งดี (โดยทั่วไป 0–100) ค่าเกณฑ์เริ่มต้นไม่เกิน 40'],
 cutoff:['Sampling starts when the longer image dimension is at least this value (pixels). Enter any positive integer or choose a suggested value. Default 5,000; otherwise full-scene QC, subject to the 25 MP safety limit. Sampling uses five distinct windows, up to 1,024 × 1,024 px each, with at least 95% valid pixels.','เริ่มสุ่มเมื่อด้านที่ยาวที่สุดของภาพมีขนาดตั้งแต่ค่านี้ขึ้นไป (พิกเซล) เลือกค่าที่แนะนำหรือกรอกจำนวนเต็มบวกเอง ค่าเริ่มต้น 5,000 หากเล็กกว่าจะประเมินเต็มภาพ ภายใต้เพดาน 25 ล้านพิกเซล สุ่ม 5 กรอบที่ตำแหน่งไม่ซ้ำ ขนาดสูงสุดกรอบละ 1,024 × 1,024 พิกเซล และต้องมีพิกเซลที่ใช้ได้อย่างน้อย 95%'],
 seed:['Initial integer for reproducible random sampling (0–4,294,967,295). Default 42. Same image and settings give the same sample locations; changing it may change scores. No effect on full-scene QC.','จำนวนเต็มเริ่มต้นสำหรับสุ่มตำแหน่งซ้ำได้ (0–4,294,967,295) ค่าเริ่มต้น 42 ภาพและเงื่อนไขเดิมให้ตำแหน่งสุ่มเดิม เปลี่ยน Seed อาจทำให้คะแนนเปลี่ยน ไม่มีผลกับการประเมินเต็มภาพ'],
 bands:['One or three distinct 1-based band numbers, separated by commas. Default 1,2,3. Specify red, green, blue in that order for RGB; single-band imagery automatically uses band 1. Check the product band order.','ระบุหมายเลขแบนด์เริ่มจาก 1 จำนวน 1 หรือ 3 แบนด์ที่ไม่ซ้ำกัน คั่นด้วยจุลภาค ค่าเริ่มต้น 1,2,3 สำหรับ RGB ให้เรียงแดง เขียว น้ำเงิน ภาพแบนด์เดียวใช้แบนด์ 1 อัตโนมัติ ตรวจสอบลำดับแบนด์ของผลิตภัณฑ์'],
 stretch:['Percentile stretch for preview only. Default 2–98% ignores extreme values to improve contrast; Min–Max uses the full display range. Exported DN and QC are unchanged.','ยืดช่วงความเข้มสำหรับแสดงภาพเท่านั้น ค่าเริ่มต้น 2–98% ลดอิทธิพลค่าสุดโต่งเพื่อเพิ่มความชัด ส่วน Min–Max ใช้ช่วงเต็ม ไม่เปลี่ยน DN ที่ส่งออกหรือ QC'],
 gamma:['Nonlinear preview brightness adjustment. Default 1.25; larger values brighten mid-tones. Does not modify exported DN or QC.','ปรับความสว่างช่วงกลางแบบไม่เชิงเส้นเฉพาะภาพแสดงผล ค่าเริ่มต้น 1.25 ค่าสูงขึ้นทำให้โทนกลางสว่างขึ้น ไม่เปลี่ยน DN ที่ส่งออกหรือ QC'],
 brightness:['Adds a brightness offset to the preview. Default 0. Positive brightens, negative darkens; source DN and QC remain unchanged.','เพิ่มหรือลดความสว่างเฉพาะภาพแสดงผล ค่าเริ่มต้น 0 ค่าบวกเพิ่มความสว่าง ค่าลบลดความสว่าง ไม่เปลี่ยน DN หรือ QC'],
 cropShape:['Rectangle: drag or enter exact bounds. Circle: drag from centre to radius. Polygon: click vertices and Finish polygon. Import boundary: load GeoJSON, KML or SHP + PRJ. Coordinates are source pixels, not ground metres.','สี่เหลี่ยม: ลากกรอบหรือกรอกขนาด วงกลม: ลากจากศูนย์กลางกำหนดรัศมี Polygon: คลิกจุดยอดแล้วปิดรูป นำเข้าขอบเขต: โหลด GeoJSON, KML หรือ SHP + PRJ พิกัดเป็นพิกเซลต้นฉบับ ไม่ใช่เมตรบนพื้นดิน'],
 maskMode:['Bounding rectangle retains all pixels inside the enclosing box (recommended for NaraSpace). Shape mask sets TIFF pixels outside the shape to NoData, or PNG outside to transparency. Confirm vendor compatibility.','กรอบสี่เหลี่ยมครอบเก็บพิกเซลทั้งหมดในกรอบ (แนะนำสำหรับ NaraSpace) แบบ Shape mask กำหนดนอกขอบ TIFF เป็น NoData หรือ PNG โปร่งใส ควรตรวจสอบการรองรับของผู้ให้บริการ'],
 maskNoData:['Integer fill for TIFF pixels outside the shape. Preserve existing NoData when present; choose a value within the output bit depth that does not collide with original valid DN. Default 0 when no existing value.','จำนวนเต็มสำหรับพิกเซล TIFF นอกขอบ หากมี NoData เดิมให้ใช้ค่าเดิม เลือกค่าที่อยู่ในช่วงบิตผลลัพธ์และไม่ซ้ำกับ DN ที่มีข้อมูล ค่าเริ่มต้น 0 เมื่อไม่มีค่าเดิม'],
 x:['Left edge of crop in source pixels, measured from image origin (0,0). Editable for rectangles only.','ขอบซ้ายของกรอบตัดเป็นพิกเซลต้นฉบับจากจุดกำเนิด (0,0) กรอกได้เมื่อเลือกสี่เหลี่ยม'],
 y:['Top edge of crop in source pixels, measured downward from image origin (0,0). Editable for rectangles only.','ขอบบนของกรอบตัด นับพิกเซลลงจากจุดกำเนิด (0,0) กรอกได้เมื่อเลือกสี่เหลี่ยม'],
 cw:['Crop width in original pixels. For circle/polygon this is the enclosing rectangle width, calculated automatically.','ความกว้างกรอบตัดเป็นพิกเซลต้นฉบับ สำหรับวงกลม/Polygon คือความกว้างกรอบครอบที่คำนวณอัตโนมัติ'],
 ch:['Crop height in original pixels. For circle/polygon this is the enclosing rectangle height, calculated automatically.','ความสูงกรอบตัดเป็นพิกเซลต้นฉบับ สำหรับวงกลม/Polygon คือความสูงกรอบครอบที่คำนวณอัตโนมัติ'],
 outputDepth:['Preserve original DN or promote 8 to 16 without scaling. Reducing 16 to 8 maps the full DN range linearly and loses precision; masked or NoData pixels use reserved zero. NaraSpace requires 16-bit.','คงค่า DN หรือเพิ่ม 8 เป็น 16 โดยไม่ปรับสเกล การลด 16 เป็น 8 ปรับช่วง DN เต็มแบบเชิงเส้นและสูญเสียความละเอียด ใช้ศูนย์สำหรับ NoData หรือ mask ระบบ NaraSpace ต้องการ 16 บิต'],
 aoiEPSG:['Optional source EPSG for SHP if its .prj is missing. Supported: 4326, 3857, 32601–32660, 32701–32760. Do not guess the CRS.','EPSG ต้นทางของ SHP หากไม่มี .prj รองรับ 4326, 3857, 32601–32660, 32701–32760 อย่าคาดเดาระบบพิกัด'],
 reportTitle:['Custom document title. Leave blank for the default title in the chosen report language.','ตั้งชื่อเอกสารเอง หากเว้นว่างจะใช้ชื่อเริ่มต้นตามภาษารายงาน'],
 reportDate:['Date displayed on the report, independent of actual processing time. Default is today on your device.','วันที่แสดงในรายงาน แยกจากเวลาประมวลผลจริง ค่าเริ่มต้นคือวันที่ปัจจุบันของอุปกรณ์'],
 reportLang:['Choose English or Thai for the report independently of the portal interface. Original file names and raw error diagnostics remain unchanged.','เลือกภาษาอังกฤษหรือไทยสำหรับรายงานโดยไม่ขึ้นกับภาษาหน้าจอ ชื่อไฟล์และข้อความข้อผิดพลาดต้นฉบับจะไม่ถูกแปล'],
 reportRef:['Optional reference number or document ID for traceability.','เลขที่เอกสารหรือรหัสอ้างอิงสำหรับตรวจสอบย้อนหลัง (ไม่บังคับ)'],
 reportAuthor:['Optional name of the report preparer.','ชื่อผู้จัดทำรายงาน (ไม่บังคับ)'],
 reportReviewer:['Optional name of the person reviewing the report.','ชื่อผู้ตรวจทานรายงาน (ไม่บังคับ)'],
 reportCoverage:['Include image dimensions, pixel counts, CRS, and sum of known valid data areas. Excludes explicit NoData; sums may overlap.','รวมขนาดภาพ จำนวนพิกเซล CRS และผลรวมพื้นที่ข้อมูลจริง ไม่รวม NoData แต่อาจมีพื้นที่ซ้อนทับ ไม่ใช่พื้นที่บนพื้นดินที่ไม่ซ้ำ'],
 reportSummary:['Include counts by QC status, number of metrics passed, and average metric scores.','รวมจำนวนภาพตามสถานะ QC จำนวนดัชนีที่ผ่าน และค่าเฉลี่ยคะแนน'],
 reportQuicklook:['Add a full-scene thumbnail from the exact assessed image to the per-image report. Select size or Off. Preview stretch is display-only.','เพิ่มภาพย่อเต็มฉากจากไฟล์ที่ตรวจสอบจริง เลือกขนาดหรือปิด การปรับความสว่างมีผลเฉพาะการแสดงผล'],
 reportResults:['Include per-image NIQE, BRISQUE, PIQE, thresholds and QC decision.','รวม NIQE, BRISQUE, PIQE เกณฑ์ และผล QC รายภาพ'],
 reportTime:['Include elapsed processing time for each image in seconds.','รวมเวลาประมวลผลแต่ละภาพเป็นวินาที'],
 reportMethod:['Include sampling method, seed, bands, cutoff and original error diagnostics. Off by default.','รวมวิธีสุ่ม Seed แบนด์ Cutoff และข้อความข้อผิดพลาดต้นฉบับ ปิดไว้เป็นค่าเริ่มต้น'],
 advice:['Include review suggestions for failed metrics or incomplete calculations. Off by default; suggestions are not confirmed diagnoses.','รวมข้อแนะนำสำหรับดัชนีที่ไม่ผ่านหรือคำนวณไม่ครบ ปิดไว้เป็นค่าเริ่มต้น ข้อแนะนำไม่ใช่การวินิจฉัยที่ยืนยันแล้ว'],
 reportSign:['Include preparer and reviewer signature/date fields.','รวมช่องชื่อ ลายมือชื่อ และวันที่สำหรับผู้จัดทำและผู้ตรวจทาน']
};

function initParameterHints(){
 const popup=document.createElement('div');popup.id='parameterTooltip';popup.className='parameter-tooltip';popup.setAttribute('role','tooltip');popup.hidden=true;document.body.append(popup);
 let active=null,pinned=false,leaveTimer=null;
 const language=()=>document.getElementById('lang').value==='TH'?1:0;
 function place(){
  if(!active||popup.hidden)return;
  const a=active.getBoundingClientRect(),pad=8,w=popup.offsetWidth,h=popup.offsetHeight;
  const x=Math.max(pad,Math.min(a.left+a.width/2-w/2,window.innerWidth-w-pad));
  let y=a.top-h-9;if(y<pad)y=a.bottom+9;
  y=Math.max(pad,Math.min(y,window.innerHeight-h-pad));popup.style.left=x+'px';popup.style.top=y+'px';
 }
 function hide(){clearTimeout(leaveTimer);if(active)active.setAttribute('aria-expanded','false');active=null;pinned=false;popup.hidden=true}
 function show(el){(el.closest('dialog')||document.body).append(popup);clearTimeout(leaveTimer);if(active!==el){hide();active=el}popup.textContent=parameterHints[el.dataset.hint][language()];popup.hidden=false;el.setAttribute('aria-expanded','true');place()}
 for(const [id,translations] of Object.entries(parameterHints)){
  const input=document.getElementById(id),label=input?.closest('label');if(!label)continue;label.removeAttribute('title');
  const icon=document.createElement('span');icon.className='parameter-hint';icon.textContent='i';icon.tabIndex=0;icon.setAttribute('role','button');icon.dataset.hint=id;icon.setAttribute('aria-expanded','false');icon.setAttribute('aria-controls',popup.id);icon.setAttribute('aria-label','Information: '+id);
  const description=document.createElement('span');description.className='sr-only';description.id='hint-description-'+id;description.textContent=translations[language()];document.body.append(description);input.setAttribute('aria-describedby',description.id);icon.setAttribute('aria-describedby',description.id);
  if(input.type==='checkbox')label.append(icon);else label.insertBefore(icon,input);
  icon.addEventListener('pointerenter',e=>{if(e.pointerType!=='touch'&&!pinned)show(icon)});
  icon.addEventListener('pointerleave',()=>{if(active===icon&&!pinned&&document.activeElement!==icon)leaveTimer=setTimeout(hide,180)});
  icon.addEventListener('focus',()=>{if(!pinned)show(icon)});
  icon.addEventListener('blur',()=>{if(active===icon&&!pinned)hide()});
  icon.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();if(active===icon&&pinned)hide();else{show(icon);pinned=true}});
  icon.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();icon.click()}else if(e.key==='Escape'){e.preventDefault();hide()}});
 }
 popup.addEventListener('pointerenter',()=>clearTimeout(leaveTimer));popup.addEventListener('pointerleave',()=>{if(!pinned&&document.activeElement!==active)leaveTimer=setTimeout(hide,180)});document.addEventListener('pointerdown',e=>{if(!e.target.closest('.parameter-hint,.parameter-tooltip'))hide()});
 document.querySelectorAll('.tab').forEach(b=>b.addEventListener('click',hide));document.addEventListener('keydown',e=>{if(e.key==='Escape')hide()});window.addEventListener('resize',()=>place());window.addEventListener('scroll',()=>{if(pinned)place();else hide()},true);
 document.getElementById('lang').addEventListener('change',()=>{for(const [id,t] of Object.entries(parameterHints)){const d=document.getElementById('hint-description-'+id);if(d)d.textContent=t[language()];const b=document.querySelector('[data-hint="'+id+'"]');if(b)b.setAttribute('aria-label',(language()?'ข้อมูล: ':'Information: ')+id)}if(active)show(active)});
}

// Sampling cutoff is a positive integer in source pixels.
function parseCutoff(value){
 const raw=String(value).trim(),number=Number(raw);
 if(!/^\d+$/.test(raw)||!Number.isSafeInteger(number)||number<1)throw Error('Sampling cutoff must be a positive whole number (pixels).');
 return number;
}



function initComparison(){
 const el=id=>document.getElementById(id),c=el('compareCanvas'),ctx=c.getContext('2d'),items={},seq={},t=(e,h)=>el('lang').value==='TH'?h:e;
 let zoom=1,dx=0,dy=0,drag=null,version=0,timer=null,busy=false,pending=false;
 const transform=item=>compareTransform(c.width,c.height,item.r.w,item.r.h,zoom,dx,dy);
 const fit=()=>{zoom=1;dx=dy=0;refresh()};
 function draw(){
  const W=c.width,H=c.height,split=+el('compareSplit').value/100*W;ctx.fillStyle='#071521';ctx.fillRect(0,0,W,H);
  for(const [key,start,end] of [['before',0,split],['after',split,W]]){
   const item=items[key];if(!item)continue;let {s,tx,ty}=transform(item);
   ctx.save();ctx.beginPath();ctx.rect(start,0,end-start,H);ctx.clip();
   ctx.imageSmoothingEnabled=s<1;ctx.drawImage(item.canvas,tx,ty,item.r.w*s,item.r.h*s);
   if(item.detail){let d=item.detail;ctx.imageSmoothingEnabled=s<1;ctx.drawImage(d.canvas,tx+d.x*s,ty+d.y*s,d.w*s,d.h*s)}
   ctx.restore();
  }
  ctx.strokeStyle='#64e3ff';ctx.lineWidth=3;ctx.beginPath();ctx.moveTo(split,0);ctx.lineTo(split,H);ctx.stroke();ctx.fillStyle='#64e3ff';ctx.beginPath();ctx.arc(split,H/2,18,0,Math.PI*2);ctx.fill();ctx.fillStyle='#071521';ctx.font='bold 22px sans-serif';ctx.textAlign='center';ctx.fillText('↔',split,H/2+7);
  ctx.font='bold 22px sans-serif';ctx.textAlign='left';ctx.fillStyle='#071521cc';ctx.fillRect(15,15,150,42);ctx.fillRect(W-165,15,150,42);ctx.fillStyle='#fff';ctx.fillText(t('Before','ก่อน SR'),29,43);ctx.fillText(t('After','หลัง SR'),W-151,43);
  el('compareZoom').textContent=Math.round(zoom*100)+'%';
  el('compareDetail').textContent=['before','after'].filter(k=>items[k]).map(k=>{let it=items[k],label=k==='before'?t('Before','ก่อน SR'):t('After','หลัง SR'),hit=it.detail?.version===version;return label+': '+(it.outside===version?t('Outside image','นอกขอบภาพ'):it.failed===version?t('Detail read failed','อ่านรายละเอียดไม่สำเร็จ'):hit?(it.detail.pw===it.detail.w&&it.detail.ph===it.detail.h?t('Native pixels','พิกเซลต้นฉบับ'):t('Source detail','รายละเอียดต้นฉบับ')):t('Preview / loading detail','ภาพย่อ / กำลังอ่านรายละเอียด'))}).join(' · ');el('saveBefore').disabled=!items.before;el('saveAfter').disabled=!items.after;el('saveSplit').disabled=!items.before||!items.after;
 }
 function refresh(){
  version++;draw();clearTimeout(timer);timer=setTimeout(()=>{pending=true;loadDetail()},100);
 }
 // A single read queue prevents runaway TIFF/bitmap decompression while panning.
 async function loadDetail(){
  if(busy)return;busy=true;
  try{while(pending){pending=false;let v=version;
   for(const key of ['before','after']){
    const item=items[key];if(!item||v!==version)continue;
    let q=visibleDetail(c.width,c.height,item.r.w,item.r.h,transform(item));if(!q){item.outside=v;draw();continue}
    try{
     const raw=await read(item.r,q.x,q.y,q.w,q.h,item.bands,q.pw,q.ph);
     if(v!==version||items[key]!==item)continue;
     const tile=document.createElement('canvas');tile.width=q.pw;tile.height=q.ph;
     tile.getContext('2d').putImageData(new ImageData(renderPreview(raw,item.bands.length,item.ranges,1.25,0,item.nd),q.pw,q.ph),0,0);
     item.detail={...q,canvas:tile,version:v};item.failed=null;draw();
    }catch(e){if(v===version&&items[key]===item){item.failed=v;draw()}}
   }
  }}finally{busy=false}
 }
 function status(){
  if(!items.before||!items.after){el('compareStatus').textContent=t('Select both images of the same scene.','เลือกภาพทั้งสองของพื้นที่เดียวกัน');return}
  el('compareStatus').textContent=t('Normalized visual comparison, not automatically co-registered. Confirm matching coverage, orientation and alignment; contrast is stretched independently.','เปรียบเทียบเชิงภาพโดยไม่ได้จัดแนวพิกัดอัตโนมัติ โปรดยืนยันพื้นที่ ทิศทางและตำแหน่งตรงกัน ปรับคอนทราสต์แยกแต่ละภาพ');
 }
 for(const key of ['before','after']){
  el(key+'File').onchange=async()=>{
   const f=el(key+'File').files[0];if(!f)return;let token=seq[key]=(seq[key]||0)+1;items[key]?.r.bitmap?.close();delete items[key];refresh();status();el(key+'Info').textContent=t('Loading…','กำลังโหลด…');let r;
   try{r=await openRaster(f);let ratio=Math.min(1,2048/Math.max(r.w,r.h)),w=Math.max(1,Math.round(r.w*ratio)),h=Math.max(1,Math.round(r.h*ratio)),bands=r.n>=3?[0,1,2]:[0],raw=await previewRaster(r,bands,w,h),nd=r.im?.getGDALNoData()??null,canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
    let ranges=previewRanges(raw,bands.length,nd,2);canvas.getContext('2d').putImageData(new ImageData(renderPreview(raw,bands.length,ranges,1.25,0,nd),w,h),0,0);if(seq[key]!==token)return;items[key]={canvas,name:f.name,r,bands,nd,ranges};el(key+'Info').textContent=f.name+' · '+r.w+' × '+r.h+' px';fit();status();
   }catch(e){if(seq[key]===token){el(key+'Info').textContent=e.message;status()}}finally{if(items[key]?.r!==r)r?.bitmap?.close()}
  }
 }
 function setZoom(k,x=c.width/2,y=c.height/2){let next=Math.max(1,Math.min(48,zoom*k)),ratio=next/zoom;dx=(dx-(x-c.width/2))*ratio+x-c.width/2;dy=(dy-(y-c.height/2))*ratio+y-c.height/2;zoom=next;if(zoom===1)dx=dy=0;refresh()}
 el('compareMinus').onclick=()=>setZoom(1/1.4);el('comparePlus').onclick=()=>setZoom(1.4);el('compareFit').onclick=fit;el('compareSplit').oninput=draw;
 c.onwheel=e=>{e.preventDefault();setZoom(e.deltaY<0?1.15:1/1.15,...pos(e))};
 const pos=e=>{const b=c.getBoundingClientRect();return [(e.clientX-b.left)*c.width/b.width,(e.clientY-b.top)*c.height/b.height]};
 c.onpointerdown=e=>{c.setPointerCapture(e.pointerId);drag={pan:e.shiftKey,p:pos(e)};if(!drag.pan){el('compareSplit').value=Math.max(0,Math.min(100,drag.p[0]/c.width*100));draw()}};
 c.onpointermove=e=>{if(!drag)return;let p=pos(e);if(drag.pan){dx+=p[0]-drag.p[0];dy+=p[1]-drag.p[1]}else el('compareSplit').value=Math.max(0,Math.min(100,p[0]/c.width*100));drag.p=p;if(drag.pan)refresh();else draw()};
 c.onpointerup=c.onpointercancel=()=>drag=null;
 function save(canvas,name){if(!canvas)return;const format=el('compareFormat').value;let out=document.createElement('canvas');out.width=canvas.width;out.height=canvas.height;let g=out.getContext('2d');g.fillStyle='#071521';g.fillRect(0,0,out.width,out.height);g.drawImage(canvas,0,0);out.toBlob(blob=>{if(!blob)return;let url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=name+'.'+(format==='jpeg'?'jpg':'png');a.click();setTimeout(()=>URL.revokeObjectURL(url),2000)},'image/'+format,.95)}
 el('saveBefore').onclick=()=>save(items.before?.canvas,'Before_'+items.before?.name.replace(/\.[^.]+$/,''));el('saveAfter').onclick=()=>save(items.after?.canvas,'After_'+items.after?.name.replace(/\.[^.]+$/,''));el('saveSplit').onclick=()=>save(c,'THEOS_SR_Before_After');
 el('lang').addEventListener('change',()=>{draw();status()});
 new ResizeObserver(()=>{let b=c.getBoundingClientRect();if(!b.width||!b.height)return;const d=Math.min(2,window.devicePixelRatio||1,Math.sqrt(4e6/(b.width*b.height))),w=Math.round(b.width*d),h=Math.round(b.height*d);if(w===c.width&&h===c.height)return;dx*=w/c.width;dy*=h/c.height;c.width=w;c.height=h;refresh()}).observe(c);draw();status();
}






// Count original pixels once. Keep only maximal, vertically merged runs, never a full raster mask.
const MAX_RUNS = 160000;
async function scanValid(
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
function pixelToLonLat(r, x, y) {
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
function makeFootprint(r, scan, props = {}) {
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
async function adaptiveEnvelope(r, box, props, progress=()=>{}) {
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












const $ = (id) => document.getElementById(id),
  tr = (e, h) => ($('lang').value === 'TH' ? h : e),
  esc = (x) =>
    String(x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let r = null,
  preview = null,
  selected = [],
  rows = [],
  worker = null,
  sources = {},
  current = null,
  drag = null;
const advice = [
  [
    'Inspect unnatural textures, ringing, source scene type and SR settings.',
    'ตรวจพื้นผิวเทียม ขอบภาพ ประเภทพื้นที่ และพารามิเตอร์ SR',
  ],
  ['Inspect blur, noise, oversmoothing and sharpening.', 'ตรวจความเบลอ สัญญาณรบกวน ภาพเรียบและคมเกินไป'],
  ['Inspect local blocks, seams, ringing and noise.', 'ตรวจบล็อก รอยต่อ ขอบภาพ และสัญญาณรบกวน'],
];
function lang() {
  $('manualLink').href = './manual.html#' + $('lang').value.toLowerCase();
  shapeControls();
  $('modelStatus').textContent = validModels(window.QC_MODELS)
    ? tr('Trained NIQE and BRISQUE models loaded.', 'โหลดโมเดล NIQE และ BRISQUE แล้ว')
    : tr(
        'NIQE / BRISQUE not loaded. Run QC will download trained parameters automatically.',
        'ยังไม่มีโมเดล NIQE / BRISQUE เมื่อเริ่ม QC จะดาวน์โหลดพารามิเตอร์จริงอัตโนมัติ',
      );
  document.documentElement.lang = $('lang').value.toLowerCase();
  document.querySelectorAll('[data-en]').forEach((e) => (e.textContent = e.dataset[$('lang').value.toLowerCase()]));
  render();
  fileInfo();
  draw();
  updateThemeLabel();
}
// Always start in English. Language changes are scoped to the current page.
$('lang').value = 'EN';
$('lang').onchange = lang;
document.querySelectorAll('.tab').forEach(
  (b) =>
    (b.onclick = () => {
      document.querySelectorAll('.tab').forEach((x) => {
        x.classList.toggle('active', x === b);
        x.setAttribute('aria-selected', String(x === b));
      });
      document.querySelectorAll('.panel').forEach((x) => (x.hidden = x.id !== b.dataset.tab));
      document.body.dataset.page = b.dataset.tab;
      window.scrollTo(0, 0);
    }),
);
function download(blob, name) {
  let url = URL.createObjectURL(blob),
    a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function coords() {
  return ['x', 'y', 'cw', 'ch'].map((k) => Number($(k).value));
}
function setcoords(v) {
  ['x', 'y', 'cw', 'ch'].forEach((k, i) => ($(k).value = v[i]));
  draw();
}
let shape = null,
  points = [],
  polygonDone = false;
let lastValid = null;
function recordInventory(src, box, mask, pixels) {
  lastValid = { src, box: box.join(','), mask: JSON.stringify(mask), pixels };
}
let baseRaw = null,
  baseCanvas = null,
  baseW = 0,
  baseH = 0,
  baseBands = [],
  ranges = [],
  nodata = null,
  view = { zoom: 1, cx: 0, cy: 0 },
  mode = 'crop',
  highTile = null,
  timer = null,
  serial = 0,
  exporting = false;
const canvas = () => $('preview'),
  transform = () => viewTransform(canvas().width, canvas().height, r.w, r.h, view.zoom, view.cx, view.cy);
function displayImage(a, w, h) {
  let c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  c.getContext('2d').putImageData(
    new ImageData(renderPreview(a, baseBands.length, ranges, +$('gamma').value, +$('brightness').value, nodata), w, h),
    0,
    0,
  );
  return c;
}
function updateStretch(recalc = true) {
  if (!r || !baseRaw) return;
  if (recalc) ranges = previewRanges(baseRaw, baseBands.length, nodata, +$('stretch').value);
  baseCanvas = displayImage(baseRaw, baseW, baseH);
  if (highTile) highTile.canvas = displayImage(highTile.raw, highTile.pw, highTile.ph);
  $('gammaVal').value = (+$('gamma').value).toFixed(2);
  $('brightnessVal').value = $('brightness').value;
  draw();
}
function draw() {
  if (!r || !baseCanvas) return;
  let c = canvas(),
    ctx = c.getContext('2d'),
    t = transform();
  ctx.fillStyle = '#122c3c';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingEnabled = t.s < 1;
  ctx.drawImage(baseCanvas, t.tx, t.ty, r.w * t.s, r.h * t.s);
  if (highTile) {
    let { x, y, w, h, canvas } = highTile;
    ctx.drawImage(canvas, t.tx + x * t.s, t.ty + y * t.s, w * t.s, h * t.s);
  }
  let [x, y, w, h] = coords(),
    kind = $('cropShape').value;
  ctx.strokeStyle = '#00e9ff';
  ctx.lineWidth = 2.5;
  ctx.fillStyle = '#00e9ff22';
  if (kind === 'rect') ctx.strokeRect(t.tx + x * t.s, t.ty + y * t.s, w * t.s, h * t.s);
  else if (kind === 'circle' && shape) {
    ctx.beginPath();
    ctx.arc(t.tx + shape.cx * t.s, t.ty + shape.cy * t.s, shape.radius * t.s, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  } else if (kind === 'aoi' && shape) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(t.tx, t.ty, r.w * t.s, r.h * t.s);
    ctx.clip();
    for (const poly of shape.polygons) {
      ctx.beginPath();
      for (const ring of poly) {
        ring.forEach(([px, py], i) =>
          i ? ctx.lineTo(t.tx + px * t.s, t.ty + py * t.s) : ctx.moveTo(t.tx + px * t.s, t.ty + py * t.s),
        );
        ctx.closePath();
      }
      ctx.fill('evenodd');
      ctx.stroke();
    }
    ctx.restore();
  } else if (kind === 'polygon' && points.length) {
    ctx.beginPath();
    points.forEach(([px, py], i) =>
      i ? ctx.lineTo(t.tx + px * t.s, t.ty + py * t.s) : ctx.moveTo(t.tx + px * t.s, t.ty + py * t.s),
    );
    if (polygonDone) {
      ctx.closePath();
      ctx.fill();
    }
    ctx.stroke();
    ctx.fillStyle = '#00e9ff';
    points.forEach(([px, py]) => {
      ctx.beginPath();
      ctx.arc(t.tx + px * t.s, t.ty + py * t.s, 4, 0, Math.PI * 2);
      ctx.fill();
    });
  }
  let g = geoInfo(r),
    valid =
      [x, y, w, h].every(Number.isInteger) &&
      x >= 0 &&
      y >= 0 &&
      w > 0 &&
      h > 0 &&
      x + w <= r.w &&
      y + h <= r.h &&
      (kind === 'rect' || (shape && (kind !== 'polygon' || polygonDone)));
  let area = kind === 'rect' ? w * h : shape ? shapeArea(shape) : 0;
  $('area').textContent =
    valid && kind === 'aoi'
      ? tr('Bounding grid: ', 'กริดครอบ: ') +
        (w * h).toLocaleString('en-US') +
        ' px' +
        (g.projected && g.area ? ' · ' + ((w * h * g.area) / 1e6).toFixed(6) + ' km²' : '') +
        ' | ' +
        tr('Exact shape pixels shown after mask export.', 'จำนวนพิกเซลในขอบเขตจะแสดงหลังส่งออก Mask')
      : valid
        ? tr('Grid before NoData: ', 'กริดก่อนหัก NoData ') +
          (kind === 'rect' ? '' : '≈ ') +
          Math.round(area).toLocaleString('en-US') +
          ' px' +
          (g.projected && g.area ? ' · ' + ((area * g.area) / 1e6).toFixed(6) + ' km²' : '') +
          (kind !== 'rect' ? tr(' | Bounding grid: ', ' | กริดครอบ: ') + (w * h).toLocaleString('en-US') + ' px' : '') +
          (kind === 'circle'
            ? ' | R = ' + shape.radius.toFixed(1) + ' px'
            : kind === 'polygon'
              ? ' | ' + points.length + ' ' + tr('vertices', 'จุดยอด')
              : '')
        : tr('Draw a valid crop region.', 'วาดพื้นที่ตัดให้สมบูรณ์');
  if (
    valid &&
    lastValid?.src === r &&
    lastValid.box === [x, y, w, h].join(',') &&
    lastValid.mask === JSON.stringify(kind !== 'rect' && $('maskMode').value === 'mask' ? shape : null)
  ) {
    const n = lastValid.pixels;
    $('area').textContent =
      tr('Valid pixels: ', 'พิกเซลที่มีข้อมูล ') +
      n.toLocaleString('en-US') +
      ' px' +
      (g.projected && g.area ? ' · ' + ((n * g.area) / 1e6).toFixed(6) + ' km²' : '');
  }
  $('exportCrop').disabled = exporting || !valid;
  window.cropAdvice?.();
  $('cropGeo').disabled = $('cropMap').disabled = exporting || !valid || !r.im;
  $('zoomLevel').textContent = Math.round(view.zoom * 100) + '%';
  $('finishPolygon').disabled = polygonDone || !validPolygon(points);
  $('undoPoint').disabled = !points.length;
  shapeControls();
}
function shapeControls() {
  let kind = $('cropShape').value,
    masked = kind !== 'rect' && $('maskMode').value === 'mask';
  $('polygonTools').hidden = kind !== 'polygon';
  $('aoiTools').hidden = kind !== 'aoi';
  $('shapeExport').hidden = kind === 'rect';
  $('nodataWrap').hidden = !masked || !r?.im;
  ['x', 'y', 'cw', 'ch'].forEach((k) => ($(k).readOnly = kind !== 'rect'));
  $('shapeHint').textContent =
    kind === 'aoi'
      ? tr(
          'Load polygon boundary files in the source CRS. Verify overlay before export.',
          'โหลดไฟล์ขอบเขต Polygon พร้อม CRS ต้นทาง ตรวจแนวซ้อนก่อนส่งออก',
        )
      : kind === 'circle'
        ? tr('Drag from centre to radius (in source pixels).', 'ลากจากจุดศูนย์กลางเพื่อกำหนดรัศมี (พิกเซลต้นฉบับ)')
        : kind === 'polygon'
          ? tr(
              'Click vertices, then Finish polygon. Undo removes the last vertex; Reset clears the shape.',
              'คลิกจุดยอด แล้วกดปิดรูปหลายเหลี่ยม ย้อนจุดเพื่อลบจุดล่าสุด คืนกรอบเพื่อล้างรูป',
            )
          : tr('Drag a rectangle or enter exact pixel bounds.', 'ลากกรอบสี่เหลี่ยมหรือกรอกพิกัดพิกเซล');
}
function resetShape() {
  $('aoiStatus').textContent = '';
  drag = null;
  shape = null;
  points = [];
  polygonDone = false;
  if (r) setcoords($('cropShape').value === 'rect' ? [0, 0, r.w, r.h] : [0, 0, 0, 0]);
  shapeControls();
}
$('cropShape').onchange = () => {
  setMode('crop');
  resetShape();
};
$('maskMode').onchange = () => {
  shapeControls();
  draw();
};
$('finishPolygon').onclick = () => {
  if (!validPolygon(points)) return;
  polygonDone = true;
  shape = { type: 'polygon', points: points.map((p) => p.slice()) };
  setcoords(shapeBounds(shape));
};
$('undoPoint').onclick = () => {
  points.pop();
  polygonDone = false;
  shape = null;
  setcoords([0, 0, 0, 0]);
};
$('importAOI').onclick = async () => {
  let source = r,
    status = $('aoiStatus');
  if (!source?.im || !baseCanvas) {
    status.textContent = tr('Open a georeferenced GeoTIFF first.', 'เปิด GeoTIFF ที่มีพิกัดก่อน');
    return;
  }
  let files = Array.from($('aoiFiles').files),
    main = files.filter((f) => /\.(geojson|json|kml|shp)$/i.test(f.name));
  if (main.length !== 1) {
    status.textContent = tr(
      'Select exactly one GeoJSON, KML or SHP file.',
      'เลือกไฟล์ GeoJSON, KML หรือ SHP เพียงหนึ่งไฟล์',
    );
    return;
  }
  let f = main[0];
  if (f.size > 30 * 1024 * 1024) {
    status.textContent = tr(
      'Boundary file exceeds 30 MiB; simplify it first.',
      'ไฟล์ขอบเขตเกิน 30 MiB กรุณาลดความซับซ้อนก่อน',
    );
    return;
  }
  $('importAOI').disabled = true;
  status.textContent = tr('Reading boundary…', 'กำลังอ่านขอบเขต…');
  try {
    let data;
    if (/\.shp$/i.test(f.name)) {
      let prj = files.find((x) => x.name.toLowerCase() === f.name.replace(/\.shp$/i, '.prj').toLowerCase()),
        manual = $('aoiEPSG').value.trim(),
        epsg = manual ? Number(manual) : prj ? parsePrj(await prj.text()) : null;
      if (!supportedAOICRS(epsg)) throw Error('SHP requires a supported .prj or verified source EPSG');
      if (manual && prj && parsePrj(await prj.text()) !== epsg) throw Error('Manual EPSG conflicts with .prj');
      data = { polygons: parseShapefile(await f.arrayBuffer()), epsg };
    } else data = /\.kml$/i.test(f.name) ? parseKML(await f.text()) : parseGeoJSON(await f.text());
    let next = aoiToRaster(data.polygons, data.epsg, source);
    if (!aoiHasPixels(next)) throw Error('No AOI pixel centres overlap the image');
    if (r !== source || $('cropShape').value !== 'aoi') return;
    shape = next;
    setcoords(shapeBounds(shape));
    setMode('pan');
    status.textContent =
      f.name + ' · EPSG:' + data.epsg + ' · ' + data.polygons.length + ' ' + tr('polygon(s) loaded', 'รูปหลายเหลี่ยม');
  } catch (e) {
    if (r === source && $('cropShape').value === 'aoi') {
      shape = null;
      setcoords([0, 0, 0, 0]);
      status.textContent = tr('Boundary not loaded: ', 'นำเข้าขอบเขตไม่สำเร็จ: ') + e.message;
    }
  } finally {
    $('importAOI').disabled = false;
  }
};
function canvasPoint(e) {
  let c = canvas(),
    b = c.getBoundingClientRect();
  return [((e.clientX - b.left) / b.width) * c.width, ((e.clientY - b.top) / b.height) * c.height];
}
function scheduleDetail() {
  clearTimeout(timer);
  let id = ++serial;
  if (view.zoom <= 1) {
    highTile = null;
    draw();
    return;
  }
  timer = setTimeout(async () => {
    try {
      let src = r,
        t = transform(),
        c = canvas(),
        q = visibleDetail(c.width, c.height, src.w, src.h, t);
      if (!q) return;
      let { x, y, w, h, pw, ph } = q;
      let raw = await read(src, x, y, w, h, baseBands, pw, ph);
      if (id !== serial || r !== src) return;
      highTile = { x, y, w, h, pw, ph, raw, canvas: displayImage(raw, pw, ph) };
      draw();
    } catch (e) {
      /* Base preview still available. */
    }
  }, 180);
}
function fit() {
  if (!r) return;
  view = { zoom: 1, cx: r.w / 2, cy: r.h / 2 };
  highTile = null;
  serial++;
  draw();
}
function zoom(mult, px = canvas().width / 2, py = canvas().height / 2) {
  if (!r || !baseCanvas) return;
  let next = Math.max(1, Math.min(24, view.zoom * mult));
  if (next === 1) return fit();
  view = zoomAround(view, next, px, py, canvas().width, canvas().height, r.w, r.h);
  draw();
  scheduleDetail();
}
function setMode(m) {
  mode = m;
  canvas().style.cursor = m === 'pan' ? 'grab' : 'crosshair';
  $('cropMode').className = m === 'crop' ? 'primary' : 'secondary';
  $('panMode').className = m === 'pan' ? 'primary' : 'secondary';
}
$('zoomIn').onclick = () => zoom(1.35);
$('zoomOut').onclick = () => zoom(1 / 1.35);
$('fitView').onclick = fit;
$('cropMode').onclick = () => setMode('crop');
$('panMode').onclick = () => setMode('pan');
canvas().addEventListener(
  'wheel',
  (e) => {
    if (!r) return;
    e.preventDefault();
    let [x, y] = canvasPoint(e);
    zoom(Math.exp(-e.deltaY * 0.0015), x, y);
  },
  { passive: false },
);
canvas().onpointerdown = (e) => {
  if (!r || !baseCanvas || ![0, 1, 2].includes(e.button)) return;
  let [x, y] = canvasPoint(e),
    pan = mode === 'pan' || $('cropShape').value === 'aoi' || e.button !== 0 || e.shiftKey;
  if (!pan && $('cropShape').value === 'polygon') {
    if (!polygonDone && points.length < 500) {
      let p = imagePoint(x, y, transform(), r.w, r.h).map(Math.round);
      if (!points.some((q) => q[0] === p[0] && q[1] === p[1])) points.push(p);
      draw();
    }
    return;
  }
  drag = pan
    ? { pan: true, x, y, cx: view.cx, cy: view.cy, s: transform().s }
    : { pan: false, start: imagePoint(x, y, transform(), r.w, r.h) };
  e.currentTarget.setPointerCapture(e.pointerId);
};
canvas().onpointermove = (e) => {
  if (!drag || !r) return;
  let [x, y] = canvasPoint(e);
  if (drag.pan) {
    view.cx = Math.max(0, Math.min(r.w, drag.cx - (x - drag.x) / drag.s));
    view.cy = Math.max(0, Math.min(r.h, drag.cy - (y - drag.y) / drag.s));
    draw();
    scheduleDetail();
  } else {
    let p = imagePoint(x, y, transform(), r.w, r.h),
      a = drag.start;
    if ($('cropShape').value === 'circle') {
      let cx = a[0],
        cy = a[1],
        radius = Math.min(Math.hypot(p[0] - cx, p[1] - cy), cx, cy, r.w - cx, r.h - cy);
      shape = radius > 0 ? { type: 'circle', cx, cy, radius } : null;
      setcoords(shape ? shapeBounds(shape) : [0, 0, 0, 0]);
      return;
    }
    let xx = Math.round(Math.min(p[0], a[0])),
      yy = Math.round(Math.min(p[1], a[1])),
      xe = Math.round(Math.max(p[0], a[0])),
      ye = Math.round(Math.max(p[1], a[1]));
    setcoords([xx, yy, xe - xx, ye - yy]);
  }
};
canvas().onpointerup = () => (drag = null);
canvas().onpointercancel = () => (drag = null);
canvas().oncontextmenu = (e) => e.preventDefault();
['x', 'y', 'cw', 'ch'].forEach((k) => ($(k).oninput = draw));
$('resetCrop').onclick = resetShape;
$('stretch').onchange = () => updateStretch(true);
$('gamma').oninput = $('brightness').oninput = () => updateStretch(false);
$('resetDisplay').onclick = () => {
  $('stretch').value = '2';
  $('gamma').value = '1.25';
  $('brightness').value = '0';
  updateStretch(true);
};
async function checks(fileRaster) {
  if (!fileRaster.im) {
    $('checks').textContent = tr(
      'PNG / JPEG is not a georeferenced NaraSpace input. Preview and QC only; crop exports PNG.',
      'PNG / JPEG ไม่ใช่ข้อมูล GeoTIFF สำหรับ NaraSpace เปิดดู ตรวจ QC และตัดออกเป็น PNG ได้',
    );
    return;
  }
  let c = await preflight(fileRaster);
  $('checks').innerHTML =
    c
      .map(([k, v]) => '<div class="check ' + (v ? 'pass' : 'fail') + '">' + (v ? '✓' : '✕') + ' ' + esc(k) + '</div>')
      .join('') +
    '<div class="check error">⚠ TIFF header range · REVIEW</div>' +
    (fileRaster.im.bigTIFF
      ? '<div class="check error">⚠ BigTIFF · ' + tr('Check service support', 'ตรวจสอบกับผู้ให้บริการ') + '</div>'
      : '');
}
$('cropNoDataRule').onchange = () => {
  if (!r) return;
  lastValid = null;
  r.noDataMode = $('cropNoDataRule').value;
  $('cropMsg').textContent = tr(
    'NoData rule changed. Generate the footprint again.',
    'เปลี่ยนเกณฑ์ NoData แล้ว กรุณาสร้างขอบเขตอีกครั้ง',
  );
  draw();
};
let openSeq = 0;
let cropPreviewTask=null, cropPreviewCancel=null;
function cropPreviewWorker(file,bands,w,h,seq){
  if(!window.CROP_PREVIEW_SOURCE) return previewRaster(r,bands,w,h);
  $('cropMsg').textContent='Decoding preview in background…';
  return new Promise((resolve,reject)=>{
    const url=URL.createObjectURL(new Blob([window.CROP_PREVIEW_SOURCE],{type:'text/javascript'}));
    const task=new Worker(url); URL.revokeObjectURL(url); cropPreviewTask=task;
    const finish=(err,value)=>{clearTimeout(timer);task.terminate();if(cropPreviewTask===task){cropPreviewTask=null;cropPreviewCancel=null;}err?reject(Error(err)):resolve(value)};
    cropPreviewCancel=()=>finish('Preview cancelled');
    const timer=setTimeout(()=>finish('Preview timed out. Try a tiled GeoTIFF or a smaller image.'),180000);
    task.onmessage=({data})=>finish(data.error,data.raw);
    task.onerror=e=>finish(e.message||'Preview worker failed');
    task.postMessage({file,bands,w,h});
  });
}
$('cropFile').onchange = async () => {
  let f = $('cropFile').files[0];
  if (!f) return;
  let seq = ++openSeq;
  lastValid = null;
  try {
    $('cropMsg').textContent = 'Reading TIFF header…';
    $('cropFile').value='';
    cropPreviewCancel?.();
    $('exportCrop').disabled = $('cropGeo').disabled = $('cropMap').disabled = true;
    serial++;
    highTile = null;
    baseCanvas = null;
    baseRaw = null;
    let src = await openRaster(f);
    if (seq !== openSeq) {
      src.bitmap?.close();
      return;
    }
    if (r?.bitmap) r.bitmap.close();
    r = src;
    r.noDataMode = $('cropNoDataRule').value;
    let p = Math.min(1, 1600 / Math.max(r.w, r.h));
    baseW = Math.max(1, Math.round(r.w * p));
    baseH = Math.max(1, Math.round(r.h * p));
    baseBands = r.n >= 3 ? [0, 1, 2] : [0];
    nodata = r.im?.getGDALNoData() ?? null;
    let raw = await cropPreviewWorker(f, baseBands, baseW, baseH, seq);
    if (seq !== openSeq) return;
    baseRaw = raw;
    view = { zoom: 1, cx: r.w / 2, cy: r.h / 2 };
    $('empty').hidden = true;
    let bits = geoInfo(r).bits[0] || 8;
    $('srcInfo').textContent = f.name + ' · ' + r.w + ' × ' + r.h + ' · ' + r.n + ' bands · ' + bits + '-bit';
    $('outputDepth').value = 'native';
    $('outputDepth').disabled = !r.im || ![8, 16].includes(bits);
    $('depthWrap').hidden = !r.im;
    $('maskNoData').value = Number.isInteger(nodata) ? nodata : 0;
    resetShape();
    updateStretch(true);
    await checks(r);
    $('cropMsg').textContent = '';
  } catch (e) {
    if (seq !== openSeq) return;
    r = null;
    baseCanvas = null;
    baseRaw = null;
    canvas().getContext('2d').clearRect(0, 0, canvas().width, canvas().height);
    $('empty').hidden = false;
    $('exportCrop').disabled = true;
    $('cropMsg').textContent = e.message;
  }
};
$('exportCrop').onclick = async () => {
  if (!r || exporting) return;
  let source = r,
    writer = null;
  const controller = managedCropTask();
  $('cropNoDataRule').disabled = true;
  $('cropProgress').value = 0;
  try {
    exporting = true;
    $('exportCrop').disabled = $('cropGeo').disabled = $('cropMap').disabled = true;
    $('cropFile').disabled = true;
    $('cropProgress').hidden = false;
    let box = coords(),
      kind = $('cropShape').value,
      masked = kind !== 'rect' && $('maskMode').value === 'mask',
      activeShape = masked ? shape : null,
      stem = source.file.name.replace(/\.[^.]+$/, '');
    if (!source.im) {
      let blob = await cropBitmap(source, ...box, activeShape);
      download(blob, stem + '_' + kind + (masked ? '_mask' : '_crop') + '.png');
      $('cropMsg').textContent = tr('Saved PNG crop (no georeferencing).', 'บันทึก PNG แล้ว (ไม่มีพิกัดภูมิศาสตร์)');
    } else {
      let depth = $('outputDepth').value,
        fill = Number($('maskNoData').value);
      if (masked && (!$('maskNoData').value.trim() || (Number.isInteger(nodata) && fill !== nodata)))
        throw Error(tr('Use the original NoData value if present.', 'ใช้ค่า NoData เดิมหากมี'));
      const name =
        stem + '_' + kind + (masked ? '_mask' : '_crop') + (depth === 'native' ? '' : '_' + depth + 'bit') + '.tif';
      const size = cropBytes(source, box[2], box[3], depth);
      let handle;
      if (size > MEMORY_CROP_LIMIT) {
        if (!window.showSaveFilePicker || !window.isSecureContext)
          throw Error(
            tr(
              'For large TIFF crops use desktop Chrome or Edge over HTTPS. Image footprints can still export full-scene GeoJSON.',
              'หากต้องการบันทึกภาพขนาดใหญ่ ให้ใช้ Chrome หรือ Edge บนคอมพิวเตอร์ผ่าน HTTPS ยังสร้าง GeoJSON เต็มฉากได้จากเมนูสร้างขอบเขตภาพ',
            ),
          );
        handle = await window.showSaveFilePicker({
          suggestedName: name,
          types: [{ description: 'GeoTIFF', accept: { 'image/tiff': ['.tif', '.tiff'] } }],
        });
        if (handle.name === source.file.name)
          throw Error(
            tr(
              'Save under a different name to protect the original.',
              'ตั้งชื่อไฟล์ใหม่เพื่อป้องกันการเขียนทับต้นฉบับ',
            ),
          );
        writer = await handle.createWritable();
      }
      $('cropMsg').textContent = tr('Writing TIFF…', 'กำลังบันทึก TIFF…');
      const res = await cropTiff(
        source,
        ...box,
        (v) => {
          $('cropProgress').value = v;
          $('cropMsg').textContent = tr('Writing TIFF ', 'กำลังบันทึก TIFF ') + Math.floor(v * 100) + '%';
        },
        { outputDepth: depth, shape: activeShape, noData: fill, writer, signal: controller.signal },
      );
      if (writer) {
        await writer.close();
        writer = null;
      } else download(res.blob, name);
      recordInventory(source, box, activeShape, res.validPixels);
      $('cropMsg').textContent =
        tr('Saved ', 'บันทึกแล้ว ') +
        (handle?.name || name) +
        (res.bigTIFF ? ' · BigTIFF' : '') +
        ' | Min DN: ' +
        res.mins.join(', ') +
        ' | Max DN: ' +
        res.maxs.join(', ');
      const output = handle ? await handle.getFile() : new File([res.blob], name);
      await checks(await openRaster(output));
      if (masked) {
        $('cropMsg').textContent +=
          ' | ' +
          tr('Selected pixels: ', 'พิกเซลในรูปทรง: ') +
          (box[2] * box[3] - res.maskedPixels).toLocaleString('en-US') +
          ' | ' +
          tr('Masked outside: ', 'พิกเซลนอกขอบ: ') +
          res.maskedPixels.toLocaleString('en-US');
        $('checks').insertAdjacentHTML(
          'beforeend',
          '<div class="check error">' +
            esc(
              tr(
                'Shape mask: vendor approval required; QC may be affected by NoData.',
                'ตัดตามรูปทรง: ต้องยืนยันผู้ให้บริการ; NoData อาจกระทบ QC',
              ),
            ) +
            '</div>',
        );
      }
    }
  } catch (e) {
    if (writer)
      try {
        await writer.abort();
      } catch {}
    $('cropMsg').textContent = e.name === 'AbortError' ? tr('Export cancelled.', 'ยกเลิกการส่งออกแล้ว') : e.message;
  } finally {
    endCropTask();
    $('cropNoDataRule').disabled = false;
    exporting = false;
    $('cropFile').disabled = false;
    $('cropProgress').hidden = true;
    draw();
  }
};
function fileInfo() {
  $('fileInfo').textContent = selected.length
    ? selected.length +
      ' ' +
      tr('images selected', 'ภาพที่เลือก') +
      ' · ' +
      (selected.reduce((s, f) => s + f.size, 0) / 1e6).toFixed(1) +
      ' MB'
    : tr('Choose the SR output folder to begin.', 'เลือกโฟลเดอร์ SR Output เพื่อเริ่มต้น');
}
for (let k of ['files', 'folder'])
  $(k).onchange = () => {
    selected = Array.from($(k).files)
      .filter((f) => /\.(tiff?|png|jpe?g)$/i.test(f.name))
      .sort((a, b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name));
    fileInfo();
  };
$('reset').onclick = () => {
  for (let [k, v] of Object.entries({
    niqe: 5.5,
    brisque: 45,
    piqe: 40,
    cutoff: 5000,
    seed: 42,
    bands: '1,2,3',
    required: 3,
    qcNoDataRule: 'fast',
  }))
    $(k).value = v;
};
function config() {
  let thresholds = ['niqe', 'brisque', 'piqe'].map((k) => Number($(k).value)),
    seed = Number($('seed').value),
    bands = $('bands').value.split(',').map(Number);
  if (
    thresholds.some((v) => !Number.isFinite(v) || v < 0) ||
    ['niqe', 'brisque', 'piqe', 'seed'].some((k) => !$(k).value.trim()) ||
    !Number.isInteger(seed) ||
    seed < 0 ||
    seed > 4294967295 ||
    ![1, 3].includes(bands.length) ||
    bands.some((x) => !Number.isInteger(x) || x < 1)
  )
    throw Error('Invalid QC parameters');
  let cutoff;
  try {
    cutoff = parseCutoff($('cutoff').value);
  } catch {
    throw Error(
      tr('Sampling cutoff must be a positive whole number (pixels).', 'Sampling cutoff ต้องเป็นจำนวนเต็มบวก (พิกเซล)'),
    );
  }
  return {
    thresholds,
    seed,
    bands,
    cutoff,
    noDataMode: $('qcNoDataRule').value,
    required: Number($('required').value),
  };
}
let modelLoading = null,
  modelAbort = null;
function modelStatus(msg) {
  $('modelStatus').textContent = msg;
  $('modelLoadMsg').textContent = msg;
}
async function ensureModel() {
  if (validModels(window.QC_MODELS)) return window.QC_MODELS;
  if (modelLoading) return modelLoading;
  modelAbort = new AbortController();
  $('loadModels').disabled = true;
  modelStatus(
    tr(
      'Downloading public NIQE / BRISQUE models — no imagery sent…',
      'กำลังดาวน์โหลดโมเดล NIQE / BRISQUE สาธารณะ (ไม่มีการส่งภาพ)…',
    ),
  );
  modelLoading = downloadModels(modelAbort.signal)
    .then((m) => {
      window.QC_MODELS = m;
      modelStatus(tr('NIQE / BRISQUE models ready.', 'โหลดโมเดล NIQE / BRISQUE สำเร็จ'));
      $('saveModels').disabled = false;
      return m;
    })
    .catch((e) => {
      modelStatus(tr('Model download failed: ', 'ดาวน์โหลดโมเดลไม่สำเร็จ: ') + e.message);
      throw e;
    })
    .finally(() => {
      modelLoading = null;
      modelAbort = null;
      $('loadModels').disabled = false;
    });
  return modelLoading;
}
$('loadModels').onclick = () => ensureModel().catch(() => {});
$('saveModels').onclick = () => {
  if (validModels(window.QC_MODELS))
    download(
      new Blob([JSON.stringify(window.QC_MODELS)], { type: 'application/json' }),
      'THEOS_QC_trained_models.json',
    );
};
function done() {
  if (worker) worker.terminate();
  worker = null;
  $('run').disabled = false;
  $('stop').disabled = true;
  window.studioUpdate?.();
}
let runSeq = 0,
  reportGenerating = false;
const reportFiles = new WeakMap();
$('run').onclick = async () => {
  if (!selected.length) return ($('status').textContent = tr('No images selected', 'ยังไม่ได้เลือกภาพ'));
  if (worker || $('run').disabled || reportGenerating) return;
  let id = ++runSeq;
  try {
    let settings = config(),
      batch = selected.slice();
    if (
      rows.length &&
      !confirm(tr('Replace previous results? Export them first if needed.', 'แทนที่ผลเดิมหรือไม่ ควรส่งออกก่อน'))
    )
      return;
    $('run').disabled = true;
    $('stop').disabled = false;
    $('status').textContent = tr('Preparing trained models…', 'กำลังเตรียมโมเดล…');
    let model;
    try {
      model = await ensureModel();
    } catch (e) {
      if (id === runSeq) {
        $('status').textContent = tr(
          'Model loading failed. Retry or import a trusted JSON from Guide. No QC decision made.',
          'โหลดโมเดลไม่สำเร็จ กรุณาลองใหม่หรือนำเข้า JSON ใน Guide ยังไม่ได้ตัดสิน QC',
        );
        done();
      }
      return;
    }
    if (id !== runSeq) return;
    rows = [];
    current = null;
    sources = {};
    render();
    let wu = URL.createObjectURL(new Blob([window.QC_WORKER_SOURCE], { type: 'text/javascript' }));
    worker = useServer()?serverWorker('qc'):new Worker(wu);
    URL.revokeObjectURL(wu);
    $('progress').value = 0;
    worker.onmessage = ({ data: d }) => {
      if (d.type === 'model') sources = d.sources;
      else if (d.type === 'progress') $('status').textContent = d.i + 1 + '/' + d.total + ' · ' + d.name;
      else if (d.type === 'inventory') {
        if(d.sampling){$('status').textContent='QC · '+d.name;$('progress').value=(d.i+(settings.noDataMode==='fast'?d.ratio:0.85+0.15*d.ratio))/d.total;return}
        $('progress').value = (d.i + d.ratio * 0.85) / d.total;
        $('status').textContent =
          d.i +
          1 +
          '/' +
          d.total +
          ' · ' +
          tr('Valid pixel scan ', 'ตรวจพิกเซลจริง ') +
          Math.floor(d.ratio * 100) +
          '% · ' +
          d.name;
      } else if (d.type === 'row') {
        reportFiles.set(d.row, batch[d.i - 1]);
        rows.push(d.row); window.studioUpdate?.();
        d.row.fileKey=JSON.stringify([batch[d.i-1]?.name,batch[d.i-1]?.size,batch[d.i-1]?.lastModified]);
        window.saveQualityAuto?.(d.row, batch[d.i - 1], settings, sources);
        $('progress').value = d.i / d.total;
        if (current === null) current = 0;
        render();
      } else if (d.type === 'done') {
        $('status').textContent = rows.some((r) => r.status === 'ERROR')
          ? tr('Complete with errors — review details', 'เสร็จสิ้นโดยมีข้อผิดพลาด โปรดดูรายละเอียด')
          : tr('Complete', 'เสร็จสิ้น');
        done();
      } else if (d.type === 'error') {
        $('status').textContent = d.message;
        done();
      }
    };
    worker.onerror = (e) => {
      $('status').textContent = e.message || 'Worker failed';
      done();
    };
    worker.postMessage({ files: batch, settings, model });
  } catch (e) {
    $('status').textContent = e.message;
    done();
  }
};
$('stop').onclick = () => {
  runSeq++;
  modelAbort?.abort();
  done();
  $('status').textContent = tr('Stopped; completed rows retained', 'หยุดแล้ว เก็บเฉพาะผลที่เสร็จ');
};
function stats() {
  let c = [0, 0, 0, 0],
    err = 0;
  for (let r of rows)
    if (r.status === 'ERROR') err++;
    else c[r.passed]++;
  let avg = [0, 1, 2].map((i) => {
    let a = rows.map((r) => r.values[i]).filter(Number.isFinite);
    return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
  });
  return {
    c,
    err,
    pass: rows.filter((r) => r.status === 'PASS').length,
    fail: rows.filter((r) => r.status === 'FAIL').length,
    avg,
    total: rows.length,
  };
}
const fmt = (v) => (Number.isFinite(v) ? v.toFixed(4) : '—');
function stat(label, value, cls = '') {
  return '<div class="stat ' + cls + '">' + esc(label) + '<strong>' + esc(value) + '</strong></div>';
}
function recommendations(r, language = $('lang').value) {
  const rt = (e, h) => (language === 'TH' ? h : e);
  let a = [];
  r.flags.forEach((f, i) => {
    if (f === false) a.push(['NIQE', 'BRISQUE', 'PIQE'][i] + ': ' + advice[i][language === 'TH' ? 1 : 0]);
  });
  if (r.status === 'FAIL')
    a.push(
      rt(
        'Compare original/SR visually; document parameter changes and re-evaluate once.',
        'เปรียบเทียบต้นฉบับกับ SR บันทึกการปรับพารามิเตอร์และประเมินซ้ำหนึ่งครั้ง',
      ),
    );
  if (r.status === 'ERROR') a.push(rt('Resolve calculation error before QC decision.', 'แก้ข้อผิดพลาดก่อนตัดสิน'));
  return a;
}
function render() {
  $('qc').classList.toggle('noResults', !rows.length);
  let s = stats(),
    c = coverageTotals(rows),
    a = assessedCoverageTotals(rows);
  $('coverageSummary').textContent =
    tr('Known valid pixels: ', 'พิกเซลข้อมูลจริงที่ทราบ: ') +
    (c.pixelKnown ? c.pixels.toLocaleString('en-US') : '—') +
    ' | ' +
    tr('Known valid area sum: ', 'ผลรวมพื้นที่ข้อมูลจริง: ') +
    (c.areaKnown ? c.areaKm2.toLocaleString('en-US', { maximumFractionDigits: 6 }) : '—') +
    ' km² (' +
    c.areaKnown +
    '/' +
    c.count +
    ' ' +
    tr('images', 'ภาพ') +
    ') · ' +
    tr('Valid evaluated windows: ', 'พื้นที่ข้อมูลจริงที่ประเมิน: ') +
    (a.areaKnown ? a.areaKm2.toFixed(6) : '—') +
    ' km² (' +
    a.areaKnown +
    '/' +
    c.count +
    ')';
  if(rows[0]?.estimatedPixels){
    let ls=rows.filter(r=>Number.isFinite(r.estimatedAreaKm2));
    $('coverageSummary').textContent=tr('Estimated grid including borders','ประมาณจากกริดรวมขอบดำ')+' · '+rows.reduce((a,x)=>a+(x.estimatedPixels||0),0).toLocaleString('en-US')+' px · '+(ls.length?'≈ '+ls.reduce((a,x)=>a+x.estimatedAreaKm2,0).toFixed(6):'—')+' km² · '+ls.length+'/'+rows.length;
  }
  $('appliedRule').textContent = rows.length
    ? tr('Applied batch rule: ', 'เกณฑ์ที่ใช้ในชุดนี้: ') + (rows[0].settings.required ?? 2) + '/3'
    : tr('Choose acceptance rule before running QC.', 'เลือกเกณฑ์ก่อนเริ่ม QC');
  $('stats').innerHTML =
    stat(tr('Images', 'ภาพทั้งหมด'), s.total) +
    stat('PASS', s.pass, 'pass') +
    stat('FAIL', s.fail, 'fail') +
    stat('ERROR', s.err, 'error');
  $('dist').innerHTML = [3, 2, 1, 0]
    .map(
      (i) =>
        '<div class="dist">' +
        i +
        '/3 · <b>' +
        s.c[i] +
        '</b><div class="bar"><i style="width:' +
        (100 * s.c[i]) / Math.max(1, s.total) +
        '%"></i></div></div>',
    )
    .join('');
  $('avgs').innerHTML = s.avg.map((x, i) => stat(['NIQE', 'BRISQUE', 'PIQE'][i] + ' avg', fmt(x))).join('');
  $('rows').innerHTML = rows
    .map(
      (r, i) =>
        '<tr tabindex="0" data-i="' +
        i +
        '"><td>' +
        esc(r.name) +
        '<small class="row-coverage">' +
        (Number.isFinite(r.pixels) ? r.pixels.toLocaleString('en-US') + ' px' : r.estimatedPixels?'≈ '+r.estimatedPixels.toLocaleString('en-US')+' px':'—') +
        ' · ' +
        (Number.isFinite(r.areaKm2) ? r.areaKm2.toFixed(6) + ' km²' : r.estimatedAreaKm2?'≈ '+r.estimatedAreaKm2.toFixed(6)+' km²':'—') +
        '</small></td>' +
        r.values
          .map(
            (v, j) =>
              '<td class="' +
              (r.flags[j] === null ? 'error' : r.flags[j] ? 'pass' : 'fail') +
              '">' +
              fmt(v) +
              ' ' +
              (r.flags[j] === null ? '?' : r.flags[j] ? '✓' : '✕') +
              '</td>',
          )
          .join('') +
        '<td>' +
        r.passed +
        '/3</td><td class="' +
        r.status.toLowerCase() +
        '">' +
        r.status +
        '</td><td>' +
        r.seconds.toFixed(2) +
        '</td><td>' +
        r.method +
        '</td></tr>',
    )
    .join('');
  $('rows')
    .querySelectorAll('tr')
    .forEach((el) => {
      el.onclick = () => {
        current = +el.dataset.i;
        detail();
      };
      el.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          el.click();
        }
      };
    });
  detail();
  for (let k of ['csv', 'json', 'print']) $(k).disabled = !rows.length || (k === 'print' && reportGenerating);
}
function detail() {
  let r = rows[current];
  $('detail').textContent = r
    ? [
        r.name,
        r.w +
          ' × ' +
          r.h +
          ' | ' +
          r.method +
          ' | seed=' +
          r.settings.seed +
          ' | thresholds=' +
          r.settings.thresholds.join(', '),
        ...r.errors,
        ...recommendations(r),
      ].join('\n')
    : tr('Select an image row to review details.', 'เลือกแถวภาพเพื่อดูรายละเอียด');
}
function csvcell(x) {
  let s = String(x ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replaceAll('"', '""') + '"';
}
$('csv').onclick = () => {
  let header = [
    'File',
    'Width',
    'Height',
    'Estimated grid px','Estimated grid km2','Grid pixels',
    'NoData pixels',
    'NoData rule',
    'Evaluated valid pixels',
    'Valid pixels',
    'Valid area km2',
    'CRS',
    'NIQE',
    'BRISQUE',
    'PIQE',
    'NIQE status',
    'BRISQUE status',
    'PIQE status',
    'Passed',
    'QC',
    'Seconds',
    'Method',
    'Thresholds',
    'Required metrics',
    'Seed',
    'Bands',
    'Samples',
    'Errors',
  ];
  let data = rows.map((r) => [
    r.name,
    r.w,
    r.h,
    r.estimatedPixels,r.estimatedAreaKm2,r.gridPixels,
    r.noDataPixels,
    r.noDataRule,
    r.evaluatedValidPixels,
    r.pixels,
    r.areaKm2,
    r.crs,
    ...r.values,
    ...r.flags.map((v) => (v === null ? 'ERROR' : v ? 'PASS' : 'FAIL')),
    r.passed,
    r.status,
    r.seconds,
    r.method,
    r.settings.thresholds,
    r.settings.required ?? 2,
    r.settings.seed,
    r.settings.bands,
    JSON.stringify(r.samples),
    r.errors.join('; '),
  ]);
  download(
    new Blob(['\ufeff' + [header, ...data].map((r) => r.map(csvcell).join(',')).join('\r\n')], { type: 'text/csv' }),
    'THEOS_SR_QC.csv',
  );
};
$('json').onclick = () =>
  download(
    new Blob(
      [JSON.stringify({ version: '6.4.0', sources, created: new Date().toISOString(), rows }, null, 2)],
      { type: 'application/json' },
    ),
    'THEOS_SR_QC_audit.json',
  );
$('reportDate').value = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
$('print').onclick = async () => {
  if (!rows.length || reportGenerating) return;
  const opts = {
    title: $('reportTitle').value,
    date: $('reportDate').value,
    lang: $('reportLang').value,
    ref: $('reportRef').value,
    author: $('reportAuthor').value,
    reviewer: $('reportReviewer').value,
    coverage: $('reportCoverage').checked,
    summary: $('reportSummary').checked,
    results: $('reportResults').checked,
    quicklook: $('reportQuicklook').value,
    time: $('reportTime').checked,
    method: $('reportMethod').checked,
    guidance: $('advice').checked,
    sign: $('reportSign').checked,
  };
  if (!opts.date) {
    $('reportDate').reportValidity();
    $('reportMsg').textContent = tr('Please enter a report date.', 'กรุณาระบุวันที่รายงาน');
    return;
  }
  const snapshot = rows.slice();
  reportGenerating = true;
  $('print').disabled = true;
  try {
    let missing = 0;
    const results = [];
    for (let i = 0; i < snapshot.length; i++) {
      const row = snapshot[i];
      let quicklook = row.savedPreview||null;
      if (opts.results && opts.quicklook !== 'off' && !quicklook) {
        $('reportMsg').textContent =
          tr('Preparing quicklooks ', 'กำลังสร้างภาพตัวอย่าง ') + (i + 1) + '/' + snapshot.length;
        try {
          const file = reportFiles.get(row);
          if (!file) throw Error('Original file unavailable');
          quicklook = await createQuicklook(file, row);row.savedPreview=quicklook;
        } catch (e) {
          missing++;
        }
      }
      results.push({ ...row, quicklook });
    }
    const html = makeReport(results, opts, recommendations);
    download(new Blob([html], { type: 'text/html' }), 'THEOS_SR_QC_report_' + opts.date + '.html');
    $('reportMsg').textContent =
      tr(
        'Report downloaded. Open the HTML file and select Print / Save as PDF.',
        'ดาวน์โหลดรายงานแล้ว เปิดไฟล์ HTML แล้วเลือกพิมพ์ / บันทึก PDF',
      ) + (missing ? ' · ' + missing + ' ' + tr('quicklook(s) unavailable', 'ภาพตัวอย่างไม่พร้อม') : '');
  } catch (e) {
    $('reportMsg').textContent = tr('Report generation failed: ', 'สร้างรายงานไม่สำเร็จ: ') + e.message;
  } finally {
    reportGenerating = false;
    $('print').disabled = !rows.length;
  }
};
$('modelFile').onchange = async () => {
  try {
    let f = $('modelFile').files[0];
    if (!f) return;
    let m = JSON.parse(await f.text()),
      v = m.brisque,
      n = m.niqe,
      fin = (a) => Array.isArray(a) && a.every(Number.isFinite);
    if (
      !fin(n?.mu) ||
      n.mu.length !== 36 ||
      !Array.isArray(n.cov) ||
      n.cov.length !== 36 ||
      !n.cov.every((a) => fin(a) && a.length === 36) ||
      !fin(v?.coef) ||
      !v.coef.length ||
      !Array.isArray(v.sv) ||
      v.sv.length !== v.coef.length ||
      !v.sv.every((a) => fin(a) && a.length === 36) ||
      !fin(v.lo) ||
      !fin(v.hi) ||
      v.lo.length !== 36 ||
      v.hi.length !== 36 ||
      !v.hi.every((x, i) => x > v.lo[i]) ||
      !Number.isFinite(v.rho) ||
      !Number.isFinite(v.gamma) ||
      v.gamma <= 0
    )
      throw Error('Invalid trained-model schema');
    window.QC_MODELS = m;
    $('saveModels').disabled = false;
    $('modelLoadMsg').textContent = tr(
      'Loaded local model. Its source must be verified before acceptance.',
      'โหลดโมเดลในเครื่องแล้ว โปรดตรวจสอบแหล่งที่มาก่อนใช้ตรวจรับ',
    );
    lang();
  } catch (e) {
    $('modelLoadMsg').textContent = e.message;
  }
};
function updateThemeLabel() {
  let dark = document.documentElement.dataset.theme !== 'light';
  $('themeIcon').innerHTML =
    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.75">' +
    (dark
      ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>'
      : '<path d="M21 14a9 9 0 1 1-11-11a8 8 0 0 0 11 11Z"/>') +
    '</svg>';
  $('themeLabel').textContent = dark ? tr('Light', 'สว่าง') : tr('Dark', 'มืด');
  $('themeToggle').setAttribute(
    'aria-label',
    dark ? tr('Switch to light theme', 'เปลี่ยนเป็นโหมดสว่าง') : tr('Switch to dark theme', 'เปลี่ยนเป็นโหมดมืด'),
  );
}
try {
  let stored = localStorage.getItem('theos-theme');
  if (stored === 'light' || stored === 'dark') document.documentElement.dataset.theme = stored;
} catch {}
$('themeToggle').onclick = () => {
  let theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem('theos-theme', theme);
  } catch {}
  updateThemeLabel();
};
initComparison();
initParameterHints();
lang();
function refreshQCChoice() {
  $('activeChoice').textContent =
    tr('Acceptance ', 'เกณฑ์ผ่าน ') +
    $('required').value +
    '/3  ·  NIQE ≤ ' +
    $('niqe').value +
    '   /   BRISQUE ≤ ' +
    $('brisque').value +
    '   /   PIQE ≤ ' +
    $('piqe').value;
}
for (let key of ['lang', 'required', 'niqe', 'brisque', 'piqe']) $(key).addEventListener('input', refreshQCChoice);
$('reset').addEventListener('click', refreshQCChoice);
refreshQCChoice();

new ResizeObserver(() => {
  let c = canvas(),
    b = c.getBoundingClientRect();
  if (!b.width || !b.height) return;
  const d = Math.min(2, window.devicePixelRatio || 1, Math.sqrt(4e6 / (b.width * b.height))),
    w = Math.round(b.width * d),
    h = Math.round(b.height * d);
  if (w === c.width && h === c.height) return;
  c.width = w;
  c.height = h;
  draw();
  if (r && baseCanvas) scheduleDetail();
}).observe(canvas());
$('saveModels').disabled = !validModels(window.QC_MODELS);

const stage = document.querySelector('.canvasbox');
$('openFromStage').onclick = () => $('cropFile').click();
stage.ondragover = (e) => {
  e.preventDefault();
  stage.classList.add('dropping');
};
stage.ondragleave = () => stage.classList.remove('dropping');
stage.ondrop = (e) => {
  e.preventDefault();
  stage.classList.remove('dropping');
  if (!e.dataTransfer.files.length || $('cropFile').disabled) return;
  $('cropFile').files = e.dataTransfer.files;
  $('cropFile').dispatchEvent(new Event('change'));
};

// Full-resolution scanning runs outside the UI thread. Local by default. Private mode confirms transfer per request.
function sceneChoice(file,choice){
  if(choice!=='auto')return choice;
  return /(?:^|[^a-z0-9])(?:aoi|mask(?:ed)?|crop(?:ped)?|clip(?:ped)?|polygon|subset|cutline|circle)\d*(?=[^a-z]|$)/i.test(file.name)?'valid':'adaptive';
}
function cropChoice(){
  if($('cropShape').value!=='rect')return 'valid';
  const v=$('cropMethod').value;
  if(v!=='auto')return v;
  if(!r||coords().join()!==[0,0,r.w,r.h].join())return 'valid';
  return sceneChoice(r.file,'auto');
}
window.cropAdvice=()=>{
  const method=cropChoice(),rect=$('cropShape').value==='rect';
  $('cropMethod').disabled=exporting||!rect;
  $('followAOI').hidden=rect||exporting||$('maskMode').value==='mask';
  $('methodHelp').textContent=!rect&&$('maskMode').value!=='mask'?tr('Exact rectangle. Choose Mask to follow your AOI.','ตรวจทั้งกรอบสี่เหลี่ยม เลือก Mask เพื่อตัดตาม AOI'):
  method==='valid'?tr('Exact · checks pixels inside the crop.','Exact · ตรวจพิกเซลในกรอบตัด'):
  method==='bounds'?tr('Planning only · includes NoData.','วางแผนเท่านั้น · รวม NoData'):
  tr('Adaptive estimate · choose Exact for masks or registration.','Adaptive ประมาณขอบภาพ เลือก Exact ถ้ามี Mask หรือลงทะเบียน');
};
$('cropMethod').onchange=window.cropAdvice;
$('followAOI').onclick=()=>{$('maskMode').value='mask';$('maskMode').onchange()};
function scanFile(request, signal, progress = () => {}) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([window.FOOTPRINT_SOURCE], { type: 'text/javascript' }));
    let task;
    try {
      task = !request.planning && useServer()?serverWorker('footprint'):new Worker(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    const finish = (error, value) => {
      task.terminate();
      signal?.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve(value);
    };
    const cancel = () => finish(new DOMException('Scan stopped', 'AbortError'));
    if (signal?.aborted) return cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    task.onmessage = ({ data }) => {
      if (data.progress != null) progress(data.progress);
      else finish(data.error ? Error(data.error) : null, data.result);
    };
    task.onerror = (e) => finish(Error(e.message || 'Local worker could not run'));
    try {
      task.postMessage(request);
    } catch (e) {
      finish(e);
    }
  });
}
function managedCropTask() {
  const controller = new AbortController();
  $('cropAbort').hidden = false;
  $('cropAbort').onclick = () => controller.abort();
  return controller;
}
function endCropTask() {
  $('cropAbort').hidden = true;
  $('cropAbort').onclick = null;
}
async function generateArea(src, box, shape, props, progress, signal) {
  const answer = await scanFile({ file: src.file, mode: src.noDataMode, box, shape, props }, signal, progress);
  if (!answer.footprint) {
    const s = answer.stats;
    throw Error(answer.warning + (s ? ' · ' + s.pixels.toLocaleString('en-US') + ' valid px' : ''));
  }
  return answer;
}

(() => {
  const panel = $('footprintDialog'),
    results = $('fpResults'),
    status = $('fpStatus'),
    progress = $('fpProgress');
  const number = (n) => n.toLocaleString('en-US');
  const area = (n) => (n == null ? '—' : n > 0 && n < 0.000001 ? '<0.000001 km²' : n.toFixed(6) + ' km²');
  const sizes = (n) => (n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : (n / 1e6).toFixed(2) + ' MB');
  let queue = [],
    completed = [],
    run = null;
  const choice=file=>sceneChoice(file,$('fpKind').value);
  const planning = () => !queue.some(f=>choice(f)==='valid') && !['auto','valid'].includes($('fpKind').value);
  function hint() {
    const kind=$('fpKind').value;
    $('fpNoData').disabled=!!run||kind==='bounds';
    $('fpRole').disabled=!!run||planning();
    if(kind==='auto'||kind==='adaptive'){
      const count=queue.filter(f=>choice(f)==='valid').length;
      $('fpHint').textContent=(queue.length?'Adaptive × '+(queue.length-count)+'  ·  Exact × '+count+' — ':'')+
        (kind==='auto'?tr('AOI, crop or mask names use Exact. Other files use Adaptive. ','ชื่อไฟล์ AOI, crop, mask ใช้ Exact ที่เหลือใช้ Adaptive '):'')+
        tr('Adaptive runs locally and may fill holes. Choose Exact for irregular AOIs and registration.','Adaptive ทำในเครื่อง อาจรวมช่องว่างภายใน เลือก Exact สำหรับ AOI รูปร่างซับซ้อนหรือลงทะเบียน');
      return;
    }
    $('fpHint').textContent = planning()
      ? tr(
          'Includes black borders. Planning only, with no valid area or registration.',
          'รวมขอบดำ ใช้วางแผนเท่านั้น ไม่มีจำนวนพิกเซลหรือพื้นที่ข้อมูลจริง และใช้ลงทะเบียนไม่ได้',
        )
      : ($('fpNoData').value.startsWith('single:') ? tr('Exclude zero or the file NoData value in one band. Check with Precision if bands have different borders.','ตัดศูนย์หรือค่า NoData ในแบนด์ที่เลือก ใช้ Precision หากขอบต่างกันระหว่างแบนด์') : $('fpNoData').value === 'theos'
          ? tr(
              'A pixel is excluded only when all data bands are zero, including NIR. An explicit nonzero NoData tag takes priority.',
              'ตัดพิกเซลเมื่อทุกแบนด์รวม NIR เป็น 0 ถ้าไฟล์ระบุค่า NoData อื่นจะใช้ค่านั้นก่อน',
            )
          : tr(
              'Use file tags and alpha only. Untagged zeros are included.',
              'อ่านค่า NoData และ Alpha จากไฟล์ รวมพิกเซลศูนย์เมื่อไม่มีแท็ก',
            )) +
        ($('fpRole').value === 'sr'
          ? tr(' SR outputs start at Pending QC.', ' ผล SR เริ่มที่ Pending QC')
          : tr(' Sources start at Reserved.', ' ภาพต้นฉบับเริ่มที่ Reserved'));
  }
  function state() {
    for (const id of ['fpFiles', 'fpFolder', 'fpKind', 'fpCurrent', 'fpClose']) $(id).disabled = !!run;
    $('fpCurrent').hidden = !r?.im;
    $('fpStart').disabled = !!run || !queue.length;
    $('fpStop').hidden = progress.hidden = !run;
    $('fpAll').hidden = !!run || completed.length < 2;
    hint();
  }
  function choose(files) {
    if (run) return;
    queue = Array.from(files).filter((file) => TIFF.test(file.name));
    progress.value = 0;
    status.textContent = queue.length
      ? number(queue.length) +
        tr(' selected · ', ' ไฟล์ที่เลือก · ') +
        sizes(queue.reduce((s, f) => s + f.size, 0)) +
        ' · ' +
        queue[0].name +
        (queue.length > 1 ? ' …' : '')
      : tr('Choose .tif or .tiff files.', 'เลือกไฟล์ .tif หรือ .tiff');
    state();
  }
  const btn = (label, click, style = 'secondary') => {
    const b = document.createElement('button');
    b.textContent = label;
    b.className = style;
    b.onclick = click;
    return b;
  };
  function drawMini(g) {
    const poly = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
    const [x, y, X, Y] = scanBounds([{ geometry: g }]);
    const c = document.createElement('canvas');
    c.width = 192;
    c.height = 142;
    c.setAttribute('aria-hidden', 'true');
    const ctx = c.getContext('2d'),
      k = Math.cos(((y + Y) * Math.PI) / 360);
    const scale = Math.min(166 / ((X - x) * k), 116 / (Y - y));
    ctx.fillStyle = '#2dbbad69';
    ctx.strokeStyle = '#64eee0';
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    for (const polygon of poly)
      for (const ring of polygon) {
        ring.forEach(([u, v], i) =>
          ctx[i === 0 ? 'moveTo' : 'lineTo'](96 + (u - (x + X) / 2) * scale * k, 71 - (v - (y + Y) / 2) * scale),
        );
        ctx.closePath();
      }
    ctx.fill('evenodd');
    ctx.stroke();
    return c;
  }
  function save(fc, name) {
    const blob = new Blob([JSON.stringify(fc)], { type: 'application/geo+json' });
    if (blob.size > 50 * 1024 ** 2) {
      status.textContent = tr(
        'Combined GeoJSON exceeds 50 MiB. Save individual results.',
        'ไฟล์รวมเกิน 50 MiB กรุณาดาวน์โหลดแยกรายไฟล์',
      );
      return;
    }
    download(blob, name + '.geojson');
  }
  function row(file, answer) {
    const { footprint, warning, info, stats: s, props, planning: fast } = answer;
    const card = document.createElement('article');
    card.className = 'fpCard';
    if (footprint) card.append(drawMini(footprint.features[0].geometry));
    else {
      const error = document.createElement('strong');
      error.className = 'fpError';
      error.textContent = '!';
      card.append(error);
    }
    const content = document.createElement('div');
    const line = (tag, text, cls = '') => {
      const el = document.createElement(tag);
      el.textContent = text;
      el.className = cls;
      content.append(el);
    };
    line('strong', file.webkitRelativePath || file.name);
    if (info)
      line(
        'small',
        number(info.w) +
          ' × ' +
          number(info.h) +
          ' · ' +
          info.n +
          tr(' bands', ' แบนด์') +
          (info.big ? ' · BigTIFF' : ' · TIFF') +
          ' · ' +
          sizes(info.bytes),
      );
    if(info?.estimate?.rows){line('div','Adaptive · ≈ '+area(info.estimate.areaKm2)+' · '+number(info.estimate.rows)+tr(' rows sampled',' แถวตัวอย่าง'),'fpValid');if(info.estimate.gaps)line('small',tr('Gaps detected. Use Exact to exclude holes.','พบช่องว่าง ใช้ Exact เพื่อหักพื้นที่ภายใน'),'fpWarn')}else if(info?.estimate)line('div','≈ '+number(info.estimate.pixels)+' px · '+area(info.estimate.areaKm2)+tr(' · includes borders',' · รวมขอบดำ'),'fpValid');
    if (s) {
      line(
        'div',
        tr('Valid ', 'มีข้อมูล ') +
          number(s.pixels) +
          ' px · ' +
          area(s.areaKm2) +
          ' · ' +
          (s.pixels > 0 && s.pixels * 10000 < s.gridPixels ? '<0.01' : ((100 * s.pixels) / s.gridPixels).toFixed(2)) +
          '%',
        'fpValid',
      );
      line(
        'small',
        'NoData ' +
          number(s.noDataPixels) +
          ' px · ' +
          tr('Grid ', 'กริด ') +
          number(s.gridPixels) +
          ' px · ' +
          (s.crs ? 'EPSG:' + s.crs : '—'),
      );
      line('small', s.noDataRule + ' · ' + props.status);
    } else if (fast && footprint) line('div', tr('Estimate · planning only', 'ค่าประมาณ · วางแผนเท่านั้น'), 'fpWarn');
    if (warning) line('div', warning, 'fpWarn');
    card.append(content);
    if (footprint) {
      completed.push(answer);
      const actions = document.createElement('div');
      actions.className = 'row';
      const name = file.name.replace(/\.tiff?$/i, '') + (fast ? (info.estimate.rows?'_adaptive':'_bounds') : '_valid_' + props.jobId.slice(-8));
      actions.append(
        btn('GeoJSON', () => save(footprint, name), 'primary'),
        btn(tr('Coverage', 'ตรวจพื้นที่'), () => {
          panel.close();
          panel.dispatchEvent(new CustomEvent('show-footprint', { detail: answer }));
        }),
      );
      card.append(actions);
    }
    results.append(card);
  }
  function totals() {
    const items = completed.map((a) => a.stats).filter(Boolean);
    const known = items.filter((a) => a.areaKm2 != null);
    $('fpSummary').textContent = items.length
      ? tr('Exact only · ', 'เฉพาะผล Exact ') +
        items.length +
        tr(' scenes · ', ' ภาพ · ') +
        number(items.reduce((n, s) => n + s.pixels, 0)) +
        ' px · ' +
        area(known.length ? known.reduce((n, s) => n + s.areaKm2, 0) : null) +
        tr(' (sum, may overlap)', ' (ผลรวม อาจซ้อนกัน)') +
        (items.length !== known.length
          ? ' · ' + known.length + '/' + items.length + tr(' areas known', ' ทราบพื้นที่')
          : '')
      : '';
  }
  $('fpAll').onclick = () =>
    save(
      { type: 'FeatureCollection', features: completed.flatMap((x) => x.footprint.features) },
      completed.some(a=>a.planning) ? 'THEOS_planning' : 'THEOS_valid_footprints',
    );
  $('fpStart').onclick = async () => {
    if (run || !queue.length) return;
    if (
      results.children.length &&
      !confirm(
        tr(
          'Replace previous results? Save any needed files first.',
          'แทนที่ผลเดิมหรือไม่ กรุณาบันทึกไฟล์ที่ต้องการก่อน',
        ),
      )
    )
      return;
    run = new AbortController();
    completed = [];
    results.replaceChildren();
    totals();
    state();
    progress.value = 0;
    const mode = $('fpNoData').value,

      after = $('fpRole').value === 'sr';
    let totalVertices = 0,
      i = 0;
    try {
      for (; i < queue.length; i++) {
        if (run.signal.aborted) break;
        const file = queue[i],
          job = 'SR-' + (globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + '-' + i);
        const props = { ...cropMetadata(file.name, job, new Date().toISOString()), cropMode: 'full-scene' };
        if (after) {
          props.status = 'Pending QC';
          props.archiveAsset = file.name;
        }
        const update = (v) => {
          status.textContent = i + 1 + ' / ' + queue.length + ' · ' + Math.floor(v * 100) + '% · ' + file.name;
          progress.value = (i + v) / queue.length;
        };
        update(0);
        try {
          const method=choice(file),fast=method!=='valid';
          const answer = await scanFile({ file, mode, props, adaptive:method==='adaptive', planning:fast }, run.signal, update);
          row(file, { ...answer, props, planning: fast });
          if (answer.footprint) {
            const g = answer.footprint.features[0].geometry;
            for (const poly of g.type === 'Polygon' ? [g.coordinates] : g.coordinates)
              for (const ring of poly) totalVertices += ring.length;
          }
        } catch (e) {
          if (e.name === 'AbortError') break;
          row(file, { warning: e.message });
        }
        update(1);
        totals();
        if (i + 1 < queue.length && totalVertices > 1000000) {
          i++;
          break;
        }
      }
      status.textContent =
        (i === queue.length
          ? tr('Finished', 'เสร็จแล้ว')
          : run.signal.aborted
            ? tr('Stopped', 'หยุดแล้ว')
            : tr(
                'Memory safeguard. Save results and select remaining files.',
                'ถึงขีดจำกัดหน่วยความจำ บันทึกผลแล้วเลือกไฟล์ที่เหลือ',
              )) +
        ' · ' +
        i +
        '/' +
        queue.length +
        tr(' checked · ', ' ตรวจแล้ว · ') +
        completed.length +
        tr(' ready · ', ' พร้อม · ') +
        (i - completed.length) +
        tr(' to review', ' ต้องตรวจสอบ');
    } finally {
      run = null;
      state();
      results.firstChild?.scrollIntoView({ block: 'nearest' });
    }
  };
  $('fpStop').onclick = () => run?.abort();
  for (const id of ['fpFiles', 'fpFolder'])
    $(id).onchange = () => {
      choose($(id).files);
      $(id).value = '';
    };
  $('fpCurrent').onclick = () => {
    if (r?.im) choose([r.file]);
  };
  $('fpKind').onchange = $('fpNoData').onchange = $('fpRole').onchange = hint;
  $('fpClose').onclick = () => panel.close();
  panel.addEventListener('cancel', (e) => {
    if (run) e.preventDefault();
  });
  $('fpCoverage').onclick = $('fpOpen').onclick = () => {
    if ((!queue.length || (queue.length===1 && queue[0]!==r?.file)) && r?.im) {
      $('fpNoData').value = $('cropNoDataRule').value;
      choose([r.file]);
    }
    if (!queue.length) choose([]);
    state();
    panel.showModal();
  };
})();

// Shared helpers for crop metadata and Google Drive setup.
// Deployment defaults are public identifiers, not secrets or access tokens.
const DEFAULT_DRIVE_SETTINGS = Object.freeze({
  client: '966742918231-l6oe0s4tn2c7osiehj0pkrmakov2hvn1.apps.googleusercontent.com',
  reg: 'https://drive.google.com/drive/folders/1oUuHf8wVm6OZflsQZDdXts_39WPOKWol?usp=drive_link',
  arc: 'https://drive.google.com/drive/folders/1CSt2F7kcy3DM64d12SSJNLi8p1CCRZtS?usp=drive_link',
});
function initialDriveSettings(storage) {
  try {
    const s = JSON.parse(storage?.getItem('theos-drive-v4') || 'null');
    if (s && validClientId(s.client) && folderId(s.reg) && folderId(s.arc) && folderId(s.reg) !== folderId(s.arc))
      return { client: String(s.client).trim(), reg: String(s.reg).trim(), arc: String(s.arc).trim() };
  } catch {}
  return { ...DEFAULT_DRIVE_SETTINGS };
}
function folderId(value) {
  const s = String(value || '').trim();
  if (/^[\w-]{10,}$/.test(s)) return s;
  try {
    const url = new URL(s);
    if (url.protocol !== 'https:' || url.hostname !== 'drive.google.com') return '';
    return (
      url.pathname.match(/\/folders\/([\w-]{10,})(?:\/|$)/)?.[1] ||
      (/^\/open\/?$/.test(url.pathname) && /^[\w-]{10,}$/.test(url.searchParams.get('id') || '')
        ? url.searchParams.get('id')
        : '')
    );
  } catch {
    return '';
  }
}
function validClientId(s) {
  return /^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(String(s).trim());
}
function cropMetadata(filename, jobId, updatedAt) {
  const stem = filename.replace(/\.[^.]+$/, ''),
    sceneId = stem.replace(/_sr$/i, '').split(/_(?:rect_|circle_|polygon_|aoi_)?(?:crop|mask)(?:_|$)/i)[0];
  const m = stem.match(/(?:^|_)(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:_|$)/);
  let acquisitionTime = null;
  if (m) {
    const iso = m.slice(1, 4).join('-') + 'T' + m.slice(4, 7).join(':') + '.000Z',
      d = new Date(iso);
    if (Number.isFinite(+d) && d.toISOString() === iso) acquisitionTime = iso;
  }
  return {
    jobId,
    productId: jobId,
    sceneId,
    acquisitionTime,
    satellite: /^IMG_T2/i.test(stem) ? 'THEOS-2' : /^IMG_T1/i.test(stem) ? 'THEOS-1' : 'Other',
    srModel: '',
    status: 'Reserved',
    archiveAsset: '',
    updatedAt,
    sourceFilename: filename,
    metadataVerified: false,
    metadataNote:
      'Filename inference only; verify original scene ID, acquisition UTC and satellite before checking overlap or submitting SR.',
  };
}

// Analysis uses original WGS84 coordinates. Display projection is never used for area.
function acqInstant(s) {
  const text = String(s ?? '').trim();
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/i.test(text)) return NaN;
  const day = new Date(text.slice(0, 10) + 'T00:00:00Z');
  return Number.isFinite(+day) && day.toISOString().slice(0, 10) === text.slice(0, 10) ? Date.parse(text) : NaN;
}
function tagTake(a, b) {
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
function scanBounds(fs) {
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
function bboxHit(a, b) {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}
function sphereKm2(multi) {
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
function planCoverage(input, lib) {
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

// Only identifiers returned by the chosen Archive folder may become downloadable.
function tiffIndex(files) {
  const ids = new Map(),
    names = new Map(),
    stems = new Map(),
    thumbs = new Map(),
    list = [];
  function add(map, key, f) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(f);
  }
  for (const file of files) {
    if (
      !/^[A-Za-z0-9_-]+$/.test(file.id) ||
      file.trashed ||
      /^application\/vnd\.google-apps\./.test(file.mimeType || '')
    )
      continue;
    const n = file.name;
    if (/\.tiff?$/i.test(n)) {
      list.push(file);
      ids.set(file.id, file);
      add(names, n, file);
      add(stems, n.replace(/\.tiff?$/i, ''), file);
    }
    if (/\.(jpe?g|png)$/i.test(n)) add(thumbs, n.replace(/\.(jpe?g|png)$/i, ''), file);
  }
  return { list, ids, names, stems, thumbs };
}
function driveAssetId(raw) {
  const s = String(raw || '').trim();
  if (/^[\w-]+$/.test(s)) return s;
  try {
    let u = new URL(s);
    if (u.protocol !== 'https:' || u.hostname !== 'drive.google.com') return '';
    return (
      u.pathname.match(/^\/file\/d\/([\w-]+)(?:\/|$)/)?.[1] ||
      (['\/open', '\/uc'].includes(u.pathname) ? u.searchParams.get('id') || '' : '')
    );
  } catch {
    return '';
  }
}
function resolveAsset(rec, index, manual = '') {
  const p = rec.props,
    ref = String(manual || p.archiveAsset || p.archiveFileId || '').trim();
  let kind = 'id',
    choices = [];
  if (ref) {
    const id = driveAssetId(ref);
    if (id && index.ids.has(id)) choices = [index.ids.get(id)];
    else {
      kind = 'name';
      choices = index.names.get(ref) || [];
    }
  } else {
    // Only a job-specific basename is safe for automatic matching. Never use scene alone.
    kind = 'product';
    const unique = new Map();
    for (const key of [p.productId, p.jobId].filter((v) => v && v !== p.sceneId)) {
      for (const file of index.stems.get(String(key)) || []) unique.set(file.id, file);
    }
    choices = [...unique.values()];
  }
  if (choices.length > 1) return { state: 'ambiguous', choices };
  if (!choices.length)
    return {
      state: ref ? 'missing' : ['Reserved', 'Processing'].includes(p.status) ? 'waiting' : 'unlinked',
      choices: [],
    };
  const file = choices[0];
  return {
    state:
      file.capabilities?.canDownload === true
        ? 'ready'
        : file.capabilities?.canDownload === false
          ? 'restricted'
          : 'unknown',
    file,
    kind,
    choices,
  };
}
function archivePreview(rec, index, file, relink = false) {
  if (file && file.capabilities?.canDownload !== true) return null;
  const stem = file?.name.replace(/\.tiff?$/i, '');
  const unique = stem && index.stems.get(stem)?.length === 1;
  const keys = [];
  if(file)keys.push('THEOS_QL_'+file.id+'_'+(file.version||file.modifiedTime||file.size));
  if (unique) keys.push(stem, file.name);
  // Never reuse an unrelated job thumbnail after the operator changed the file.
  if (rec && !relink)
    for (const k of [rec.props.jobId, rec.props.productId]) {
      if (k && k !== rec.props.sceneId && (!file || !index.stems.has(k) || (k === stem && unique))) keys.push(k);
    }
  for (const k of new Set(keys)) {
    for (const suffix of ['', '_quicklook', '_preview', '_thumb', '.quicklook']) {
      const a = index.thumbs.get(k + suffix);
      if (!a?.length) continue;
      if (
        a.length === 1 &&
        a[0].capabilities?.canDownload === true &&
        Number(a[0].size) > 0 &&
        Number(a[0].size) <= 5000000
      )
        return a[0];
      // A duplicate filename never decides which scene to display.
      break;
    }
  }
  return null;
}
// Do not consume a full-size file if the host ignores a bounded Range request.
// Drive's CORS configuration may hide Content-Range, so verify the response length too.
async function readPreviewBytes(res, start, end, total, limit, progress = () => {}) {
  const cancel = () => {
    try {
      res.body?.cancel()?.catch(() => {});
    } catch {}
  };
  const fail = (code) => {
    cancel();
    throw Error(code);
  };
  if (!res.ok) fail('HTTP_' + res.status);
  const partial = start !== 0 || end !== total;
  if (partial && res.status !== 206) fail('RANGE');
  const expected = end - start;
  if (!Number.isSafeInteger(expected) || expected < 1 || expected > limit || start < 0 || end > total)
    fail('BOUNDS');
  const contentRange = res.headers.get('content-range');
  if (contentRange && contentRange.toLowerCase() !== 'bytes ' + start + '-' + (end - 1) + '/' + total)
    fail('RANGE');
  const size = res.headers.get('content-length');
  if (size !== null && Number(size) !== expected) fail('TRUNCATED');
  if (!res.body) fail('TRUNCATED');
  const reader = res.body.getReader();
  let used = 0,
    parts = [],
    pending = [],
    chunkLength = 0,
    lastUpdate = 0;
  // Form intermediate Blobs instead of concatenating a huge TIFF in the JS heap.
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      used += value.length;
      if (used > expected) {
        await reader.cancel();
        throw Error('BOUNDS');
      }
      pending.push(value);
      chunkLength += value.length;
      if (chunkLength >= 2 * 1024 ** 2) {
        parts.push(new Blob(pending));
        pending = [];
        chunkLength = 0;
      }
      if (Date.now() - lastUpdate > 150) {
        progress(used / expected);
        lastUpdate = Date.now();
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (used !== expected) throw Error('TRUNCATED');
  if (pending.length) parts.push(new Blob(pending));
  progress(1);
  return new Blob(parts);
}

function archivePortalUrl(file, download = false) {
  if (!file || !/^[a-zA-Z0-9_-]+$/.test(file.id)) return '';
  const raw = download ? file.webContentLink : file.webViewLink;
  try {
    const u = new URL(raw);
    if (
      u.protocol === 'https:' &&
      ['drive.google.com', 'drive.usercontent.google.com'].includes(u.hostname) &&
      !u.username &&
      !u.password &&
      (!u.port || u.port === '443') &&
      (u.searchParams.get('id') === file.id || driveAssetId(u.href) === file.id)
    )
      return u.href;
  } catch {}
  return 'https://drive.google.com/file/d/' + file.id + '/view';
}
async function fetchChanges(files, previous, readFile, progress = () => {}) {
  const cache = new Map(),
    errors = [];
  let pos = 0,
    total = 0;
  const next = async () => {
    while (pos < files.length) {
      const f = files[pos++],
        old = previous.get(f.id);
      try {
        if (Number(f.size) > 50 * 1024 ** 2) throw Error('GeoJSON > 50 MiB');
        const stamp = JSON.stringify([f.name, f.modifiedTime, f.size, f.version]);
        const records = old && f.modifiedTime && old.stamp === stamp ? old.records : await readFile(f);
        cache.set(f.id, { stamp, records });
      } catch (e) {
        errors.push(f.name + ' · ' + e.message);
      }
      progress(++total, files.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, next));
  if (errors.length) throw Error(errors.slice(0, 4).join(' · '));
  return { cache, records: files.flatMap((f) => cache.get(f.id).records) };
}

const paths = {
  map: '<path d="m3 5 6-2 6 2 6-2v16l-6 2-6-2-6 2Zm6-2v16m6-14v16"/>',
  archive: '<path d="M3 8h18v12H3zM2 4h20v4H2zm7 8h6"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.6 2.6 0 1 1 4.3 2c-1.3.9-1.8 1.2-1.8 2.4m0 3.2v.1"/>',
  demo: '<path d="M9 3h6m-5 0v6l-6.2 9.4A1.7 1.7 0 0 0 5.3 21h13.4a1.7 1.7 0 0 0 1.5-2.6L14 9V3M7 14h10"/>',
  pin: '<path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="2.6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  hand: '<path d="M8 12V5a1.6 1.6 0 0 1 3.2 0v6-7a1.6 1.6 0 0 1 3.2 0v7-5.4a1.6 1.6 0 0 1 3.2 0v6.7V8.5a1.6 1.6 0 0 1 3.2 0V15c0 4.5-2.8 7-7 7-3 0-4.6-.9-6.4-3L3 12.6c-1.4-2.4 1.2-3.7 2.7-2.1L8 13Z"/>',
  draw: '<path d="M7 4h10M4 7v10m16-10v10M7 20h10M2 2h4v4H2zM18 2h4v4h-4zM2 18h4v4H2zM18 18h4v4h-4z"/>',
  reset: '<path d="M4 5v6h6M4 11a8.4 8.4 0 1 1 2.4 7.3"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  minus: '<path d="M5 12h14"/>',
  fit: '<path d="M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5"/><circle cx="12" cy="12" r="3"/>',
  layers: '<path d="m12 3 10 5-10 5L2 8Zm-10 9 10 5 10-5M2 16l10 5 10-5"/>',
  focus:
    '<circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2.5"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/>',
  time: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6l3 2"/>',
  x: '<path d="M5 5l14 14M5 19 19 5"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  file: '<path d="M5 2h9l5 5v15H5Zm9 0v6h5M8 13h8m-8 4h5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.4"/>',
  history: '<path d="M3 4v5h5M3 9a9 9 0 1 1 1 8m8-10v6l4 2"/>',
  download: '<path d="M4 16v4h16v-4M12 3v12m-5-5 5 5 5-5"/>',
  link: '<path d="m9 15 6-6M8 11l-2.8 2.8c-4.6 4.6.4 9.6 5 5L13 16m-2-8 2.8-2.8c4.6-4.6 9.6.4 5 5L16 13"/>',
  search: '<circle cx="10" cy="10" r="6.8"/><path d="m15 15 6 6"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  eye: '<path d="M2 12c6-10 14-10 20 0-6 10-14 10-20 0Z"/><circle cx="12" cy="12" r="2.6"/>',
  stack: '<path d="M3 4h13v13H3ZM8 8h13v13H8Z"/>',
  grid: '<path d="M3 3h7v7H3Zm11 0h7v7h-7ZM3 14h7v7H3Zm11 0h7v7h-7Z"/>',
  orbit: '<circle cx="12" cy="12" r="7"/><ellipse cx="12" cy="12" rx="12" ry="3.5" transform="rotate(-40 12 12)"/>',
  scan: '<path d="M4 8V4h4m8 0h4v4M4 16v4h4m8 0h4v-4M2 12h20M9 8h6m-6 8h6"/>',
};
const ico = (name, size = 20) =>
  '<svg aria-hidden="true" width="' +
  size +
  '" height="' +
  size +
  '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  (paths[name] || '') +
  '</svg>';

// Natural Earth 1:110m Admin 0 Countries v5.1.1 and populated places, public domain. Generalized reference only. Coordinates normalized Web Mercator ×100000.
const WORLD_BASEMAP = [["Fiji",[0.0,0.545094,1.0,0.5516852],"M100000.0,54522.76L100000.0,54664.03L99823.37,54735.4L99645.85,54796.57L99610.23,54688.36L99749.06,54628.91L99837.09,54613.0L100000.0,54522.76Z M99479.33,54939.91L99548.22,54891.9L99643.91,54975.93L99597.97,55128.34L99425.74,55168.52L99272.63,55132.35L99245.84,55003.98L99353.02,54903.9L99479.33,54939.91Z M57.41,54509.4L22.95,54648.55L0.0,54664.03L0.0,54522.76L57.41,54509.4Z",[0.9943762,0.5503357],6],["Tanzania",[0.5815,0.502639,0.6119905,0.5327877],"M59417.7,50263.9L59464.62,50294.41L60471.86,50860.69L60490.81,51022.12L60889.51,51300.55L60761.26,51644.29L60777.71,51802.64L60955.56,51904.53L60963.89,51977.29L60887.41,52146.45L60903.34,52231.67L60885.14,52365.75L60982.15,52541.95L61097.11,52819.75L61199.05,52881.47L61199.05,52881.48L60978.06,53045.33L60674.32,53155.25L60507.68,53150.6L60408.69,53235.61L60215.32,53242.91L60142.8,53278.77L59809.0,53198.86L59600.0,53221.79L59522.22,52837.13L59428.01,52705.63L59372.14,52627.73L59099.83,52575.22L58942.18,52490.76L58765.65,52443.45L58654.93,52396.39L58538.89,52324.89L58538.89,52324.89L58388.89,51971.69L58227.79,51815.04L58172.22,51652.96L58200.0,51507.8L58150.0,51251.28L58264.86,51238.02L58365.64,51137.11L58473.76,50991.91L58542.29,50933.68L58539.72,50843.26L58479.91,50780.21L58463.8,50670.71L58463.8,50670.71L58543.97,50635.52L58560.04,50471.99L58449.75,50315.2L58547.18,50281.83L58851.71,50285.39L59417.7,50263.9Z",[0.5971088,0.5168421],3],["Western Sahara",[0.4526016,0.4200069,0.4759302,0.4403157],"M47592.89,42000.69L47593.02,42021.68L47587.67,42082.34L47586.86,42553.07L46675.16,42536.92L46684.1,43319.07L46423.83,43346.23L46355.9,43501.25L46408.58,43934.07L45320.78,43932.21L45260.16,44031.57L45272.1,43905.66L45276.96,43906.13L45902.51,43882.3L45935.88,43774.58L46049.68,43639.92L46141.36,43223.21L46527.51,42894.49L46658.12,42506.79L46744.94,42484.15L46835.4,42242.26L47069.09,42208.8L47169.6,42249.26L47295.74,42249.26L47385.27,42178.34L47556.98,42168.29L47550.6,42000.69L47592.89,42000.69Z",[0.4649158,0.4313922],7],["Canada",[0.1083395,0.0498798,0.3537553,0.3724284],"M15877.78,34342.21L15840.5,34341.14L15302.71,33921.15L15104.27,33733.68L14601.22,33552.38L14446.46,33159.32L14486.02,32882.24L14130.61,32687.77L14081.88,32314.27L13745.84,31971.79L13739.97,31725.08L13739.97,31725.06L13894.44,31491.27L13886.73,31181.1L13414.5,30863.09L13130.44,30279.29L12956.79,29902.68L12702.47,29662.07L12515.28,29440.82L12367.82,29157.49L12088.97,29335.42L11818.75,29638.48L11571.98,29281.64L11378.06,29039.96L11107.5,28885.53L10833.95,28868.95L10835.42,25354.09L10837.22,22612.31L10837.23,22612.32L11355.41,22804.28L11792.68,23181.08L12082.34,23252.19L12326.18,22927.32L12662.6,22679.93L13075.21,22777.07L13491.29,22425.02L13945.91,22221.97L14136.74,22558.34L14344.01,22369.56L14406.06,21982.42L14598.02,22070.85L15067.69,22796.7L15437.55,22250.87L15475.09,22860.69L15816.37,22730.69L15921.25,22496.94L16257.71,22543.46L16682.53,22877.91L17332.59,23164.6L17714.88,23295.75L17986.97,23246.12L18361.68,23633.02L17970.86,24003.46L18472.98,24161.1L19222.78,24074.56L19459.39,23945.45L19755.5,24384.06L20057.67,24014.72L19774.17,23698.74L19953.55,23439.51L20291.67,23404.31L20513.89,23327.67L20738.11,23510.11L21017.25,23918.04L21327.46,23858.76L21818.24,24191.26L22249.46,24074.9L22654.67,24092.55L22622.61,23629.22L22869.59,23496.86L23300.02,23752.96L23298.37,24447.54L23475.16,23864.01L23698.61,23884.0L23824.22,23119.75L23526.64,22633.36L23202.41,22306.95L23224.68,21380.63L23553.11,20743.32L23919.45,20886.27L24200.51,21273.55L24577.88,22223.93L24331.41,22621.95L24848.03,22783.16L24846.8,23575.51L25218.01,22971.61L25550.09,23469.13L25467.36,24025.03L25736.06,24515.53L26026.09,23989.54L26228.71,23339.52L26243.9,22475.49L26638.66,22537.33L27049.28,22655.31L27422.1,23047.3L27438.83,23430.54L27232.12,23832.84L27427.98,24227.54L27392.63,24578.45L26848.73,25070.75L26462.38,25177.49L26175.16,24968.56L26092.33,25315.65L25824.6,25883.49L25743.54,26170.89L25421.4,26606.52L25023.77,26648.59L24804.45,26914.66L24786.1,27316.29L24462.94,27392.58L24123.06,27878.99L23821.8,28533.79L23714.08,28978.63L23698.72,29614.9L24106.94,29704.46L24232.05,30199.69L24361.94,30591.55L24750.64,30490.27L25266.8,30711.49L25544.51,30903.61L25743.28,31139.76L26091.33,31276.03L26385.61,31482.68L26844.29,31510.82L27146.43,31557.82L27101.06,31974.31L27187.49,32446.9L27388.68,32960.15L27801.98,33385.55L28015.83,33240.71L28166.14,32776.3L28021.05,32041.2L27825.12,31790.04L28269.79,31563.59L28584.56,31219.93L28738.51,30872.1L28715.78,30532.39L28527.15,30091.67L28189.76,29692.41L28517.57,29121.67L28396.47,28614.01L28303.65,27703.48L28497.04,27564.88L28973.28,27728.12L29258.83,27786.12L29488.92,27629.08L29747.63,27831.33L30089.7,28172.28L30173.98,28397.05L30669.33,28440.59L30661.02,28916.63L30753.36,29610.3L31007.07,29694.3L31208.4,30007.5L31610.62,29712.39L31876.34,29111.65L32060.13,28852.58L32276.46,29347.06L32638.23,30031.2L32945.4,30652.61L32833.71,30969.97L33203.19,31250.54L33452.88,31530.7L33895.81,31656.17L34074.11,31809.83L34184.2,32211.71L34400.53,32274.05L34512.13,32450.0L34532.39,32965.24L34330.79,33134.7L34131.41,33291.65L33673.66,33449.35L33324.14,33809.3L32854.54,33879.68L32260.41,33788.34L31843.53,33785.21L31555.82,33815.29L31323.25,34124.49L30969.13,34313.25L30568.44,34867.09L30248.73,35245.12L30484.66,35178.3L30930.56,34636.54L31513.21,34285.78L31928.82,34243.42L32174.72,34450.97L31912.38,34732.01L32000.41,35175.49L32091.06,35480.6L32451.86,35680.29L32910.91,35622.61L33189.4,35169.39L33208.72,35462.87L33388.09,35607.98L33044.48,35868.06L32429.25,36101.71L32153.73,36259.2L31843.32,36536.92L31632.39,36508.75L31621.74,36181.65L32104.03,35857.49L31659.43,35870.41L31350.72,35918.41L31169.07,35694.7L31169.32,35145.58L31045.99,35027.6L30859.72,35097.14L30767.44,34989.47L30555.56,35297.28L30470.83,35610.14L30372.22,35791.07L30254.22,35852.27L30165.28,35872.11L30137.48,35969.28L29625.6,35969.6L29203.61,35972.32L29078.28,36044.49L28784.72,36324.75L28750.0,36354.84L28661.1,36504.87L28406.14,36504.77L28133.26,36506.29L28007.87,36567.13L28052.78,36642.15L28077.78,36758.22L28072.4,36796.67L27709.04,36984.43L27422.85,37043.44L27100.2,37242.84L27030.53,37242.84L26936.16,37184.12L26905.0,37130.79L26911.11,37091.78L26972.22,36960.43L27102.78,36752.52L27183.99,36527.0L27128.4,36191.43L27069.19,35835.57L26779.76,35649.28L26814.01,35578.3L26773.3,35529.37L26697.01,35529.37L26641.15,35465.77L26627.19,35370.39L26573.14,35412.11L26498.64,35399.69L26515.63,35359.71L26450.21,35319.93L26423.31,35213.28L26207.68,35082.74L25982.78,34946.07L25711.17,34786.34L25450.52,34635.32L25201.97,34753.22L25111.11,34757.29L24769.44,34649.06L24544.44,34703.24L24275.0,34573.81L23991.42,34507.01L23797.46,34481.16L23711.11,34409.85L23661.78,34176.84L23567.75,34178.89L23566.92,34342.21L22992.02,34341.92L22041.67,34342.21L21097.71,34342.27L20263.89,34342.21L19430.56,34342.21L18611.11,34342.21L17764.39,34342.21L17491.33,34342.21L16666.67,34342.21L15877.78,34342.21Z M26668.43,27623.67L26874.87,27344.45L27256.39,27350.25L27250.49,27468.04L26925.4,27799.15L26729.27,27785.41L26668.43,27623.67Z M27840.05,19934.25L27534.42,19428.44L27546.14,19076.06L27679.71,19010.1L28315.43,19116.82L28794.44,19650.19L28819.05,19912.18L28523.77,19884.72L28224.54,19864.82L27920.49,19991.19L27840.05,19934.25Z M27690.17,27842.9L27797.39,27663.99L27911.11,27677.1L27981.72,27799.47L27872.91,28109.41L27750.12,28059.63L27677.18,27883.84L27690.17,27842.9Z M23996.46,17751.37L23845.3,18161.72L23442.03,18083.63L23105.3,17807.41L23253.17,17319.33L23652.55,17020.2L23895.07,17408.59L23996.46,17751.37Z M23933.33,14774.52L23806.78,14811.32L23286.21,14729.33L23212.14,14364.99L23771.51,14384.25L23966.48,14626.89L23933.33,14774.52Z M23123.78,13088.76L23455.76,13576.82L23380.47,14069.28L22969.49,14343.93L22743.25,14034.45L22624.2,13521.67L22602.23,12936.75L22961.88,12994.14L23123.78,13088.76Z M25513.79,18369.55L25065.35,18241.81L24327.1,17903.13L24231.03,17309.43L24197.25,16754.24L23918.38,16249.33L23343.76,16105.25L23021.84,15734.13L23126.35,15229.09L23698.87,15308.29L24007.24,15703.54L24554.16,15700.84L24793.93,16095.52L24730.65,16534.85L25049.38,16793.92L25225.81,17061.67L25600.48,17110.75L26005.78,17203.84L26447.33,16961.85L27012.93,16865.85L27464.3,16945.22L27761.8,17364.36L27823.91,17812.21L27650.62,18093.67L27236.43,18317.69L26880.86,18191.3L26084.04,18351.24L25513.79,18369.55Z M19093.21,13939.88L19484.87,14150.44L19392.52,14545.38L18874.67,14916.29L18462.7,14499.44L18687.61,14077.18L19093.21,13939.88Z M19176.76,13033.59L19538.01,13320.7L19199.63,13592.58L18738.31,13591.22L18742.81,13392.81L19027.77,12968.29L19176.76,13033.59Z M34555.5,33337.32L34407.21,33615.44L34223.37,33995.43L34404.69,33849.5L34591.25,33942.2L34493.78,34092.14L34740.24,34209.26L34868.4,34105.18L35145.4,34236.46L35059.44,34545.82L35253.85,34473.98L35289.26,34696.1L35375.53,34953.39L35258.57,35312.49L35132.93,35327.54L34950.3,35251.06L35010.59,34916.47L34933.2,34864.03L34610.9,35219.41L34445.14,35205.3L34641.33,35013.37L34374.78,34913.44L34076.33,34938.05L33537.22,34925.48L33494.58,34803.14L33667.61,34656.77L33546.77,34543.14L33780.05,34288.97L34067.03,33601.73L34239.26,33350.48L34480.28,33196.83L34609.17,33216.43L34555.5,33337.32Z M26699.27,25951.84L27003.45,26176.72L27321.66,26378.57L27346.27,26682.26L27550.73,26632.88L27749.04,26842.13L27502.49,27038.54L27070.23,26888.67L26914.22,26604.67L26638.77,26939.92L26243.5,27259.88L26148.12,26897.72L25771.67,26957.69L26013.12,26646.62L26048.64,26140.05L26143.38,25531.6L26344.08,25586.6L26395.62,25880.48L26537.77,25777.96L26699.27,25951.84Z M28119.27,20352.43L28382.05,19984.24L28998.38,20451.55L29380.94,20880.06L29416.91,21263.01L29932.72,21065.66L30222.22,21615.79L30892.76,21948.14L31134.73,22280.68L31397.49,23028.49L30887.47,23388.86L31541.7,23881.52L31982.69,24044.08L32381.96,24708.16L32818.89,24755.13L32732.45,25244.32L32244.88,26024.91L31903.09,25741.75L31466.33,25087.06L31106.94,25173.75L31071.86,25564.69L31363.99,25952.61L31741.09,26253.63L31855.51,26425.14L32036.28,27049.91L31940.61,27490.21L31590.27,27325.52L30893.56,26829.77L31286.2,27362.82L31575.47,27727.12L31620.68,27934.44L30867.4,27697.19L30271.27,27346.51L29934.62,27046.86L30031.59,26870.97L29617.14,26546.01L29212.66,26233.72L29217.08,26421.06L28413.89,26523.29L28178.9,26302.54L28361.87,25819.62L28883.81,25807.8L29455.61,25722.55L29362.81,25482.18L29459.75,25140.7L29819.12,24453.88L29742.76,24132.7L29635.66,23879.83L29210.19,23515.12L28647.47,23254.74L28825.38,23058.42L28531.29,22566.16L28286.49,22520.35L28067.43,22243.93L27918.76,22483.8L27415.15,22587.31L26404.25,22407.09L25816.67,22167.52L25366.19,22043.09L25135.16,21749.5L25425.63,21360.48L25031.07,21356.72L24943.01,20459.38L25156.51,19624.58L25442.15,19228.98L26159.4,18966.24L25954.95,19597.78L26173.79,20184.88L26430.52,19421.56L27134.56,19018.81L27611.09,20015.19L27569.74,20616.3L28119.27,20352.43Z M23748.98,18633.19L24327.77,18668.6L24858.39,18913.46L24443.34,19780.08L24112.14,19963.27L23814.15,20649.92L23497.26,20616.32L23323.96,19804.69L23328.26,19327.16L23473.39,18907.78L23748.98,18633.19Z M15873.63,16485.69L15873.63,16485.69L16345.13,15596.07L16915.57,14784.52L17341.63,14802.37L17722.61,14612.67L17684.5,15580.84L17470.54,15999.88L17211.0,16058.04L16694.63,16558.84L16250.0,16734.45L15873.63,16485.69Z M13136.11,32089.25L13402.78,32051.37L13319.59,32582.28L13561.38,32949.94L13450.6,32949.06L13283.21,32740.79L13180.56,32528.97L13040.39,32384.35L12988.98,32178.42L13005.55,32027.67L13136.11,32089.25Z M20696.59,12306.25L21241.87,12508.85L21993.01,13039.28L22205.5,13705.76L22313.63,14268.59L21860.02,14120.15L21402.83,13680.38L20784.41,13629.29L21052.66,13214.3L20716.78,12869.82L20696.59,12306.25Z M15691.67,34548.66L15551.97,34606.93L15095.83,34416.18L15012.5,34265.86L14763.89,34116.6L14713.89,33994.27L14427.96,33916.66L14320.95,33680.17L14344.88,33578.74L14636.51,33674.3L14806.94,33740.5L15068.05,33786.59L15162.5,33936.07L15299.79,34140.01L15577.08,34315.74L15691.67,34548.66Z M16239.48,18310.99L16636.17,18524.68L17345.66,18581.43L17615.44,18874.11L17913.66,19290.33L17564.46,19534.89L16883.33,20197.95L16538.89,20833.07L16538.89,21217.16L15807.73,21631.39L15661.11,21255.06L15019.74,20789.66L15138.89,20407.24L15331.31,19726.59L15572.22,19089.09L15300.63,18472.02L16239.48,18310.99Z M20050.16,16796.48L20297.52,16605.33L20588.61,16655.15L20637.51,17207.06L20468.48,17724.26L19527.78,17890.12L18826.92,18344.08L18404.5,18367.53L18369.07,18027.41L18946.05,17554.58L17691.05,17683.23L17302.67,17489.69L17681.66,16389.92L17943.09,16060.77L18724.84,16456.96L19218.27,17129.68L19703.58,17214.04L19306.32,16118.95L19560.81,15681.82L19847.61,15822.08L19941.28,16386.83L20050.16,16796.48Z M20410.39,19675.67L20721.54,20056.24L20895.88,20940.98L20982.01,21553.68L21448.51,21970.84L21949.78,22360.25L21919.64,22714.17L21463.57,22778.12L21640.75,23080.37L21547.16,23363.87L21044.44,23242.96L20566.67,23033.25L20243.74,23080.68L19722.22,23343.02L19018.29,23457.71L18524.11,23529.61L18373.62,23167.58L17994.44,22954.92L17747.79,23042.46L17405.56,22412.47L17590.35,22325.87L18019.13,22186.18L18410.72,22223.05L18773.31,22079.8L18236.11,21885.55L17642.54,21951.95L17248.67,21935.19L17102.12,21624.97L17746.36,21281.79L17317.87,21293.91L16832.78,21064.2L17065.93,20393.0L17259.33,20025.1L18003.03,19446.44L18286.9,19632.25L18148.24,20074.71L18766.38,19790.36L19152.67,20262.19L19466.57,19784.93L19720.41,20092.8L19947.68,20982.95L20087.22,20613.08L19889.89,19662.76L20134.32,19522.31L20410.39,19675.67Z M22100.46,20025.16L21794.44,19402.44L22123.22,18926.29L22454.48,19135.1L22950.0,19009.82L23022.22,19295.4L22762.89,19757.04L23183.33,20160.92L23133.33,20974.91L22677.87,21313.26L22410.32,21240.82L22218.11,20905.67L21527.78,20207.19L21533.33,19908.78L22100.46,20025.16Z M20388.89,19167.99L20761.11,19128.59L20972.22,19344.14L20727.78,19974.51L20294.44,19305.16L20388.89,19167.99Z M22638.89,15771.75L22851.23,16322.79L22859.88,16912.02L22733.33,17729.91L22275.35,17839.62L21976.76,17668.24L21982.52,17027.45L21527.2,17113.41L21509.58,16228.94L21808.41,16265.62L22226.81,15860.59L22617.5,15929.9L22638.89,15771.75Z M23328.77,10232.48L23521.26,9705.16L23805.99,9581.68L23684.61,9170.53L24330.6,9077.72L24685.31,10025.11L25152.78,10389.93L25608.33,10705.76L25827.78,11760.88L26162.68,12253.34L25781.23,12694.05L25267.96,13757.18L24776.57,13855.27L24200.92,13680.24L23902.46,13109.88L23906.74,12584.95L24126.32,12188.35L23618.33,12199.83L23312.18,11691.05L23136.19,10971.57L23328.77,10232.48Z M24559.16,7869.53L24972.22,7489.36L25296.59,7423.64L25841.6,7091.91L26250.0,6302.24L26594.44,6415.38L26894.44,7008.18L27105.56,5844.59L27472.22,5482.97L27970.38,5228.24L28819.44,5131.57L28967.01,5381.99L29769.02,4987.98L30370.62,5136.89L30972.22,5284.43L31714.63,5464.65L32311.11,5754.95L32819.44,6353.57L32807.26,6921.37L32129.44,7803.47L31457.38,8199.11L31206.24,8625.47L31811.02,8615.77L31155.56,9717.97L30702.86,10207.79L30227.78,11542.75L29654.78,11800.83L29477.78,12112.72L28636.74,12274.06L29019.66,12461.03L28827.65,12723.58L29057.38,13427.4L28793.46,13899.23L28364.3,14278.71L28232.59,14789.18L27844.58,15168.61L27883.43,15450.14L28358.09,15402.36L28364.14,15701.52L27621.88,16414.25L26896.0,16090.26L26080.04,16273.08L25666.67,16130.57L25141.48,16068.47L25106.64,15488.61L25620.17,15207.9L25483.33,14278.59L25652.78,14185.27L26395.46,14750.43L26016.67,13903.25L25566.13,13641.03L25791.12,13098.94L26283.7,12755.88L26362.51,12240.53L25970.18,11642.45L25852.28,10818.61L26611.54,10889.15L26830.92,11065.18L27264.38,10465.4L26638.89,10270.42L25666.96,10378.22L25175.94,9795.61L24944.44,9072.95L24620.04,8528.02L24559.16,7869.53Z M29106.67,24338.63L28926.14,24551.23L28614.76,24587.05L28545.44,24234.15L28663.43,23820.88L28918.0,23717.09L29134.86,23923.71L29137.96,24238.57L29106.67,24338.63Z M23261.83,22789.21L23431.2,23089.67L23258.47,23360.64L22884.06,23126.75L22657.83,23211.52L22278.5,22860.42L22522.94,22613.89L22717.15,22263.03L23011.83,22493.31L23178.5,22637.91L23261.83,22789.21Z M32078.02,33969.27L32174.11,33932.97L32539.36,34040.97L32823.45,34219.68L32831.58,34297.68L32696.34,34305.27L32336.32,34171.87L32078.02,33969.27Z M32218.09,35157.95L32315.42,35355.14L32516.86,35409.25L32774.42,35398.26L32637.8,35562.82L32534.91,35588.9L32182.56,35418.6L32113.16,35283.34L32218.09,35157.95Z",[0.2169147,0.2885891],2],["United States of America",[0.0228025,0.2123963,0.3139871,0.4464736],"M15877.78,34342.21L16666.67,34342.21L17491.33,34342.21L17764.39,34342.21L18611.11,34342.21L19430.56,34342.21L20263.89,34342.21L21097.71,34342.27L22041.67,34342.21L22992.02,34341.92L23566.92,34342.21L23567.75,34178.89L23661.78,34176.84L23711.11,34409.85L23797.46,34481.16L23991.42,34507.01L24275.0,34573.81L24544.44,34703.24L24769.44,34649.06L25111.11,34757.29L25201.97,34753.22L25450.52,34635.32L25711.17,34786.34L25982.78,34946.07L26207.68,35082.74L26423.31,35213.28L26450.21,35319.93L26515.63,35359.71L26498.64,35399.69L26573.14,35412.11L26627.19,35370.39L26641.15,35465.77L26697.01,35529.37L26773.3,35529.37L26814.01,35578.3L26779.76,35649.28L27069.19,35835.57L27128.4,36191.43L27183.99,36527.0L27102.78,36752.52L26972.22,36960.43L26911.11,37091.78L26905.0,37130.79L26936.16,37184.12L27030.53,37242.84L27100.2,37242.84L27422.85,37043.44L27709.04,36984.43L28072.4,36796.67L28077.78,36758.22L28052.78,36642.15L28007.87,36567.13L28133.26,36506.29L28406.14,36504.77L28661.1,36504.87L28750.0,36354.84L28784.72,36324.75L29078.28,36044.49L29203.61,35972.32L29625.6,35969.6L30137.48,35969.28L30165.28,35872.11L30254.22,35852.27L30372.22,35791.07L30470.83,35610.14L30555.56,35297.28L30767.44,34989.47L30859.72,35097.14L31045.99,35027.6L31169.32,35145.58L31169.07,35694.7L31350.72,35918.41L31398.71,36047.14L31102.08,36236.05L30816.67,36369.69L30523.29,36483.65L30376.26,36710.63L30329.2,36796.03L30326.39,36996.15L30418.06,37194.48L30533.33,37203.8L30504.17,37067.44L30587.51,37150.53L30565.27,37256.94L30377.78,37317.14L30244.34,37309.93L30038.89,37374.54L29918.06,37393.02L29756.55,37411.25L29525.0,37517.95L29932.98,37448.59L30015.28,37518.35L29626.39,37628.4L29449.44,37629.14L29457.69,37584.17L29373.14,37685.61L29454.88,37702.36L29394.89,37963.12L29192.77,38239.52L29172.11,38147.62L29111.11,38128.96L29019.99,38039.1L29077.78,38232.21L29146.71,38295.71L29150.91,38430.02L29061.81,38567.4L28905.49,38847.46L28880.2,38833.61L28966.1,38595.05L28824.2,38460.1L28791.67,38164.25L28738.13,38318.65L28797.41,38543.5L28613.89,38488.13L28805.11,38601.77L28817.02,38934.69L28896.72,38958.72L28925.54,39078.63L28964.59,39422.39L28788.01,39674.63L28500.66,39774.77L28318.07,39971.81L28179.35,39993.27L28038.7,40115.91L27999.01,40227.46L27694.08,40442.03L27537.51,40598.43L27406.59,40792.05L27363.77,41022.5L27412.86,41246.13L27505.56,41519.46L27629.0,41743.91L27630.56,41880.18L27762.07,42243.33L27753.33,42452.68L27741.23,42572.92L27671.94,42760.86L27588.89,42799.57L27452.19,42762.36L27408.33,42627.42L27302.78,42556.49L27155.56,42290.01L27026.35,42051.26L26984.65,41928.54L27041.67,41719.29L26963.89,41544.91L26747.34,41277.86L26638.89,41228.64L26358.66,41374.01L26308.93,41358.04L26174.14,41208.53L26000.0,41128.96L25686.01,41169.41L25439.49,41133.82L25227.64,41156.01L25112.82,41206.16L25162.85,41291.44L25158.33,41421.12L25217.31,41484.1L25164.38,41525.95L25061.31,41478.99L24957.05,41539.37L24755.49,41529.47L24548.12,41360.96L24305.82,41400.8L24103.79,41326.81L23930.99,41349.24L23697.22,41423.88L23444.37,41659.59L23168.32,41795.9L23016.67,41946.21L22952.78,42087.27L22950.0,42302.45L22963.89,42451.37L23016.67,42556.49L22908.33,42565.75L22711.11,42497.78L22494.44,42401.8L22416.67,42255.78L22355.56,42037.18L22191.67,41858.15L22095.6,41673.05L21956.22,41455.55L21760.44,41328.23L21533.33,41334.41L21358.33,41586.21L21127.78,41490.82L20984.17,41394.52L20915.07,41218.45L20822.95,41050.27L20657.89,40907.95L20515.86,40805.24L20414.56,40689.63L19933.33,40689.53L19932.79,40824.03L19712.5,40824.12L19160.11,40826.47L18526.39,40596.51L18106.94,40436.78L18132.95,40372.29L17780.18,40408.07L17464.51,40433.47L17417.79,40264.65L17237.78,40073.48L17108.17,40033.53L17077.81,39937.54L16921.94,39920.7L16822.54,39829.85L16564.51,39796.64L16493.65,39742.21L16459.91,39556.54L16190.4,39213.05L15959.04,38730.39L15968.89,38649.11L15846.34,38532.75L15631.33,38235.19L15593.01,37942.26L15444.98,37744.08L15505.87,37440.27L15496.19,37121.84L15407.54,36833.64L15516.07,36474.31L15549.85,36122.89L15583.63,35765.94L15533.43,35227.64L15445.65,34877.29L15364.66,34684.74L15398.31,34603.23L15800.0,34744.83L15947.96,35133.49L16016.67,35025.5L15972.22,34686.59L15877.78,34342.21Z M6832.74,44304.48L6882.08,44330.12L6927.15,44369.69L6997.94,44473.06L6991.26,44489.4L6882.73,44552.27L6793.86,44598.21L6753.29,44647.36L6684.26,44605.29L6692.21,44523.09L6646.26,44415.79L6660.09,44382.95L6708.31,44334.77L6689.15,44276.61L6705.26,44249.0L6726.37,44254.48L6832.74,44304.48Z M6667.87,44101.65L6644.65,44137.3L6551.54,44158.54L6503.69,44096.02L6471.76,44071.85L6469.29,44053.28L6496.51,44027.78L6595.25,44056.05L6667.87,44101.65Z M6456.04,43978.85L6447.41,44011.04L6298.55,44002.4L6319.37,43966.11L6456.04,43978.85Z M6104.11,43817.65L6127.33,43836.86L6207.55,43935.53L6192.49,43952.75L6172.61,43948.91L6075.93,43938.44L6040.61,43870.77L6029.82,43858.85L6104.11,43817.65Z M5731.75,43668.5L5737.47,43738.33L5704.52,43767.98L5610.97,43713.36L5625.34,43691.52L5667.72,43662.12L5731.75,43668.5Z M3758.95,28825.29L3979.32,28876.12L4005.79,29089.9L3835.34,29175.88L3653.24,29072.49L3484.65,28921.21L3758.95,28825.29Z M7436.46,30135.25L7620.89,30170.59L7738.57,30332.14L7498.25,30576.84L7220.81,30770.86L7078.78,30639.72L7035.84,30399.33L7288.12,30214.9L7436.46,30135.25Z M10837.23,22612.32L10837.22,22612.31L10835.42,25354.09L10833.95,28868.95L11107.5,28885.53L11378.06,29039.96L11571.98,29281.64L11818.75,29638.48L12088.97,29335.42L12367.82,29157.49L12515.28,29440.82L12702.47,29662.07L12956.79,29902.68L13130.44,30279.29L13414.5,30863.09L13886.73,31181.1L13894.44,31491.27L13739.97,31725.06L13739.97,31725.08L13739.97,31725.08L13587.27,31542.95L13342.44,31387.21L13263.89,30954.65L12905.78,30544.56L12756.09,30054.37L12489.39,30020.33L12047.76,30007.42L11722.22,29855.05L11147.84,29294.99L10881.87,29190.72L10395.99,28992.99L10011.42,29040.42L9465.12,28783.4L9134.9,28541.78L8826.58,28662.22L8883.87,29052.0L8730.33,29087.58L8408.93,29202.76L8164.38,29387.66L7856.56,29503.08L7816.82,29181.1L7941.74,28632.24L8236.96,28456.55L8160.8,28312.11L7806.71,28631.45L7617.13,29005.68L7216.9,29397.43L7420.14,29660.13L7157.64,30042.11L6859.03,30261.14L6581.02,30419.16L6512.2,30646.22L6078.55,30907.64L5990.74,31142.24L5665.74,31353.38L5475.08,31315.57L5215.82,31452.34L4933.95,31618.07L4702.93,31779.47L4226.23,31916.22L4182.71,31835.86L4486.57,31610.68L4758.33,31460.5L5054.4,31191.43L5399.0,31135.33L5535.96,30930.53L5920.99,30627.51L5983.03,30525.06L6188.12,30343.05L6236.03,29946.09L6377.31,29631.01L6057.02,29793.38L5967.44,29701.42L5817.05,29895.31L5635.65,29624.28L5560.75,29816.44L5456.87,29548.92L5179.17,29764.0L5008.64,29763.56L4984.73,29442.79L5034.95,29242.39L4856.09,29045.67L4494.91,29151.81L4260.5,28890.76L4070.45,28755.83L4069.21,28433.42L3855.17,28187.03L3962.65,27849.17L4189.12,27515.07L4288.19,27202.17L4512.96,27157.18L4703.55,27255.54L4927.62,26957.25L5129.32,27010.86L5340.97,26816.94L5289.35,26527.6L5133.87,26412.25L5339.51,26162.44L5168.91,26169.85L4874.15,26311.24L4789.5,26453.47L4570.45,26311.43L4177.55,26383.84L3770.75,26228.78L3654.17,25965.51L3302.62,25578.04L3692.98,25293.69L4312.58,24955.75L4540.97,24955.75L4503.17,25301.3L5089.51,25274.62L4863.97,24844.36L4522.3,24574.44L4324.72,24213.56L4058.25,23899.65L3676.54,23663.2L3832.03,23263.77L4324.77,23238.69L4675.39,22883.23L4741.51,22494.9L5025.31,22107.1L5295.89,22012.45L5822.45,21639.88L6077.85,21696.57L6505.33,21239.63L6925.61,21421.12L7126.62,21804.73L7250.0,21641.28L7719.44,21692.11L7702.78,21885.55L8127.78,22027.11L8411.11,21943.98L8996.29,22205.28L9530.56,22282.26L9744.44,22388.14L10114.04,22255.69L10535.41,22499.84L10837.23,22612.32L10837.23,22612.32Z M2296.76,26806.62L2468.21,26925.89L2641.36,26861.58L2865.97,27026.21L3141.82,27108.99L3118.91,27176.19L2908.49,27306.07L2697.07,27172.59L2591.28,27060.52L2346.37,27096.45L2280.25,27041.9L2296.76,26806.62Z",[0.229215,0.3802471],2],["Kazakhstan",[0.6290735,0.3144231,0.7426666,0.3761657],"M74266.66,34250.99L74055.22,34532.23L73824.51,34571.4L73811.25,34987.34L73656.75,35172.23L73105.69,35037.78L72905.26,35759.5L72763.08,35847.62L72212.81,36004.88L72462.84,36676.32L72272.26,36775.27L72294.44,36990.52L72123.23,36935.32L71983.94,36799.52L71571.78,36759.86L71111.21,36749.48L71010.27,36791.26L70614.69,36631.34L70457.03,36710.24L70413.82,36933.73L69956.84,36803.58L69773.97,36856.97L69711.75,37022.01L69552.49,37091.29L69186.12,37350.76L69064.58,37614.24L68961.08,37616.57L68884.96,37442.5L68531.68,37430.53L68475.18,37126.32L68339.83,37123.7L68360.56,36745.82L68028.01,36466.74L67551.61,36496.7L67225.92,36552.53L66960.64,36204.72L66733.33,36057.18L66302.77,35775.22L66250.87,35740.79L65535.81,35974.13L65546.72,37378.74L65404.24,37396.77L65209.82,37105.26L65022.06,37000.25L64706.75,37078.29L64584.02,37202.56L64568.43,37111.55L64636.7,36955.2L64583.73,36823.68L64261.79,36694.37L64136.47,36349.98L63983.09,36252.03L63973.79,36125.26L64244.03,36162.29L64254.69,35875.66L64490.94,35811.5L64733.58,35870.51L64783.57,35482.15L64734.09,35232.41L64456.12,35252.05L64219.98,35152.78L63898.36,35331.3L63639.21,35415.91L63498.13,35350.68L63526.32,35141.8L63349.24,34867.55L63143.12,34879.08L62907.35,34597.19L63067.69,34277.74L62986.55,34190.93L63208.19,33717.04L63493.84,33968.53L63528.44,33651.31L64101.85,33169.66L64535.76,33158.05L65148.02,33466.17L65476.93,33644.05L65771.66,33458.52L66212.03,33449.64L66567.3,33677.42L66648.0,33547.29L67038.17,33566.25L67107.78,33357.05L66657.65,33049.36L66924.24,32828.56L66872.22,32704.01L67138.89,32584.42L66938.35,32265.85L67065.72,32105.21L68105.15,31940.04L68240.8,31821.95L68935.86,31644.12L69185.6,31442.31L69684.8,31547.41L69772.26,32045.07L70062.26,31929.35L70419.03,32091.32L70396.02,32347.81L70662.45,32321.16L71358.64,31874.97L71256.99,32024.34L71611.37,32387.64L72232.1,33537.36L72380.12,33305.62L72762.77,33560.48L73161.95,33447.19L73315.31,33526.58L73448.99,33779.47L73643.21,33863.72L73761.46,34046.79L74119.27,33989.24L74266.66,34250.99Z",[0.6907932,0.3431927],3],["Uzbekistan",[0.6553581,0.3574079,0.7029317,0.3887253],"M65546.72,37378.74L65535.81,35974.13L66250.87,35740.79L66302.77,35775.22L66733.33,36057.18L66960.64,36204.72L67225.92,36552.53L67551.61,36496.7L68028.01,36466.74L68360.56,36745.82L68339.83,37123.7L68475.18,37126.32L68531.68,37430.53L68884.96,37442.5L68961.08,37616.57L69064.58,37614.24L69186.12,37350.76L69552.49,37091.29L69711.75,37022.01L69794.24,37058.93L69561.12,37300.45L69766.07,37439.7L69963.92,37347.56L70293.17,37541.86L69937.47,37804.97L69726.17,37769.15L69611.5,37778.55L69571.71,37677.22L69629.62,37507.24L69258.19,37592.57L69169.9,37826.65L69037.89,38026.52L68805.95,38009.58L68733.95,38167.78L68937.78,38253.08L68997.79,38517.45L68841.67,38872.53L68632.16,38798.84L68477.39,38796.52L68485.04,38581.79L68115.56,38430.52L67825.06,38256.35L67643.89,38087.74L67326.18,37838.37L67189.64,37461.35L67096.44,37394.36L66796.1,37411.37L66689.82,37335.62L66660.12,37038.17L66285.84,36839.1L66051.81,37057.87L65814.5,37186.64L65860.11,37373.68L65546.72,37378.74Z",[0.6777929,0.3723596],3],["Papua New Guinea",[0.8916673,0.5069467,0.9333888,0.5297622],"M89166.73,50722.51L89648.68,50914.16L90162.21,51073.43L90353.66,51216.11L90508.27,51356.22L90550.53,51520.53L91013.35,51693.09L91080.86,51841.32L90825.25,51871.42L90886.63,52057.94L91134.62,52241.85L91315.03,52539.78L91474.12,52530.44L91462.95,52655.12L91677.42,52702.99L91594.11,52756.16L91889.34,52874.86L91858.49,52956.5L91674.55,52976.22L91606.2,52902.98L91367.54,52871.26L91086.95,52828.79L90870.96,52648.94L90713.3,52494.19L90569.02,52248.39L90206.71,52125.77L89971.41,52205.73L89801.77,52298.36L89837.2,52505.58L89619.01,52602.3L89463.41,52555.24L89176.07,52543.51L89171.4,51630.35L89166.73,50722.51Z M92400.0,51017.35L92505.55,51106.45L92538.9,51251.28L92452.03,51325.54L92399.63,51161.06L92335.01,51053.47L92209.23,50962.27L92051.19,50843.57L91850.57,50761.81L91927.77,50694.67L92077.77,50772.52L92172.23,50833.71L92288.89,50900.48L92400.0,51017.35Z M92028.16,51625.24L91876.24,51693.12L91733.67,51758.5L91586.1,51758.15L91358.35,51676.99L91199.7,51599.11L91222.73,51512.76L91471.78,51553.5L91623.77,51531.67L91665.62,51397.93L91705.49,51391.03L91732.47,51539.12L91890.96,51517.81L91969.35,51422.36L92124.41,51322.93L92093.85,51158.75L92260.22,51153.45L92316.32,51199.18L92310.75,51353.76L92217.44,51524.01L92071.97,51546.95L92028.16,51625.24Z M92988.89,51485.48L93073.03,51548.77L93207.71,51725.78L93338.88,51820.63L93300.01,51898.93L93222.22,51926.91L93101.94,51819.49L92980.33,51642.02L92920.59,51429.45L92959.03,51402.49L92988.89,51485.48Z",[0.8997506,0.5158464],2],["Indonesia",[0.7647029,0.484755,0.8917607,0.5289358],"M89166.73,50722.51L89171.4,51630.35L89176.07,52543.51L88928.73,52312.87L88646.6,52256.42L88578.19,52336.38L88226.24,52345.02L88344.19,52116.74L88519.06,52038.95L88446.64,51734.77L88313.29,51500.37L87774.79,51264.26L87545.72,51240.96L87128.58,50983.64L87046.58,51118.93L86939.99,51143.48L86876.93,51041.38L86876.05,50920.45L86663.83,50783.8L86963.01,50683.66L87161.12,50689.06L87137.84,50615.3L86731.21,50614.74L86621.17,50449.27L86373.01,50397.96L86255.43,50260.49L86629.87,50193.19L86772.25,50102.65L87218.21,50216.73L87262.05,50319.98L87339.62,50769.52L87627.11,50936.03L87859.25,50641.02L88177.98,50473.27L88424.92,50473.04L88662.48,50569.93L88868.52,50669.38L89166.73,50722.51Z M84713.52,52480.2L84741.67,52535.66L84746.81,52620.98L84565.54,52831.49L84327.77,52893.58L84294.44,52859.71L84319.45,52763.79L84438.89,52591.95L84713.52,52480.2Z M87280.59,51919.98L87253.55,51709.52L87302.87,51609.14L87361.01,51514.79L87424.17,51596.44L87423.51,51729.62L87280.59,51919.98Z M82745.01,48849.68L82587.01,49101.07L82791.2,49364.36L82743.23,49492.24L83054.65,49749.37L82725.52,49782.15L82632.87,49971.53L82644.9,50223.26L82377.79,50413.29L82370.5,50690.08L82263.36,51115.56L82222.46,51016.53L81906.89,51141.81L81796.85,50971.63L81598.8,50955.9L81460.28,50866.75L81130.04,50966.81L81028.69,50832.17L80846.73,50847.46L80617.73,50815.37L80575.26,50442.52L80436.65,50365.28L80303.3,50127.64L80264.63,49884.62L80296.98,49627.21L80462.02,49442.53L80508.4,49628.26L80698.35,49785.23L80877.54,49728.74L81054.87,49748.76L81216.74,49608.26L81349.95,49583.9L81612.74,49661.77L81839.27,49602.55L81981.68,49215.94L82088.63,49119.21L82184.87,48802.61L82504.23,48802.74L82745.01,48849.68Z M85936.39,50778.69L86242.04,50859.8L86343.01,51072.61L86108.49,50957.88L85876.46,50934.6L85719.63,50952.98L85527.47,50943.17L85593.3,50790.23L85936.39,50778.69Z M85243.03,51053.82L85051.06,51002.71L84996.95,50883.03L85277.96,50869.69L85347.0,50961.44L85243.03,51053.82Z M85536.77,49395.8L85556.71,49547.57L85720.71,49571.95L85746.74,49685.43L85732.21,49928.2L85588.94,49901.0L85546.68,50070.02L85661.11,50216.67L85583.34,50250.01L85471.24,50074.06L85388.75,49718.95L85444.59,49496.95L85536.77,49395.8Z M84146.55,49756.88L84465.98,49745.24L84740.55,49543.48L84789.03,49605.56L84565.84,49881.14L84357.08,49934.56L84089.75,49880.24L83626.87,49894.11L83384.19,49934.1L83344.69,50144.35L83593.31,50391.4L83743.28,50265.56L84261.27,50171.02L84238.44,50298.97L84117.42,50258.61L83996.81,50421.4L83752.3,50529.12L84015.16,50885.47L83964.42,50981.04L84214.16,51302.48L84211.76,51485.65L84063.48,51567.69L83954.55,51469.57L84088.77,51241.3L83816.18,51349.21L83747.07,51272.06L83783.1,51164.5L83582.83,51001.24L83603.44,50730.16L83418.18,50814.69L83441.68,51139.19L83452.98,51538.01L83276.82,51578.53L83157.47,51496.61L83237.11,51239.98L83194.12,50971.27L83077.32,50969.22L82991.05,50778.64L83105.83,50596.56L83145.39,50375.91L83285.0,49957.15L83343.25,49842.64L83579.38,49636.3L83796.34,49718.33L84146.55,49756.88Z M83415.28,52864.97L83046.61,52667.39L83305.64,52612.02L83451.6,52697.81L83548.75,52783.44L83532.11,52859.59L83415.28,52864.97Z M83706.02,52380.14L83890.93,52358.76L84139.87,52255.91L84099.16,52411.9L83681.8,52491.69L83312.33,52457.04L83311.37,52354.33L83531.97,52295.97L83706.02,52380.14Z M82850.17,52331.18L83021.79,52308.24L83090.7,52427.64L82769.56,52484.09L82577.15,52521.85L82427.82,52519.61L82523.26,52357.79L82675.56,52355.58L82750.0,52256.32L82850.17,52331.18Z M80135.24,51787.63L80173.19,51887.09L80705.34,51914.98L80766.55,51799.71L81281.89,51934.2L81382.99,52115.71L81799.7,52166.81L82140.42,52333.54L81823.48,52440.57L81517.98,52327.4L81266.58,52335.05L80978.35,52314.26L80718.38,52263.88L80396.57,52156.76L80192.68,52128.99L80077.16,52164.04L79570.58,52048.66L79522.4,51928.28L79268.19,51907.72L79458.79,51640.65L79795.84,51657.15L80020.03,51766.33L80135.24,51787.63Z M78991.66,50301.36L79038.75,50495.18L79135.53,50650.3L79339.48,50674.88L79474.61,50850.9L79404.85,51197.11L79393.79,51628.49L79086.22,51634.33L78852.28,51401.06L78495.63,51173.36L78376.71,51004.6L78166.42,50778.03L78028.47,50569.64L77817.22,50180.66L77573.26,49949.13L77491.67,49710.29L77389.26,49493.38L77138.78,49318.35L76993.6,49080.38L76784.45,48924.5L76494.69,48617.49L76470.29,48475.5L76649.13,48486.75L77079.13,48540.65L77324.77,48813.24L77539.6,49002.03L77692.78,49117.79L77955.95,49416.71L78238.34,49421.07L78471.74,49611.43L78632.46,49844.06L78844.0,49970.96L78732.68,50197.77L78891.89,50294.24L78991.66,50301.36Z",[0.783036,0.5026512],2],["Argentina",[0.2960682,0.5621685,0.3510324,0.6849167],"M30935.0,67257.68L31041.67,67471.03L31180.56,67821.08L31541.67,68105.66L31930.56,68225.47L31805.56,68467.31L31541.67,68491.67L31400.02,68320.3L31232.66,68307.36L30935.18,68307.12L30935.0,67257.68Z M33993.02,58811.93L33923.63,59070.24L33849.32,59405.25L33852.04,59733.47L33791.77,59807.33L33770.26,60022.83L33751.27,60198.1L34103.94,60488.06L34066.01,60723.67L34239.59,60873.65L34225.48,61042.78L33958.57,61492.03L33546.71,61682.28L32989.6,61756.51L32684.46,61720.57L32742.84,61934.13L32685.96,62204.75L32737.22,62388.77L32570.61,62517.99L32285.97,62568.86L32018.86,62434.88L31911.66,62531.08L31950.4,62899.99L32137.94,63012.87L32290.01,62894.63L32372.76,63089.73L32117.0,63207.1L31893.94,63443.99L31853.1,63832.46L31787.43,64041.95L31525.01,64043.07L31307.28,64245.36L31227.63,64544.83L31500.81,64841.2L31766.38,64923.77L31670.81,65293.96L31342.73,65530.03L31162.2,66029.28L30908.68,66200.02L30794.85,66404.52L30884.57,66865.48L31069.45,67127.02L30952.35,67104.05L30694.9,67033.01L30023.67,66972.56L29908.5,66711.13L29913.9,66380.18L29728.96,66408.44L29631.1,66249.86L29606.82,65793.05L29819.93,65606.46L29908.01,65340.19L29875.73,65130.29L30022.98,64780.52L30124.44,64248.86L30094.63,64017.16L30215.89,63942.9L30186.17,63795.94L30057.33,63718.17L30148.87,63556.16L30023.49,63410.77L29958.64,62973.76L30070.33,62897.51L30023.41,62445.77L30088.68,62072.62L30162.91,61752.08L30329.26,61622.81L30244.83,61278.39L30243.92,60958.35L30454.23,60733.17L30447.76,60447.82L30606.3,60118.08L30607.01,59810.89L30534.89,59750.26L30406.93,59183.39L30578.05,58850.54L30551.79,58540.38L30651.08,58251.99L30832.99,57956.93L31029.02,57762.69L30945.89,57640.67L31003.89,57540.89L30995.1,57028.63L31297.65,56878.33L31392.99,56563.61L31359.26,56488.12L31590.74,56216.85L31954.2,56289.79L32117.49,56506.85L32225.88,56265.16L32542.65,56277.54L32587.48,56341.73L33098.18,56834.38L33325.29,56880.61L33664.69,57105.92L33950.77,57225.69L33990.65,57361.38L33717.17,57832.65L33997.29,57917.71L34309.25,57965.48L34528.93,57915.18L34780.89,57676.35L34826.31,57403.17L34963.88,57344.13L35103.24,57522.28L35097.57,57770.21L34863.69,57942.39L34677.14,58070.1L34363.64,58376.59L33993.02,58811.93Z",[0.3217407,0.598865],2],["Chile",[0.2898767,0.5496181,0.3140002,0.6866881],"M30935.0,67257.68L30935.18,68307.12L31232.66,68307.36L31400.02,68320.3L31308.05,68516.65L31069.83,68668.81L30933.34,68653.17L30768.86,68613.42L30567.2,68466.55L30276.2,68396.3L29926.69,68127.24L29643.0,67871.77L29260.41,67349.95L29489.42,67446.72L29879.39,67757.8L30247.85,67926.99L30391.17,67711.11L30481.26,67393.1L30737.32,67203.71L30935.0,67257.68Z M30669.33,54961.81L30805.49,55160.37L30842.55,55371.87L30988.27,55496.4L30900.79,55782.23L31050.02,56115.84L31158.84,56529.4L31359.26,56488.12L31392.99,56563.61L31297.65,56878.33L30995.1,57028.63L31003.89,57540.89L30945.89,57640.67L31029.02,57762.69L30832.99,57956.93L30651.08,58251.99L30551.79,58540.38L30578.05,58850.54L30406.93,59183.39L30534.89,59750.26L30607.01,59810.89L30606.3,60118.08L30447.76,60447.82L30454.23,60733.17L30243.92,60958.35L30244.83,61278.39L30329.26,61622.81L30162.91,61752.08L30088.68,62072.62L30023.41,62445.77L30070.33,62897.51L29958.64,62973.76L30023.49,63410.77L30148.87,63556.16L30057.33,63718.17L30186.17,63795.94L30215.89,63942.9L30094.63,64017.16L30124.44,64248.86L30022.98,64780.52L29875.73,65130.29L29908.01,65340.19L29819.93,65606.46L29606.82,65793.05L29631.1,66249.86L29728.96,66408.44L29913.9,66380.18L29908.5,66711.13L30023.67,66972.56L30694.9,67033.01L30952.35,67104.05L30705.2,67100.65L30571.45,67212.67L30320.81,67378.34L30276.02,67813.19L30158.39,67824.12L29845.02,67671.62L29527.01,67348.83L29527.01,67348.83L29181.45,67087.39L29094.44,66801.95L29173.16,66541.41L29033.4,66249.68L28997.77,65520.11L29115.9,65119.3L29409.28,64802.65L28987.67,64684.33L29252.18,64329.64L29346.75,63677.85L29655.46,63814.39L29800.61,63022.02L29614.19,62922.27L29527.41,63394.41L29352.24,63340.67L29439.46,62801.72L29534.14,62121.14L29661.78,61874.72L29581.79,61527.04L29558.87,61131.41L29675.91,61120.08L29846.35,60563.31L30038.41,60022.71L30155.99,59528.19L30092.02,59039.17L30174.98,58773.18L30141.7,58379.34L30304.13,57994.28L30354.18,57392.89L30443.34,56757.99L30530.21,56085.69L30509.88,55600.01L30452.06,55186.07L30594.88,55111.42L30669.33,54961.81Z",[0.2991142,0.6148069],2],["Democratic Republic of the Congo",[0.5338398,0.4853792,0.5865949,0.5371587],"M58150.0,51251.28L58200.0,51507.8L58172.22,51652.96L58227.79,51815.04L58388.89,51971.69L58538.89,52324.89L58538.89,52324.89L58429.47,52296.33L58056.36,52343.71L57981.91,52377.28L57902.74,52556.74L57964.91,52680.9L57915.57,53015.06L57881.18,53299.39L57956.23,53349.9L58150.43,53460.49L58226.67,53408.79L58249.89,53715.87L58037.3,53713.51L57923.21,53556.63L57820.86,53435.39L57608.0,53395.68L57545.67,53246.94L57375.86,53336.52L57153.42,53296.93L57060.59,53168.2L56884.21,53142.07L56754.03,53148.91L56738.1,53060.92L56642.28,53053.8L56515.78,53037.12L56343.71,53079.49L56223.0,53072.54L56154.24,53098.5L56169.1,52762.32L56076.44,52657.74L56056.06,52484.67L56096.98,52315.32L56040.68,52207.06L56035.59,52030.73L55698.54,52033.18L55722.73,51932.32L55581.01,51933.37L55566.03,51981.87L55393.75,51992.81L55324.06,52156.06L55282.43,52226.18L55128.94,52186.57L55037.28,52226.02L54853.6,52248.71L54747.22,52102.11L54683.39,52011.53L54603.66,51843.73L54535.15,51635.5L53715.44,51631.81L53618.02,51665.36L53537.55,51660.14L53422.9,51697.68L53383.98,51611.06L53454.64,51581.57L53463.33,51459.92L53508.78,51388.22L53609.87,51329.63L53682.84,51358.02L53777.84,51251.33L53929.15,51254.08L53946.95,51332.97L54050.72,51382.36L54214.16,51207.69L54375.98,51071.69L54446.19,50982.61L54436.89,50753.72L54557.53,50483.67L54684.81,50340.53L54867.7,50206.63L54899.62,50118.01L54906.54,50016.13L54951.82,49919.74L54937.28,49762.31L54971.9,49516.08L55026.19,49342.67L55109.39,49193.98L55125.85,49025.95L55150.83,48831.79L55258.98,48690.33L55407.72,48600.55L55636.3,48695.3L55813.22,48798.09L56016.42,48825.51L56223.65,48879.87L56306.7,48711.64L56344.86,48690.16L56471.45,48718.15L56780.7,48579.01L56890.29,48637.99L56980.23,48629.63L57021.89,48561.82L57125.13,48537.92L57334.1,48567.27L57512.24,48573.69L57603.95,48544.1L57772.22,48774.23L57896.94,48808.01L57971.3,48761.23L58099.74,48779.56L58254.44,48720.62L58320.42,48839.61L58564.96,49024.62L58564.96,49024.62L58548.15,49349.85L58659.49,49387.5L58570.19,49486.19L58463.47,49560.0L58357.26,49704.9L58298.83,49834.06L58283.2,50057.03L58218.84,50163.17L58216.52,50372.62L58136.64,50450.08L58126.34,50615.46L58088.19,50636.9L58062.48,50789.01L58132.33,50915.48L58150.0,51251.28Z",[0.5651634,0.5051625],2],["Somalia",[0.6138363,0.4663503,0.6420385,0.5046764],"M61551.42,50467.64L61386.94,50238.42L61383.63,49226.22L61626.41,48910.56L61702.39,48822.78L61880.46,48817.64L62128.02,48621.18L62489.89,48608.89L63274.84,47769.68L63468.54,47535.31L63593.92,47362.52L63593.95,47215.49L63594.03,46930.5L63595.0,46813.86L63596.72,46809.22L63596.72,46809.22L63685.49,46803.64L63813.51,46761.52L63960.77,46732.97L64092.23,46635.81L64197.56,46635.03L64203.85,46713.51L64178.2,46878.37L64179.25,47027.05L64120.61,47129.08L64042.33,47433.75L63908.59,47747.59L63736.86,48105.36L63498.49,48514.76L63261.33,48826.88L62934.66,49206.54L62656.66,49431.61L62241.15,49707.53L61982.21,49918.83L61678.21,50255.33L61614.15,50401.84L61551.42,50467.64Z",[0.6255344,0.4900799],6],["Kenya",[0.5941488,0.484682,0.6162641,0.5130055],"M60889.51,51300.55L60490.81,51022.12L60471.86,50860.69L59464.62,50294.41L59417.7,50263.9L59414.88,49969.5L59494.44,49856.94L59631.14,49673.05L59732.22,49470.5L59610.02,49151.34L59577.54,49011.7L59445.83,48818.39L59616.72,48651.97L59805.0,48468.2L59949.29,48515.01L59949.29,48671.53L60044.19,48763.24L60237.53,48763.24L60589.14,48999.73L60676.94,49002.54L60741.98,48994.87L60803.48,49026.97L60988.72,49048.86L61070.82,48932.87L61324.58,48816.4L61436.61,48910.51L61626.41,48910.56L61383.63,49226.22L61386.94,50238.42L61551.42,50467.64L61356.88,50578.61L61288.29,50694.61L61184.18,50714.99L61144.78,50910.96L61055.57,51023.25L61001.36,51208.53L60889.51,51300.55Z",[0.605299,0.4984749],2],["Sudan",[0.5609356,0.4373294,0.6066947,0.4770621],"M56824.27,47706.21L56612.73,47583.46L56516.39,47502.51L56498.55,47415.08L56543.68,47297.88L56542.86,47182.83L56382.65,47006.26L56351.16,46885.19L56354.51,46816.59L56252.41,46733.03L56249.34,46568.09L56191.11,46458.33L56093.56,46474.81L56121.55,46370.2L56193.49,46251.28L56162.03,46132.92L56253.34,46045.14L56195.42,45978.2L56268.87,45800.92L56395.72,45588.83L56635.25,45608.99L56621.57,44451.91L56625.0,44328.06L56944.44,44327.16L56944.44,43732.94L58061.11,43732.94L59138.89,43732.94L60240.62,43732.94L60330.2,44025.89L60269.28,44079.84L60309.64,44384.79L60411.61,44735.99L60517.43,44808.11L60669.47,44916.16L60528.89,45082.6L60324.3,45130.44L60236.81,45219.55L60209.41,45412.24L60089.78,45835.93L60119.31,45950.87L60075.06,46196.72L59962.12,46477.63L59794.58,46618.49L59675.45,46835.19L59647.54,46950.91L59515.96,47030.11L59433.78,47325.39L59437.49,47578.33L59434.28,47358.99L59395.82,47353.43L59400.59,47213.11L59367.21,47116.22L59224.15,47004.66L59190.77,46800.57L59224.15,46591.08L59095.39,46571.56L59076.32,46634.97L58909.41,46649.6L58976.18,46732.43L59000.02,46902.68L58847.42,47058.03L58709.13,47261.52L58566.07,47290.55L58332.4,47125.91L58227.49,47184.06L58198.88,47266.36L58055.81,47319.58L58046.28,47377.6L57769.69,47377.6L57731.54,47319.58L57531.26,47309.9L57431.11,47358.26L57354.81,47334.08L57211.75,47169.52L57164.06,47091.98L56963.78,47130.76L56887.48,47261.52L56815.95,47512.84L56720.57,47565.93L56635.27,47596.55L56824.27,47706.21Z",[0.5812796,0.4540098],3],["Chad",[0.5376122,0.4330844,0.5663525,0.4793256],"M56621.57,44451.91L56635.25,45608.99L56395.72,45588.83L56268.87,45800.92L56195.42,45978.2L56253.34,46045.14L56162.03,46132.92L56193.49,46251.28L56121.55,46370.2L56093.56,46474.81L56191.11,46458.33L56249.34,46568.09L56252.41,46733.03L56354.51,46816.59L56351.16,46885.19L56175.31,46933.45L56034.39,47047.92L55833.57,47355.7L55572.13,47486.08L55303.89,47468.6L55225.56,47494.46L55253.06,47593.41L55108.21,47691.59L54990.26,47801.12L54640.55,47908.36L54571.16,47844.9L54525.16,47839.42L54473.95,47911.51L54244.29,47932.56L54287.8,47856.66L54200.24,47663.27L54161.11,47546.98L54040.13,47499.26L53876.17,47335.0L53936.52,47201.98L54063.11,47230.31L54141.49,47210.23L54296.63,47212.99L54145.43,46956.25L54155.6,46768.13L54137.04,46579.79L54026.61,46397.57L54054.38,46263.24L53876.24,46256.67L53876.86,46072.77L53761.22,45966.64L53881.16,45587.78L54235.48,45315.08L54250.12,44936.7L54357.15,44340.72L54417.57,44213.34L54301.99,44111.64L54297.52,44017.08L54193.58,43939.6L54125.36,43473.61L54405.79,43308.44L55513.68,43883.94L56621.57,44451.91Z",[0.5517918,0.4574378],3],["Haiti",[0.2931721,0.4435298,0.301042,0.4490661],"M30079.9,44412.39L30104.2,44572.82L30082.97,44685.75L30015.25,44735.16L30086.74,44823.09L30081.03,44902.52L29896.53,44852.84L29765.44,44873.12L29595.96,44851.98L29465.99,44906.61L29317.21,44815.52L29341.69,44721.09L29597.35,44761.79L29806.96,44785.29L29906.98,44720.06L29780.1,44592.88L29782.19,44480.47L29606.94,44434.49L29669.5,44352.98L29838.98,44366.03L30079.9,44412.39Z",[0.2993776,0.4454519],5],["Dominican Republic",[0.3001525,0.4436207,0.3102279,0.4503278],"M30081.03,44902.52L30086.74,44823.09L30015.25,44735.16L30082.97,44685.75L30104.2,44572.82L30079.9,44412.39L30114.64,44362.07L30331.47,44363.43L30496.01,44439.4L30569.22,44432.0L30619.65,44536.51L30771.63,44530.64L30762.68,44618.28L30886.27,44628.89L31022.79,44736.54L30919.63,44855.71L30787.51,44792.07L30660.0,44804.35L30568.63,44790.41L30518.55,44843.79L30411.91,44861.81L30369.64,44790.83L30277.79,44832.84L30166.61,45032.78L30095.09,44986.42L30081.03,44902.52Z",[0.3037389,0.4459214],5],["Russia",[0.0,0.0909049,1.0,0.3743681],"M99645.92,21463.17L100000.0,21101.81L100000.0,21690.24L99695.4,21733.39L99645.92,21463.17Z M63639.21,35415.91L63512.61,35653.5L63243.31,35719.08L62967.22,36125.5L63219.71,36492.83L63192.37,36750.03L63495.66,37193.03L63495.65,37193.04L63329.8,37342.77L63282.13,37436.81L63159.25,37411.59L62968.35,37186.23L62890.26,37173.72L62715.67,37087.13L62630.63,36933.02L62371.56,36854.06L62203.11,36913.35L62154.44,36843.16L61776.22,36661.11L61367.28,36599.33L61132.49,36533.9L61098.61,36579.12L60744.44,36253.59L60427.53,36106.76L60187.63,35876.17L60389.77,35813.03L60620.26,35479.65L60464.92,35320.15L60874.35,35154.39L60867.0,35065.09L60617.65,35130.96L60626.42,34948.92L60769.6,34833.71L61038.41,34803.36L61082.12,34664.74L61020.74,34433.54L61133.55,34211.64L61130.29,34086.17L60720.83,33946.23L60558.51,33950.89L60387.07,33747.89L60173.94,33816.76L59821.14,33663.53L59827.2,33577.29L59728.38,33385.93L59506.89,33364.44L59483.88,33226.2L59553.26,33135.52L59375.75,32879.76L59087.71,32923.63L59003.35,32900.83L58933.18,33003.86L58829.44,32985.58L58829.44,32985.58L58761.12,32693.89L58695.89,32541.0L58749.34,32497.75L58973.48,32513.83L59081.57,32412.32L59001.56,32287.85L58814.24,32205.26L58830.95,32120.15L58717.91,32033.8L58543.76,31720.73L58603.29,31590.25L58576.09,31361.1L58304.53,31243.63L58158.77,31302.52L58119.31,31179.85L57826.86,31055.13L57737.58,30758.37L57713.89,30511.03L57580.05,30392.44L57699.08,30227.76L57616.71,29735.27L57814.36,29424.36L57772.53,29329.14L57772.54,29329.14L58088.25,29024.37L57797.22,28758.08L57797.22,28758.08L58391.97,28023.29L58650.0,27680.71L58754.47,27372.73L58343.3,26950.47L58456.86,26539.31L58206.79,26057.74L58393.79,25486.11L58070.72,24696.94L58327.06,24153.67L57901.65,23658.88L57942.2,23123.06L58166.54,23051.28L58639.18,22735.16L58639.19,22735.15L58925.76,22456.22L59382.08,22938.09L60142.77,23124.12L61192.32,23981.45L61405.52,24329.3L61423.87,24804.92L61115.51,25171.37L60661.93,25354.43L59421.86,24827.44L59217.9,24916.67L59670.77,25422.17L59688.49,25734.95L59706.64,26404.81L60064.25,26599.85L60281.31,26764.25L60317.21,26455.97L60149.88,26178.17L60326.68,25929.65L60998.18,26336.22L61232.11,26178.17L61045.17,25694.41L61692.53,25025.79L61948.9,25065.87L62208.26,25306.86L62370.07,24829.74L62138.44,24404.98L62274.43,23968.05L62070.23,23502.83L62847.22,23745.01L63005.93,24159.76L62654.21,24249.86L62656.12,24650.23L62874.76,24892.04L63303.93,24739.26L63371.88,24281.96L63952.13,23932.38L64921.51,23283.54L65131.03,23321.41L64857.17,23781.47L65201.74,23859.3L65400.74,23603.0L65921.39,23582.11L66333.89,23265.47L66650.39,23723.68L66966.07,23219.26L66675.0,22765.44L66819.44,22501.4L67640.0,22743.68L68024.48,22990.34L69031.16,23862.79L69216.86,23468.71L68934.57,23061.08L68926.45,22894.76L68591.69,22817.27L68683.27,22437.79L68534.7,21794.24L68526.29,21522.94L69038.91,20730.82L69221.21,19896.2L69427.78,19709.99L70163.21,19959.24L70221.12,20473.05L69957.81,21195.06L70130.59,21470.55L70219.97,22059.32L70156.86,23157.18L70463.3,23626.23L70344.08,24122.82L69800.0,25134.18L70117.5,25235.78L70227.99,24986.47L70533.61,24806.41L70607.36,24454.08L70847.78,24108.1L70685.91,23685.69L70815.51,23181.73L70511.77,23117.86L70444.96,22679.77L70666.61,21858.98L70305.86,21161.76L70803.01,20562.75L70738.68,19906.64L70877.23,19885.26L71023.2,20399.66L70913.61,21258.91L71210.86,21416.74L71084.2,20784.91L71549.07,20430.14L72125.56,20381.79L72638.89,20895.27L72391.86,20139.73L72364.19,19120.5L72847.22,18920.19L73515.35,18964.16L74117.31,18833.2L73891.54,18299.86L74213.01,17604.48L74532.14,17574.71L75072.22,17028.29L75805.72,16878.27L75898.39,16565.77L76627.78,16458.51L76855.06,16716.81L77478.48,16098.72L77988.8,16118.4L78065.37,15599.27L78330.79,15070.62L78986.56,14544.2L79462.96,14961.26L79084.72,15271.53L79713.93,15461.45L79788.89,16059.43L80042.72,15767.7L80854.79,15783.84L81480.98,16362.87L81703.94,16794.07L81634.83,17374.3L81327.55,17695.68L80597.57,18282.16L80388.89,18587.31L80733.33,18729.35L81144.22,18982.25L81394.32,18792.94L81535.99,19426.63L81658.0,19173.02L82102.17,19016.92L82993.43,19180.06L83061.11,19633.64L84222.41,19775.36L84238.27,19034.6L84827.78,19207.29L85271.23,19201.9L85719.79,19711.22L85847.66,20309.73L85683.33,20690.01L86032.22,21382.16L86469.05,21728.45L86737.08,20818.55L87182.68,21214.71L87656.09,20979.11L88193.76,21248.43L88398.36,21003.11L88852.73,21126.22L88652.2,20293.68L89018.94,19890.5L91527.78,20491.29L91764.22,21022.14L92491.36,21681.76L93613.02,21520.86L94166.05,21661.01L94397.31,22007.84L94363.52,22604.32L94705.7,22830.98L95077.52,22668.27L95570.13,22647.34L96094.55,22803.51L96621.02,22715.59L97104.9,23409.05L97449.13,23162.78L97224.5,22659.71L97348.18,22301.02L98234.42,22527.64L98812.23,22479.41L99611.11,22860.44L100000.0,23201.51L100000.0,26037.37L99998.0,26040.9L99640.89,26327.09L99280.91,26279.68L99531.39,26621.17L99696.74,27137.12L99825.09,27302.59L99857.32,27553.78L99785.62,27712.77L99267.86,27582.12L98491.47,28029.68L98244.48,28097.98L97819.44,28504.43L97416.25,28852.24L97314.12,29105.53L96916.79,28718.53L96193.05,29157.06L96066.67,28950.86L95799.09,29188.47L95427.58,29112.76L95338.09,29473.16L95004.81,29991.03L95014.71,30203.13L95331.09,30319.71L95293.87,31060.07L95035.99,31078.54L94917.07,31490.94L95032.64,31699.81L94546.88,31944.76L94450.48,32481.46L94036.37,32594.25L93953.11,33057.35L93552.72,33472.87L93450.0,33166.41L93331.06,32501.68L93176.02,31444.37L93309.56,30754.02L93543.93,30449.1L93558.43,30206.83L93990.09,30089.75L94486.29,29416.77L94964.46,28848.41L95463.8,28394.9L95687.1,27564.83L95349.56,27615.58L95182.75,28103.9L94478.19,28735.09L94250.64,28026.85L93533.52,28225.18L92838.35,29173.82L93067.71,29508.97L92447.74,29649.85L92018.26,29705.11L92038.38,29313.5L91606.59,29230.24L91262.45,29498.39L90413.12,29405.01L89499.39,29565.74L88599.58,30591.06L87535.05,31760.3L87972.7,31820.84L88109.28,32118.88L88379.08,32223.6L88556.84,31987.5L88861.53,32018.32L89262.59,32533.8L89272.01,32923.49L89054.84,33371.69L89031.41,33894.79L88906.09,34575.19L88487.42,35172.76L88394.36,35452.69L88017.31,35916.06L87643.15,36366.22L87463.72,36593.19L87093.57,36816.43L86918.41,36821.34L86743.91,36636.6L86371.08,36914.19L86327.78,37039.32L86327.78,37039.32L86327.78,37039.33L86327.78,37039.32L86288.89,36973.6L86288.89,36973.59L86287.18,36781.74L86429.08,36771.5L86469.04,36318.87L86395.89,35985.09L86634.29,35845.98L86971.42,35915.83L87158.23,35529.37L87253.43,35085.91L87361.34,34935.73L87507.31,34561.98L87048.22,34685.15L86807.41,34848.87L86385.35,34848.39L86272.86,34456.35L85943.84,34154.83L85460.39,34017.82L85357.63,33592.28L85260.88,33320.95L85156.78,33128.62L84985.1,32670.59L84741.17,32500.71L84325.41,32362.28L83957.15,32374.91L83611.97,32458.81L83382.52,32688.46L83534.94,32797.24L83538.39,33047.7L83383.91,33191.7L83133.16,33661.03L83135.68,33852.64L82744.23,34124.74L82410.78,33962.59L82079.36,33998.5L81933.92,33853.78L81767.35,33806.9L81360.48,34110.8L80994.79,34181.57L80739.45,34287.04L80389.57,34217.8L80131.99,34222.24L79963.38,34003.44L79691.33,33795.6L79412.94,33738.27L79061.55,33795.16L78799.04,33875.56L78404.41,33692.66L78351.45,33362.71L78024.86,33248.33L77772.7,33195.97L77461.53,33010.13L77173.82,33472.9L77286.6,33731.13L77016.6,34032.53L76615.01,33924.22L76337.76,33908.67L76152.1,33705.77L75862.28,33699.33L75620.75,33564.89L75198.24,33770.59L74668.21,34142.04L74375.35,34216.0L74266.66,34250.99L74119.27,33989.24L73761.46,34046.79L73643.21,33863.72L73448.99,33779.47L73315.31,33526.58L73161.95,33447.19L72762.77,33560.48L72380.12,33305.62L72232.1,33537.36L71611.37,32387.64L71256.99,32024.34L71358.64,31874.97L70662.45,32321.16L70396.02,32347.81L70419.03,32091.32L70062.26,31929.35L69772.26,32045.07L69684.8,31547.41L69185.6,31442.31L68935.86,31644.12L68240.8,31821.95L68105.15,31940.04L67065.72,32105.21L66938.35,32265.85L67138.89,32584.42L66872.22,32704.01L66924.24,32828.56L66657.65,33049.36L67107.78,33357.05L67038.17,33566.25L66648.0,33547.29L66567.3,33677.42L66212.03,33449.64L65771.66,33458.52L65476.93,33644.05L65148.02,33466.17L64535.76,33158.05L64101.85,33169.66L63528.44,33651.31L63493.84,33968.53L63208.19,33717.04L62986.55,34190.93L63067.69,34277.74L62907.35,34597.19L63143.12,34879.08L63349.24,34867.55L63526.32,35141.8L63498.13,35350.68L63639.21,35415.91Z M76049.35,9497.63L76650.25,9090.49L77189.96,9984.52L77829.63,11573.88L77761.04,12923.77L77154.98,13102.46L76381.27,12686.1L75920.24,12118.26L75707.06,10994.27L75328.07,10670.27L76049.35,9497.63Z M78566.06,12336.61L79270.12,13163.4L79187.63,13730.26L77621.71,14250.74L78129.14,12407.1L78357.32,12239.05L78566.06,12336.61Z M88564.19,16462.27L89297.67,16513.05L90301.75,17114.72L90083.33,17921.97L89059.39,17892.58L88598.73,18141.71L88048.44,17446.65L88197.71,16678.31L88564.19,16462.27Z M91172.84,17354.49L91869.91,17639.45L91548.87,18060.44L91104.85,17966.09L90588.66,17543.21L90655.13,17187.87L91172.84,17354.49Z M88850.87,19392.91L89114.36,19004.79L89461.69,18912.61L89856.34,19290.27L89889.96,19544.97L89468.79,19551.7L88899.49,19444.18L88850.87,19392.91Z M62457.49,10253.77L62999.76,9941.37L63421.8,9920.41L63478.56,10381.09L63638.11,9972.4L63899.94,9684.77L64311.93,10065.94L64204.5,10325.86L63831.58,10547.34L63581.78,10673.41L63543.04,10942.78L63218.37,11209.65L62917.45,10825.51L63075.68,10305.31L62457.49,10253.77Z M56314.19,31952.76L55803.4,31959.91L55461.29,31905.76L55524.58,31694.5L55907.9,31537.32L56198.81,31622.38L56321.6,31699.12L56291.96,31830.82L56314.19,31952.76Z M64863.41,19019.94L65528.46,18124.94L65453.31,17642.3L66074.62,17062.54L66991.68,16328.26L67916.21,16108.01L68391.94,15662.82L68932.52,15503.9L69125.61,15982.24L68939.05,16349.56L67954.81,16918.44L67106.53,17447.51L66243.63,18455.28L65829.66,19428.57L65394.26,20334.93L65450.79,21079.99L65982.14,21784.51L65818.05,21858.15L64910.38,21748.97L64836.67,21370.42L64333.86,21137.65L64293.26,20658.66L64577.3,20464.51L64567.82,19960.7L65118.78,19140.86L64863.41,19019.94Z M89698.5,32247.28L89794.68,32694.48L89787.57,33141.0L89902.22,33588.86L90181.71,34352.21L89770.54,34212.01L89599.63,34818.83L89870.41,35239.02L89862.58,35520.96L89652.14,35277.95L89470.01,35589.47L89418.59,35251.52L89449.57,34852.52L89417.9,34401.75L89482.17,34080.12L89494.44,33498.78L89331.69,33060.62L89356.26,32435.32L89613.04,32220.25L89502.71,32001.32L89626.33,31934.49L89698.5,32247.28Z M1408.82,24510.39L1384.93,24950.38L1572.27,25123.42L1507.83,24613.11L2261.86,24719.06L2805.67,25369.64L2530.26,25664.53L2074.93,25733.82L2068.06,26374.92L1956.85,26508.5L1696.71,26489.36L1485.02,26264.75L1115.69,26074.65L1053.57,25788.02L771.48,25678.72L455.58,25765.46L304.63,25530.48L364.97,25277.37L32.29,25439.57L157.59,25756.39L0.0,26037.37L0.0,23201.51L680.56,23782.45L1408.82,24510.39Z M362.84,21638.71L0.0,21690.24L0.0,21101.81L35.59,21065.05L271.02,21066.89L672.79,21316.17L649.01,21434.02L362.84,21638.71Z M59287.77,35587.4L59360.96,35488.2L59558.45,35574.11L59647.78,35589.9L59683.83,35668.68L59725.74,35680.81L59728.0,35715.21L59863.89,35810.86L60147.22,35787.11L60092.98,35927.98L59788.89,35996.06L59411.81,36221.96L59257.34,36142.79L59318.59,35958.84L59015.05,35843.49L59064.11,35767.62L59330.04,35635.45L59287.77,35587.4Z",[0.6241291,0.2998782],2],["The Bahamas",[0.2806111,0.4219347,0.2861111,0.4321745],"M28061.11,42271.35L28191.67,42246.44L28375.0,42255.78L28383.33,42336.63L28080.56,42386.3L28061.11,42271.35Z M28391.67,42193.47L28611.11,42333.53L28563.18,42553.65L28512.11,42514.06L28516.67,42352.16L28392.22,42229.26L28391.67,42193.47Z M28280.31,42759.59L28363.89,42771.96L28461.11,43025.85L28462.59,43202.35L28394.44,43217.45L28323.88,43042.26L28219.87,42953.94L28280.31,42759.59Z",[0.2857036,0.4239194],4],["Falkland Islands",[0.33,0.6656644,0.3395833,0.671043],"M33000.0,66900.93L33333.33,66632.9L33569.44,66744.15L33736.11,66566.44L33958.33,66766.47L33875.0,66923.42L33500.0,67058.93L33375.0,66900.93L33138.89,67104.3L33000.0,66900.93Z",[0.3368372,0.667928],5],["Norway",[0.5138669,0.1013896,0.5869262,0.300776],"M54206.34,11738.71L54311.82,11200.2L54719.68,11144.38L55069.95,11696.13L55984.4,12815.14L55285.38,13375.95L55131.03,14375.45L54887.34,14622.18L54755.06,15663.28L54420.32,15710.63L53822.94,14953.05L54074.88,14494.94L53658.5,14112.19L53117.31,12940.53L52901.26,11772.65L53658.55,11209.2L53810.7,11760.27L54206.34,11738.71Z M58639.18,22735.16L58166.54,23051.28L57942.2,23123.06L58059.88,22568.6L57703.41,22246.13L57272.12,22521.31L57135.89,23101.8L56871.02,23442.84L56572.79,23257.43L56210.07,23295.58L55901.37,22883.76L55734.89,23090.79L55562.57,23122.78L55521.82,23626.76L54998.3,23505.42L54924.77,23923.57L54658.02,23921.06L54474.64,24441.01L54196.78,25221.2L53765.47,26163.46L53866.64,26384.82L53769.98,26638.2L53494.43,26627.33L53314.05,27213.27L53331.13,28011.34L53508.65,28306.82L53416.77,28974.33L53185.63,29352.63L53063.16,29664.74L52876.82,29332.18L52328.33,29954.05L51957.99,30077.6L51573.84,29808.12L51474.51,29226.11L51386.69,27910.75L51642.47,27526.31L52375.95,27011.99L52924.36,26358.65L53432.87,25436.05L54100.32,24071.24L54565.54,23508.6L55328.9,22527.63L55938.45,22171.49L56395.48,22215.09L56818.48,21521.64L57325.01,21559.4L57823.76,21388.68L58692.62,22007.38L58334.84,22228.06L58639.18,22735.16Z M57613.2,11135.46L57201.29,11979.41L56395.68,12158.31L55576.44,11904.44L55527.02,11476.16L55128.41,11448.54L54824.45,10707.59L55682.22,10239.58L56085.54,10643.4L56366.46,10138.96L57068.78,10560.83L57613.2,11135.46Z M56867.81,14339.63L56247.31,14870.73L55757.22,14571.4L55948.92,14232.09L55781.08,13801.73L56356.74,13526.06L56467.04,14038.91L56867.81,14339.63Z",[0.5268888,0.2827005],3],["Greenland",[0.2963972,0.0398629,0.4660874,0.2901953],"M37010.06,6354.96L37942.66,5007.02L38917.35,5112.59L39271.63,4225.61L40253.37,3986.29L42472.09,4298.11L44209.61,6139.79L43696.72,6963.12L42634.02,7054.57L41138.89,7255.69L41278.76,7616.86L42262.04,7394.71L43098.76,8079.58L43637.98,7472.87L43868.96,8181.3L43564.0,9267.9L44271.21,8581.79L45619.95,7833.71L46452.73,8211.49L46608.74,9015.19L45476.3,10270.36L45319.44,10656.13L44431.6,10940.16L45074.9,11018.06L44750.0,12158.33L44526.39,13109.47L44535.13,14621.37L44868.65,15447.32L44434.71,15498.19L43977.93,15882.69L44490.54,16507.05L44555.84,17461.16L44258.84,17561.79L44618.66,18469.09L44001.61,18542.6L44323.74,18952.98L44232.68,19300.9L43841.05,19451.31L43453.91,19454.13L43801.91,20096.58L43805.68,20505.74L43256.02,20125.77L43113.07,20372.56L43488.07,20599.83L43852.0,21142.7L43957.34,21832.21L43462.21,21993.09L43248.05,21669.68L42904.61,21175.92L42999.62,21757.74L42677.01,22195.08L43409.05,22229.9L43791.94,22274.54L43047.43,22971.55L42292.4,23578.94L41479.53,23838.43L41173.15,23841.6L40885.82,24126.44L40499.46,24883.57L39901.99,25368.51L39710.06,25396.62L39340.26,25563.11L38941.05,25720.07L38703.06,26128.91L38699.22,26581.03L38558.69,26994.29L38105.73,27485.28L38217.59,27952.12L38092.72,28433.34L37950.44,28985.59L37559.03,29019.53L37148.99,28559.68L36593.63,28556.74L36324.14,28241.21L36138.78,27665.33L35657.43,26904.19L35516.63,26492.04L35478.72,25907.51L35093.98,25285.97L35194.0,24773.23L35008.58,24522.5L35283.22,23664.17L35701.29,23381.68L35811.0,23058.39L35869.11,22437.49L35551.78,22721.77L35400.58,22839.77L35151.03,22952.07L34810.18,22693.81L34791.66,22143.39L34900.32,21699.45L35157.97,21687.24L35724.96,21910.81L35247.4,21371.99L34998.83,21074.21L34722.22,21197.19L34490.37,20979.82L34800.5,20136.57L34631.57,19787.32L34411.1,19118.95L34076.77,18037.98L33723.11,17623.74L33726.34,17165.18L32980.94,16502.07L32391.21,16417.64L31648.81,16464.47L30971.01,16549.39L30648.65,16178.11L30165.95,15419.02L30895.36,15025.65L31454.45,14958.64L30265.85,14624.79L29639.72,14086.38L29677.95,13556.89L30729.6,12876.26L31747.03,12166.85L31854.47,11608.28L31104.73,11037.35L31346.86,10378.98L32308.54,9156.9L32712.66,8960.87L32596.9,8111.73L33254.86,7592.65L34109.04,7274.63L34962.66,7256.47L35265.76,7881.27L36002.61,6759.27L36665.59,7530.03L37055.6,7687.94L37632.5,8323.25L36972.03,7256.12L37010.06,6354.96Z",[0.3907354,0.1844467],3],["French Southern and Antarctic Lands",[0.6908889,0.6549961,0.696,0.6598852],"M69148.61,65499.61L69327.78,65632.4L69590.28,65685.33L69600.0,65766.03L69522.22,65960.58L69095.83,65988.52L69088.89,65760.72L69129.86,65585.93L69148.61,65499.61Z",[0.6920059,0.6578678],6],["East Timor",[0.8471352,0.5230618,0.8537109,0.5262098],"M84713.52,52480.2L84746.18,52413.89L84985.3,52350.75L85179.08,52341.25L85265.9,52306.18L85371.09,52340.98L85268.89,52417.09L84979.41,52540.16L84746.81,52620.98L84741.67,52535.66L84713.52,52480.2Z",[0.8495963,0.5245515],5],["South Africa",[0.5454027,0.5629443,0.5911948,0.6032896],"M54540.27,58289.15L54673.34,58133.09L54783.04,58219.4L54829.86,58354.63L54954.49,58377.74L55129.14,58437.76L55278.37,58414.57L55526.32,58252.61L55526.6,57104.8L55601.59,57150.77L55766.28,57442.94L55740.69,57631.53L55802.67,57740.65L56001.64,57708.91L56140.55,57570.39L56272.09,57477.32L56340.08,57329.61L56475.58,57258.35L56592.66,57295.67L56725.35,57381.89L56951.44,57397.13L57129.07,57325.41L57157.18,57229.53L57206.01,57082.96L57357.15,57058.49L57440.67,56943.89L57533.17,56741.41L57782.57,56515.78L58175.61,56294.43L58288.62,56297.69L58423.02,56348.51L58516.63,56312.49L58664.28,56342.48L58797.33,56767.08L58869.61,56983.12L58820.11,57324.63L58843.83,57435.28L58703.65,57378.8L58623.36,57400.77L58597.13,57490.67L58521.28,57606.91L58523.88,57714.29L58689.66,57883.3L58852.24,57849.58L58908.8,57711.18L59119.48,57713.78L59050.07,57940.95L59017.26,58202.06L58945.39,58344.78L58755.83,58505.17L58701.54,58551.24L58583.82,58713.61L58506.34,58878.7L58348.81,59110.36L58034.88,59447.07L57838.82,59644.6L57629.06,59795.3L57338.74,59924.43L57197.13,59941.81L57161.29,60034.61L56992.46,59985.17L56854.96,60048.85L56553.9,59984.37L56385.61,60025.16L56270.6,60007.65L55984.11,60140.01L55746.96,60193.28L55575.35,60320.83L55449.0,60328.96L55331.47,60208.58L55237.59,60202.41L55117.96,60052.44L55104.84,60098.93L55067.92,60008.87L55069.47,59813.39L54979.22,59591.57L55068.86,59531.56L55061.6,59280.04L54879.7,58976.12L54740.12,58703.58L54739.7,58702.72L54540.27,58289.15Z M58049.52,58409.22L57928.25,58311.55L57798.43,58376.18L57647.92,58500.49L57499.79,58702.72L57708.17,58950.08L57807.56,58918.01L57858.63,58815.12L58013.44,58764.96L58060.67,58660.4L58145.88,58505.17L58049.52,58409.22Z",[0.5657381,0.5864921],2],["Lesotho",[0.5749979,0.5831155,0.5814588,0.5895008],"M58049.52,58409.22L58145.88,58505.17L58060.67,58660.4L58013.44,58764.96L57858.63,58815.12L57807.56,58918.01L57708.17,58950.08L57499.79,58702.72L57647.92,58500.49L57798.43,58376.18L57928.25,58311.55L58049.52,58409.22Z",[0.5784629,0.5857617],6],["Mexico",[0.1746451,0.4037229,0.2588556,0.4591739],"M17464.51,40433.47L17780.18,40408.07L18132.95,40372.29L18106.94,40436.78L18526.39,40596.51L19160.11,40826.47L19712.5,40824.12L19932.79,40824.03L19933.33,40689.53L20414.56,40689.63L20515.86,40805.24L20657.89,40907.95L20822.95,41050.27L20915.07,41218.45L20984.17,41394.52L21127.78,41490.82L21358.33,41586.21L21533.33,41334.41L21760.44,41328.23L21956.22,41455.55L22095.6,41673.05L22191.67,41858.15L22355.56,42037.18L22416.67,42255.78L22494.44,42401.8L22711.11,42497.78L22908.33,42565.75L23016.66,42556.49L22908.87,42826.5L22860.29,43046.47L22839.99,43452.61L22813.23,43599.65L22861.38,43763.28L22947.51,43909.03L23002.96,44139.84L23187.34,44360.29L23252.19,44528.53L23360.87,44673.24L23655.82,44751.04L23770.63,44873.48L24014.26,44791.72L24226.08,44762.14L24434.07,44709.46L24608.92,44659.14L24785.59,44539.2L24851.78,44367.24L24874.59,44118.44L24922.61,44031.54L25110.74,43953.55L25404.48,43884.36L25650.44,43894.76L25818.92,43869.47L25885.56,43932.75L25876.14,44076.15L25726.86,44252.5L25660.82,44432.42L25712.01,44483.76L25670.4,44610.95L25600.78,44839.72L25530.37,44764.54L25472.21,44769.42L25419.41,44773.28L25319.9,44949.77L25269.48,44915.22L25235.86,44928.67L25238.03,44971.62L24981.13,44968.41L24721.8,44968.91L24721.59,45132.91L24596.13,45133.63L24699.54,45230.6L24802.27,45297.63L24833.1,45360.44L24878.09,45378.01L24870.98,45476.53L24514.46,45477.4L24380.76,45712.55L24420.22,45766.33L24387.99,45833.74L24381.18,45917.39L24066.82,45607.66L23923.56,45513.93L23696.76,45438.53L23541.6,45459.55L23318.51,45568.23L23178.49,45596.68L22982.34,45520.6L22774.16,45465.62L22514.53,45332.83L22306.28,45292.21L21991.81,45157.21L21759.42,45018.07L21689.3,44940.17L21533.85,44922.75L21249.72,44830.22L21134.02,44696.55L20835.55,44529.78L20696.38,44343.79L20630.17,44199.56L20722.84,44170.61L20694.26,44085.94L20758.12,44008.79L20759.5,43905.72L20665.79,43771.53L20640.72,43652.25L20547.58,43500.49L20302.78,43199.91L20023.49,42962.1L19888.36,42771.25L19649.94,42645.72L19598.86,42570.41L19641.21,42379.18L19499.6,42306.75L19335.63,42155.36L19266.38,41936.82L19116.97,41911.25L18955.66,41745.23L18825.49,41591.16L18813.38,41491.82L18664.0,41250.75L18565.61,41004.12L18569.81,40879.67L18368.92,40750.63L18276.18,40764.83L18117.65,40674.93L18073.14,40807.35L18119.1,40963.11L18146.14,41205.3L18241.4,41337.47L18447.53,41557.11L18493.32,41631.84L18535.56,41654.47L18572.21,41763.13L18621.58,41758.74L18677.34,41961.84L18761.69,42041.62L18820.85,42152.36L18995.42,42310.9L19087.59,42598.88L19170.05,42733.69L19247.22,42877.39L19262.49,43038.47L19396.43,43048.54L19507.82,43186.74L19608.58,43322.08L19601.84,43376.23L19484.94,43487.07L19435.72,43485.62L19362.48,43302.01L19180.69,43129.07L18980.4,42981.79L18838.32,42904.19L18847.5,42679.73L18805.36,42512.62L18672.97,42416.69L18482.04,42278.13L18445.35,42318.16L18375.3,42237.08L18203.96,42161.61L18040.24,41979.89L18060.49,41956.2L18174.9,41974.0L18277.96,41856.57L18288.33,41714.2L18074.49,41487.8L17911.49,41399.5L17809.07,41199.48L17706.01,40988.08L17577.35,40728.41L17464.51,40433.47Z",[0.2158626,0.4315369],2],["Uruguay",[0.3377026,0.5877768,0.3521956,0.6037416],"M33993.02,58811.93L34173.33,58777.68L34451.88,59027.0L34555.14,59017.56L34840.99,59225.55L35058.9,59406.14L35219.56,59629.97L35097.07,59787.01L35173.98,59975.65L35053.77,60186.42L34740.04,60374.16L34534.97,60306.47L34384.64,60342.73L34127.87,60197.75L33939.48,60208.56L33770.26,60022.83L33791.77,59807.33L33852.04,59733.47L33849.32,59405.25L33923.63,59070.24L33993.02,58811.93Z",[0.3445363,0.5970716],4],["Brazil",[0.2944799,0.4854116,0.4035278,0.5997565],"M35173.98,59975.65L35097.07,59787.01L35219.56,59629.97L35058.9,59406.14L34840.99,59225.55L34555.14,59017.56L34451.88,59027.0L34173.33,58777.68L33993.02,58811.93L34363.64,58376.59L34677.14,58070.1L34863.69,57942.39L35097.57,57770.21L35103.24,57522.28L34963.88,57344.13L34826.31,57403.17L34880.85,57225.65L34918.48,57044.58L34918.62,56877.03L34818.66,56821.89L34714.47,56871.02L34610.9,56857.54L34578.43,56740.71L34552.59,56463.94L34500.57,56374.13L34312.97,56292.92L34199.58,56351.68L33906.35,56294.08L33924.81,55889.04L33842.67,55724.2L33929.5,55663.07L33902.78,55494.91L33978.89,55366.05L34028.23,55135.24L33962.62,54953.79L33810.89,54872.05L33781.1,54757.39L33821.88,54589.99L33289.34,54578.05L33182.51,54242.11L33263.57,54237.31L33259.91,54113.37L33205.78,54029.6L33193.53,53864.07L33032.19,53779.3L32857.44,53782.1L32742.48,53699.19L32554.71,53642.69L32445.42,53536.25L32134.35,53489.28L31832.7,53234.9L31855.03,53045.04L31820.88,52936.37L31850.43,52724.88L31486.97,52772.62L31340.61,52878.57L31097.72,52993.06L31035.76,53078.61L30892.73,53084.8L30686.2,53060.84L30529.51,53109.59L30403.14,53077.09L30421.7,52648.28L30193.77,52814.4L29948.64,52807.11L29843.6,52656.75L29659.25,52640.42L29717.95,52519.58L29563.59,52348.6L29447.99,52095.99L29521.28,52044.77L29520.98,51926.52L29688.88,51845.77L29661.19,51694.63L29732.08,51597.47L29752.24,51467.23L30069.89,51277.48L30297.54,51223.87L30334.79,51181.99L30585.1,51195.06L30709.97,50432.36L30716.53,50311.86L30673.04,50152.78L30549.82,50051.43L30551.23,49849.6L30707.67,49803.84L30763.21,49832.59L30772.6,49726.19L30609.83,49697.46L30606.4,49523.59L31147.62,49529.81L31239.5,49434.0L31316.67,49522.15L31370.82,49686.06L31423.24,49651.82L31576.18,49798.76L31792.15,49780.76L31845.91,49695.74L32052.5,49630.87L32166.86,49585.27L32199.14,49467.58L32397.56,49388.49L32382.54,49330.06L32147.22,49306.17L32108.66,49131.02L32119.86,48944.45L31995.54,48872.27L32047.59,48846.64L32253.24,48882.27L32474.11,48951.86L32554.3,48886.05L32754.05,48842.84L33064.75,48738.55L33166.34,48632.18L33129.56,48553.49L33273.98,48541.16L33338.62,48605.42L33302.5,48727.82L33397.94,48770.03L33461.66,48899.46L33384.61,48997.53L33340.41,49234.36L33411.51,49374.94L33431.65,49503.56L33602.54,49633.94L33738.89,49647.72L33769.59,49593.31L33857.38,49581.29L33983.06,49532.55L34073.38,49458.64L34227.03,49482.21L34294.61,49472.26L34445.64,49495.01L34470.67,49438.22L34424.07,49382.96L34451.86,49302.45L34563.96,49327.16L34695.11,49298.73L34854.24,49357.65L34975.54,49414.99L35061.52,49339.62L35123.66,49351.24L35161.54,49429.49L35294.54,49409.63L35400.99,49304.03L35486.29,49099.22L35650.61,48844.48L35745.24,48831.31L35813.95,48985.31L35969.76,49471.69L36118.31,49517.57L36125.81,49709.38L35916.87,49938.06L36003.27,50021.79L36494.29,50065.41L36504.31,50343.86L36715.29,50161.56L37064.84,50261.41L37526.19,50431.09L37661.77,50593.96L37616.23,50747.86L37939.22,50662.17L38479.82,50809.24L38894.82,50798.41L39305.45,51028.67L39660.21,51340.73L39874.18,51421.16L40111.72,51432.35L40212.39,51520.35L40306.66,51876.05L40352.78,52045.39L40242.16,52509.33L40100.84,52693.12L39709.3,53086.02L39532.33,53406.61L39326.7,53653.37L39257.25,53658.94L39179.65,53869.05L39199.36,54407.23L39121.92,54853.64L39092.41,55045.72L39004.58,55161.0L38955.33,55553.59L38673.68,55940.1L38626.46,56248.28L38401.62,56378.26L38336.59,56558.7L38034.8,56557.98L37597.83,56674.08L37402.18,56808.91L37091.09,56897.7L36764.17,57140.73L36529.04,57445.68L36488.61,57676.94L36534.8,57848.95L36482.91,58165.84L36419.87,58319.98L36225.74,58494.69L35917.54,59059.84L35673.27,59317.94L35484.42,59471.14L35357.75,59785.21L35173.98,59975.65Z",[0.3623349,0.53386],2],["Bolivia",[0.3066933,0.5272488,0.3402823,0.565294],"M30686.2,53060.84L30892.73,53084.8L31035.76,53078.61L31097.72,52993.06L31340.61,52878.57L31486.97,52772.62L31850.43,52724.88L31820.88,52936.37L31855.03,53045.04L31832.7,53234.9L32134.35,53489.28L32445.42,53536.25L32554.71,53642.69L32742.48,53699.19L32857.44,53782.1L33032.19,53779.3L33193.53,53864.07L33205.78,54029.6L33259.91,54113.37L33263.57,54237.31L33182.51,54242.11L33289.34,54578.05L33821.88,54589.99L33781.1,54757.39L33810.89,54872.05L33962.62,54953.79L34028.23,55135.24L33978.89,55366.05L33902.78,55494.91L33929.5,55663.07L33842.67,55724.2L33837.92,55633.05L33579.15,55482.22L33321.23,55478.05L32837.13,55563.8L32703.9,55824.05L32696.89,55983.87L32587.48,56341.73L32542.65,56277.54L32225.88,56265.16L32117.49,56506.85L31954.2,56289.79L31590.74,56216.85L31359.26,56488.12L31158.84,56529.4L31050.02,56115.84L30900.79,55782.23L30988.27,55496.4L30842.55,55371.87L30805.49,55160.37L30669.33,54961.81L30844.55,54648.23L30725.07,54405.23L30788.79,54308.33L30739.02,54201.64L30847.53,54058.17L30852.99,53814.53L30866.64,53613.92L30926.37,53517.54L30686.2,53060.84Z",[0.3205738,0.5469615],3],["Peru",[0.2738585,0.5001589,0.3092637,0.5518607],"M30585.1,51195.06L30334.79,51181.99L30297.54,51223.87L30069.89,51277.48L29752.24,51467.23L29732.08,51597.47L29661.19,51694.63L29688.88,51845.77L29520.98,51926.52L29521.28,52044.77L29447.99,52095.99L29563.59,52348.6L29717.95,52519.58L29659.25,52640.42L29843.6,52656.75L29948.64,52807.11L30193.77,52814.4L30421.7,52648.28L30403.14,53077.09L30529.51,53109.59L30686.2,53060.84L30926.37,53517.54L30866.64,53613.92L30852.99,53814.53L30847.53,54058.17L30739.02,54201.64L30788.79,54308.33L30725.07,54405.23L30844.55,54648.23L30669.33,54961.81L30594.88,55111.42L30452.06,55186.07L30173.54,55018.31L30149.43,54898.76L29598.74,54607.3L29100.59,54291.55L28886.33,54114.32L28771.26,53877.58L28816.88,53795.2L28581.61,53421.25L28307.74,52898.59L28045.29,52337.97L27931.69,52210.08L27844.28,52003.7L27628.48,51821.09L27430.56,51707.94L27520.46,51583.32L27385.85,51317.27L27472.31,51122.15L27693.73,50946.35L27726.66,51062.22L27647.42,51128.52L27654.93,51230.59L27769.75,51208.41L27881.95,51238.53L27998.53,51379.26L28155.58,51264.6L28208.14,51076.68L28378.36,50834.55L28712.39,50724.88L29015.28,50433.83L29101.74,50253.18L29062.99,50042.23L29137.05,50015.89L29321.78,50147.45L29410.45,50278.58L29539.03,50350.16L29702.67,50641.55L29909.5,50676.38L30062.57,50602.86L30162.88,50650.96L30329.59,50627.07L30542.3,50757.27L30363.14,51040.43L30446.1,51047.03L30585.1,51195.06Z",[0.2974996,0.5363585],2],["Colombia",[0.2805807,0.4651774,0.3142324,0.5119506],"M31423.24,49651.82L31370.82,49686.06L31316.67,49522.15L31239.5,49434.0L31147.62,49529.81L30606.4,49523.59L30609.83,49697.46L30772.6,49726.19L30763.21,49832.59L30707.67,49803.84L30551.23,49849.6L30549.82,50051.43L30673.04,50152.78L30716.53,50311.86L30709.97,50432.36L30585.1,51195.06L30446.1,51047.03L30363.14,51040.43L30542.3,50757.27L30329.59,50627.07L30162.88,50650.96L30062.57,50602.86L29909.5,50676.38L29702.67,50641.55L29539.03,50350.16L29410.45,50278.58L29321.78,50147.45L29137.05,50015.89L29062.99,50042.23L28944.04,49976.44L28807.69,49884.43L28728.78,49928.63L28493.06,49890.09L28425.39,49770.58L28373.59,49775.01L28095.76,49616.37L28058.07,49530.11L28161.71,49509.25L28149.41,49370.01L28214.55,49269.31L28352.35,49250.67L28469.32,49075.87L28575.64,48929.85L28473.26,48863.59L28525.67,48701.9L28462.99,48446.76L28522.55,48373.47L28478.71,48137.12L28366.23,47988.06L28401.83,47851.89L28491.36,47872.0L28543.73,47788.68L28479.24,47623.36L28512.96,47582.28L28656.48,47591.2L28864.89,47394.88L28979.28,47364.92L28982.03,47271.73L29033.22,47033.25L29192.53,46902.0L29367.57,46896.62L29389.66,46837.6L29607.01,46861.23L29825.6,46718.1L29933.83,46654.65L30068.31,46517.74L30166.72,46535.16L30239.59,46609.93L30185.67,46705.53L30007.24,46753.08L29936.78,46894.73L29829.26,46975.86L29748.53,47080.9L29714.55,47282.23L29637.51,47446.9L29780.91,47465.74L29816.53,47594.99L29877.82,47656.78L29899.75,47769.78L29866.76,47873.56L29876.53,47932.04L29944.9,47955.39L30011.06,48053.05L30368.27,48026.13L30529.64,48061.79L30725.14,48302.38L30837.41,48272.51L31037.49,48287.46L31195.81,48255.6L31294.04,48303.61L31244.02,48454.0L31182.03,48547.67L31160.27,48747.62L31216.16,48932.68L31295.12,49015.39L31304.67,49077.69L31163.91,49216.17L31264.7,49277.45L31338.53,49374.66L31423.24,49651.82Z",[0.2967379,0.4906248],2],["Panama",[0.2695395,0.473175,0.2854373,0.4798896],"M28512.96,47582.28L28479.24,47623.36L28543.73,47788.68L28491.36,47872.0L28401.83,47851.89L28366.23,47988.06L28273.63,47907.26L28214.12,47755.92L28282.75,47680.95L28212.37,47661.72L28160.52,47568.9L28022.14,47490.75L27900.59,47508.67L27844.28,47606.44L27732.09,47676.99L27671.48,47686.78L27644.25,47745.19L27776.75,47897.38L27700.92,47933.17L27660.79,47974.67L27531.56,47988.96L27483.46,47821.59L27447.3,47869.24L27355.69,47852.79L27299.64,47739.95L27185.71,47721.31L27113.63,47688.48L26994.42,47688.9L26985.84,47749.81L26953.95,47707.38L26968.56,47651.66L26991.73,47594.7L26980.93,47543.85L27022.45,47510.55L26964.68,47468.75L26963.09,47355.47L27070.5,47330.31L27170.24,47431.3L27164.56,47490.9L27275.4,47503.54L27301.62,47480.67L27377.98,47549.76L27514.64,47529.44L27632.81,47458.41L27801.5,47401.65L27896.3,47317.5L28049.67,47334.03L28039.32,47361.73L28194.2,47371.34L28317.8,47419.96L28408.47,47504.6L28512.96,47582.28Z",[0.2767997,0.4756782],4],["Costa Rica",[0.261273,0.4686404,0.270705,0.4770738],"M27070.5,47330.31L26963.09,47355.47L26964.68,47468.75L27022.45,47510.55L26980.93,47543.85L26991.73,47594.7L26968.56,47651.66L26953.95,47707.38L26803.21,47645.09L26746.81,47586.12L26778.8,47537.33L26768.71,47475.2L26691.7,47407.84L26582.39,47352.5L26486.77,47316.39L26468.51,47233.94L26395.65,47183.55L26413.51,47265.54L26358.08,47332.87L26294.59,47254.67L26205.34,47226.81L26167.38,47169.96L26168.97,47084.01L26205.75,46994.99L26127.3,46955.13L26190.96,46900.47L26232.82,46864.04L26415.83,46939.0L26479.7,46902.11L26567.8,46925.72L26613.84,46983.93L26695.82,47002.76L26762.33,46942.83L26832.69,47096.4L26940.09,47209.99L27070.5,47330.31Z",[0.2664502,0.4718965],5],["Nicaragua",[0.2564764,0.4578023,0.2690355,0.4700276],"M26762.33,46942.83L26695.82,47002.76L26613.84,46983.93L26567.8,46925.72L26479.7,46902.11L26415.83,46939.0L26232.82,46864.04L26190.96,46900.47L26094.86,46811.26L25965.04,46696.85L25903.89,46601.13L25786.8,46511.78L25647.64,46383.18L25678.48,46339.1L25724.34,46382.01L25745.37,46361.87L25831.73,46350.15L25866.51,46284.99L25907.27,46282.46L25901.36,46141.97L25966.47,46135.21L26024.4,46137.25L26084.37,46060.89L26166.31,46118.74L26194.82,46083.25L26246.0,46049.2L26342.95,45970.3L26347.57,45911.25L26374.23,45913.74L26409.86,45845.12L26438.88,45836.77L26486.23,45880.65L26541.85,45893.62L26603.24,45857.11L26673.41,45856.92L26769.84,45819.38L26808.34,45780.23L26903.55,45786.1L26879.66,45813.69L26865.51,45877.83L26893.85,45982.82L26829.86,46080.39L26800.05,46195.47L26791.05,46321.27L26805.97,46394.75L26812.97,46522.92L26770.53,46550.86L26744.55,46672.37L26763.65,46747.3L26706.81,46819.79L26719.74,46896.33L26762.33,46942.83Z",[0.2636963,0.4645132],5],["Honduras",[0.2517963,0.4549508,0.2690355,0.4636187],"M26903.55,45786.1L26808.34,45780.23L26769.84,45819.38L26673.41,45856.92L26603.24,45857.11L26541.85,45893.62L26486.23,45880.65L26438.88,45836.77L26409.86,45845.12L26374.23,45913.74L26347.57,45911.25L26342.95,45970.3L26246.0,46049.2L26194.82,46083.25L26166.31,46118.74L26084.37,46060.89L26024.4,46137.25L25966.47,46135.21L25901.36,46141.97L25907.27,46282.46L25866.51,46284.99L25831.73,46350.15L25745.37,46361.87L25697.39,46272.63L25613.02,46247.81L25632.36,46133.33L25594.58,46102.36L25537.4,46081.95L25415.56,46116.05L25405.21,46077.51L25321.37,46031.59L25261.52,45974.41L25179.63,45950.29L25237.35,45877.43L25215.22,45821.05L25234.77,45765.8L25366.48,45685.25L25493.05,45575.27L25521.9,45586.54L25582.83,45535.79L25662.31,45531.65L25688.08,45555.19L25731.18,45540.85L25860.22,45566.9L25988.63,45559.36L26077.99,45527.42L26110.57,45495.08L26199.08,45510.03L26265.55,45529.64L26338.21,45522.88L26393.41,45497.82L26520.28,45537.88L26564.37,45544.25L26649.15,45598.2L26729.45,45662.83L26830.45,45706.95L26903.55,45786.1Z",[0.2586455,0.4584389],5],["El Salvador",[0.2497346,0.4595029,0.2563236,0.4631501],"M25179.63,45950.29L25261.52,45974.41L25321.37,46031.59L25405.21,46077.51L25415.56,46116.05L25537.4,46081.95L25594.58,46102.36L25632.36,46133.33L25613.02,46247.81L25582.19,46315.01L25421.31,46310.75L25321.33,46283.42L25206.46,46226.66L25052.11,46208.92L24973.46,46147.55L24982.03,46105.61L25077.24,46033.39L25129.38,46001.7L25114.63,45967.94L25179.63,45950.29Z",[0.253083,0.4616184],6],["Guatemala",[0.2438076,0.4496841,0.2549305,0.4614755],"M24381.18,45917.39L24387.99,45833.74L24420.22,45766.33L24380.76,45712.55L24514.46,45477.4L24870.98,45476.53L24878.09,45378.01L24833.1,45360.44L24802.27,45297.63L24699.54,45230.6L24596.13,45133.63L24721.59,45132.91L24721.8,44968.91L24981.13,44968.41L25238.03,44971.62L25235.89,45202.4L25214.13,45529.3L25297.05,45529.2L25387.62,45581.42L25411.57,45538.41L25493.05,45575.27L25366.48,45685.25L25234.77,45765.8L25215.22,45821.05L25237.35,45877.43L25179.63,45950.29L25114.63,45967.94L25129.38,46001.7L25077.24,46033.39L24982.03,46105.61L24973.46,46147.55L24830.94,46097.65L24657.66,46092.48L24530.63,46035.68L24381.18,45917.39Z",[0.2486191,0.4579004],3],["Belize",[0.2521413,0.4476942,0.2552589,0.455293],"M25238.03,44971.62L25235.86,44928.67L25269.48,44915.22L25319.9,44949.77L25419.41,44773.28L25472.21,44769.42L25473.24,44812.38L25525.89,44813.72L25521.26,44893.26L25476.29,45019.5L25500.59,45064.56L25471.49,45168.66L25489.02,45196.45L25456.83,45343.05L25402.27,45419.87L25352.1,45429.09L25297.05,45529.2L25214.13,45529.3L25235.89,45202.4L25238.03,44971.62Z",[0.2535751,0.451482],6],["Venezuela",[0.2963751,0.4659592,0.3340048,0.4979876],"M33129.56,48553.49L33166.34,48632.18L33064.75,48738.55L32754.05,48842.84L32554.3,48886.05L32474.11,48951.86L32253.24,48882.27L32047.59,48846.64L31995.54,48872.27L32119.86,48944.45L32108.66,49131.02L32147.22,49306.17L32382.54,49330.06L32397.56,49388.49L32199.14,49467.58L32166.86,49585.27L32052.5,49630.87L31845.91,49695.74L31792.15,49780.76L31576.18,49798.76L31423.24,49651.82L31338.53,49374.66L31264.7,49277.45L31163.91,49216.17L31304.67,49077.69L31295.12,49015.39L31216.16,48932.68L31160.27,48747.62L31182.03,48547.67L31244.02,48454.0L31294.04,48303.61L31195.81,48255.6L31037.49,48287.46L30837.41,48272.51L30725.14,48302.38L30529.64,48061.79L30368.27,48026.13L30011.06,48053.05L29944.9,47955.39L29876.53,47932.04L29866.76,47873.56L29899.75,47769.78L29877.82,47656.78L29816.53,47594.99L29780.91,47465.74L29637.51,47446.9L29714.55,47282.23L29748.53,47080.9L29829.26,46975.86L29936.78,46894.73L30007.24,46753.08L30185.67,46705.53L30177.78,46772.55L30014.71,46805.63L30105.31,46934.14L30101.93,47081.98L29979.4,47245.9L30084.54,47469.33L30204.29,47451.06L30266.67,47247.49L30180.53,47148.21L30166.49,46934.28L30512.42,46819.18L30473.93,46685.51L30571.32,46595.92L30671.03,46795.34L30865.83,46799.94L31046.31,46957.82L31057.19,47051.43L31306.6,47053.91L31603.37,47024.87L31762.43,47151.36L31974.87,47186.23L32130.7,47098.05L32133.89,47026.91L32477.97,47009.86L32810.85,47005.93L32574.97,47089.39L32669.86,47222.62L32892.01,47243.81L33102.61,47382.35L33146.87,47607.66L33291.64,47601.32L33400.48,47667.52L33180.39,47832.33L33156.12,47934.5L33251.2,48038.41L33182.22,48090.83L33011.3,48135.73L33016.83,48264.82L32941.58,48341.71L33129.56,48553.49Z",[0.3205573,0.4799962],3],["Guyana",[0.3294158,0.4766752,0.3429462,0.4964772],"M34294.61,49472.26L34227.03,49482.21L34073.38,49458.64L33983.06,49532.55L33857.38,49581.29L33769.59,49593.31L33738.89,49647.72L33602.54,49633.94L33431.65,49503.56L33411.51,49374.94L33340.41,49234.36L33384.61,48997.53L33461.66,48899.46L33397.94,48770.03L33302.5,48727.82L33338.62,48605.42L33273.98,48541.16L33129.56,48553.49L32941.58,48341.71L33016.83,48264.82L33011.3,48135.73L33182.22,48090.83L33251.2,48038.41L33156.12,47934.5L33180.39,47832.33L33400.48,47667.52L33582.87,47770.75L33754.73,47953.36L33762.53,48097.49L33867.19,48104.12L34016.05,48240.52L34125.71,48337.78L34081.32,48588.83L33912.7,48661.58L33927.72,48727.31L33876.47,48871.04L33999.56,49073.18L34088.49,49073.51L34124.97,49230.55L34294.61,49472.26Z",[0.3362704,0.4857468],4],["Suriname",[0.3387647,0.4832321,0.3501165,0.4949501],"M34854.24,49357.65L34695.11,49298.73L34563.96,49327.16L34451.86,49302.45L34424.07,49382.96L34470.67,49438.22L34445.64,49495.01L34294.61,49472.26L34124.97,49230.55L34088.49,49073.51L33999.56,49073.18L33876.47,48871.04L33927.72,48727.31L33912.7,48661.58L34081.32,48588.83L34125.71,48337.78L34458.52,48393.7L34488.39,48343.37L34712.99,48323.21L35011.65,48398.26L34867.05,48638.13L34889.02,48828.77L34998.07,48993.76L34949.52,49113.49L34925.08,49240.71L34854.24,49357.65Z",[0.3446918,0.4884789],4],["France",[0.3485424,0.334121,0.5265556,0.4942949],"M35650.61,48844.48L35486.29,49099.22L35400.99,49304.03L35294.54,49409.63L35161.54,49429.49L35123.66,49351.24L35061.52,49339.62L34975.54,49414.99L34854.24,49357.65L34925.08,49240.71L34949.52,49113.49L34998.07,48993.76L34889.02,48828.77L34867.05,48638.13L35011.65,48398.26L35105.99,48428.97L35310.52,48495.03L35604.63,48730.39L35650.61,48844.48Z M51718.42,34144.91L51849.51,34256.53L52249.8,34334.68L52109.35,34622.75L52074.1,34918.38L51997.83,34988.66L51871.27,34950.82L51880.2,35055.12L51677.05,35284.03L51672.95,35466.74L51805.58,35403.69L51901.0,35579.72L51889.54,35692.4L51971.29,35841.27L51874.99,35961.3L51946.54,36263.38L52097.11,36312.53L52065.33,36479.89L51813.68,36695.92L51265.82,36592.64L50861.23,36716.35L50829.44,36944.23L50507.44,36993.0L50194.89,36822.38L50093.9,36904.08L49582.56,36732.01L49471.85,36583.79L49615.49,36353.24L49668.39,35570.21L49381.74,35146.39L49176.87,34939.08L48752.35,34780.13L48724.35,34475.52L49084.5,34383.79L49550.97,34492.23L49462.92,34010.91L49725.15,34194.61L50371.88,33859.45L50455.28,33501.31L50698.21,33412.1L50738.45,33567.23L50867.57,33574.47L50996.72,33750.05L51190.56,33954.41L51333.12,33920.8L51576.13,34116.82L51638.27,34153.94L51718.42,34144.91Z M52429.45,36885.75L52608.33,36741.14L52655.56,37064.64L52563.82,37352.33L52437.7,37276.84L52373.39,37025.63L52429.45,36885.75Z",[0.5070897,0.3529605],2],["Ecuador",[0.2750895,0.4961637,0.2910174,0.5137926],"M29062.99,50042.23L29101.74,50253.18L29015.28,50433.83L28712.39,50724.88L28378.36,50834.55L28208.14,51076.68L28155.58,51264.6L27998.53,51379.26L27881.95,51238.53L27769.75,51208.41L27654.93,51230.59L27647.42,51128.52L27726.66,51062.22L27693.73,50946.35L27841.59,50738.46L27781.51,50617.04L27675.34,50746.15L27508.95,50624.31L27565.33,50545.95L27518.43,50293.75L27615.73,50251.86L27666.85,50078.81L27771.97,49899.9L27752.61,49786.54L27904.79,49726.95L28095.76,49616.37L28373.59,49775.01L28425.39,49770.58L28493.06,49890.09L28728.78,49928.63L28807.69,49884.43L28944.04,49976.44L29062.99,50042.23Z",[0.2828101,0.5034977],3],["Puerto Rico",[0.3132155,0.4476338,0.3178028,0.4493127],"M31588.21,44765.09L31730.19,44790.89L31780.28,44849.02L31709.12,44922.7L31500.02,44920.97L31337.73,44931.27L31321.55,44806.18L31360.92,44763.38L31588.21,44765.09Z",[0.3153304,0.4484708],5],["Jamaica",[0.2823952,0.4476232,0.2883343,0.4500289],"M28452.89,44772.19L28639.83,44798.45L28787.4,44868.71L28833.43,44948.7L28638.18,44954.13L28553.79,45002.89L28398.33,44956.07L28239.52,44849.62L28272.85,44782.73L28389.62,44762.32L28452.89,44772.19Z",[0.2852256,0.448756],4],["Cuba",[0.2639586,0.4337531,0.2939499,0.4437076],"M27147.74,43375.31L27387.65,43396.87L27605.9,43400.28L27866.8,43503.03L27977.36,43613.17L28236.82,43579.22L28335.2,43649.81L28570.44,43835.32L28743.38,43969.92L28834.83,43965.82L29000.49,44026.55L28980.26,44110.25L29185.03,44122.48L29394.99,44243.85L29362.04,44313.17L29177.33,44350.69L28990.37,44365.36L28798.98,44341.98L28401.26,44370.76L28587.47,44205.71L28474.26,44128.66L28295.2,44108.81L28199.21,44022.98L28133.37,43853.17L27976.39,43864.8L27717.37,43784.64L27634.02,43721.83L27271.96,43675.36L27175.0,43616.81L27279.17,43541.68L27006.7,43526.27L26807.09,43682.42L26692.0,43686.61L26652.18,43759.72L26514.71,43792.45L26395.86,43764.08L26542.48,43671.49L26602.68,43563.1L26728.27,43496.16L26870.13,43437.39L27080.43,43408.5L27147.74,43375.31Z",[0.2834004,0.43932],3],["Zimbabwe",[0.5701784,0.543613,0.5912496,0.5634851],"M58664.28,56342.48L58516.63,56312.49L58423.02,56348.51L58288.62,56297.69L58175.61,56294.43L57998.52,56159.18L57783.71,56113.34L57702.01,55924.43L57701.32,55819.7L57582.36,55787.82L57268.0,55463.44L57180.66,55293.43L57124.77,55241.14L57017.84,55007.44L57328.32,55039.39L57418.55,55073.01L57512.34,55066.24L57666.18,54877.62L57907.75,54638.88L58007.19,54616.1L58040.96,54515.8L58199.12,54400.77L58409.52,54361.3L58427.49,54468.94L58659.18,54463.19L58787.92,54524.17L58847.79,54595.74L58980.07,54616.77L59124.34,54709.89L59124.96,55078.22L59070.8,55281.01L59058.89,55500.62L59103.53,55587.94L59072.15,55761.98L59030.19,55788.94L58956.94,56003.18L58664.28,56342.48Z",[0.5831262,0.553513],3],["Botswana",[0.5552652,0.5498566,0.5817561,0.5774065],"M58175.61,56294.43L57782.57,56515.78L57533.17,56741.41L57440.67,56943.89L57357.15,57058.49L57206.01,57082.96L57157.18,57229.53L57129.07,57325.41L56951.44,57397.13L56725.35,57381.89L56592.66,57295.67L56475.58,57258.35L56340.08,57329.61L56272.09,57477.32L56140.55,57570.39L56001.64,57708.91L55802.67,57740.65L55740.69,57631.53L55766.28,57442.94L55601.59,57150.77L55526.6,57104.8L55526.52,56221.89L55800.32,56211.47L55808.51,55158.06L56015.29,55148.38L56443.57,55046.1L56549.72,55166.55L56727.05,55052.03L56811.31,55051.38L56967.9,54985.66L57017.84,55007.44L57124.77,55241.14L57180.66,55293.43L57268.0,55463.44L57582.36,55787.82L57701.32,55819.7L57702.01,55924.43L57783.71,56113.34L57998.52,56159.18L58175.61,56294.43Z",[0.5671645,0.5629782],4],["Namibia",[0.532595,0.5477604,0.569679,0.5843776],"M55526.6,57104.8L55526.32,58252.61L55278.37,58414.57L55129.14,58437.76L54954.49,58377.74L54829.86,58354.63L54783.04,58219.4L54673.34,58133.09L54540.27,58289.15L54333.84,58051.04L54225.13,57822.43L54163.81,57519.96L54095.34,57296.53L54002.26,56825.97L53996.03,56464.25L53960.48,56300.39L53852.4,56176.99L53709.03,55930.68L53563.01,55575.43L53502.38,55390.58L53276.37,55104.53L53259.5,54880.83L53393.18,54825.52L53559.47,54776.04L53739.54,54784.71L53905.14,54916.19L53947.14,54895.74L55073.14,54883.18L55265.61,55022.77L55938.1,55064.08L56448.62,54945.24L56676.07,54879.08L56856.21,54895.83L56965.82,54961.47L56967.9,54985.66L56811.31,55051.38L56727.05,55052.03L56549.72,55166.55L56443.57,55046.1L56015.29,55148.38L55808.51,55158.06L55800.32,56211.47L55526.52,56221.89L55526.6,57104.8Z",[0.5475227,0.5584232],3],["Senegal",[0.4510415,0.4532349,0.4681447,0.4654766],"M45357.3,46187.68L45242.75,45964.81L45104.15,45862.63L45226.34,45808.06L45360.92,45605.9L45426.92,45457.6L45522.03,45364.81L45660.09,45389.81L45795.63,45326.68L45950.74,45323.49L46083.47,45408.64L46267.85,45485.26L46435.93,45697.51L46619.24,45895.0L46631.98,46073.34L46686.75,46237.07L46790.72,46317.23L46814.47,46427.45L46801.68,46516.12L46761.58,46532.16L46610.12,46509.67L46589.28,46541.3L46528.04,46547.66L46328.38,46478.31L46194.31,46475.38L45680.98,46463.42L45606.51,46495.47L45514.52,46486.31L45367.37,46532.66L45321.8,46314.33L45574.64,46320.35L45641.39,46280.38L45691.16,46278.04L45794.12,46212.1L45913.28,46272.43L46033.97,46277.46L46154.18,46213.37L46098.06,46130.75L46006.47,46178.9L45920.27,46177.56L45810.63,46107.17L45722.56,46111.79L45659.83,46179.5L45357.3,46187.68Z",[0.4589484,0.4574517],3],["Mali",[0.4661924,0.4283189,0.5118617,0.4718083],"M46801.68,46516.12L46814.47,46427.45L46790.72,46317.23L46686.75,46237.07L46631.98,46073.34L46619.24,45895.0L46712.72,45842.65L46759.42,45673.16L46847.47,45666.52L47041.45,45746.72L47198.1,45689.79L47305.48,45708.91L47347.16,45644.84L48461.74,45640.46L48523.53,45438.28L48475.41,45402.62L48341.35,44138.24L48207.28,42837.4L48632.41,42831.89L49569.43,43494.79L50506.45,44147.15L50572.5,44286.0L50745.44,44370.54L50874.07,44418.55L50877.26,44605.89L51185.39,44577.11L51186.17,45249.83L51034.28,45443.36L51010.63,45621.31L50763.89,45667.02L50384.87,45691.79L50282.16,45794.05L50104.14,45805.35L49926.04,45806.67L49856.71,45751.49L49703.79,45792.43L49444.16,45911.59L49391.16,46001.24L49175.64,46129.59L49137.86,46203.02L49021.44,46261.17L48887.11,46222.67L48811.0,46292.34L48770.23,46487.77L48549.74,46723.24L48556.15,46819.27L48480.4,46939.29L48498.79,47103.38L48384.19,47145.22L48319.32,47180.83L48276.33,47060.07L48196.12,47091.92L48148.21,47086.41L48097.08,47168.8L47882.57,47166.47L47805.67,47124.09L47769.46,47149.74L47684.62,47068.33L47699.35,46984.17L47664.64,46951.17L47605.47,46979.0L47616.3,46886.94L47673.25,46814.03L47559.42,46695.24L47526.32,46616.93L47464.59,46554.49L47409.0,46547.04L47342.25,46586.84L47252.5,46624.85L47176.33,46686.29L47057.44,46663.61L46980.32,46591.49L46934.29,46582.01L46861.79,46619.88L46817.73,46620.2L46801.68,46516.12Z",[0.4943376,0.4471294],3],["Mauritania",[0.4526016,0.4208234,0.4863241,0.45895],"M45260.16,44031.57L45320.78,43932.21L46408.58,43934.07L46355.9,43501.25L46423.83,43346.23L46684.1,43319.07L46675.16,42536.92L47586.86,42553.07L47587.67,42082.34L48632.41,42831.89L48207.28,42837.4L48341.35,44138.24L48475.41,45402.62L48523.53,45438.28L48461.74,45640.46L47347.16,45644.84L47305.48,45708.91L47198.1,45689.79L47041.45,45746.72L46847.47,45666.52L46759.42,45673.16L46712.72,45842.65L46619.24,45895.0L46435.93,45697.51L46267.85,45485.26L46083.47,45408.64L45950.74,45323.49L45795.63,45326.68L45660.09,45389.81L45522.03,45364.81L45426.92,45457.6L45402.86,45301.57L45480.4,45158.41L45514.9,44883.97L45484.2,44594.32L45450.65,44447.98L45478.38,44300.7L45406.58,44159.89L45260.16,44031.57Z",[0.4729436,0.4444997],3],["Benin",[0.5021454,0.4657508,0.5105475,0.4829057],"M50747.69,48257.97L50518.12,48290.57L50449.71,48097.7L50462.36,47453.48L50406.4,47395.5L50395.85,47257.25L50299.39,47158.47L50214.54,47075.12L50249.88,46926.25L50345.41,46894.22L50401.99,46770.36L50537.77,46743.87L50598.47,46659.02L50691.71,46575.81L50791.29,46575.08L51003.11,46738.47L50992.28,46832.65L51054.75,47000.53L51000.02,47114.27L51029.29,47190.18L50894.54,47364.66L50808.97,47450.95L50756.61,47628.26L50763.63,47806.78L50747.69,48257.97Z",[0.5065334,0.4711636],5],["Niger",[0.5008212,0.4328969,0.5441757,0.4673847],"M54125.36,43473.61L54193.58,43939.6L54297.52,44017.08L54301.99,44111.64L54417.57,44213.34L54357.15,44340.72L54250.12,44936.7L54235.48,45315.08L53881.16,45587.78L53761.22,45966.64L53876.86,46072.77L53876.24,46256.67L54054.38,46263.24L54026.61,46397.57L53948.2,46413.91L53939.26,46504.55L53887.6,46510.84L53699.64,46198.71L53634.44,46187.34L53417.24,46346.9L53202.17,46263.65L53052.66,46246.99L52972.51,46287.07L52809.67,46278.42L52645.81,46399.94L52504.15,46406.9L52167.96,46259.5L52036.32,46329.55L51894.57,46324.68L51790.4,46216.88L51511.96,46110.2L51213.43,46144.08L51141.1,46205.89L51102.02,46370.01L51022.4,46484.85L51003.11,46738.47L50791.29,46575.08L50691.71,46575.81L50598.47,46659.02L50604.75,46464.32L50284.47,46399.73L50275.85,46261.72L50119.42,46075.05L50082.12,45944.52L50104.14,45805.35L50282.16,45794.05L50384.87,45691.79L50763.89,45667.02L51010.63,45621.31L51034.28,45443.36L51186.17,45249.83L51185.39,44577.11L51577.1,44445.8L52381.36,43862.87L53333.2,43289.69L53772.62,43420.05L53928.85,43585.5L54125.36,43473.61Z",[0.526401,0.4507716],3],["Nigeria",[0.5074769,0.461102,0.5404922,0.4882098],"M50747.69,48257.97L50763.63,47806.78L50756.61,47628.26L50808.97,47450.95L50894.54,47364.66L51029.29,47190.18L51000.02,47114.27L51054.75,47000.53L50992.28,46832.65L51003.11,46738.47L51022.4,46484.85L51102.02,46370.01L51141.1,46205.89L51213.43,46144.08L51511.96,46110.2L51790.4,46216.88L51894.57,46324.68L52036.32,46329.55L52167.96,46259.5L52504.15,46406.9L52645.81,46399.94L52809.67,46278.42L52972.51,46287.07L53052.66,46246.99L53202.17,46263.65L53417.24,46346.9L53634.44,46187.34L53699.64,46198.71L53887.6,46510.84L53939.26,46504.55L54049.22,46617.78L54018.94,46669.07L54004.27,46763.37L53770.26,46982.48L53696.85,47162.77L53657.67,47309.32L53598.74,47372.09L53542.69,47569.0L53394.13,47684.7L53351.1,47826.66L53288.7,47939.53L53262.72,48055.91L53071.89,48150.17L52915.94,48035.21L52810.63,48039.85L52645.2,48203.56L52564.77,48206.08L52432.65,48475.54L52361.19,48672.91L52072.81,48773.2L51967.39,48758.55L51860.58,48820.98L51638.38,48814.89L51489.67,48640.58L51398.21,48438.67L51201.56,48254.66L50992.83,48258.12L50747.69,48257.97Z",[0.5208423,0.4736589],2],["Cameroon",[0.52358,0.4639757,0.5444801,0.4952002],"M54026.61,46397.57L54137.04,46579.79L54155.6,46768.13L54145.43,46956.25L54296.63,47212.99L54141.49,47210.23L54063.11,47230.31L53936.52,47201.98L53876.17,47335.0L54040.13,47499.26L54161.11,47546.98L54200.24,47663.27L54287.8,47856.66L54244.29,47932.56L54104.6,48216.14L54037.93,48266.87L54016.5,48483.33L54044.15,48600.81L54021.77,48683.89L54153.04,48829.39L54176.73,48929.37L54279.28,49073.0L54406.31,49162.52L54418.72,49289.38L54448.01,49369.94L54428.03,49520.02L54207.32,49454.33L53982.73,49380.99L53632.17,49370.09L53597.59,49354.93L53433.16,49390.74L53264.35,49353.5L53132.35,49371.77L52680.32,49365.42L52720.89,49145.87L52612.32,48961.9L52485.59,48914.68L52429.15,48789.89L52358.0,48749.93L52361.19,48672.91L52432.65,48475.54L52564.77,48206.08L52645.2,48203.56L52810.63,48039.85L52915.94,48035.21L53071.89,48150.17L53262.72,48055.91L53288.7,47939.53L53351.1,47826.66L53394.13,47684.7L53542.69,47569.0L53598.74,47372.09L53657.67,47309.32L53696.85,47162.77L53770.26,46982.48L54004.27,46763.37L54018.94,46669.07L54049.22,46617.78L53939.26,46504.55L53948.2,46413.91L54026.61,46397.57Z",[0.5346486,0.4872502],3],["Togo",[0.4998617,0.4692021,0.5051812,0.4835015],"M50249.88,46926.25L50214.54,47075.12L50299.39,47158.47L50395.85,47257.25L50406.4,47395.5L50462.36,47453.48L50449.71,48097.7L50518.12,48290.57L50294.48,48350.15L50232.48,48252.06L50158.44,48074.67L50136.38,47935.42L50197.79,47682.84L50128.11,47580.39L50101.64,47358.79L50102.11,47154.06L49986.17,47008.39L50006.61,46920.21L50249.88,46926.25Z",[0.5029392,0.4754386],6],["Ghana",[0.4909879,0.4689767,0.5029448,0.4869006],"M50006.61,46920.21L49986.17,47008.39L50102.11,47154.06L50101.64,47358.79L50128.11,47580.39L50197.79,47682.84L50136.38,47935.42L50158.44,48074.67L50232.48,48252.06L50294.48,48350.15L49858.99,48513.55L49704.55,48609.19L49454.25,48690.06L49206.63,48610.89L49219.25,48500.83L49098.79,48260.3L49171.23,47944.39L49288.28,47708.9L49214.58,47308.8L49176.7,47096.43L49183.22,46936.06L49665.73,46922.72L49788.45,46943.34L49878.14,46897.67L50006.61,46920.21Z",[0.4971196,0.478497],3],["Ivory Coast",[0.4761031,0.4706007,0.4928828,0.4879377],"M47769.46,47149.74L47805.67,47124.09L47882.57,47166.47L48097.08,47168.8L48148.21,47086.41L48196.12,47091.92L48276.33,47060.07L48319.32,47180.83L48384.19,47145.22L48498.79,47103.38L48623.71,47164.93L48672.25,47258.21L48797.15,47317.72L48894.32,47246.83L49024.47,47236.12L49214.58,47308.8L49288.28,47708.9L49171.23,47944.39L49098.79,48260.3L49219.25,48500.83L49206.63,48610.89L49080.25,48613.72L48886.44,48559.2L48708.36,48562.42L48379.31,48611.1L48186.45,48691.56L47911.41,48793.77L47857.73,48786.45L47879.06,48556.87L47905.63,48521.95L47897.18,48412.0L47779.53,48295.03L47691.29,48276.35L47610.31,48199.63L47670.71,48075.38L47642.93,47940.05L47655.75,47858.56L47699.8,47858.24L47716.17,47735.92L47694.71,47681.72L47721.25,47642.69L47824.42,47608.92L47755.8,47383.79L47691.77,47267.36L47714.07,47171.61L47769.46,47149.74Z",[0.4845316,0.479131],3],["Guinea",[0.4579714,0.4647538,0.4782442,0.4796418],"M46194.31,46475.38L46328.38,46478.31L46528.04,46547.66L46589.28,46541.3L46610.12,46509.67L46761.58,46532.16L46801.68,46516.12L46817.73,46620.2L46861.79,46619.88L46934.29,46582.01L46980.32,46591.49L47057.44,46663.61L47176.33,46686.29L47252.5,46624.85L47342.25,46586.84L47409.0,46547.04L47464.59,46554.49L47526.32,46616.93L47559.42,46695.24L47673.25,46814.03L47616.3,46886.94L47605.47,46979.0L47664.64,46951.17L47699.35,46984.17L47684.62,47068.33L47769.46,47149.74L47714.07,47171.61L47691.77,47267.36L47755.8,47383.79L47824.42,47608.92L47721.25,47642.69L47694.71,47681.72L47716.17,47735.92L47699.8,47858.24L47655.75,47858.56L47577.19,47851.37L47520.54,47964.18L47442.0,47962.82L47387.96,47903.15L47406.31,47790.57L47290.18,47618.65L47217.62,47650.26L47158.31,47656.52L47081.81,47672.61L47084.91,47569.63L47040.34,47496.07L47049.33,47414.28L46989.12,47295.9L46911.81,47195.07L46689.65,47194.76L46624.91,47247.89L46548.35,47254.3L46500.91,47315.08L46468.9,47393.22L46320.4,47516.92L46198.57,47350.42L46090.54,47240.11L46019.42,47203.58L45950.08,47147.5L45918.55,47022.7L45877.9,46960.42L45797.14,46914.06L45920.64,46776.0L46004.95,46781.26L46077.39,46733.67L46138.67,46733.21L46182.46,46695.6L46158.81,46601.51L46189.24,46571.8L46194.31,46475.38Z",[0.4721767,0.4703338],3],["Guinea-Bissau",[0.4536737,0.4646342,0.4619431,0.4691406],"M45367.37,46532.66L45514.52,46486.31L45606.51,46495.47L45680.98,46463.42L46194.31,46475.38L46189.24,46571.8L46158.81,46601.51L46182.46,46695.6L46138.67,46733.21L46077.39,46733.67L46004.95,46781.26L45920.64,46776.0L45797.14,46914.06L45648.84,46795.66L45531.89,46776.92L45468.11,46696.95L45469.74,46653.75L45385.04,46593.48L45367.37,46532.66Z",[0.4596552,0.4659552],6],["Liberia",[0.4682256,0.4761865,0.4790563,0.487889],"M47655.75,47858.56L47642.93,47940.05L47670.71,48075.38L47610.31,48199.63L47691.29,48276.35L47779.53,48295.03L47897.18,48412.0L47905.63,48521.95L47879.06,48556.87L47857.73,48786.45L47784.97,48788.9L47498.67,48656.07L47246.27,48443.76L47009.62,48290.97L46822.56,48110.6L46888.94,48021.07L46903.69,47939.63L47029.0,47787.5L47158.31,47656.52L47217.62,47650.26L47290.18,47618.65L47406.31,47790.57L47387.96,47903.15L47442.0,47962.82L47520.54,47964.18L47577.19,47851.37L47655.75,47858.56Z",[0.4737212,0.4820533],4],["Sierra Leone",[0.463204,0.4719476,0.4715831,0.481106],"M46320.4,47516.92L46468.9,47393.22L46500.91,47315.08L46548.35,47254.3L46624.91,47247.89L46689.65,47194.76L46911.81,47195.07L46989.12,47295.9L47049.33,47414.28L47040.34,47496.07L47084.91,47569.63L47081.81,47672.61L47158.31,47656.52L47029.0,47787.5L46903.69,47939.63L46888.94,48021.07L46822.56,48110.6L46747.72,48089.85L46547.75,47977.09L46403.04,47826.99L46354.44,47724.52L46320.4,47516.92Z",[0.4673231,0.4759719],4],["Burkina Faso",[0.484804,0.4575149,0.5060475,0.4731772],"M48498.79,47103.38L48480.4,46939.29L48556.15,46819.27L48549.74,46723.24L48770.23,46487.77L48811.0,46292.34L48887.11,46222.67L49021.44,46261.17L49137.86,46203.02L49175.64,46129.59L49391.16,46001.24L49444.16,45911.59L49703.79,45792.43L49856.71,45751.49L49926.04,45806.67L50104.14,45805.35L50082.12,45944.52L50119.42,46075.05L50275.85,46261.72L50284.47,46399.73L50604.75,46464.32L50598.47,46659.02L50537.77,46743.87L50401.99,46770.36L50345.41,46894.22L50249.88,46926.25L50006.61,46920.21L49878.14,46897.67L49788.45,46943.34L49665.73,46922.72L49183.22,46936.06L49176.7,47096.43L49214.58,47308.8L49024.47,47236.12L48894.32,47246.83L48797.15,47317.72L48672.25,47258.21L48623.71,47164.93L48498.79,47103.38Z",[0.4962114,0.4645065],3],["Central African Republic",[0.540165,0.4688519,0.5760395,0.4936994],"M57603.95,48544.1L57512.24,48573.69L57334.1,48567.27L57125.13,48537.92L57021.89,48561.82L56980.23,48629.63L56890.29,48637.99L56780.7,48579.01L56471.45,48718.15L56344.86,48690.16L56306.7,48711.64L56223.65,48879.87L56016.42,48825.51L55813.22,48798.09L55636.3,48695.3L55407.72,48600.55L55258.98,48690.33L55150.83,48831.79L55125.85,49025.95L54947.19,49010.42L54759.18,48963.66L54593.63,49111.13L54448.01,49369.94L54418.72,49289.38L54406.31,49162.52L54279.28,49073.0L54176.73,48929.37L54153.04,48829.39L54021.77,48683.89L54044.15,48600.81L54016.5,48483.33L54037.93,48266.87L54104.6,48216.14L54244.29,47932.56L54473.95,47911.51L54525.16,47839.42L54571.16,47844.9L54640.55,47908.36L54990.26,47801.12L55108.21,47691.59L55253.06,47593.41L55225.56,47494.46L55303.89,47468.6L55572.13,47486.08L55833.57,47355.7L56034.39,47047.92L56175.31,46933.45L56351.16,46885.19L56382.65,47006.26L56542.86,47182.83L56543.68,47297.88L56498.55,47415.08L56516.39,47502.51L56612.73,47583.46L56824.27,47706.21L56976.37,47819.57L56978.93,47910.67L57165.74,48056.49L57281.5,48177.53L57351.64,48345.16L57559.28,48455.65L57603.95,48544.1Z",[0.5580747,0.4805359],4],["Republic of the Congo",[0.530816,0.4896366,0.5512585,0.5140125],"M55125.85,49025.95L55109.39,49193.98L55026.19,49342.67L54971.9,49516.08L54937.28,49762.31L54951.82,49919.74L54906.54,50016.13L54899.62,50118.01L54867.7,50206.63L54684.81,50340.53L54557.53,50483.67L54436.89,50753.72L54446.19,50982.61L54375.98,51071.69L54214.16,51207.69L54050.72,51382.36L53946.95,51332.97L53929.15,51254.08L53777.84,51251.33L53682.84,51358.02L53609.87,51329.63L53505.77,51234.02L53421.84,51280.89L53309.71,51401.25L53081.6,51106.12L53293.09,50952.48L53188.34,50768.53L53283.6,50698.6L53471.03,50664.55L53493.13,50541.36L53641.56,50674.85L53886.78,50686.55L53972.0,50555.19L54007.07,50370.42L53976.78,50153.51L53845.37,49989.23L53965.63,49667.5L53896.3,49612.27L53689.62,49634.92L53611.98,49491.33L53632.17,49370.09L53982.73,49380.99L54207.32,49454.33L54428.03,49520.02L54448.01,49369.94L54593.63,49111.13L54759.18,48963.66L54947.19,49010.42L55125.85,49025.95Z",[0.5441681,0.4996046],4],["Gabon",[0.5244389,0.493535,0.5400707,0.5110612],"M53132.35,49371.77L53264.35,49353.5L53433.16,49390.74L53597.59,49354.93L53632.17,49370.09L53611.98,49491.33L53689.62,49634.92L53896.3,49612.27L53965.63,49667.5L53845.37,49989.23L53976.78,50153.51L54007.07,50370.42L53972.0,50555.19L53886.78,50686.55L53641.56,50674.85L53493.13,50541.36L53471.03,50664.55L53283.6,50698.6L53188.34,50768.53L53293.09,50952.48L53081.6,51106.12L52796.15,50825.23L52612.57,50595.78L52443.89,50308.71L52452.8,50216.42L52513.45,50127.6L52580.93,49925.37L52636.91,49719.4L52730.63,49703.35L53134.74,49706.19L53132.35,49371.77Z",[0.5328776,0.501216],4],["Equatorial Guinea",[0.5258489,0.4936542,0.5313474,0.497194],"M52680.32,49365.42L53132.35,49371.77L53134.74,49706.19L52730.63,49703.35L52636.91,49719.4L52584.89,49677.5L52680.32,49365.42Z",[0.5249728,0.4935177],4],["Zambia",[0.5607996,0.5229633,0.5930158,0.5507301],"M58538.89,52324.89L58654.93,52396.39L58765.65,52443.45L58942.18,52490.76L59099.83,52575.22L59230.94,52700.85L59301.58,52940.35L59254.25,53016.95L59198.41,53246.5L59251.78,53481.83L59164.38,53580.91L59080.05,53846.02L59226.12,53920.12L58383.19,54156.49L58409.52,54361.3L58199.12,54400.77L58040.96,54515.8L58007.19,54616.1L57907.75,54638.88L57666.18,54877.62L57512.34,55066.24L57418.55,55073.01L57328.32,55039.39L57017.84,55007.44L56967.9,54985.66L56965.82,54961.47L56856.21,54895.83L56676.07,54879.08L56448.62,54945.24L56267.35,54763.58L56079.96,54526.57L56092.75,53613.55L56671.15,53617.14L56647.48,53518.84L56688.86,53412.32L56640.04,53279.15L56671.64,53141.68L56642.28,53053.8L56738.1,53060.92L56754.03,53148.91L56884.21,53142.07L57060.59,53168.2L57153.42,53296.93L57375.86,53336.52L57545.67,53246.94L57608.0,53395.68L57820.86,53435.39L57923.21,53556.63L58037.3,53713.51L58249.89,53715.87L58226.67,53408.79L58150.43,53460.49L57956.23,53349.9L57881.18,53299.39L57915.57,53015.06L57964.91,52680.9L57902.74,52556.74L57981.91,52377.28L58056.36,52343.71L58429.47,52296.33L58538.89,52324.89Z",[0.5733203,0.5411763],3],["Malawi",[0.5908005,0.5257522,0.5993664,0.5473539],"M59099.83,52575.22L59372.14,52627.73L59428.01,52705.63L59522.22,52837.13L59600.0,53221.79L59522.22,53437.54L59600.0,53808.04L59696.43,53803.88L59796.65,53896.07L59913.01,54103.34L59936.64,54473.56L59816.41,54534.42L59731.61,54735.39L59550.36,54556.43L59529.8,54352.9L59588.24,54219.04L59572.12,54103.91L59462.45,54031.3L59386.03,54057.65L59226.12,53920.12L59080.05,53846.02L59164.38,53580.91L59251.78,53481.83L59198.41,53246.5L59254.25,53016.95L59301.58,52940.35L59230.94,52700.85L59099.83,52575.22Z",[0.5933558,0.5375284],6],["Mozambique",[0.5838319,0.5288147,0.6132652,0.5771378],"M59600.0,53221.79L59809.0,53198.86L60142.8,53278.77L60215.32,53242.91L60408.69,53235.61L60507.68,53150.6L60674.32,53155.25L60978.06,53045.33L61199.05,52881.48L61199.05,52881.47L61199.05,52881.47L61244.0,53008.15L61232.57,53290.33L61266.89,53539.71L61277.67,53986.02L61326.52,54126.52L61243.68,54332.05L61135.91,54532.49L60959.04,54712.06L60705.1,54822.43L60391.98,54963.67L60078.13,55277.38L59971.25,55330.94L59777.33,55539.93L59662.88,55608.14L59639.41,55819.1L59771.15,56044.25L59825.95,56219.4L59829.4,56309.02L59878.49,56294.03L59870.54,56589.1L59825.49,56729.61L59890.96,56781.51L59849.65,56907.93L59733.54,57016.36L59504.4,57119.65L59170.34,57285.66L59048.51,57399.49L59072.32,57529.62L59143.32,57550.44L59119.48,57713.78L58908.8,57711.18L58884.94,57573.96L58843.83,57435.28L58820.11,57324.63L58869.61,56983.12L58797.33,56767.08L58664.28,56342.48L58956.94,56003.18L59030.19,55788.94L59072.15,55761.98L59103.53,55587.94L59058.89,55500.62L59070.8,55281.01L59124.96,55078.22L59124.34,54709.89L58980.07,54616.77L58847.79,54595.74L58787.92,54524.17L58659.18,54463.19L58427.49,54468.94L58409.52,54361.3L58383.19,54156.49L59226.12,53920.12L59386.03,54057.65L59462.45,54031.3L59572.12,54103.91L59588.24,54219.04L59529.8,54352.9L59550.36,54556.43L59731.61,54735.39L59816.41,54534.42L59936.64,54473.56L59913.01,54103.34L59796.65,53896.07L59696.43,53803.88L59600.0,53808.04L59522.22,53437.54L59600.0,53221.79Z",[0.6051053,0.5391192],3],["Eswatini",[0.5852128,0.573788,0.589088,0.578833],"M58908.8,57711.18L58852.24,57849.58L58689.66,57883.3L58523.88,57714.29L58521.28,57606.91L58597.13,57490.67L58623.36,57400.77L58703.65,57378.8L58843.83,57435.28L58884.94,57573.96L58908.8,57711.18Z",[0.5874091,0.5764898],4],["Angola",[0.5323336,0.5123402,0.5668886,0.5506408],"M53609.87,51329.63L53508.78,51388.22L53463.33,51459.92L53454.64,51581.57L53383.98,51611.06L53309.71,51401.25L53421.84,51280.89L53505.77,51234.02L53609.87,51329.63Z M53422.9,51697.68L53537.55,51660.14L53618.02,51665.36L53715.44,51631.81L54535.15,51635.5L54603.66,51843.73L54683.39,52011.53L54747.22,52102.11L54853.6,52248.71L55037.28,52226.02L55128.94,52186.57L55282.43,52226.18L55324.06,52156.06L55393.75,51992.81L55566.03,51981.87L55581.01,51933.37L55722.73,51932.32L55698.54,52033.18L56035.59,52030.73L56040.68,52207.06L56096.98,52315.32L56056.06,52484.67L56076.44,52657.74L56169.1,52762.32L56154.24,53098.5L56223.0,53072.54L56343.71,53079.49L56515.78,53037.12L56642.28,53053.8L56671.64,53141.68L56640.04,53279.15L56688.86,53412.32L56647.48,53518.84L56671.15,53617.14L56092.75,53613.55L56079.96,54526.57L56267.35,54763.58L56448.62,54945.24L55938.1,55064.08L55265.61,55022.77L55073.14,54883.18L53947.14,54895.74L53905.14,54916.19L53739.54,54784.71L53559.47,54776.04L53393.18,54825.52L53259.5,54880.83L53233.36,54698.21L53271.82,54443.81L53367.66,54180.11L53382.12,54056.88L53472.25,53798.82L53538.47,53681.83L53698.03,53495.44L53787.14,53368.95L53816.31,53158.83L53801.77,52998.44L53718.7,52897.42L53644.72,52726.26L53576.49,52557.3L53591.41,52498.84L53676.79,52387.41L53592.51,52116.36L53535.64,51928.91L53396.49,51751.99L53422.9,51697.68Z",[0.5499562,0.5340989],3],["Burundi",[0.5806248,0.5065254,0.5854229,0.5125128],"M58463.8,50670.71L58479.91,50780.21L58539.72,50843.26L58542.29,50933.68L58473.76,50991.91L58365.64,51137.11L58264.86,51238.02L58150.0,51251.28L58132.33,50915.48L58062.48,50789.01L58231.16,50810.87L58316.21,50652.54L58463.8,50670.71Z",[0.583103,0.5092631],6],["Israel",[0.5951818,0.4018794,0.5995455,0.4141707],"M59922.2,40376.13L59873.8,40480.0L59773.31,40434.4L59715.18,40653.0L59784.97,40689.69L59714.03,40734.6L59702.06,40820.38L59832.66,40776.22L59839.14,40902.68L59700.72,41417.07L59673.12,41334.06L59518.18,40863.96L59518.18,40863.96L59518.18,40863.96L59598.99,40756.76L59580.03,40738.26L59653.5,40585.44L59709.84,40337.09L59749.57,40253.28L59757.24,40249.85L59850.2,40250.46L59875.78,40192.31L59950.31,40187.94L59954.55,40323.62L59916.89,40373.88L59922.2,40376.13Z",[0.5967998,0.4096391],4],["Lebanon",[0.5975724,0.3972993,0.6016993,0.4025046],"M59950.31,40187.94L59875.78,40192.31L59850.2,40250.46L59757.24,40249.85L59856.17,39978.51L59994.33,39741.7L59999.56,39729.93L60124.5,39747.14L60169.93,39879.16L60018.46,40005.45L59950.31,40187.94Z",[0.5999803,0.3990213],5],["Madagascar",[0.6201505,0.5336949,0.6402126,0.573607],"M63762.09,53491.52L63835.83,53612.65L63904.59,53801.12L63949.29,54145.77L64021.26,54280.27L63993.64,54418.49L63944.52,54503.44L63850.17,54334.34L63797.95,54419.68L63850.93,54633.85L63826.27,54756.79L63749.61,54823.88L63732.12,55070.63L63622.72,55412.16L63485.71,55819.06L63314.1,56384.51L63207.7,56804.39L63082.16,57158.02L62856.24,57230.64L62613.75,57360.7L62453.77,57282.13L62233.26,57172.33L62156.6,57010.96L62138.27,56741.35L62040.46,56500.46L62015.05,56284.26L62064.81,56068.73L62192.69,56017.12L62193.44,55918.09L62326.2,55693.34L62351.22,55505.35L62286.78,55366.09L62234.16,55181.22L62211.97,54912.28L62309.02,54749.66L62346.25,54565.88L62484.7,54555.22L62639.65,54495.96L62742.5,54443.71L62864.51,54439.83L63022.83,54275.57L63251.42,54098.54L63334.78,53954.3L63296.96,53832.02L63414.95,53866.39L63568.07,53667.93L63573.2,53496.65L63665.18,53369.49L63762.09,53491.52Z",[0.629734,0.5526817],3],["Palestine",[0.5970206,0.404344,0.598738,0.4082038],"M59832.66,40776.22L59702.06,40820.38L59714.03,40734.6L59784.97,40689.69L59715.18,40653.0L59773.31,40434.4L59873.8,40480.0L59873.68,40680.49L59832.66,40776.22Z",[0.5980315,0.4059379],5],["The Gambia",[0.453218,0.4610717,0.4615418,0.4632035],"M45357.3,46187.68L45659.83,46179.5L45722.56,46111.79L45810.63,46107.17L45920.27,46177.56L46006.47,46178.9L46098.06,46130.75L46154.18,46213.37L46033.97,46277.46L45913.28,46272.43L45794.12,46212.1L45691.16,46278.04L45641.39,46280.38L45574.64,46320.35L45321.8,46314.33L45357.3,46187.68Z",[0.458338,0.4617432],6],["Tunisia",[0.5209013,0.3880099,0.5319133,0.4115872],"M52633.93,41158.72L52515.45,40575.68L52344.2,40443.04L52341.8,40363.2L52114.62,40165.77L52090.13,39914.2L52261.38,39726.48L52326.77,39446.57L52282.73,39119.43L52339.16,38941.63L52641.67,38800.99L52836.11,38842.89L52827.96,39018.82L53063.57,38890.95L53083.34,38957.77L52944.45,39127.43L52942.58,39286.61L53038.76,39371.73L53002.18,39666.18L52819.33,39835.8L52872.13,40018.55L53015.79,40024.23L53085.69,40182.65L53191.33,40234.56L53175.63,40488.26L53040.22,40582.52L52954.69,40687.38L52763.95,40813.01L52793.49,40947.49L52769.45,41084.06L52633.93,41158.72Z",[0.5250219,0.4005144],3],["Algeria",[0.4758767,0.388818,0.533332,0.4460589],"M47587.67,42082.34L47593.02,42021.68L47592.89,42000.69L47590.52,41627.05L48039.1,41392.2L48316.49,41343.46L48543.85,41257.38L48650.1,41096.36L48974.88,40968.5L48986.81,40727.91L49147.51,40699.44L49273.17,40578.42L49636.69,40523.1L49687.62,40395.16L49614.43,40324.97L49518.48,39973.74L49501.95,39769.41L49397.25,39552.62L49664.28,39366.3L49964.6,39306.77L50139.97,39164.93L50407.48,39059.82L50878.25,38998.06L51337.71,38969.91L51477.81,39021.42L51739.39,38884.49L52036.22,38881.8L52149.19,38962.73L52339.16,38941.63L52282.73,39119.43L52326.77,39446.57L52261.38,39726.48L52090.13,39914.2L52114.62,40165.77L52341.8,40363.2L52344.2,40443.04L52515.45,40575.68L52633.93,41158.72L52723.79,41441.54L52738.89,41589.39L52689.97,41847.38L52710.04,41990.7L52674.74,42161.97L52698.97,42357.68L52588.73,42487.17L52752.97,42711.92L52763.41,42843.41L52862.18,43013.86L52992.05,42957.94L53211.3,43099.58L53333.2,43289.69L52381.36,43862.87L51577.1,44445.8L51185.39,44577.11L50877.26,44605.89L50874.07,44418.55L50745.44,44370.54L50572.5,44286.0L50506.45,44147.15L49569.43,43494.79L48632.41,42831.89L47587.67,42082.34Z",[0.5078007,0.4208182],3],["Jordan",[0.5970072,0.4015427,0.6088763,0.415139],"M59873.8,40480.0L59922.2,40376.13L60231.68,40506.66L60775.65,40154.27L60887.63,40556.55L60834.69,40605.99L60278.38,40769.93L60555.24,41094.0L60463.37,41148.71L60417.66,41256.31L60205.7,41300.7L60139.23,41415.82L60019.15,41513.9L59710.01,41463.24L59700.72,41417.07L59839.14,40902.68L59832.66,40776.22L59873.68,40680.49L59873.8,40480.0Z",[0.6010444,0.4099825],4],["United Arab Emirates",[0.6432764,0.4249919,0.6566579,0.4358379],"M64327.64,43054.65L64377.07,43039.84L64387.33,43123.34L64604.74,43075.37L64834.45,43083.33L65002.22,43092.33L65192.51,42885.99L65399.73,42689.26L65575.23,42499.19L65628.07,42604.43L65665.79,42847.16L65523.95,42848.35L65501.14,43047.3L65550.34,43089.65L65424.62,43149.55L65423.84,43273.57L65342.91,43398.76L65335.65,43520.19L65279.67,43583.79L64444.65,43431.92L64338.25,43125.04L64327.64,43054.65Z",[0.6515202,0.4329132],4],["Qatar",[0.6409553,0.424809,0.6433519,0.4295983],"M64113.92,42899.19L64095.53,42675.94L64170.38,42514.17L64246.24,42480.9L64330.3,42577.75L64335.19,42757.94L64274.89,42938.13L64197.89,42959.83L64113.92,42899.19Z",[0.6420653,0.4275127],5],["Kuwait",[0.6293575,0.4123857,0.6344891,0.4172686],"M63326.26,41265.28L63384.22,41406.49L63359.43,41479.26L63448.91,41718.66L63252.46,41726.86L63183.28,41575.88L62935.75,41545.22L63139.62,41238.57L63326.26,41265.28Z",[0.6314278,0.4144505],6],["Iraq",[0.6077565,0.3878866,0.634911,0.4154522],"M60887.63,40556.55L60775.65,40154.27L61390.6,39805.98L61495.55,39395.89L61469.36,39145.09L61621.41,39059.74L61763.78,38842.93L61883.09,38788.66L62206.18,38833.74L62303.74,38922.48L62436.85,38863.66L62616.84,39276.28L62798.98,39379.12L62819.94,39578.14L62680.13,39695.06L62615.75,39957.64L62808.16,40274.24L63148.52,40455.27L63291.45,40704.44L63245.91,40940.04L63334.64,40939.94L63337.38,41112.06L63491.1,41281.0L63326.26,41265.28L63139.62,41238.57L62935.75,41545.22L62419.31,41519.82L61636.11,40873.49L61222.22,40645.35L60887.63,40556.55Z",[0.6201717,0.4024881],3],["Oman",[0.6444445,0.4239376,0.6661335,0.4530819],"M65335.65,43520.19L65342.91,43398.76L65423.84,43273.57L65424.62,43149.55L65550.34,43089.65L65501.14,43047.3L65523.95,42848.35L65665.79,42847.16L65790.32,43055.81L65945.4,43166.26L66149.15,43205.94L66313.67,43261.21L66439.03,43434.57L66513.92,43534.66L66613.35,43572.77L66612.82,43639.81L66511.72,43818.38L66467.34,43902.21L66350.32,43997.55L66246.66,44201.08L66120.64,44185.53L66062.88,44256.17L66018.27,44406.03L66052.42,44602.89L66026.22,44638.99L65898.41,44638.02L65724.9,44747.66L65697.83,44890.21L65634.31,44951.85L65461.53,44949.5L65352.76,45022.95L65354.14,45140.56L65219.72,45221.25L65066.46,45193.86L64880.7,45291.78L64752.38,45308.19L64661.72,45105.24L64444.45,44622.74L65277.77,44328.06L65462.96,43732.94L65335.65,43520.19Z M65628.07,42604.43L65575.23,42499.19L65656.12,42393.76L65690.47,42420.67L65664.28,42548.46L65628.07,42604.43Z",[0.6592682,0.4369685],4],["Vanuatu",[0.9628587,0.5410778,0.9662358,0.5467639],"M96449.11,54472.12L96623.58,54638.28L96531.99,54676.39L96438.89,54549.61L96449.11,54472.12Z M96331.43,54407.74L96291.63,54328.13L96285.87,54107.78L96418.81,54196.1L96463.9,54428.28L96389.22,54392.1L96331.43,54407.74Z",[0.9636355,0.5432203],4],["Cambodia",[0.7843003,0.4590827,0.7989293,0.4707067],"M78495.81,46589.02L78430.03,46245.02L78607.9,46007.17L78967.06,45952.41L79227.44,45993.56L79456.65,46105.86L79582.33,45908.27L79828.54,46013.84L79892.93,46204.66L79858.72,46546.21L79391.81,46764.72L79513.8,46936.3L79222.2,46956.82L78981.76,47070.67L78749.24,47029.41L78636.3,46882.01L78495.81,46589.02Z",[0.7902913,0.464579],3],["Thailand",[0.7704886,0.4420438,0.7933029,0.4841645],"M79227.44,45993.56L78967.06,45952.41L78607.9,46007.17L78430.03,46245.02L78495.81,46589.02L78246.43,46458.42L78008.84,46463.73L78049.57,46239.74L77804.94,46241.42L77782.98,46554.79L77633.03,46968.96L77542.71,47218.43L77561.78,47422.34L77742.73,47431.18L77855.46,47687.7L77905.35,47930.42L78060.37,48090.75L78228.63,48123.27L78372.55,48268.36L78281.74,48383.11L78098.39,48416.45L78076.53,48273.05L77849.89,48150.62L77801.6,48200.49L77691.86,48093.17L77644.34,47954.54L77496.74,47796.33L77362.16,47663.23L77316.57,47828.15L77263.89,47672.3L77294.21,47496.99L77375.99,47226.92L77510.59,46936.66L77663.14,46672.47L77554.54,46413.14L77558.89,46280.69L77527.15,46121.19L77341.89,45893.51L77275.58,45749.32L77371.49,45696.12L77473.15,45445.23L77359.38,45254.01L77183.09,45041.7L77048.86,44785.4L77166.05,44732.18L77292.7,44414.24L77488.8,44401.02L77650.92,44272.87L77810.0,44204.38L77930.24,44295.76L77946.19,44473.17L78133.89,44486.65L78065.54,44796.09L78072.1,45057.86L78364.89,44883.79L78448.06,44935.29L78610.75,44926.85L78666.72,44825.15L78876.8,44845.24L79088.04,45082.21L79105.37,45368.81L79330.29,45620.67L79317.87,45864.24L79227.44,45993.56Z",[0.7807589,0.4565255],3],["Laos",[0.7781,0.4359347,0.7987903,0.4610586],"M79828.54,46013.84L79582.33,45908.27L79456.65,46105.86L79227.44,45993.56L79317.87,45864.24L79330.29,45620.67L79105.37,45368.81L79088.04,45082.21L78876.8,44845.24L78666.72,44825.15L78610.75,44926.85L78448.06,44935.29L78364.89,44883.79L78072.1,45057.86L78065.54,44796.09L78133.89,44486.65L77946.19,44473.17L77930.24,44295.76L77810.0,44204.38L77869.19,44095.09L78105.56,43901.41L78130.56,43971.46L78278.64,43979.59L78236.67,43637.5L78380.68,43593.47L78543.03,43830.16L78667.74,44100.9L79009.72,44103.23L79117.38,44361.56L78939.83,44438.88L78860.15,44544.78L79192.94,44720.48L79423.82,45065.77L79598.89,45321.75L79809.09,45523.06L79879.03,45726.74L79828.54,46013.84Z",[0.7848164,0.4449572],4],["Myanmar",[0.7563979,0.4178692,0.7810556,0.4722692],"M77810.0,44204.38L77650.92,44272.87L77488.8,44401.02L77292.7,44414.24L77166.05,44732.18L77048.86,44785.4L77183.09,45041.7L77359.38,45254.01L77473.15,45445.23L77371.49,45696.12L77275.58,45749.32L77341.89,45893.51L77527.15,46121.19L77558.89,46280.69L77554.54,46413.14L77663.14,46672.47L77510.59,46936.66L77375.99,47226.92L77349.22,47017.34L77434.6,46800.53L77341.21,46632.66L77363.77,46322.6L77251.0,46174.68L77160.48,45831.68L77110.3,45467.57L76990.15,45227.62L76807.16,45373.04L76491.49,45579.11L76335.67,45553.41L76163.56,45485.68L76259.3,45126.34L76201.34,44853.26L75983.61,44514.96L76017.57,44408.7L75855.08,44370.86L75657.93,44129.32L75639.79,43889.79L75736.74,43934.97L75742.42,43720.58L75879.48,43649.43L75850.08,43521.76L75912.87,43419.09L75923.66,43105.47L76140.76,43174.72L76264.63,42923.5L76278.68,42774.26L76431.99,42515.93L76423.55,42338.63L76783.16,42123.35L76981.67,42179.81L76958.89,41987.32L77056.27,41929.7L77035.31,41810.37L77197.77,41786.92L77290.62,41972.2L77411.86,42046.95L77420.03,42285.8L77408.84,42541.45L77145.72,42798.45L77112.42,43160.55L77405.63,43110.12L77471.87,43389.18L77647.78,43447.65L77566.92,43697.48L77773.19,43809.89L77893.48,43864.91L78097.23,43777.86L78105.56,43901.41L77869.19,44095.09L77810.0,44204.38Z",[0.7661236,0.4386042],3],["Vietnam",[0.7838068,0.4332589,0.8037091,0.4760216],"M78981.76,47070.67L79222.2,46956.82L79513.8,46936.3L79391.81,46764.72L79858.72,46546.21L79892.93,46204.66L79828.54,46013.84L79879.03,45726.74L79809.09,45523.06L79598.89,45321.75L79423.82,45065.77L79192.94,44720.48L78860.15,44544.78L78939.83,44438.88L79117.38,44361.56L79009.72,44103.23L78667.74,44100.9L78543.03,43830.16L78380.68,43593.47L78529.72,43520.05L78751.25,43521.57L79021.35,43486.81L79258.11,43325.89L79392.01,43439.24L79645.95,43494.31L79602.02,43667.52L79734.28,43789.26L80013.94,43866.83L79643.07,44121.6L79411.58,44401.3L79350.56,44605.65L79563.0,44914.46L79822.76,45294.74L80074.86,45473.59L80243.64,45705.28L80370.91,46235.94L80333.37,46736.58L80101.7,46923.14L79783.59,47105.15L79556.98,47340.25L79210.63,47602.16L79109.77,47421.84L79187.83,47231.0L78981.76,47070.67Z",[0.7927425,0.4381811],2],["North Korea",[0.8451823,0.3675048,0.8632778,0.3868926],"M86327.78,37039.32L86327.78,37039.32L86327.78,37039.33L86327.78,37039.32Z M86288.89,36973.59L86288.89,36973.6L86327.78,37039.32L86222.23,37016.81L86101.65,37143.61L86018.71,37270.34L86029.22,37535.69L85885.59,37616.76L85836.22,37681.26L85731.49,37788.98L85546.5,37848.7L85425.95,37945.93L85417.26,38101.87L85384.84,38141.5L85495.37,38199.72L85652.7,38356.14L85612.71,38441.97L85494.45,38465.29L85298.14,38482.43L85189.92,38641.59L85065.93,38629.07L85048.54,38660.95L84913.64,38594.0L84880.12,38660.11L84798.7,38689.26L84788.91,38623.15L84716.95,38590.9L84642.27,38534.65L84718.33,38378.8L84783.87,38337.07L84759.13,38271.99L84829.61,38078.87L84811.42,38020.06L84649.3,37980.77L84518.23,37883.83L84744.43,37650.42L85050.57,37453.06L85241.41,37190.17L85373.27,37306.7L85613.45,37320.19L85570.06,37123.84L85999.07,36962.32L86109.52,36750.48L86288.89,36973.59Z",[0.8512348,0.3789949],3],["South Korea",[0.8503261,0.3835614,0.8596342,0.3981586],"M85048.54,38660.95L85065.93,38629.07L85189.92,38641.59L85298.14,38482.43L85494.45,38465.29L85612.71,38441.97L85652.7,38356.14L85892.48,38772.18L85961.24,38997.96L85963.42,39394.58L85858.72,39581.8L85607.18,39646.93L85385.14,39787.02L85134.93,39815.86L85103.87,39631.97L85155.34,39376.67L85032.61,39018.32L85238.93,38959.88L85048.54,38660.95Z",[0.8559153,0.3913608],2],["Mongolia",[0.7437535,0.3301013,0.8327023,0.3727171],"M74375.35,34216.0L74668.21,34142.04L75198.24,33770.59L75620.75,33564.89L75862.28,33699.33L76152.1,33705.77L76337.76,33908.67L76615.01,33924.22L77016.6,34032.53L77286.6,33731.13L77173.82,33472.9L77461.53,33010.13L77772.7,33195.97L78024.86,33248.33L78351.45,33362.71L78404.41,33692.66L78799.04,33875.56L79061.55,33795.16L79412.94,33738.27L79691.33,33795.6L79963.38,34003.44L80131.99,34222.24L80389.57,34217.8L80739.45,34287.04L80994.79,34181.57L81360.48,34110.8L81767.35,33806.9L81933.92,33853.78L82079.36,33998.5L82410.78,33962.59L82275.5,34285.14L82079.24,34705.17L82150.79,34874.66L82308.04,34822.21L82582.09,34886.57L82795.6,34733.72L83018.49,34866.19L83270.23,35153.04L83239.8,35297.44L83020.65,35251.73L82617.14,35305.51L82421.63,35420.4L82218.08,35684.98L81794.54,35838.61L81517.75,36047.45L81232.24,35967.93L81075.92,35932.37L80930.1,36184.64L81018.82,36333.7L81063.77,36460.95L80869.36,36589.89L80670.03,36793.79L80345.44,36926.74L79929.1,36941.03L79480.37,37071.44L79156.94,37271.71L79033.97,37155.94L78697.85,37156.27L78286.96,36928.47L78012.74,36872.27L77643.28,36924.77L77069.93,36840.11L76763.72,36848.91L76600.68,36623.28L76474.13,36268.59L76302.48,36225.51L75966.87,35982.14L75592.75,35927.25L75262.65,35859.84L75162.71,35687.97L75269.67,35218.13L75078.01,34888.28L74681.75,34732.74L74448.29,34511.12L74375.35,34216.0Z",[0.7893067,0.3557718],3],["India",[0.6893796,0.3944175,0.7705627,0.4778019],"M77035.31,41810.37L77056.27,41929.7L76958.89,41987.32L76981.67,42179.81L76783.16,42123.35L76423.55,42338.63L76431.99,42515.93L76278.68,42774.26L76264.63,42923.5L76140.76,43174.72L75923.66,43105.47L75912.87,43419.09L75850.08,43521.76L75879.48,43649.43L75742.42,43720.58L75596.12,43242.47L75519.42,43243.42L75474.02,43436.72L75321.93,43280.04L75407.7,43107.27L75531.97,43089.69L75660.06,42831.24L75499.89,42778.88L75242.28,42783.43L74977.97,42741.33L74953.47,42527.12L74820.86,42511.88L74600.85,42378.07L74502.72,42587.94L74703.21,42750.87L74529.55,42865.12L74467.9,42976.53L74638.87,43058.24L74591.6,43241.36L74687.86,43468.72L74731.1,43716.25L74691.32,43825.54L74502.36,43821.78L74159.92,43883.8L74175.88,44107.81L74027.6,44283.21L73627.85,44481.94L73316.95,44827.38L73108.12,45011.6L72831.33,45202.09L72830.9,45335.55L72692.42,45406.92L72442.22,45510.52L72312.47,45525.76L72229.19,45745.66L72287.02,46118.82L72301.75,46355.72L72184.04,46626.06L72182.78,47107.18L72039.03,47120.85L71912.6,47335.94L71997.14,47428.74L71743.87,47508.48L71650.32,47699.54L71538.86,47780.19L71275.83,47517.98L71147.24,47123.46L71040.69,46838.23L70943.36,46704.12L70795.78,46431.03L70726.87,46073.95L70678.85,45894.89L70426.17,45499.34L70311.09,44936.52L70228.03,44561.53L70229.02,44203.89L70175.15,43925.44L69770.91,44103.61L69575.13,44067.98L69212.26,43706.18L69345.81,43597.67L69263.78,43479.57L68937.96,43222.92L69122.94,43020.01L69734.23,43020.81L69679.08,42758.11L69523.02,42602.08L69491.37,42364.0L69309.55,42224.34L69615.69,41896.17L69938.24,41920.07L70228.82,41588.88L70402.96,41265.09L70672.61,40941.67L70668.31,40709.84L70905.18,40520.4L70680.99,40357.73L70584.53,40133.38L70486.1,39840.2L70622.28,39694.81L71043.63,39777.16L71353.26,39727.02L71621.51,39441.75L71920.07,39838.78L71891.97,40111.83L72002.47,40281.83L71993.37,40450.45L71794.01,40406.17L71871.92,40767.48L72144.82,40973.11L72530.9,41198.62L72354.64,41344.05L72246.78,41641.89L72515.89,41761.61L72777.77,41916.21L73140.07,42092.11L73520.84,42132.63L73681.05,42291.19L73895.66,42320.79L74229.85,42393.15L74461.18,42387.97L74493.0,42265.0L74456.43,42066.67L74477.9,41931.59L74647.31,41865.43L74670.62,42112.5L74676.57,42175.07L74929.04,42293.31L75103.69,42244.66L75338.2,42265.54L75564.86,42256.31L75584.36,42064.55L75471.29,41964.5L75695.31,41925.2L75948.15,41690.62L76268.33,41488.45L76501.33,41566.61L76699.36,41432.56L76829.61,41630.32L76735.79,41763.21L77035.31,41810.37Z",[0.7204392,0.4352666],2],["Bangladesh",[0.744679,0.4237807,0.7574242,0.4412932],"M75742.42,43720.58L75736.74,43934.97L75639.79,43889.79L75657.93,44129.32L75578.58,43974.27L75562.56,43822.25L75509.69,43678.1L75393.64,43503.12L75137.78,43491.07L75163.04,43615.1L75075.83,43781.94L74957.63,43721.21L74917.24,43775.73L74838.57,43743.07L74731.1,43716.25L74687.86,43468.72L74591.6,43241.36L74638.87,43058.24L74467.9,42976.53L74529.55,42865.12L74703.21,42750.87L74502.72,42587.94L74600.85,42378.07L74820.86,42511.88L74953.47,42527.12L74977.97,42741.33L75242.28,42783.43L75499.89,42778.88L75660.06,42831.24L75531.97,43089.69L75407.7,43107.27L75321.93,43280.04L75474.02,43436.72L75519.42,43243.42L75596.12,43242.47L75742.42,43720.58Z",[0.7491249,0.4306395],3],["Bhutan",[0.7467062,0.4179938,0.7558436,0.4229331],"M75471.29,41964.5L75584.36,42064.55L75564.86,42256.31L75338.2,42265.54L75103.69,42244.66L74929.04,42293.31L74676.57,42175.07L74670.62,42112.5L74854.39,41879.32L75004.4,41799.38L75202.92,41872.33L75349.68,41879.99L75471.29,41964.5Z",[0.7501119,0.4203822],5],["Nepal",[0.7224678,0.4112164,0.74493,0.4239315],"M74477.9,41931.59L74456.43,42066.67L74493.0,42265.0L74461.18,42387.97L74229.85,42393.15L73895.66,42320.79L73681.05,42291.19L73520.84,42132.63L73140.07,42092.11L72777.77,41916.21L72515.89,41761.61L72246.78,41641.89L72354.64,41344.05L72530.9,41198.62L72646.06,41121.64L72868.75,41220.53L73149.2,41429.07L73305.28,41474.82L73398.49,41627.49L73614.34,41689.94L73839.81,41828.66L74154.03,41900.87L74477.9,41931.59Z",[0.7323331,0.4179891],3],["Pakistan",[0.6690951,0.388767,0.7162151,0.4322292],"M71621.51,39441.75L71353.26,39727.02L71043.63,39777.16L70622.28,39694.81L70486.1,39840.2L70584.53,40133.38L70680.99,40357.73L70905.18,40520.4L70668.31,40709.84L70672.61,40941.67L70402.96,41265.09L70228.82,41588.88L69938.24,41920.07L69615.69,41896.17L69309.55,42224.34L69491.37,42364.0L69523.02,42602.08L69679.08,42758.11L69734.23,43020.81L69122.94,43020.01L68937.96,43222.92L68734.35,43146.13L68651.51,42927.06L68436.9,42693.57L67925.11,42751.37L67473.81,42757.1L67082.6,42800.11L67187.27,42442.09L67587.95,42281.76L67564.97,42138.21L67432.06,42087.61L67424.4,41810.99L67158.85,41672.03L67047.03,41480.22L66909.51,41312.25L67374.96,41475.35L67652.85,41427.6L67818.89,41468.26L67875.12,41398.33L68068.57,41426.37L68429.58,41293.44L68439.29,41019.63L68594.14,40836.16L68800.94,40836.73L68831.3,40745.64L69043.59,40703.09L69146.3,40733.49L69254.93,40641.61L69239.59,40444.47L69357.54,40245.01L69534.33,40160.98L69425.15,39940.11L69689.39,39950.58L69765.77,39829.7L69754.17,39700.13L69892.52,39557.78L69860.77,39388.29L69795.1,39243.02L69957.3,39092.91L70255.56,39020.21L70574.32,38979.93L70715.53,38915.76L70877.23,38876.7L71082.47,39038.64L71164.68,39303.43L71621.51,39441.75Z",[0.6904045,0.4147222],2],["Afghanistan",[0.6681345,0.3840088,0.7087723,0.4147535],"M68477.39,38796.52L68632.16,38798.84L68841.67,38872.53L68926.54,38914.97L69127.62,38802.97L69221.19,38870.38L69310.77,38710.33L69476.83,38717.61L69519.6,38666.05L69548.97,38524.03L69668.56,38400.88L69818.93,38481.44L69788.72,38589.34L69872.76,38606.06L69846.86,38900.16L69956.84,39013.92L70053.62,38940.99L70176.91,38906.46L70350.02,38750.18L70541.3,38775.97L70827.78,38776.52L70877.23,38876.7L70715.53,38915.76L70574.32,38979.93L70255.56,39020.21L69957.3,39092.91L69795.1,39243.02L69860.77,39388.29L69892.52,39557.78L69754.17,39700.13L69765.77,39829.7L69689.39,39950.58L69425.15,39940.11L69534.33,40160.98L69357.54,40245.01L69239.59,40444.47L69254.93,40641.61L69146.3,40733.49L69043.59,40703.09L68831.3,40745.64L68800.94,40836.73L68594.14,40836.16L68439.29,41019.63L68429.58,41293.44L68068.57,41426.37L67875.12,41398.33L67818.89,41468.26L67652.85,41427.6L67374.96,41475.35L66909.51,41312.25L67161.45,41020.61L67138.7,40811.9L66928.32,40757.0L66906.57,40549.36L66815.58,40286.17L66934.36,40104.28L66813.45,40055.05L66889.78,39811.13L67003.0,39388.46L67286.29,39517.85L67495.74,39472.43L67553.76,39317.57L67773.03,39265.84L67929.58,39161.21L67985.03,38884.09L68219.15,38816.63L68262.68,38692.03L68393.72,38785.68L68477.39,38796.52Z",[0.6847127,0.3989176],3],["Tajikistan",[0.6873395,0.3750724,0.7082778,0.3901392],"M68841.67,38872.53L68997.79,38517.45L68937.78,38253.08L68733.95,38167.78L68805.95,38009.58L69037.89,38026.52L69169.9,37826.65L69258.19,37592.57L69629.62,37507.24L69571.71,37677.22L69611.5,37778.55L69726.17,37769.15L69624.45,37881.2L69322.11,37820.46L69295.8,38028.96L69596.99,38001.03L69940.19,38117.83L70465.38,38063.31L70535.79,38393.94L70627.09,38358.18L70795.78,38438.97L70786.11,38576.39L70827.78,38776.52L70541.3,38775.97L70350.02,38750.18L70176.91,38906.46L70053.62,38940.99L69956.84,39013.92L69846.86,38900.16L69872.76,38606.06L69788.72,38589.34L69818.93,38481.44L69668.56,38400.88L69548.97,38524.03L69519.6,38666.05L69476.83,38717.61L69310.77,38710.33L69221.19,38870.38L69127.62,38802.97L68926.54,38914.97L68841.67,38872.53Z",[0.7016313,0.3850233],4],["Kyrgyzstan",[0.692958,0.3663134,0.7229444,0.3811783],"M69711.75,37022.01L69773.97,36856.97L69956.84,36803.58L70413.82,36933.73L70457.03,36710.24L70614.69,36631.34L71010.27,36791.26L71111.21,36749.48L71571.78,36759.86L71983.94,36799.52L72123.23,36935.32L72294.44,36990.52L72255.4,37075.33L71817.68,37277.35L71718.67,37424.3L71362.36,37468.12L71257.32,37702.25L70963.29,37653.25L70771.35,37724.69L70506.18,37896.33L70544.45,37980.9L70465.38,38063.31L69940.19,38117.83L69596.99,38001.03L69295.8,38028.96L69322.11,37820.46L69624.45,37881.2L69726.17,37769.15L69937.47,37804.97L70293.17,37541.86L69963.92,37347.56L69766.07,37439.7L69561.12,37300.45L69794.24,37058.93L69711.75,37022.01Z",[0.7070351,0.3724528],4],["Turkmenistan",[0.6458402,0.368391,0.6848504,0.3951785],"M64584.02,37202.56L64706.75,37078.29L65022.06,37000.25L65209.82,37105.26L65404.24,37396.77L65546.72,37378.74L65860.11,37373.68L65814.5,37186.64L66051.81,37057.87L66285.84,36839.1L66660.12,37038.17L66689.82,37335.62L66796.1,37411.37L67096.44,37394.36L67189.64,37461.35L67326.18,37838.37L67643.89,38087.74L67825.06,38256.35L68115.56,38430.52L68485.04,38581.79L68477.39,38796.52L68393.72,38785.68L68262.68,38692.03L68219.15,38816.63L67985.03,38884.09L67929.58,39161.21L67773.03,39265.84L67553.76,39317.57L67495.74,39472.43L67286.29,39517.85L67003.0,39388.46L66978.63,39099.25L66771.57,39086.88L66454.1,38778.97L66232.26,38740.71L65925.12,38562.56L65727.6,38530.04L65605.66,38595.72L65419.88,38585.51L65222.31,38786.16L64978.22,38853.73L64926.53,38605.93L64966.92,38235.04L64750.29,38113.84L64821.61,37866.88L64637.21,37845.72L64698.68,37538.01L64960.59,37628.03L65204.68,37510.63L65002.31,37288.87L64922.7,37075.61L64699.1,37170.95L64670.75,37442.73L64584.02,37202.56Z",[0.6629907,0.3791035],4],["Iran",[0.6225256,0.3796177,0.6758795,0.4280011],"M63491.1,41281.0L63337.38,41112.06L63334.64,40939.94L63245.91,40940.04L63291.45,40704.44L63148.52,40455.27L62808.16,40274.24L62615.75,39957.64L62680.13,39695.06L62819.94,39578.14L62798.98,39379.12L62616.84,39276.28L62436.85,38863.66L62436.85,38863.66L62284.93,38582.88L62339.28,38473.52L62252.56,38064.42L62442.78,37961.77L62486.86,38097.62L62627.14,38262.86L62817.67,38310.25L62918.26,38299.78L63245.86,38035.55L63350.03,38008.94L63432.09,38114.49L63336.32,38291.44L63509.55,38477.38L63578.68,38459.73L63666.56,38719.49L63929.94,38792.4L64122.88,38967.21L64517.78,39027.0L64951.61,38935.17L64978.22,38853.73L65222.31,38786.16L65419.88,38585.51L65605.66,38595.72L65727.6,38530.04L65925.12,38562.56L66232.26,38740.71L66454.1,38778.97L66771.57,39086.88L66978.63,39099.25L67003.0,39388.46L66889.78,39811.13L66813.45,40055.05L66934.36,40104.28L66815.58,40286.17L66906.57,40549.36L66928.32,40757.0L67138.7,40811.9L67161.45,41020.61L66909.51,41312.25L67047.03,41480.22L67158.85,41672.03L67424.4,41810.99L67432.06,42087.61L67564.97,42138.21L67587.95,42281.76L67187.27,42442.09L67082.6,42800.11L66560.04,42707.4L66257.16,42636.68L65943.68,42596.63L65825.21,42216.5L65692.26,42161.23L65478.81,42216.96L65198.64,42367.48L64859.19,42264.38L64578.78,42024.38L64311.32,41935.0L64125.82,41635.54L63920.84,41210.09L63771.35,41262.1L63594.81,41155.65L63491.1,41281.0Z",[0.6525875,0.4055484],2],["Syria",[0.5991689,0.3884293,0.6176378,0.4050666],"M59922.2,40376.13L59916.89,40373.88L59954.55,40323.62L59950.31,40187.94L60018.46,40005.45L60169.93,39879.16L60124.5,39747.14L59999.56,39729.93L59973.62,39470.4L60041.6,39329.78L60115.99,39254.62L60190.39,39179.26L60205.42,38986.4L60296.32,39053.8L60602.15,38957.35L60749.97,39022.67L60978.49,39021.58L61298.13,38891.24L61447.8,38897.13L61763.78,38842.93L61621.41,39059.74L61469.36,39145.09L61495.55,39395.89L61390.6,39805.98L60775.65,40154.27L60231.68,40506.66L59922.2,40376.13Z",[0.6063272,0.3960753],3],["Armenia",[0.6210632,0.374011,0.6291826,0.3831025],"M62918.26,38299.78L62817.67,38310.25L62704.27,38103.38L62705.55,38047.92L62582.82,38048.73L62500.55,37952.02L62442.78,37961.77L62333.34,37856.1L62126.79,37765.8L62153.52,37588.04L62106.32,37458.66L62492.36,37401.1L62549.86,37497.99L62655.65,37561.59L62599.77,37653.46L62747.75,37778.57L62669.45,37894.15L62787.37,37992.44L62912.08,38051.46L62918.26,38299.78Z",[0.624446,0.3769088],6],["Sweden",[0.5306316,0.2309079,0.5663983,0.314538],"M53063.16,29664.74L53185.63,29352.63L53416.77,28974.33L53508.65,28306.82L53331.13,28011.34L53314.05,27213.27L53494.43,26627.33L53769.98,26638.2L53866.64,26384.82L53765.47,26163.46L54196.78,25221.2L54474.64,24441.01L54658.02,23921.06L54924.77,23923.57L54998.3,23505.42L55521.82,23626.76L55562.57,23122.78L55734.89,23090.79L56105.15,23467.78L56538.74,23978.78L56546.08,25081.5L56639.83,25349.38L56161.99,25541.76L55892.64,26006.94L55936.01,26405.31L55494.13,26915.04L54957.72,27444.64L54755.43,28279.27L54953.15,28682.85L55218.81,28994.4L54963.67,29612.23L54674.77,29737.81L54568.81,30615.04L54411.05,31087.45L54074.08,31039.28L53916.87,31431.29L53595.25,31453.8L53506.97,30986.18L53274.43,30409.33L53063.16,29664.74Z",[0.5528251,0.2545001],3],["Belarus",[0.564443,0.3105513,0.5908157,0.3333624],"M57826.86,31055.13L58119.31,31179.85L58158.77,31302.52L58304.53,31243.63L58576.09,31361.1L58603.29,31590.25L58543.76,31720.73L58717.91,32033.8L58830.95,32120.15L58814.24,32205.26L59001.56,32287.85L59081.57,32412.32L58973.48,32513.83L58749.34,32497.75L58695.89,32541.0L58761.12,32693.89L58829.44,32985.58L58829.44,32985.58L58590.99,33012.39L58505.4,33111.3L58487.53,33336.24L58377.05,33293.24L58126.37,33314.57L58053.57,33210.27L57949.34,33288.08L57844.89,33223.6L57626.13,33214.63L57316.1,33107.04L57035.5,33071.78L56820.31,33081.77L56668.08,33203.38L56535.3,33220.82L56530.0,33020.84L56444.3,32810.59L56610.89,32717.26L56612.48,32533.72L56535.43,32357.0L56523.37,32149.47L56791.86,32152.68L57093.43,31974.24L57157.9,31703.76L57385.63,31548.66L57359.54,31329.58L57528.46,31246.67L57826.86,31055.13Z",[0.5789381,0.3219216],4],["Ukraine",[0.5613489,0.3287976,0.6113355,0.3585698],"M58829.44,32985.58L58933.18,33003.86L59003.35,32900.83L59087.71,32923.63L59375.75,32879.76L59553.26,33135.52L59483.88,33226.2L59506.89,33364.44L59728.38,33385.93L59827.2,33577.29L59821.14,33663.53L60173.94,33816.76L60387.07,33747.89L60558.51,33950.89L60720.83,33946.23L61130.29,34086.17L61133.55,34211.64L61020.74,34433.54L61082.12,34664.74L61038.41,34803.36L60769.6,34833.71L60626.42,34948.92L60617.65,35130.96L60395.87,35163.57L60211.07,35295.0L59951.02,35316.35L59711.76,35466.66L59725.74,35680.81L59683.83,35668.68L59647.78,35589.9L59558.45,35574.11L59360.96,35488.2L59287.77,35587.4L59249.6,35543.92L58817.82,35442.48L58798.7,35291.94L58541.32,35341.77L58438.22,35563.21L58223.14,35856.98L58097.15,35789.12L57966.61,35852.75L57842.65,35779.86L57912.57,35736.78L57961.11,35600.16L58037.14,35472.43L58017.49,35400.38L58075.59,35368.19L58102.96,35424.0L58266.66,35435.78L58340.18,35406.0L58288.39,35365.11L58308.01,35304.85L58211.02,35201.69L58170.87,35030.97L58069.69,34963.81L58089.64,34824.0L57964.14,34712.34L57849.87,34696.77L57645.15,34566.64L57460.51,34608.04L57394.26,34669.61L57277.07,34669.55L57207.21,34766.78L57002.15,34806.62L56907.31,34870.13L56778.35,34768.96L56600.27,34767.42L56428.4,34721.41L56308.48,34810.29L56289.12,34698.98L56134.89,34585.42L56189.12,34416.01L56266.15,34305.88L56326.78,34330.61L56255.13,34139.37L56507.36,33780.73L56645.21,33730.05L56675.0,33607.37L56535.3,33220.82L56668.08,33203.38L56820.31,33081.77L57035.5,33071.78L57316.1,33107.04L57626.13,33214.63L57844.89,33223.6L57949.34,33288.08L58053.57,33210.27L58126.37,33314.57L58377.05,33293.24L58487.53,33336.24L58505.4,33111.3L58590.99,33012.39L58829.44,32985.58Z",[0.5892802,0.3403309],3],["Poland",[0.5390959,0.3170155,0.56675,0.3433061],"M56523.37,32149.47L56535.43,32357.0L56612.48,32533.72L56610.89,32717.26L56444.3,32810.59L56530.0,33020.84L56535.3,33220.82L56675.0,33607.37L56645.21,33730.05L56507.36,33780.73L56255.13,34139.37L56326.78,34330.61L56266.15,34305.88L56002.17,34142.22L55802.21,34202.55L55671.07,34158.74L55506.95,34250.08L55366.86,34098.8L55252.66,34156.86L55236.98,34131.05L55109.14,33919.39L54902.62,33893.28L54876.27,33757.38L54685.77,33708.63L54644.3,33821.03L54493.4,33731.04L54510.73,33610.74L54303.05,33572.55L54171.39,33430.61L54057.53,33146.15L54079.17,32990.89L54010.44,32747.59L53909.59,32583.83L53987.03,32460.31L53922.14,32222.65L54111.92,32084.19L54545.41,31864.14L54895.23,31701.55L55172.46,31782.89L55193.4,31899.73L55461.29,31905.76L55803.4,31959.91L56314.19,31952.76L56456.66,32003.65L56523.37,32149.47Z",[0.5541402,0.3303588],3],["Austria",[0.5263332,0.3432566,0.5471657,0.3540283],"M54716.57,34710.11L54695.49,34879.48L54539.05,34880.3L54592.85,34969.59L54500.64,35232.66L54447.68,35301.11L54204.75,35311.19L54064.58,35402.83L53835.13,35371.57L53437.91,35267.09L53375.86,35125.57L53101.34,35196.4L53069.04,35273.66L52900.75,35215.94L52759.01,35204.89L52633.32,35130.71L52675.81,35030.58L52665.06,34957.71L52748.91,34935.01L52889.47,35049.07L52929.03,34940.69L53174.0,34958.24L53372.6,34884.35L53505.77,34897.01L53592.4,34981.31L53618.29,34911.37L53578.92,34641.07L53678.71,34588.0L53776.65,34394.15L53983.03,34529.66L54139.29,34357.28L54237.06,34325.66L54452.68,34454.58L54583.13,34432.71L54711.19,34512.17L54688.88,34565.43L54716.57,34710.11Z",[0.5392514,0.3496026],4],["Hungary",[0.5450064,0.3450088,0.5630848,0.3567215],"M56134.89,34585.42L56289.12,34698.98L56308.48,34810.29L56138.82,34896.99L56007.37,35174.97L55839.43,35449.42L55616.72,35525.15L55443.35,35507.4L55230.51,35612.59L55230.51,35612.59L55126.68,35672.15L54897.24,35595.46L54689.59,35423.44L54601.34,35373.81L54547.36,35237.15L54500.64,35232.66L54592.85,34969.59L54539.05,34880.3L54695.49,34879.48L54716.57,34710.11L54857.91,34816.39L54960.31,34861.49L55193.48,34810.8L55215.84,34727.47L55326.21,34715.15L55461.49,34650.47L55491.52,34677.13L55621.96,34625.02L55687.1,34526.5L55778.14,34500.88L56075.62,34628.2L56134.89,34585.42Z",[0.5540219,0.3513722],5],["Moldova",[0.5739426,0.3456664,0.5834018,0.3577986],"M57394.26,34669.61L57460.51,34608.04L57645.15,34566.64L57849.87,34696.77L57964.14,34712.34L58089.64,34824.0L58069.69,34963.81L58170.87,35030.97L58211.02,35201.69L58308.01,35304.85L58288.39,35365.11L58340.18,35406.0L58266.66,35435.78L58102.96,35424.0L58075.59,35368.19L58017.49,35400.38L58037.14,35472.43L57961.11,35600.16L57912.57,35736.78L57842.65,35779.86L57792.9,35598.33L57822.23,35427.1L57813.34,35249.68L57653.1,35006.99L57564.96,34833.23L57478.94,34710.21L57394.26,34669.61Z",[0.5791331,0.3499472],6],["Romania",[0.5561672,0.3466955,0.582296,0.3648197],"M57842.65,35779.86L57966.61,35852.75L58097.15,35789.12L58223.14,35856.98L58229.6,35958.6L58094.89,36043.02L58010.52,36006.31L57932.8,36474.66L57769.47,36434.27L57567.33,36293.91L57240.32,36383.78L57102.58,36481.97L56694.63,36461.75L56481.19,36401.71L56373.56,36429.92L56293.65,36271.07L56242.78,36203.4L56307.15,36137.67L56238.62,36089.06L56151.41,36176.47L55989.45,36063.09L55967.65,35901.22L55798.42,35808.34L55767.27,35682.06L55616.72,35525.15L55839.43,35449.42L56007.37,35174.97L56138.82,34896.99L56308.48,34810.29L56428.4,34721.41L56600.27,34767.42L56778.35,34768.96L56907.31,34870.13L57002.15,34806.62L57207.21,34766.78L57277.07,34669.55L57394.26,34669.61L57478.94,34710.21L57564.96,34833.23L57653.1,35006.99L57813.34,35249.68L57822.23,35427.1L57792.9,35598.33L57842.65,35779.86Z",[0.5693684,0.3568259],3],["Lithuania",[0.5584883,0.3095338,0.5738563,0.3215268],"M57359.54,31329.58L57385.63,31548.66L57157.9,31703.76L57093.43,31974.24L56791.86,32152.68L56523.37,32149.47L56456.66,32003.65L56314.19,31952.76L56291.96,31830.82L56321.6,31699.12L56198.81,31622.38L55907.9,31537.32L55848.83,31123.89L56166.99,30970.79L56632.85,31002.9L56905.75,30953.38L56944.7,31057.43L57092.51,31089.45L57359.54,31329.58Z",[0.5669165,0.315795],5],["Latvia",[0.5584883,0.3013463,0.5782686,0.3132958],"M57580.05,30392.44L57713.89,30511.03L57737.58,30758.37L57826.86,31055.13L57528.46,31246.67L57359.54,31329.58L57092.51,31089.45L56944.7,31057.43L56905.75,30953.38L56632.85,31002.9L56166.99,30970.79L55848.83,31123.89L55858.45,30745.93L55994.96,30424.78L56256.76,30247.83L56477.35,30632.84L56700.2,30622.91L56753.57,30226.97L56990.17,30134.63L57111.89,30198.75L57350.98,30391.48L57580.05,30392.44Z",[0.5707187,0.3060188],5],["Estonia",[0.5648328,0.2925477,0.5781436,0.3039244],"M57772.54,29329.14L57772.53,29329.14L57814.36,29424.36L57616.71,29735.27L57699.08,30227.76L57580.05,30392.44L57350.98,30391.48L57111.89,30198.75L56990.17,30134.63L56753.57,30226.97L56785.81,29916.93L56683.67,29983.59L56507.38,29795.01L56483.28,29486.05L56834.5,29334.35L57184.5,29254.77L57485.87,29345.31L57772.53,29329.13L57772.54,29329.14Z",[0.5718531,0.2973512],6],["Germany",[0.5166352,0.3163797,0.5417139,0.3504907],"M53922.14,32222.65L53987.03,32460.31L53909.59,32583.83L54010.44,32747.59L54079.17,32990.89L54057.53,33146.15L54171.39,33430.61L54047.42,33476.72L53974.17,33425.92L53904.51,33509.98L53705.04,33595.16L53601.9,33704.22L53400.03,33799.06L53448.66,33927.82L53478.06,34109.15L53619.81,34211.79L53776.65,34394.15L53678.71,34588.0L53578.92,34641.07L53618.29,34911.37L53592.4,34981.31L53505.77,34897.01L53372.6,34884.35L53174.0,34958.24L52929.03,34940.69L52889.47,35049.07L52748.91,34935.01L52665.06,34957.71L52367.39,34831.56L52310.36,34921.26L52074.1,34918.38L52109.35,34622.75L52249.8,34334.68L51849.51,34256.53L51718.42,34144.91L51734.1,33956.69L51678.63,33859.07L51710.18,33564.21L51663.52,33098.35L51830.39,33098.16L51900.8,32928.18L51970.01,32508.59L51918.09,32351.38L51972.34,32252.28L52204.51,32226.76L52256.03,32330.07L52444.65,32098.34L52381.14,31920.29L52368.4,31647.82L52578.35,31711.52L52756.08,31637.97L52760.99,31824.16L53041.7,31935.57L53038.74,32104.06L53321.18,32015.09L53477.34,31884.61L53790.96,32072.45L53922.14,32222.65Z",[0.5268843,0.3349464],2],["Bulgaria",[0.5621681,0.3627107,0.579328,0.3740614],"M56293.65,36271.07L56373.56,36429.92L56481.19,36401.71L56694.63,36461.75L57102.58,36481.97L57240.32,36383.78L57567.33,36293.91L57769.47,36434.27L57932.8,36474.66L57788.64,36633.31L57687.19,36904.7L57776.87,37118.95L57537.71,37068.76L57254.73,37186.32L57251.7,37371.24L56999.22,37406.14L56803.51,37276.73L56581.13,37378.57L56375.66,37367.88L56355.94,37121.97L56216.81,37001.69L56262.5,36948.62L56232.39,36903.79L56279.11,36783.44L56385.01,36664.59L56250.04,36499.49L56225.12,36358.86L56293.65,36271.07Z",[0.5698808,0.3693076],4],["Greece",[0.5559723,0.3718632,0.5739005,0.396369],"M57302.78,39507.87L57268.05,39608.09L56868.05,39636.9L56870.84,39580.95L56531.94,39514.67L56583.33,39369.67L56735.18,39484.7L56951.39,39465.29L57158.11,39489.47L57151.4,39548.68L57302.78,39507.87Z M56375.66,37367.88L56581.13,37378.57L56803.51,37276.73L56999.22,37406.14L57251.7,37371.24L57254.73,37186.32L57390.05,37284.82L57304.06,37516.05L57238.04,37557.25L57068.8,37546.81L56923.85,37512.08L56587.45,37607.49L56780.0,37812.55L56638.88,37871.69L56484.17,37872.05L56337.22,37684.7L56285.08,37764.71L56347.15,37981.15L56486.12,38149.91L56381.42,38228.32L56536.12,38392.46L56673.62,38495.2L56677.78,38694.19L56420.83,38601.05L56502.77,38780.02L56326.38,38816.71L56431.73,39123.11L56247.23,39127.43L56019.45,38976.87L55915.28,38697.71L55866.68,38463.24L55758.34,38300.0L55616.03,38096.01L55597.23,37993.53L55726.39,37817.99L55743.05,37699.67L55833.33,37646.7L55838.9,37550.42L56020.6,37517.88L56126.49,37437.38L56277.03,37444.53L56322.71,37380.16L56375.66,37367.88Z",[0.5603491,0.3804117],3],["Turkey",[0.5723426,0.3706876,0.6244278,0.3932978],"M62436.85,38863.66L62303.74,38922.48L62206.18,38833.74L61883.09,38788.66L61763.78,38842.93L61447.8,38897.13L61298.13,38891.24L60978.49,39021.58L60749.97,39022.67L60602.15,38957.35L60296.32,39053.8L60205.42,38986.4L60190.39,39179.26L60115.99,39254.62L60041.6,39329.78L59939.47,39173.99L60044.67,39044.25L59875.26,39073.72L59642.93,38994.03L59451.92,39192.94L59030.32,39231.61L58805.44,39046.45L58506.01,39034.81L58441.97,39178.13L58249.99,39218.96L57981.36,39035.17L57678.11,39041.41L57513.55,38694.77L57310.62,38499.39L57445.75,38223.01L57269.66,38051.66L57577.78,37705.14L58005.55,37690.54L58122.22,37411.5L58651.65,37460.33L58985.55,37220.08L59309.25,37114.62L59768.81,37106.66L60253.65,37368.86L60652.13,37511.52L60975.72,37454.75L61214.84,37487.57L61542.8,37294.64L61838.76,37277.0L62106.32,37458.66L62153.52,37588.04L62126.79,37765.8L62333.34,37856.1L62442.78,37961.77L62252.56,38064.42L62339.28,38473.52L62284.93,38582.88L62436.85,38863.66L62436.85,38863.66Z M57254.73,37186.32L57537.71,37068.76L57776.87,37118.95L57809.87,37262.25L58052.35,37381.96L58001.79,37472.36L57671.95,37492.67L57553.44,37606.23L57321.67,37802.74L57234.26,37632.89L57238.04,37557.25L57304.06,37516.05L57390.05,37284.82L57254.73,37186.32Z",[0.5958563,0.3809416],2],["Albania",[0.5536236,0.3686304,0.558389,0.3799353],"M55838.9,37550.42L55833.33,37646.7L55743.05,37699.67L55726.39,37817.99L55597.23,37993.53L55550.0,37968.27L55544.44,37888.72L55390.58,37766.81L55366.41,37592.79L55389.88,37341.39L55427.79,37226.14L55381.05,37167.43L55381.05,37167.43L55362.36,37048.42L55482.79,36863.04L55500.45,36934.03L55575.19,36900.65L55634.38,37001.69L55700.82,37040.13L55719.51,37175.69L55719.51,37175.69L55684.22,37302.27L55723.66,37460.85L55838.9,37550.42Z",[0.5558718,0.3761931],6],["Croatia",[0.537936,0.3537381,0.5538624,0.3694161],"M54601.34,35373.81L54689.59,35423.44L54897.24,35595.46L55126.68,35672.15L55230.51,35612.59L55297.99,35766.69L55386.24,35879.4L55279.3,36027.34L55153.67,35940.43L54961.61,35945.88L54722.82,35880.48L54593.04,35889.22L54532.82,35970.88L54433.16,35880.48L54375.01,36043.61L54511.02,36225.97L54571.23,36346.04L54698.93,36489.93L54804.83,36574.78L54909.7,36734.08L55155.56,36877.49L55125.0,36941.61L55125.0,36941.61L54863.88,36801.83L54702.78,36665.03L54448.72,36551.48L54215.13,36267.87L54271.18,36238.88L54144.53,36075.0L54139.33,35942.6L53960.76,35880.48L53875.63,36050.1L53793.6,35918.65L53799.83,35781.5L53809.74,35775.09L54003.32,35788.63L54054.2,35721.68L54148.68,35786.44L54257.69,35794.11L54256.65,35683.17L54353.2,35642.4L54380.2,35480.76L54601.34,35373.81Z",[0.5454789,0.356537],6],["Switzerland",[0.5167295,0.3483156,0.5290075,0.3566519],"M52665.06,34957.71L52675.81,35030.58L52633.32,35130.71L52759.01,35204.89L52900.75,35215.94L52878.72,35381.96L52756.34,35449.9L52550.8,35399.44L52490.64,35561.4L52358.32,35574.12L52310.18,35510.64L52154.44,35646.25L52020.51,35665.19L51901.0,35579.72L51805.58,35403.69L51672.95,35466.74L51677.05,35284.03L51880.2,35055.12L51871.27,34950.82L51997.83,34988.66L52074.1,34918.38L52310.36,34921.26L52367.39,34831.56L52665.06,34957.71Z",[0.5207332,0.3528673],4],["Luxembourg",[0.5157613,0.3385907,0.517341,0.3415394],"M51678.63,33859.07L51734.1,33956.69L51718.42,34144.91L51638.27,34153.94L51576.13,34116.82L51606.23,33875.41L51678.63,33859.07Z",[0.5168823,0.3402923],6],["Belgium",[0.5069821,0.33267,0.5171018,0.3411682],"M51710.18,33564.21L51678.63,33859.07L51606.23,33875.41L51576.13,34116.82L51333.12,33920.8L51190.56,33954.41L50996.72,33750.05L50867.57,33574.47L50738.45,33567.23L50698.21,33412.1L50920.83,33324.55L50920.84,33324.56L50920.83,33324.57L51124.19,33359.44L51381.66,33267.0L51557.49,33461.28L51710.18,33564.21Z",[0.5133346,0.3357226],2],["Netherlands",[0.5092083,0.3233819,0.5197001,0.3356421],"M51918.09,32351.38L51970.01,32508.59L51900.8,32928.18L51830.39,33098.16L51663.52,33098.35L51710.18,33564.21L51557.49,33461.28L51381.66,33267.0L51124.19,33359.44L50920.83,33324.57L50920.84,33324.56L51063.97,33201.99L51307.22,32532.77L51687.27,32338.19L51918.09,32351.38Z",[0.5155873,0.3284011],5],["Portugal",[0.4735373,0.3701664,0.4822525,0.389792],"M47490.33,37166.3L47591.13,37071.31L47704.48,37016.64L47774.12,37199.74L47938.19,37199.3L47985.75,37152.21L48147.61,37165.25L48225.25,37351.66L48096.91,37451.68L48093.33,37737.64L48048.22,37790.91L48037.06,37962.17L47917.05,37991.88L48028.32,38207.17L47951.64,38441.02L48047.42,38546.15L48009.3,38641.9L47906.36,38773.4L47929.52,38888.97L47817.89,38979.2L47671.44,38930.35L47528.1,38968.6L47570.53,38695.48L47544.44,38478.84L47420.15,38446.19L47353.73,38311.6L47375.84,38077.39L47486.58,37946.56L47506.29,37800.08L47564.25,37580.54L47558.1,37424.66L47502.56,37291.75L47490.33,37166.3Z",[0.4770229,0.3800013],2],["Spain",[0.4739087,0.3645895,0.508443,0.3928682],"M47929.52,38888.97L47906.36,38773.4L48009.3,38641.9L48047.42,38546.15L47951.64,38441.02L48028.32,38207.17L47917.05,37991.88L48037.06,37962.17L48048.22,37790.91L48093.33,37737.64L48096.91,37451.68L48225.25,37351.66L48147.61,37165.25L47985.75,37152.21L47938.19,37199.3L47774.12,37199.74L47704.48,37016.64L47591.13,37071.31L47490.33,37166.3L47504.32,36899.09L47390.87,36734.81L47783.84,36458.95L48123.75,36528.22L48496.7,36525.8L48792.27,36591.19L49022.91,36571.12L49471.85,36583.79L49582.56,36732.01L50093.9,36904.08L50194.89,36822.38L50507.44,36993.0L50829.44,36944.23L50844.3,37161.99L50581.07,37409.25L50225.15,37487.18L50200.37,37610.71L50029.64,37812.93L49922.58,38106.88L50030.91,38311.21L49870.24,38469.6L49810.17,38698.63L49600.45,38768.45L49403.76,39036.1L49051.17,39041.38L48786.42,39034.82L48612.44,39156.85L48506.34,39286.82L48370.44,39258.33L48267.58,39142.03L48188.84,38942.86L47929.52,38888.97Z",[0.4903758,0.3782491],2],["Ireland",[0.4722859,0.3156594,0.4832417,0.3318017],"M48278.37,32170.65L48324.17,32504.36L48114.21,32913.81L47621.77,33180.17L47228.59,33112.36L47453.81,32637.57L47308.74,32164.15L47686.67,31791.58L47896.62,31565.94L47953.88,31824.54L47896.62,32079.81L48068.41,32073.3L48278.37,32170.65Z",[0.4783373,0.3253881],3],["New Caledonia",[0.9556378,0.5570318,0.9642223,0.5638706],"M96050.0,55992.31L96277.78,56177.28L96422.23,56315.02L96316.68,56387.06L96163.81,56305.94L95965.1,56171.18L95786.06,56013.1L95602.22,55803.6L95563.78,55703.18L95683.32,55707.43L95838.9,55808.12L95961.11,55909.04L96050.0,55992.31Z",[0.9585667,0.5598776],3],["Solomon Islands",[0.9346982,0.5183722,0.9511073,0.5302538],"M95033.06,52928.25L95110.73,53025.38L94916.68,53023.58L94811.05,52849.76L94977.05,52918.07L95033.06,52928.25Z M94911.11,52679.23L94869.28,52731.17L94663.4,52487.16L94605.55,52319.28L94700.01,52319.28L94800.0,52544.1L94911.11,52679.23Z M94681.17,52756.16L94572.94,52762.44L94402.62,52733.91L94344.45,52690.5L94361.93,52578.7L94545.27,52622.99L94635.7,52682.09L94681.17,52756.16Z M94344.45,52235.1L94409.73,52324.14L94421.5,52380.57L94203.8,52261.51L94051.7,52160.72L93947.54,52067.42L93988.88,52038.89L94116.67,52106.12L94344.45,52235.1Z M93650.0,51955.36L93760.67,52046.68L93705.39,52062.63L93583.9,51998.81L93469.82,51883.81L93484.12,51837.22L93650.0,51955.36Z",[0.9421402,0.5223777],3],["New Zealand",[0.9625254,0.6020455,0.9958808,0.6468174],"M99134.95,62166.02L99030.0,62362.38L98892.34,62614.23L98677.66,62762.07L98629.97,62664.66L98514.16,62611.35L98674.34,62309.17L98583.38,62109.08L98284.46,61964.62L98292.29,61834.54L98493.0,61709.87L98539.85,61436.94L98526.95,61209.89L98414.45,60976.7L98421.95,60915.69L98289.17,60773.34L98070.6,60470.74L97954.45,60230.99L98057.51,60204.55L98208.69,60392.31L98424.83,60480.39L98503.34,60785.18L98704.62,61149.82L98710.44,60912.71L98835.8,61007.15L98877.36,61270.88L99100.89,61385.31L99288.56,61413.48L99447.32,61279.44L99588.08,61319.97L99520.76,61633.4L99436.24,61841.61L99224.16,61834.24L99149.99,61943.35L99175.82,62098.59L99134.95,62166.02Z M97129.95,63466.95L97368.03,63267.11L97534.75,63070.74L97658.25,62791.52L97763.53,62697.48L97804.79,62491.25L97999.61,62321.85L98061.22,62477.62L98124.23,62629.9L98321.78,62480.43L98402.11,62636.25L98402.37,62792.48L98299.01,62965.62L98117.43,63243.69L97975.35,63396.9L98077.81,63581.47L97863.5,63586.22L97625.81,63731.87L97551.43,63987.11L97393.53,64387.44L97175.4,64566.55L97036.76,64681.74L96780.93,64673.13L96601.04,64540.17L96299.13,64511.94L96252.54,64365.0L96401.78,64071.12L96751.05,63685.95L96930.39,63613.26L97129.95,63466.95Z",[0.9799639,0.6205485],2],["Australia",[0.8148304,0.5298066,0.9265819,0.6349736],"M91024.79,62436.93L91191.41,62461.59L91211.07,62901.65L91115.92,63030.93L91087.24,63335.55L90990.16,63231.42L90797.32,63497.36L90739.81,63476.74L90568.99,63464.81L90397.76,63139.05L90359.75,62890.86L90199.46,62567.3L90206.6,62398.69L90388.33,62431.16L90656.7,62558.13L90807.94,62507.6L91024.79,62436.93Z M85041.31,59461.49L84746.84,59630.33L84506.01,59706.62L84452.49,59880.73L84349.91,60016.38L84114.18,60024.51L83939.74,60054.29L83694.22,59993.25L83494.52,60029.77L83303.8,60045.13L83138.58,60224.34L83057.59,60209.1L82918.25,60304.49L82784.71,60412.18L82582.09,60398.85L82395.86,60398.73L82101.21,60182.92L81951.89,60119.07L81957.95,59927.25L82095.87,59881.87L82142.96,59806.13L82133.16,59687.05L82167.12,59457.91L82136.0,59263.99L81989.14,58936.03L81943.62,58752.34L81955.57,58570.09L81844.99,58363.1L81837.92,58270.08L81714.88,58144.4L81680.25,57898.58L81521.53,57651.92L81483.04,57519.7L81605.1,57653.75L81511.38,57366.81L81649.14,57456.24L81731.35,57576.02L81726.71,57417.68L81589.24,57175.58L81562.6,57079.17L81498.2,56987.8L81528.35,56811.8L81585.28,56737.14L81623.17,56585.84L81593.49,56409.75L81708.27,56193.99L81729.25,56422.38L81846.6,56216.02L82072.27,56116.08L82207.6,55988.95L82419.89,55879.83L82546.2,55856.65L82622.65,55893.26L82841.54,55782.69L83010.02,55749.84L83052.17,55685.01L83125.69,55658.03L83279.23,55665.0L83571.17,55578.54L83722.18,55447.74L83793.09,55290.76L83956.02,55142.1L83968.51,55025.55L83975.77,54867.18L84170.16,54620.57L84287.16,54871.14L84405.37,54813.13L84306.46,54676.0L84393.63,54535.54L84516.19,54598.21L84549.92,54378.39L84701.71,54236.7L84768.69,54123.25L84908.36,54074.36L84912.72,53994.24L85034.76,54027.69L85039.67,53955.66L85161.83,53914.66L85296.07,53876.08L85501.29,54007.5L85655.47,54177.48L85829.32,54179.44L86005.96,54206.41L85947.11,54048.72L86080.18,53819.11L86205.41,53744.46L86162.08,53673.16L86282.72,53510.45L86450.97,53410.14L86593.08,53443.91L86826.47,53390.37L86821.45,53245.32L86617.97,53152.01L86765.9,53110.88L86949.88,53181.09L87097.46,53297.37L87331.41,53370.01L87410.73,53341.27L87582.91,53428.61L87745.19,53347.26L87849.55,53371.99L87914.58,53317.43L88042.12,53457.99L87968.09,53610.36L87862.61,53725.57L87767.16,53735.07L87799.34,53849.29L87717.73,53992.33L87619.07,54133.31L87638.94,54214.45L87859.77,54373.55L88073.71,54466.03L88216.8,54565.55L88417.56,54737.22L88495.88,54736.93L88641.26,54811.28L88683.49,54901.12L88948.68,54999.94L89132.07,54900.38L89186.42,54744.31L89242.8,54615.84L89277.28,54457.3L89361.72,54228.01L89323.16,54089.07L89343.2,54005.63L89311.07,53841.8L89347.48,53626.73L89400.75,53568.86L89357.5,53473.82L89424.62,53323.18L89477.36,53167.38L89484.36,53086.6L89587.57,52980.66L89665.92,53119.04L89685.21,53296.86L89754.43,53331.18L89766.29,53450.51L89867.26,53595.29L89888.1,53756.75L89878.28,53860.55L89978.36,54085.34L90156.59,53977.2L90248.59,54098.58L90381.87,54210.77L90353.33,54338.36L90412.57,54585.97L90454.73,54730.63L90524.7,54766.05L90600.09,55014.77L90573.24,55166.2L90663.19,55365.0L90964.19,55518.69L91160.44,55658.92L91346.78,55787.73L91310.41,55859.58L91469.28,56046.08L91577.32,56369.8L91688.16,56303.86L91800.82,56434.01L91868.68,56387.79L91916.54,56707.46L92113.66,56893.83L92242.65,57010.11L92459.78,57257.98L92537.82,57505.67L92544.99,57682.42L92525.81,57875.31L92658.19,58141.88L92642.25,58421.75L92594.19,58569.17L92519.23,58855.02L92524.89,59040.14L92469.88,59273.12L92347.22,59571.36L92141.42,59733.73L92039.99,59991.57L91947.38,60157.33L91865.04,60449.1L91757.84,60619.0L91687.56,60876.09L91651.7,61114.95L91665.91,61225.32L91506.63,61347.13L91195.73,61359.91L90939.37,61504.52L90811.7,61641.83L90643.87,61794.87L90413.79,61637.3L90243.6,61574.71L90286.73,61390.57L90134.91,61457.23L89891.66,61714.07L89651.51,61617.58L89493.98,61561.45L89335.16,61536.12L89066.27,61433.95L88886.71,61217.51L88835.16,60953.32L88770.6,60778.98L88634.11,60639.82L88366.87,60598.63L88458.18,60433.41L88390.99,60182.35L88255.32,60416.28L88008.17,60478.71L88153.44,60291.15L88195.52,60096.83L88302.81,59932.94L88280.65,59686.93L88054.68,59970.43L87881.13,60084.92L87774.73,60352.98L87557.84,60213.99L87566.45,60035.72L87392.62,59793.91L87246.08,59669.75L87298.31,59593.53L86941.88,59394.34L86746.69,59384.98L86479.54,59225.97L85982.16,59256.81L85622.48,59373.8L85306.35,59483.26L85041.31,59461.49Z",[0.8723603,0.5691004],2],["Sri Lanka",[0.7213755,0.4725762,0.7271888,0.4833911],"M72718.88,47904.23L72677.03,48195.65L72560.56,48275.21L72318.99,48339.11L72186.8,48116.88L72137.55,47714.17L72263.28,47257.62L72455.23,47414.13L72584.53,47612.15L72718.88,47904.23Z",[0.7241801,0.4788797],3],["People's Republic of China",[0.7046538,0.3236228,0.8750731,0.4485789],"M80409.78,44857.89L80182.0,44767.17L80173.95,44514.54L80310.85,44380.93L80614.33,44298.12L80774.04,44305.13L80836.13,44417.86L80714.07,44547.51L80649.77,44717.14L80409.78,44857.89Z M72294.44,36990.52L72272.26,36775.27L72462.84,36676.32L72212.81,36004.88L72763.08,35847.62L72905.26,35759.5L73105.69,35037.78L73656.75,35172.23L73811.25,34987.34L73824.51,34571.4L74055.22,34532.23L74266.66,34250.99L74375.35,34216.0L74448.29,34511.12L74681.75,34732.74L75078.01,34888.28L75269.67,35218.13L75162.71,35687.97L75262.65,35859.84L75592.75,35927.25L75966.87,35982.14L76302.48,36225.51L76474.13,36268.59L76600.68,36623.28L76763.72,36848.91L77069.93,36840.11L77643.28,36924.77L78012.74,36872.27L78286.96,36928.47L78697.85,37156.27L79033.97,37155.94L79156.94,37271.71L79480.37,37071.44L79929.1,36941.03L80345.44,36926.74L80670.03,36793.79L80869.36,36589.89L81063.77,36460.95L81018.82,36333.7L80930.1,36184.64L81075.92,35932.37L81232.24,35967.93L81517.75,36047.45L81794.54,35838.61L82218.08,35684.98L82421.63,35420.4L82617.14,35305.51L83020.65,35251.73L83239.8,35297.44L83270.23,35153.04L83018.49,34866.19L82795.6,34733.72L82582.09,34886.57L82308.04,34822.21L82150.79,34874.66L82079.24,34705.17L82275.5,34285.14L82410.78,33962.59L82744.23,34124.74L83135.68,33852.64L83133.16,33661.03L83383.91,33191.7L83538.39,33047.7L83534.94,32797.24L83382.52,32688.46L83611.97,32458.81L83957.15,32374.91L84325.41,32362.28L84741.17,32500.71L84985.1,32670.59L85156.78,33128.62L85260.88,33320.95L85357.63,33592.28L85460.39,34017.82L85943.84,34154.83L86272.86,34456.35L86385.35,34848.39L86807.41,34848.87L87048.22,34685.15L87507.31,34561.98L87361.34,34935.73L87253.43,35085.91L87158.23,35529.37L86971.42,35915.83L86634.29,35845.98L86395.89,35985.09L86469.04,36318.87L86429.08,36771.5L86287.18,36781.74L86288.89,36973.59L86109.52,36750.48L85999.07,36962.32L85570.06,37123.84L85613.45,37320.19L85373.27,37306.7L85241.41,37190.17L85050.57,37453.06L84744.43,37650.42L84518.23,37883.83L84129.88,37988.91L83925.39,38156.92L83626.26,38254.54L83773.89,38088.61L83715.77,37948.31L83935.72,37704.26L83788.99,37512.33L83546.84,37641.8L83233.22,37894.85L83062.07,38127.56L82789.65,38144.8L82647.97,38311.52L82794.36,38551.19L83021.71,38609.03L83031.01,38766.56L83250.78,38868.56L83562.07,38618.5L83808.68,38755.13L83988.32,38764.45L84033.33,38947.13L83640.05,39044.0L83510.28,39230.28L83240.16,39402.22L83097.56,39640.33L83396.53,39825.86L83505.66,40154.93L83674.73,40458.18L83863.37,40709.99L83858.87,40951.54L83684.52,41039.86L83750.98,41211.65L83914.48,41311.2L83871.79,41570.96L83801.23,41821.75L83646.02,41850.06L83443.19,42189.35L83218.19,42596.36L82960.24,42962.56L82578.22,43243.38L82191.87,43497.74L81878.84,43532.31L81709.04,43665.85L81612.99,43568.34L81455.85,43717.55L81067.66,43867.4L80773.74,43913.17L80678.9,44227.14L80524.96,44244.49L80452.13,44029.05L80517.91,43913.8L80145.23,43818.18L80013.94,43866.83L79734.28,43789.26L79602.02,43667.52L79645.95,43494.31L79392.01,43439.24L79258.11,43325.89L79021.35,43486.81L78751.25,43521.57L78529.72,43520.05L78380.68,43593.47L78236.67,43637.5L78278.64,43979.59L78130.56,43971.46L78105.56,43901.41L78097.23,43777.86L77893.48,43864.91L77773.19,43809.89L77566.92,43697.48L77647.78,43447.65L77471.87,43389.18L77405.63,43110.12L77112.42,43160.55L77145.72,42798.45L77408.84,42541.45L77420.03,42285.8L77411.86,42046.95L77290.62,41972.2L77197.77,41786.92L77035.31,41810.37L76735.79,41763.21L76829.61,41630.32L76699.36,41432.56L76501.33,41566.61L76268.33,41488.45L75948.15,41690.62L75695.31,41925.2L75471.29,41964.5L75349.68,41879.99L75202.92,41872.33L75004.4,41799.38L74854.39,41879.32L74670.62,42112.5L74647.31,41865.43L74477.9,41931.59L74154.03,41900.87L73839.81,41828.66L73614.34,41689.94L73398.49,41627.49L73305.28,41474.82L73149.2,41429.07L72868.75,41220.53L72646.06,41121.64L72530.9,41198.62L72144.82,40973.11L71871.92,40767.48L71794.01,40406.17L71993.37,40450.45L72002.47,40281.83L71891.97,40111.83L71920.07,39838.78L71621.51,39441.75L71164.68,39303.43L71082.47,39038.64L70877.23,38876.7L70827.78,38776.52L70786.11,38576.39L70795.78,38438.97L70627.09,38358.18L70535.79,38393.94L70465.38,38063.31L70544.45,37980.9L70506.18,37896.33L70771.35,37724.69L70963.29,37653.25L71257.32,37702.25L71362.36,37468.12L71718.67,37424.3L71817.68,37277.35L72255.4,37075.33L72294.44,36990.52Z",[0.7953814,0.4044571],2],["Taiwan",[0.8336283,0.4273343,0.8387535,0.4374176],"M83827.17,43009.29L83659.9,43495.33L83540.86,43741.76L83394.47,43488.1L83362.83,43264.06L83526.3,42965.29L83748.62,42733.43L83875.35,42824.83L83827.17,43009.29Z",[0.835745,0.4323491],3],["Italy",[0.5187499,0.3512557,0.551334,0.3905485],"M52900.75,35215.94L53069.04,35273.66L53101.34,35196.4L53375.86,35125.57L53437.91,35267.09L53835.13,35371.57L53805.03,35569.47L53871.56,35739.12L53650.45,35681.22L53424.61,35822.02L53439.97,36017.49L53405.96,36128.91L53497.01,36326.66L53757.47,36520.62L53897.17,36835.53L54206.27,37138.47L54423.94,37136.16L54491.64,37218.58L54413.71,37292.63L54662.5,37426.41L54866.44,37537.78L55104.64,37728.62L55133.4,37796.61L55081.5,37926.44L54927.33,37757.02L54686.0,37697.03L54569.1,37932.0L54769.86,38065.66L54736.9,38252.61L54620.86,38273.77L54472.49,38577.84L54356.69,38604.98L54357.77,38497.11L54414.44,38306.78L54474.81,38230.59L54366.34,38022.69L54281.56,37840.37L54166.25,37795.12L54084.24,37637.72L53905.74,37571.11L53785.55,37423.2L53580.02,37399.27L53362.97,37231.89L53108.86,36988.48L52919.99,36770.95L52833.34,36392.84L52695.14,36347.96L52469.15,36220.07L52341.27,36272.51L52180.77,36451.71L52065.33,36479.89L52097.11,36312.53L51946.54,36263.38L51874.99,35961.3L51971.29,35841.27L51889.54,35692.4L51901.0,35579.72L52020.51,35665.19L52154.44,35646.25L52310.18,35510.64L52358.32,35574.12L52490.64,35561.4L52550.8,35399.44L52756.34,35449.9L52878.72,35381.96L52900.75,35215.94Z M54100.35,38522.1L54311.22,38491.25L54211.18,38768.11L54252.75,38876.28L54194.44,39054.85L53982.01,38924.18L53840.76,38886.62L53453.06,38708.95L53491.93,38528.28L53816.99,38560.54L54100.35,38522.1Z M52419.44,37529.39L52558.34,37415.19L52724.99,37675.94L52685.98,38154.44L52559.67,38131.82L52446.37,38251.27L52341.19,38156.42L52330.07,37720.35L52266.67,37511.0L52419.44,37529.39Z",[0.5307692,0.3607735],2],["Denmark",[0.5224722,0.3025998,0.53525,0.317264],"M52756.08,31637.97L52578.35,31711.52L52368.4,31647.82L52255.64,31377.42L52247.22,30869.19L52293.5,30732.69L52373.18,30579.83L52617.91,30548.06L52715.43,30406.17L52938.89,30259.98L52929.47,30525.67L52847.22,30692.03L52880.55,30833.9L53031.16,30910.15L52963.28,31098.86L52880.55,31044.71L52680.55,31400.82L52756.08,31637.97Z M53436.36,31083.91L53525.0,31332.1L53358.33,31726.4L53067.65,31452.28L53028.86,31248.33L53436.36,31083.91Z",[0.5250505,0.3115574],4],["United Kingdom",[0.4789662,0.2978314,0.5046709,0.3393176],"M48278.37,32170.65L48068.41,32073.3L47896.62,32079.81L47953.88,31824.54L47896.62,31565.94L48129.49,31545.89L48427.24,31844.3L48278.37,32170.65Z M49140.6,32387.58L49141.09,32387.63L49181.94,32115.25L48995.92,31822.1L48991.67,31815.34L48654.4,31730.75L48588.19,31599.93L48689.14,31381.96L48597.78,31246.34L48448.22,31478.51L48431.94,31002.23L48291.67,30745.35L48392.55,30213.71L48608.33,29785.8L48830.14,29828.0L49165.28,29783.14L48868.38,30351.84L49151.39,30280.78L49455.76,30283.49L49383.34,30702.2L49133.61,31152.35L49420.83,31183.99L49442.87,31236.0L49690.28,31810.56L49880.42,31887.47L50051.38,32424.6L50130.55,32607.47L50467.09,32695.05L50433.33,32986.34L50291.82,33118.51L50402.74,33349.6L50152.87,33580.89L49781.25,33576.83L49308.33,33697.26L49178.81,33611.11L48995.15,33815.56L48738.19,33766.23L48543.05,33931.76L48395.4,33845.36L48802.78,33384.85L49051.43,33288.84L49049.24,33288.47L48615.45,33214.11L48536.86,33035.39L48827.13,32895.08L48675.0,32648.9L48727.78,32345.38L49140.6,32387.58Z",[0.4941213,0.3191691],2],["Iceland",[0.4324273,0.2499057,0.4621952,0.2698563],"M45969.81,25039.94L45905.66,25484.23L46219.52,25940.58L45858.38,26437.12L45057.1,26871.75L44817.71,26985.63L44452.01,26893.73L43676.95,26694.56L43950.42,26412.69L43345.82,26095.45L43837.67,25968.1L43825.72,25773.41L43242.73,25617.64L43430.41,25173.89L43851.41,25071.5L44284.37,25536.11L44706.43,25164.17L45055.94,25358.3L45508.94,24990.57L45969.81,25039.94Z",[0.4481286,0.2616851],3],["Azerbaijan",[0.6244278,0.3717372,0.6399801,0.3847738],"M62890.26,37173.72L62968.35,37186.23L63159.25,37411.59L63282.13,37436.81L63329.8,37342.77L63495.65,37193.04L63641.74,37388.48L63783.03,37649.29L63912.45,37666.38L63998.01,37764.71L63769.22,37793.98L63720.91,38074.72L63673.12,38200.32L63571.26,38283.78L63578.68,38459.73L63509.55,38477.38L63336.32,38291.44L63432.09,38114.49L63350.03,38008.94L63245.86,38035.55L62918.26,38299.78L62912.08,38051.46L62787.37,37992.44L62669.45,37894.15L62747.75,37778.57L62599.77,37653.46L62655.65,37561.59L62549.86,37497.99L62492.36,37401.1L62560.4,37340.69L62767.39,37446.97L62917.12,37468.87L62954.97,37425.64L62818.18,37225.09L62890.26,37173.72Z M62817.67,38310.25L62627.14,38262.86L62486.86,38097.62L62442.78,37961.77L62500.55,37952.02L62582.82,38048.73L62705.55,38047.92L62704.27,38103.38L62817.67,38310.25Z",[0.6311416,0.3771157],5],["Georgia",[0.6109861,0.365339,0.6295497,0.3746887],"M61098.61,36579.12L61132.49,36533.9L61367.28,36599.33L61776.22,36661.11L62154.44,36843.16L62203.11,36913.35L62371.56,36854.06L62630.63,36933.02L62715.67,37087.13L62890.26,37173.72L62818.18,37225.09L62954.97,37425.64L62917.12,37468.87L62767.39,37446.97L62560.4,37340.69L62492.36,37401.1L62106.32,37458.66L61838.76,37277.0L61542.8,37294.64L61584.21,37135.55L61514.85,36879.33L61354.3,36739.75L61200.39,36696.02L61098.61,36579.12Z",[0.6214881,0.3717021],5],["Philippines",[0.8254841,0.4476789,0.8514928,0.4844726],"M83564.97,46441.69L83423.18,46224.41L83661.15,46234.89L83757.61,46337.66L83683.94,46583.63L83564.97,46441.69Z M84051.69,47213.36L84121.41,47134.32L84152.06,46958.92L84305.24,46942.3L84260.49,47132.56L84466.09,46859.62L84439.57,47129.34L84339.77,47222.09L84252.76,47400.11L84165.52,47483.41L83994.46,47288.83L84051.69,47213.36Z M85104.67,47654.13L85132.92,47840.53L85149.28,47997.69L85054.66,48253.65L84953.17,47968.47L84823.29,48110.44L84911.99,48316.41L84832.36,48447.26L84505.5,48285.2L84427.42,48082.84L84512.13,47949.74L84336.17,47817.21L84248.91,47933.42L84118.2,47922.63L83912.64,48078.84L83866.65,47996.92L83975.66,47760.71L84150.67,47681.78L84302.14,47575.96L84400.32,47703.09L84611.52,47626.2L84656.84,47500.79L84853.16,47493.31L84836.7,47275.59L85061.87,47409.17L85085.18,47550.81L85104.67,47654.13Z M82917.94,47400.64L82548.41,47667.39L82684.58,47470.84L82885.25,47296.96L83052.04,47101.81L83197.64,46820.83L83247.13,47051.53L83063.74,47206.98L82917.94,47400.64Z M83982.49,44849.94L83937.3,44971.05L84032.13,45179.76L83958.98,45420.75L83795.22,45516.57L83751.41,45749.0L83813.56,45977.75L83960.81,46009.33L84083.69,45975.41L84430.64,46134.17L84404.2,46289.68L84494.8,46358.21L84465.95,46489.47L84249.45,46349.65L84146.85,46199.69L84075.38,46304.5L83898.51,46133.5L83646.22,46175.75L83507.95,46112.56L83522.05,45994.19L83608.84,45921.24L83525.93,45854.84L83490.04,45958.28L83352.9,45793.28L83311.37,45667.94L83301.05,45391.44L83412.91,45486.63L83441.68,45032.63L83532.19,44767.89L83700.36,44768.23L83871.56,44851.79L83957.22,44775.58L83982.49,44849.94Z M83899.55,46807.74L83856.54,46672.76L84023.28,46760.59L84200.06,46760.17L84194.68,46878.53L84066.03,46998.67L83889.61,47083.53L83879.82,46952.18L83899.55,46807.74Z M84861.82,46595.81L84939.85,46912.45L84725.52,46837.32L84731.32,46932.34L84799.29,47106.77L84667.17,47170.02L84655.6,46971.33L84571.97,46956.64L84528.48,46785.2L84691.95,46807.81L84688.33,46700.45L84518.54,46483.47L84785.31,46489.74L84861.82,46595.81Z",[0.8401806,0.4686945],2],["Malaysia",[0.778016,0.4807083,0.8310608,0.4978523],"M77801.6,48200.49L77849.89,48150.62L78076.53,48273.05L78098.39,48416.45L78281.74,48383.11L78372.55,48268.36L78436.43,48294.47L78600.47,48463.03L78717.0,48649.77L78732.94,48837.41L78703.37,48964.08L78730.4,49059.77L78750.68,49224.41L78848.52,49301.04L78957.76,49546.84L78952.45,49640.79L78755.47,49659.33L78492.67,49453.47L78164.07,49232.81L78131.54,49091.09L77970.95,48904.93L77932.61,48674.22L77832.42,48522.19L77862.85,48318.95L77801.6,48200.49Z M82745.01,48849.68L82504.23,48802.74L82184.87,48802.61L82088.63,49119.21L81981.68,49215.94L81839.27,49602.55L81612.74,49661.77L81349.95,49583.9L81216.74,49608.26L81054.87,49748.76L80877.54,49728.74L80698.35,49785.23L80508.4,49628.26L80462.02,49442.53L80665.59,49537.78L80880.24,49485.84L80936.13,49250.47L81054.7,49198.02L81387.67,49137.8L81586.93,48917.64L81723.34,48741.5L81849.89,48885.86L81908.21,48790.97L82040.96,48799.8L82057.14,48621.83L82069.64,48484.46L82283.54,48290.28L82423.64,48071.75L82536.01,48070.83L82678.72,48212.32L82691.41,48333.77L82874.36,48411.62L83106.08,48495.59L83086.3,48604.85L82899.92,48618.68L82949.53,48754.79L82745.01,48849.68Z",[0.8162141,0.4929736],3],["Brunei",[0.8172334,0.4848446,0.8206964,0.4888586],"M82069.64,48484.46L82057.14,48621.83L82040.96,48799.8L81908.21,48790.97L81849.89,48885.86L81723.34,48741.5L81833.32,48637.22L82069.64,48484.46Z",[0.8181998,0.4876312],6],["Slovenia",[0.5380503,0.3523266,0.5460134,0.3579411],"M53835.13,35371.57L54064.58,35402.83L54204.75,35311.19L54447.68,35301.11L54500.64,35232.66L54547.36,35237.15L54601.34,35373.81L54380.2,35480.76L54353.2,35642.4L54256.65,35683.17L54257.69,35794.11L54148.68,35786.44L54054.2,35721.68L54003.32,35788.63L53809.74,35775.09L53871.56,35739.12L53805.03,35569.47L53835.13,35371.57Z",[0.5414314,0.3555187],6],["Finland",[0.5573489,0.2224613,0.5875447,0.2912511],"M57942.2,23123.06L57901.65,23658.88L58327.06,24153.67L58070.72,24696.94L58393.79,25486.11L58206.79,26057.74L58456.86,26539.31L58343.3,26950.47L58754.47,27372.73L58650.0,27680.71L58391.97,28023.29L57797.22,28758.08L57797.22,28758.08L57797.22,28758.08L57293.1,28802.91L56804.62,29008.09L56352.69,29125.11L56191.88,28820.93L55922.85,28635.44L55984.68,28067.12L55849.78,27530.58L55982.23,27175.49L56234.1,26784.42L56869.59,26088.11L57055.02,25950.64L57026.12,25669.26L56639.83,25349.38L56546.08,25081.5L56538.74,23978.78L56105.15,23467.78L55734.89,23090.79L55901.37,22883.76L56210.07,23295.58L56572.79,23257.43L56871.02,23442.84L57135.89,23101.8L57272.12,22521.31L57703.41,22246.13L58059.88,22568.6L57942.2,23123.06Z",[0.5757679,0.2713688],3],["Slovakia",[0.5468888,0.340988,0.5626615,0.3486149],"M56266.15,34305.88L56189.12,34416.01L56134.89,34585.42L56075.62,34628.2L55778.14,34500.88L55687.1,34526.5L55621.96,34625.02L55491.52,34677.13L55461.49,34650.47L55326.21,34715.15L55215.84,34727.47L55193.48,34810.8L54960.31,34861.49L54857.91,34816.39L54716.57,34710.11L54688.88,34565.43L54711.19,34512.17L54750.55,34419.57L54873.61,34426.71L54968.47,34383.04L54975.98,34343.7L55029.16,34323.58L55047.36,34226.94L55111.11,34208.41L55154.16,34131.57L55236.98,34131.05L55252.66,34156.86L55366.86,34098.8L55506.95,34250.08L55671.07,34158.74L55802.21,34202.55L56002.17,34142.22L56266.15,34305.88Z",[0.5529163,0.3445452],6],["Czech Republic",[0.5340003,0.3342592,0.5523698,0.3452966],"M54171.39,33430.61L54303.05,33572.55L54510.73,33610.74L54493.4,33731.04L54644.3,33821.03L54685.77,33708.63L54876.27,33757.38L54902.62,33893.28L55109.14,33919.39L55236.98,34131.05L55154.16,34131.57L55111.11,34208.41L55047.36,34226.94L55029.16,34323.58L54975.98,34343.7L54968.47,34383.04L54873.61,34426.71L54750.55,34419.57L54711.19,34512.17L54583.13,34432.71L54452.68,34454.58L54237.06,34325.66L54139.29,34357.28L53983.03,34529.66L53776.65,34394.15L53619.81,34211.79L53478.06,34109.15L53448.66,33927.82L53400.03,33799.06L53601.9,33704.22L53705.04,33595.16L53904.51,33509.98L53974.17,33425.92L54047.42,33476.72L54171.39,33430.61Z",[0.5427154,0.3396525],5],["Eritrea",[0.6008978,0.4491616,0.6196701,0.4651259],"M60119.31,45950.87L60089.78,45835.93L60209.41,45412.24L60236.81,45219.55L60324.3,45130.44L60528.89,45082.6L60669.47,44916.16L60830.73,45253.2L60907.25,45518.97L61059.53,45659.49L61438.69,45931.09L61593.04,46094.43L61743.56,46259.37L61830.44,46357.38L61967.01,46443.08L61883.23,46512.59L61764.32,46487.88L61669.38,46395.74L61555.16,46228.5L61432.0,46136.69L61360.17,46037.85L61118.4,45922.91L60927.95,45919.47L60860.94,45859.45L60698.04,45926.96L60529.46,45796.57L60442.71,46010.79L60119.31,45950.87Z",[0.6063488,0.4555804],4],["Japan",[0.859468,0.3575481,0.9042865,0.4092554],"M89412.39,38153.19L89155.41,38511.46L89160.11,38873.55L89055.49,39150.21L89103.91,39322.47L88959.24,39562.91L88604.31,39722.27L88116.0,39742.97L87720.27,40125.61L87533.61,39997.37L87522.07,39746.26L87038.98,39820.61L86710.21,39978.68L86385.04,39985.1L86666.68,40230.25L86481.33,40788.84L86301.76,40925.54L86167.34,40799.29L86235.47,40504.51L86059.64,40408.76L85946.8,40181.75L86209.43,40079.18L86355.13,39868.76L86634.51,39694.53L86838.24,39462.43L87391.19,39360.57L87688.21,39430.45L87978.84,38816.72L88164.06,38982.98L88571.56,38633.61L88729.56,38496.63L88904.11,38060.58L88856.49,37652.8L88973.83,37420.72L89269.16,37352.87L89420.63,37860.96L89412.39,38153.19Z M90170.4,36377.07L90366.9,36212.92L90428.65,36645.17L90016.57,36749.35L89773.29,37123.49L89336.53,36866.61L89185.36,37276.47L88876.42,37282.06L88838.21,36910.04L88975.58,36618.0L89272.37,36596.78L89353.32,36061.84L89435.46,35754.81L89761.91,36164.04L89975.05,36294.64L90170.4,36377.07Z M86769.77,40126.0L86923.44,39926.64L87081.38,39965.4L87195.59,39824.31L87399.56,39896.8L87435.11,40011.66L87278.73,40213.26L87164.71,40106.57L87022.3,40183.9L86948.57,40377.66L86767.53,40283.49L86769.77,40126.0Z",[0.8845616,0.3921959],2],["Paraguay",[0.3258748,0.5547805,0.3491862,0.5796548],"M33842.67,55724.2L33924.81,55889.04L33906.35,56294.08L34199.58,56351.68L34312.97,56292.92L34500.57,56374.13L34552.59,56463.94L34578.43,56740.71L34610.9,56857.54L34714.47,56871.02L34818.66,56821.89L34918.62,56877.03L34918.48,57044.58L34880.85,57225.65L34826.31,57403.17L34780.89,57676.35L34528.93,57915.18L34309.25,57965.48L33997.29,57917.71L33717.17,57832.65L33990.65,57361.38L33950.77,57225.69L33664.69,57105.92L33325.29,56880.61L33098.18,56834.38L32587.48,56341.73L32696.89,55983.87L32703.9,55824.05L32837.13,55563.8L33321.23,55478.05L33579.15,55482.22L33837.92,55633.05L33842.67,55724.2Z",[0.3329267,0.5616966],4],["Yemen",[0.6183469,0.4462274,0.6475238,0.4647544],"M64444.45,44622.74L64661.72,45105.24L64752.38,45308.19L64551.45,45386.03L64497.7,45514.43L64491.16,45612.86L64214.59,45734.49L63770.72,45868.6L63522.01,46070.91L63399.71,46086.68L63316.37,46069.75L63154.01,46188.46L62976.97,46243.46L62743.78,46258.29L62673.62,46274.51L62612.91,46349.83L62540.1,46370.63L62497.09,46443.09L62359.6,46436.81L62270.86,46475.44L62078.6,46460.97L62006.35,46294.48L62014.29,46138.33L61968.87,46053.89L61914.51,45841.75L61834.69,45723.52L61890.28,45709.52L61861.79,45577.82L61895.46,45522.14L61883.15,45396.02L62005.1,45303.6L61976.61,45181.23L62050.22,45038.19L62164.31,45113.9L62239.61,45087.6L62560.18,45080.91L62611.11,45110.02L62879.63,45139.11L62986.11,45124.56L63055.56,45221.45L63185.19,45173.02L63384.26,44866.96L63643.52,44735.23L64444.45,44622.74Z",[0.6274288,0.4569044],3],["Saudi Arabia",[0.5962009,0.4055655,0.6546296,0.4539602],"M59710.01,41463.24L60019.15,41513.9L60139.23,41415.82L60205.7,41300.7L60417.66,41256.31L60463.37,41148.71L60555.24,41094.0L60278.38,40769.93L60834.69,40605.99L60887.63,40556.55L61222.22,40645.35L61636.11,40873.49L62419.31,41519.82L62935.75,41545.22L63183.28,41575.88L63252.46,41726.86L63448.91,41718.66L63557.67,41990.27L63694.32,42061.85L63741.92,42171.63L63931.23,42302.55L63948.04,42430.61L63920.36,42533.64L63955.52,42637.27L64035.39,42723.49L64072.38,42824.13L64113.92,42899.19L64197.89,42959.83L64274.89,42938.13L64327.64,43054.65L64338.25,43125.04L64444.65,43431.92L65279.67,43583.79L65335.65,43520.19L65462.96,43732.94L65277.77,44328.06L64444.45,44622.74L63643.52,44735.23L63384.26,44866.96L63185.19,45173.02L63055.56,45221.45L62986.11,45124.56L62879.63,45139.11L62611.11,45110.02L62560.18,45080.91L62239.61,45087.6L62164.31,45113.9L62050.22,45038.19L61976.61,45181.23L62005.1,45303.6L61883.15,45396.02L61847.1,45272.35L61763.33,45184.9L61741.91,45068.86L61598.44,44964.4L61450.39,44719.13L61372.04,44479.61L61179.9,44276.41L61056.02,44227.78L60872.06,43944.56L60839.92,43736.87L60851.76,43558.92L60692.44,43223.98L60562.18,43105.43L60412.12,43042.46L60320.78,42867.45L60335.97,42798.18L60258.79,42638.83L60177.67,42570.0L60069.2,42339.7L59900.05,42088.36L59758.39,41872.83L59620.09,41874.35L59663.27,41701.13L59675.62,41590.18L59710.01,41463.24Z",[0.6241656,0.4318803],2],["Antarctica",[0.0,0.7287442,1.0,1.0],"M36483.16,85917.41L36624.61,85917.48L37038.1,85630.86L37457.01,85917.48L37799.77,86506.12L37919.46,87373.67L37952.1,88018.78L37962.98,88815.9L37533.18,89326.72L37081.62,89753.96L36559.33,90158.65L35977.19,90503.87L35318.89,90399.58L34954.37,89820.68L35003.34,89133.19L35596.35,88690.66L35835.74,88169.05L36009.83,87517.98L36134.96,86976.1L36303.62,86478.97L36483.16,85917.41L36483.16,85917.41Z M31586.1,89188.48L32211.75,89252.9L32810.21,89415.07L33016.95,88744.29L33163.86,88190.72L33452.2,88838.46L33370.6,89678.16L33288.98,90459.21L32706.84,90217.49L32086.63,90320.6L31738.43,89744.56L31738.43,89678.16L31586.1,89188.48Z M29467.83,78683.71L29467.83,78683.71L29658.24,78582.32L29979.25,78616.04L30060.84,78182.72L30077.17,77872.99L30071.72,77223.28L30229.5,76854.17L30485.21,76732.92L30632.1,77022.34L30697.38,77316.81L30817.08,77680.21L30909.57,78035.32L30985.74,78414.67L31018.38,78802.77L30969.41,79147.72L30893.25,79482.14L30566.81,79607.04L30256.7,79787.11L29892.19,79769.03L30028.19,79411.17L29701.77,79535.53L29391.66,79660.87L29179.47,79393.49L29163.16,79026.2L29467.83,78683.71Z M21574.8,79233.09L21574.8,79233.09L21748.9,79076.18L22102.52,79198.12L22505.12,79268.14L22809.79,79391.48L23114.46,79285.74L23277.68,79803.16L23060.07,79730.87L22722.75,79766.98L22380.0,79730.87L22004.6,79785.06L21721.7,79605.0L21574.8,79233.09Z M15938.41,80888.95L15938.41,80888.95L15998.27,80563.27L16330.14,80734.89L16689.21,80888.9L17021.07,80715.69L16863.3,81063.94L16602.16,81320.04L16215.88,81240.85L15938.41,80888.95Z M14643.58,80696.57L14643.58,80696.57L14844.87,80487.56L15122.34,80715.69L15546.7,81103.07L15383.48,81063.94L15024.39,80966.47L14643.58,80696.57Z M4524.2,86670.44L4524.2,86670.44L4692.83,86155.63L5209.69,86370.5L5487.16,86808.67L5699.33,87316.23L5775.5,87988.9L5242.33,88199.26L4877.82,87663.66L4714.61,87145.27L4703.72,87060.43L4524.2,86670.44Z M100000.0,98947.87L100000.0,100000.0L0.0,100000.0L0.0,98947.87L15.97,98972.19L261.48,97304.86L762.01,98181.35L794.22,98081.11L1087.59,97195.99L1125.77,97226.26L1158.37,97246.48L1560.42,98416.96L1912.07,97246.48L1975.25,97093.0L2791.33,96626.38L3055.56,97246.48L3186.06,97573.64L3604.97,98522.81L4393.85,99288.62L5019.51,100000.0L6091.28,100000.0L6891.04,100000.0L8071.64,100000.0L8740.81,100000.0L9475.3,100000.0L10247.86,99966.62L10307.7,98522.81L9214.15,98408.07L8316.46,97737.02L8082.52,96677.53L7337.17,96123.41L7386.14,95023.29L7489.51,94080.76L7592.88,93273.2L7538.47,92425.52L7076.03,91884.34L6863.84,91214.13L6434.04,90641.0L7108.67,90746.96L7750.65,90466.0L8153.25,91069.0L8648.33,90535.83L9105.35,89884.84L9328.4,89323.9L9230.48,88656.81L8871.4,88226.89L8463.36,87778.68L7892.11,87690.46L7391.58,87486.57L6852.95,87342.47L6673.43,86806.25L6314.36,86368.08L6096.73,85888.81L6009.68,84434.15L6145.7,84554.64L6395.95,84946.07L6852.95,84822.67L7293.66,84651.57L7522.15,85195.51L7962.84,85070.35L8332.79,84798.12L8680.98,84458.22L8996.53,84054.72L9415.44,83937.91L9404.58,83501.45L9306.64,83076.38L9388.25,82683.51L9747.33,82490.54L9910.55,82856.97L10334.9,82640.46L10655.9,82363.16L11053.05,82342.03L11428.45,82236.76L11803.83,81986.82L12103.08,81760.98L12440.39,81538.19L12658.0,81598.62L12848.43,81679.6L13261.9,81538.19L13631.86,81720.22L14012.7,81699.9L14377.21,81558.31L14752.61,81659.33L15166.09,81760.98L15552.36,81720.22L15954.96,81740.56L16368.44,81760.98L16749.29,81720.22L17032.18,81417.87L17369.5,81258.89L17717.69,81477.92L18049.57,81298.48L18348.8,80945.37L18528.34,81258.89L18626.26,81618.82L18805.81,81966.17L19094.15,81659.33L19426.02,82048.92L19801.41,82173.89L20122.4,82469.25L20514.13,82405.55L20867.76,82215.79L21286.68,82257.75L21662.08,82405.55L22042.91,82597.46L22189.81,82132.15L22010.27,81781.37L21874.25,81417.87L21515.18,81338.22L21357.41,80964.78L21297.57,80599.58L21199.64,79892.49L21411.81,80020.5L21776.32,80075.65L22135.41,80020.5L22461.84,80168.01L22744.75,80448.21L22864.43,80790.78L23239.83,80848.6L23598.9,80714.08L23979.75,80523.75L24322.5,80410.6L24605.4,80637.67L24975.35,80561.62L25214.74,79837.9L25437.79,80260.89L25758.8,80429.39L26106.99,80335.57L26335.49,80714.08L26700.0,80752.39L27037.32,80867.9L27369.19,81081.79L27586.82,80714.08L27695.61,80373.02L27973.09,80752.39L28353.93,80656.73L28636.84,80867.9L28827.26,81199.63L29197.21,81101.41L29485.55,80887.22L29768.46,80637.67L30105.77,80504.84L30497.49,80391.77L30851.13,80260.89L31123.16,80057.24L31286.37,79765.4L31351.66,79372.28L31319.01,79005.45L31231.96,78663.38L31134.03,78328.14L31046.99,77999.48L30976.26,77709.0L30959.94,77392.01L30987.14,77080.87L31117.71,76790.42L31226.53,76475.07L31270.04,76180.08L31215.65,75861.31L31183.0,75576.56L31319.01,75254.81L31471.34,75048.15L31650.88,74789.88L31841.3,74575.28L32064.37,74376.52L32173.18,74089.0L32325.51,73908.44L32499.61,73742.42L32766.2,73704.35L32940.3,73502.6L33136.15,73377.66L33364.65,73303.12L33565.95,73142.66L33723.73,72947.17L33941.35,72874.42L34104.56,73032.46L34001.19,73241.24L33718.29,73427.53L33598.59,73565.4L33391.85,73465.01L33163.35,73527.68L32972.94,73678.98L32771.64,73844.41L32635.62,74037.22L32597.54,74297.64L32613.85,74548.65L32744.42,74776.36L32554.01,74938.94L32292.86,74993.44L32140.53,75227.13L31977.31,75449.93L31803.22,75761.13L31759.7,76034.44L31857.63,76341.67L32004.52,76579.57L32233.03,76760.11L32445.19,77003.96L32559.46,77313.68L32619.3,77613.29L32700.91,77934.49L32831.48,78212.38L32913.08,78528.47L32951.16,79337.02L33032.78,79675.24L33054.54,80038.86L33141.59,80410.6L33103.51,80925.98L32951.16,81338.22L32787.95,81679.6L32418.0,81822.24L32292.86,82194.85L32124.21,82554.63L31705.28,82966.25L31335.33,83142.74L30987.14,83388.51L30611.74,83638.01L30388.69,84125.17L29942.56,84172.31L29452.91,84125.17L29012.23,84219.65L28544.34,84219.65L28631.39,84700.32L29055.75,84921.21L29365.87,85271.07L29539.97,85732.16L29229.85,86153.31L28751.08,86020.52L28353.93,86368.08L28337.59,86945.65L28326.73,87515.53L28653.16,88016.17L28712.99,88594.64L29066.64,89194.67L29654.21,89454.17L30154.74,89918.44L30551.9,90466.0L31057.88,91032.82L31748.81,91323.95L32428.88,91846.29L32902.22,92425.52L33419.05,93108.33L33691.08,94124.39L33827.09,94977.15L34164.41,94168.13L34621.42,93523.82L35105.62,92863.95L35682.32,92347.12L36177.4,91808.42L36868.35,91770.65L37548.41,92037.06L38108.79,92504.42L38288.33,91657.86L38674.6,91105.16L39376.44,91069.0L39925.93,90676.22L40448.22,90292.87L41024.92,90053.62L41639.7,89751.06L42069.5,89323.9L41873.64,88750.39L41753.94,88196.63L41753.94,87631.97L41215.33,87690.46L40644.08,87926.65L40100.02,87926.65L40023.86,87371.17L40061.94,86314.15L40187.07,86020.52L40584.23,85706.21L41052.12,85397.93L41389.43,85020.48L41726.74,84651.57L41977.01,84172.31L42357.85,83961.19L42733.24,83798.77L42923.66,83706.75L43353.46,83660.87L43761.5,83501.45L44104.25,83276.33L44441.56,83010.22L44746.24,82748.36L45132.5,82405.55L45377.34,82048.92L45638.47,81740.56L45720.08,81338.22L45426.3,81101.41L45524.23,80694.96L45709.21,80391.77L45997.55,80205.08L46302.23,79983.79L46585.14,79693.22L46802.76,79337.02L46938.77,78919.28L47140.06,78680.31L47471.94,78731.25L47607.95,79022.73L47939.83,79057.34L47950.71,78731.25L48092.16,78394.67L48391.39,78478.18L48462.12,78799.39L48793.98,78850.65L49153.06,78697.31L49501.25,78595.79L49816.81,78646.47L49936.49,79005.45L50241.17,78714.27L50524.08,78562.12L50839.62,78444.74L51149.74,78328.14L51432.65,78130.17L51742.75,77999.48L51982.14,77821.39L52150.8,77533.93L52357.53,77741.06L52645.87,77629.2L52847.18,78015.76L53004.95,78311.56L53320.51,78146.57L53445.64,77821.39L53728.55,77597.4L54093.06,77645.12L54201.88,77950.71L54430.37,77645.12L54729.61,77549.76L55056.03,77518.11L55349.83,77533.93L55659.93,77629.2L55959.16,77677.05L56089.73,77950.71L56269.28,78195.91L56573.94,78048.35L56900.38,78015.76L57215.92,78015.76L57526.03,77999.48L57803.49,77885.9L58097.29,77789.19L58342.11,77565.61L58603.26,77423.47L58886.16,77344.99L59098.35,77127.16L59250.68,76699.73L59408.45,76445.39L59696.8,76564.57L59805.61,76835.97L60045.0,77019.3L60333.34,76957.96L60529.2,77235.71L60735.95,77439.2L61018.86,77251.31L61116.79,76912.09L61367.04,76775.28L61655.4,76519.78L61927.42,76415.65L62253.85,76268.05L62471.47,76107.11L62699.98,75933.25L62917.6,75775.4L63178.73,75861.31L63429.01,75604.84L63608.54,75407.95L63869.69,75421.93L64098.19,75254.81L64152.59,75007.13L64386.54,74816.87L64615.04,74682.25L64892.51,74575.28L65148.21,74522.07L65393.04,74561.96L65654.18,74628.68L65877.25,74816.87L65904.44,75116.76L66149.27,75352.09L66317.92,75548.35L66649.81,75633.14L66834.78,75832.64L67063.28,76034.44L67329.86,76078.02L67552.91,75933.25L67792.32,75633.14L68053.46,75789.64L68325.48,75875.67L68586.63,75962.09L68858.65,76019.96L69136.12,76019.96L69364.62,76805.58L69353.74,77003.96L69321.09,77360.65L69054.52,77565.61L68836.87,77869.75L68874.97,78195.91L69185.09,78179.42L69146.99,78511.69L69005.55,78833.55L68874.97,79196.59L69087.16,79478.58L69408.14,79567.69L69729.14,79407.63L69881.47,79057.34L69973.97,78731.25L70126.29,78461.45L70300.39,78212.38L70371.12,77918.25L70518.02,77518.11L70692.1,77439.2L71007.66,77407.75L71285.13,77313.68L71568.03,77189.12L71704.04,76881.6L71785.66,76594.5L71976.07,76312.22L72248.09,76121.71L72482.04,75976.57L72634.39,75732.58L72792.16,75604.84L72993.45,75492.05L73270.93,75562.45L73521.17,75492.05L73793.2,75407.95L74097.88,75449.93L74299.17,75254.81L74440.64,74789.84L74544.0,74979.8L74674.56,75310.35L74908.51,75449.93L75175.1,75506.1L75441.69,75421.93L75724.59,75478.01L75985.73,75492.05L76159.84,75421.93L76393.78,75463.98L76605.96,75618.99L76856.22,75520.19L77155.46,75520.19L77411.17,75421.93L77699.5,75520.19L77884.5,75282.54L78025.93,75048.15L78216.36,74857.44L78564.56,74350.16L78744.08,74442.53L78956.27,74628.68L79141.24,74871.03L79494.88,75296.42L79766.91,75310.35L80022.61,75310.35L80321.84,75227.13L80621.07,75130.51L80849.58,74938.94L81039.99,74735.98L81350.1,74709.08L81556.85,74561.96L81774.47,74695.66L81915.92,74911.72L82111.77,75130.51L82416.43,75103.02L82606.86,75282.54L82938.74,75463.98L83286.92,75534.27L83575.28,75478.01L83792.89,75254.81L83977.88,75034.46L84228.14,74979.8L84478.41,75075.58L84766.74,75144.27L85027.89,75034.46L85278.17,75034.46L85522.99,75103.02L85778.69,75171.86L86028.96,75048.15L86328.18,74938.94L86611.1,74911.72L86926.64,74911.72L87182.35,74843.91L87432.61,74789.88L87508.77,74455.76L87519.65,74179.96L87693.75,74363.32L87742.72,74668.85L87835.2,74952.55L87949.46,75185.65L88183.41,75310.35L88498.95,75268.67L88863.46,75254.81L89113.73,75213.27L89478.25,75213.27L89739.4,75199.45L90103.91,75227.13L90414.01,75282.54L90609.88,75506.1L90555.47,75775.4L90735.02,75991.02L91034.24,76165.47L91344.34,76356.51L91703.42,76489.95L92078.81,76609.56L92361.74,76729.9L92677.28,76745.08L92856.82,76489.95L93101.63,76699.73L93313.83,76942.71L93558.65,77127.16L93895.98,77204.63L94216.95,77298.06L94352.97,77613.29L94668.51,77805.26L94880.69,78097.41L95190.8,78228.86L95511.79,78212.38L95811.02,78261.88L96142.9,78245.36L96474.75,78311.56L96784.89,78428.01L97073.22,78629.58L97361.57,78799.39L97557.44,79057.34L97524.79,79407.63L97377.9,79729.3L97252.77,80149.5L97154.83,80485.91L97024.26,80887.22L96659.75,81042.71L96496.52,81397.92L96137.45,81618.82L96012.33,82028.19L95821.9,82426.76L95620.61,82770.01L95506.33,83231.7L95435.62,83660.87L95408.41,84195.99L95413.86,84651.57L95571.63,85145.26L95631.49,85628.61L95762.07,86100.16L96278.92,86287.19L96387.72,86889.78L95887.19,87114.5L95462.84,87428.73L94935.11,87486.57L94701.16,88348.57L94652.19,89098.4L94532.49,89717.81L94385.61,90361.96L94755.56,90960.9L94897.02,91732.97L95136.39,92464.87L95473.7,93149.39L95859.99,93821.35L96278.92,94522.69L96915.46,95256.12L97056.88,96473.9L97856.65,97040.51L97910.29,97246.48L98117.8,98069.03L98884.91,97358.22L99521.45,98237.73L100000.0,98947.87Z",[0.5996818,0.8852519],4],["Turkish Republic of Northern Cyprus",[0.5909216,0.393811,0.5960458,0.3960967],"M59092.16,39562.26L59111.8,39560.4L59151.93,39478.34L59352.01,39482.93L59604.58,39381.1L59416.89,39526.32L59437.12,39589.94L59407.34,39578.03L59354.28,39603.73L59312.69,39596.66L59298.84,39609.67L59293.31,39575.37L59273.29,39554.55L59219.72,39551.01L59144.33,39579.98L59092.16,39562.26Z",[0.5935901,0.3953642],6],["Cyprus",[0.5896019,0.3955101,0.594458,0.3975459],"M59092.16,39562.26L59144.33,39579.98L59219.72,39551.01L59273.29,39554.55L59293.31,39575.37L59298.84,39609.67L59312.69,39596.66L59354.28,39603.73L59407.34,39578.03L59437.12,39589.94L59445.8,39617.21L59161.06,39754.59L59025.08,39710.77L58960.19,39574.75L59092.16,39562.26Z",[0.5919005,0.3963916],5],["Morocco",[0.452721,0.3935086,0.4968762,0.4390613],"M49397.25,39552.62L49501.95,39769.41L49518.48,39973.74L49614.43,40324.97L49687.62,40395.16L49636.69,40523.1L49273.17,40578.42L49147.51,40699.44L48986.81,40727.91L48974.88,40968.5L48650.1,41096.36L48543.85,41257.38L48316.49,41343.46L48039.1,41392.2L47590.52,41627.05L47592.89,42000.69L47550.6,42000.69L47556.98,42168.29L47385.27,42178.34L47295.74,42249.26L47169.6,42249.26L47069.09,42208.8L46835.4,42242.26L46744.94,42484.15L46658.12,42506.79L46527.51,42894.49L46141.36,43223.21L46049.68,43639.92L45935.88,43774.58L45902.51,43882.3L45276.96,43906.13L45272.1,43905.66L45285.21,43767.16L45391.91,43685.51L45482.8,43528.92L45464.89,43426.91L45560.39,43213.39L45715.0,43020.01L45808.52,42970.85L45882.04,42792.35L45888.63,42628.57L45988.91,42437.62L46173.94,42324.55L46350.02,42005.79L46355.11,42001.4L46494.77,41880.75L46753.08,41845.97L46971.96,41629.95L47111.22,41545.36L47343.11,41278.82L47273.69,40877.48L47379.22,40596.85L47416.47,40423.8L47595.15,40200.29L47873.84,40048.17L48079.85,39909.81L48265.46,39560.28L48352.78,39350.86L48557.26,39352.5L48724.72,39497.41L48988.87,39473.86L49276.58,39548.99L49397.25,39552.62Z",[0.4800353,0.4072352],3],["Egypt",[0.5686113,0.4074474,0.6024062,0.4373294],"M60240.62,43732.94L59138.89,43732.94L58061.11,43732.94L56944.44,43732.94L56944.44,42614.33L56944.44,41500.8L56861.13,41243.34L56932.67,41044.6L56889.69,40906.18L56990.23,40750.13L57359.81,40744.74L57627.12,40830.84L57902.91,40926.78L58031.54,40977.21L58245.39,40874.51L58359.73,40781.33L58604.7,40754.46L58802.21,40795.59L58877.89,40956.64L58942.35,40850.64L59164.98,40927.33L59381.5,40945.67L59518.18,40863.96L59518.18,40863.96L59673.12,41334.06L59700.72,41417.07L59622.71,41545.09L59562.93,41784.38L59487.36,41948.31L59422.6,42003.11L59330.03,41901.78L59204.66,41761.12L59006.45,41305.25L58977.91,41334.27L59093.01,41670.17L59263.54,41987.05L59473.49,42472.34L59576.08,42640.19L59665.3,42813.75L59914.56,43151.64L59859.37,43204.59L59868.33,43401.35L60191.86,43671.52L60240.62,43732.94Z",[0.581794,0.4245875],2],["Libya",[0.5258873,0.4023456,0.5699023,0.4445191],"M56944.44,43732.94L56944.44,44327.16L56625.0,44328.06L56621.57,44451.91L55513.68,43883.94L54405.79,43308.44L54125.36,43473.61L53928.85,43585.5L53772.62,43420.05L53333.2,43289.69L53211.3,43099.58L52992.05,42957.94L52862.18,43013.86L52763.41,42843.41L52752.97,42711.92L52588.73,42487.17L52698.97,42357.68L52674.74,42161.97L52710.04,41990.7L52689.97,41847.38L52738.89,41589.39L52723.79,41441.54L52633.93,41158.72L52769.45,41084.06L52793.49,40947.49L52763.95,40813.01L52954.69,40687.38L53040.22,40582.52L53175.63,40488.26L53191.33,40234.56L53517.59,40348.52L53634.24,40320.08L53866.3,40375.22L54234.9,40522.38L54364.98,40812.95L54614.34,40876.03L55005.86,41011.65L55301.78,41171.96L55437.23,41088.41L55570.37,40939.74L55505.65,40690.53L55592.77,40531.21L55792.92,40376.92L55984.16,40331.86L56359.93,40399.43L56454.67,40546.55L56558.09,40547.94L56646.53,40603.87L56922.54,40642.28L56990.23,40750.13L56889.69,40906.18L56932.67,41044.6L56861.13,41243.34L56944.44,41500.8L56944.44,42614.33L56944.44,43732.94Z",[0.5500306,0.4231832],3],["Ethiopia",[0.5915394,0.4579657,0.6327484,0.4904886],"M63274.84,47769.68L62489.89,48608.89L62128.02,48621.18L61880.46,48817.64L61702.39,48822.78L61626.41,48910.56L61436.61,48910.51L61324.58,48816.4L61070.82,48932.87L60988.72,49048.86L60803.48,49026.97L60741.98,48994.87L60676.94,49002.54L60589.14,48999.73L60237.53,48763.24L60044.19,48763.24L59949.29,48671.53L59949.29,48515.01L59805.0,48468.2L59640.84,48164.21L59513.98,48099.37L59465.31,47987.45L59324.52,47850.9L59153.94,47830.82L59248.56,47671.02L59395.97,47664.11L59437.49,47578.33L59433.78,47325.39L59515.96,47030.11L59647.54,46950.91L59675.45,46835.19L59794.58,46618.49L59962.12,46477.63L60075.06,46196.72L60119.31,45950.87L60442.71,46010.79L60529.46,45796.57L60698.04,45926.96L60860.94,45859.45L60927.95,45919.47L61118.4,45922.91L61360.17,46037.85L61432.0,46136.69L61555.16,46228.5L61669.38,46395.74L61764.32,46487.88L61666.67,46613.62L61572.71,46746.69L61594.33,46824.95L61598.77,46911.09L61753.93,46915.82L61820.81,46895.75L61882.46,46946.19L61821.88,47046.36L61924.48,47201.82L62026.94,47337.53L62132.99,47438.01L63041.21,47771.4L63274.84,47769.68Z",[0.6085794,0.4776132],2],["Djibouti",[0.6157271,0.4644308,0.6203274,0.4694619],"M61764.32,46487.88L61883.23,46512.59L61967.01,46443.08L62032.74,46531.15L62023.99,46649.15L61865.52,46717.06L61984.81,46794.65L61882.46,46946.19L61820.81,46895.75L61753.93,46915.82L61598.77,46911.09L61594.33,46824.95L61572.71,46746.69L61666.67,46613.62L61764.32,46487.88Z",[0.6180523,0.4664874],5],["Somaliland",[0.6182188,0.4679465,0.6359672,0.477714],"M63596.72,46809.22L63596.72,46809.22L63595.0,46813.86L63594.03,46930.5L63593.95,47215.49L63593.92,47362.52L63468.54,47535.31L63274.84,47769.68L63041.21,47771.4L62132.99,47438.01L62026.94,47337.53L61924.48,47201.82L61821.88,47046.36L61882.46,46946.19L61984.81,46794.65L62075.18,46846.88L62129.63,46963.93L62254.95,47082.25L62392.85,47083.2L62654.71,47010.91L62957.06,46977.4L63201.57,46889.49L63339.33,46870.85L63438.55,46819.18L63596.72,46809.22L63596.72,46809.22Z",[0.62981,0.4736474],5],["Uganda",[0.5821652,0.4881839,0.5973222,0.5040097],"M59417.7,50263.9L58851.71,50285.39L58547.18,50281.83L58449.75,50315.2L58283.76,50400.97L58216.52,50372.62L58218.84,50163.17L58283.2,50057.03L58298.83,49834.06L58357.26,49704.9L58463.47,49560.0L58570.19,49486.19L58659.49,49387.5L58548.15,49349.85L58564.96,49024.62L58564.96,49024.62L58679.32,48948.71L58855.96,49010.96L59079.56,48945.81L59275.0,48946.45L59445.83,48818.39L59577.54,49011.7L59610.02,49151.34L59732.22,49470.5L59631.14,49673.05L59494.44,49856.94L59414.88,49969.5L59417.7,50263.9Z",[0.5915238,0.4945195],3],["Rwanda",[0.5806248,0.503152,0.5856004,0.5081087],"M58449.75,50315.2L58560.04,50471.99L58543.97,50635.52L58463.8,50670.71L58463.8,50670.71L58316.21,50652.54L58231.16,50810.87L58062.48,50789.01L58088.19,50636.9L58126.34,50615.46L58136.64,50450.08L58216.52,50372.62L58283.76,50400.97L58449.75,50315.2Z",[0.5836219,0.505271],3],["Bosnia and Herzegovina",[0.5437501,0.3588048,0.5544438,0.3687749],"M55155.56,36877.49L54909.7,36734.08L54804.83,36574.78L54698.93,36489.93L54571.23,36346.04L54511.02,36225.97L54375.01,36043.61L54433.16,35880.48L54532.82,35970.88L54593.04,35889.22L54722.82,35880.48L54961.61,35945.88L55153.67,35940.43L55279.3,36027.34L55279.3,36027.34L55380.01,36026.26L55310.45,36198.01L55444.38,36347.11L55403.89,36528.15L55338.48,36545.11L55286.57,36580.07L55196.24,36668.8L55155.56,36877.49Z",[0.55019,0.3632678],5],["North Macedonia",[0.5568422,0.3700169,0.5637566,0.3755042],"M56216.81,37001.69L56355.94,37121.97L56375.66,37367.88L56322.71,37380.16L56277.03,37444.53L56126.49,37437.38L56020.6,37517.88L55838.9,37550.42L55723.66,37460.85L55684.22,37302.27L55719.51,37175.69L55719.51,37175.69L55754.81,37178.78L55767.27,37102.31L55931.31,37044.28L55993.51,37029.86L56088.08,37007.93L56216.81,37001.69Z",[0.5598773,0.3728627],6],["Serbia",[0.5523051,0.355074,0.5638501,0.3702986],"M55230.51,35612.59L55230.51,35612.59L55443.35,35507.4L55616.72,35525.15L55767.27,35682.06L55798.42,35808.34L55967.65,35901.22L55989.45,36063.09L56151.41,36176.47L56238.62,36089.06L56307.15,36137.67L56242.78,36203.4L56293.65,36271.07L56225.12,36358.86L56250.04,36499.49L56385.01,36664.59L56279.11,36783.44L56232.39,36903.79L56262.5,36948.62L56216.81,37001.69L56088.08,37007.93L55993.51,37029.86L55984.26,37001.7L56017.48,36956.96L56048.62,36865.13L56009.17,36867.22L55955.18,36797.08L55909.5,36779.24L55873.17,36718.83L55821.25,36695.14L55781.8,36641.37L55731.97,36662.47L55693.55,36788.68L55627.11,36815.94L55649.94,36783.44L55544.05,36704.62L55452.78,36663.59L55412.19,36610.74L55338.48,36545.11L55403.89,36528.15L55444.38,36347.11L55310.45,36198.01L55380.01,36026.26L55279.3,36027.34L55279.3,36027.34L55386.24,35879.4L55297.99,35766.69L55230.51,35612.59Z",[0.5577444,0.3628852],5],["Montenegro",[0.55125,0.3654511,0.5564994,0.3716743],"M55575.19,36900.65L55500.45,36934.03L55482.79,36863.04L55362.36,37048.42L55381.05,37167.43L55322.91,37138.51L55245.04,37016.24L55125.0,36941.61L55155.56,36877.49L55196.24,36668.8L55286.57,36580.07L55338.48,36545.11L55412.19,36610.74L55452.78,36663.59L55544.05,36704.62L55649.94,36783.44L55627.11,36815.94L55575.19,36900.65Z",[0.553177,0.3681959],6],["Kosovo",[0.5557519,0.3664137,0.5604862,0.3717878],"M55719.51,37175.69L55700.82,37040.13L55634.38,37001.69L55575.19,36900.65L55627.11,36815.94L55693.55,36788.68L55731.97,36662.47L55781.8,36641.37L55821.25,36695.14L55873.17,36718.83L55909.5,36779.24L55955.18,36797.08L56009.17,36867.22L56048.62,36865.13L56017.48,36956.96L55984.26,37001.7L55993.51,37029.86L55931.31,37044.28L55767.27,37102.31L55754.81,37178.78L55719.51,37175.69Z",[0.5579464,0.3689878],6],["Trinidad and Tobago",[0.3279167,0.4695662,0.3308472,0.4720801],"M32866.67,46993.39L33026.39,46956.62L33084.72,46966.52L33073.61,47176.98L32841.67,47208.01L32791.67,47182.62L32872.22,47105.0L32866.67,46993.39Z",[0.3307822,0.4692581],5],["South Sudan",[0.5663527,0.4657156,0.59805,0.4902462],"M58564.96,49024.62L58320.42,48839.61L58254.44,48720.62L58099.74,48779.56L57971.3,48761.23L57896.94,48808.01L57772.22,48774.23L57603.95,48544.1L57559.28,48455.65L57351.64,48345.16L57281.5,48177.53L57165.74,48056.49L56978.93,47910.67L56976.37,47819.57L56824.27,47706.21L56635.27,47596.55L56720.57,47565.93L56815.95,47512.84L56887.48,47261.52L56963.78,47130.76L57164.06,47091.98L57211.75,47169.52L57354.81,47334.08L57431.11,47358.26L57531.26,47309.9L57731.54,47319.58L57769.69,47377.6L58046.28,47377.6L58055.81,47319.58L58198.88,47266.36L58227.49,47184.06L58332.4,47125.91L58566.07,47290.55L58709.13,47261.52L58847.42,47058.03L59000.02,46902.68L58976.18,46732.43L58909.41,46649.6L59076.32,46634.97L59095.39,46571.56L59224.15,46591.08L59190.77,46800.57L59224.15,47004.66L59367.21,47116.22L59400.59,47213.11L59395.82,47353.43L59434.28,47358.99L59437.49,47578.33L59395.97,47664.11L59248.56,47671.02L59153.94,47830.82L59324.52,47850.9L59465.31,47987.45L59513.98,48099.37L59640.84,48164.21L59805.0,48468.2L59616.72,48651.97L59445.83,48818.39L59275.0,48946.45L59079.56,48945.81L58855.96,49010.96L58679.32,48948.71L58564.96,49024.62Z",[0.5844171,0.4798618],3]];
const WORLD_PLACES = [["Vatican City",0.5345927,0.3715783,8,832],["San Marino",0.5345605,0.3638664,7,29579],["Vaduz",0.5264352,0.3511809,7,36281],["Lobamba",0.5866667,0.5762818,6,9782],["Luxembourg",0.5170278,0.3408162,6,107260],["Palikir",0.9393055,0.4807403,6,4645],["Majuro",0.9760556,0.4802187,6,25400],["Funafuti",0.997824,0.523745,6,4749],["Melekeok",0.8739626,0.4791422,6,7026],["Bir Lehlou",0.4731874,0.4247948,6,500],["Monaco",0.5205748,0.3646229,6,36371],["Tarawa",0.9806044,0.4962825,6,28802],["Moroni",0.6201118,0.53274,6,128698],["Andorra",0.5042405,0.3693002,6,53998],["Port-of-Spain",0.3291194,0.4702392,4,294934],["Kigali",0.5834961,0.5054223,4,860000],["Mbabane",0.5864815,0.5758166,4,90138],["Juba",0.5877223,0.4865675,4,111975],["The Hague",0.511861,0.3299537,4,1406000],["Ljubljana",0.5403194,0.3555406,4,314807],["Bratislava",0.5475472,0.3469907,4,423737],["Doha",0.6431471,0.4273617,4,1450000],["Podgorica",0.5535175,0.3694689,4,145850],["Sri Jayawardenepura Kotte",0.7220833,0.4807868,4,115826],["Baguio",0.8349165,0.4537225,4,447824],["Dodoma",0.5993056,0.5172093,4,218269],["Bern",0.5207416,0.3520653,4,275329],["Laayoune",0.4633333,0.4215915,4,188084],["Pristina",0.5587944,0.3687118,4,465186],["Roseau",0.3294805,0.4569828,4,23336],["Djibouti",0.6198556,0.4675695,4,923000],["Putrajaya",0.7824862,0.4918506,4,67964],["Kyoto",0.8770779,0.3959895,4,1805000],["Banjul",0.4539119,0.4622799,4,43094],["Skopje",0.5595374,0.371217,4,494087],["Bridgetown",0.3343985,0.4632842,4,191152],["Porto-Novo",0.5072684,0.4819522,4,300000],["Bujumbura",0.5815556,0.5093835,4,331700],["Kingstown",0.3299438,0.4631308,4,49485],["Castries",0.3305753,0.4606957,4,37963],["Basseterre",0.3257861,0.4511912,4,21887],["Port Louis",0.6597222,0.5572123,4,595491],["Saint George's",0.3284954,0.4662708,4,33734],["Manama",0.6405085,0.4244328,4,563920],["Saint John's",0.3281944,0.4517263,4,35499],["Montevideo",0.3439255,0.6035815,3,1513000],["Lomé",0.5033911,0.4829288,3,1452000],["Tunis",0.5282769,0.3899152,3,2412500],["Abu Dhabi",0.6510183,0.429872,3,603492],["Ashgabat",0.6621758,0.3859049,3,727700],["Lusaka",0.5785594,0.5433447,3,1328000],["Harare",0.5862299,0.5503058,3,1572000],["Dili",0.8488318,0.523865,3,234331],["Port Vila",0.9675462,0.5500651,3,44040],["Tegucigalpa",0.2577237,0.4604205,3,946000],["Georgetown",0.3384249,0.4810611,3,264350],["Reykjavík",0.4390652,0.2657821,3,166212],["Port-au-Prince",0.2990612,0.4475683,3,1998000],["Kampala",0.5905038,0.499115,3,1420000],["Paramaribo",0.3467582,0.4837635,3,254169],["Niamey",0.5058742,0.4620948,3,915000],["Dushanbe",0.6910386,0.3837469,3,1086244],["Asunción",0.3399282,0.572651,3,1870000],["Managua",0.2603599,0.4659801,3,920000],["Freetown",0.4632329,0.4763806,3,827000],["Islamabad",0.7030017,0.4005074,3,780000],["Kathmandu",0.7369853,0.4198117,3,895000],["Bloemfontein",0.5728609,0.5846145,3,463064],["Pretoria",0.5784097,0.573926,3,1338000],["Port Moresby",0.9088681,0.5264112,3,283733],["Honiara",0.9443049,0.526336,3,76328],["Panama City",0.2790695,0.474981,3,1281000],["Rabat",0.48101,0.3993837,3,1705000],["Chișinău",0.5801603,0.3517058,3,688134],["Maputo",0.59052,0.5746925,3,1446000],["Mogadishu",0.6260131,0.4942526,3,1100000],["Muscat",0.662162,0.432553,3,734697],["Colombo",0.7218271,0.4806974,3,217000],["Ulaanbaatar",0.7969852,0.347952,3,885000],["Windhoek",0.5474543,0.5643818,3,268132],["Abuja",0.5208042,0.4747429,3,1576000],["Bissau",0.4566712,0.4668035,3,403339],["Amman",0.5998093,0.4062506,3,1060000],["Vilnius",0.570324,0.3178253,3,542366],["Riga",0.5669443,0.3066149,3,742572],["Bishkek",0.7071757,0.3679235,3,837000],["Maseru",0.5763424,0.5852405,3,361324],["Antananarivo",0.6319852,0.553522,3,1697000],["Quito",0.2819389,0.5005918,3,1701000],["San José",0.2664477,0.4722765,3,1284000],["San Salvador",0.252179,0.4615672,3,1433000],["Kingston",0.2867571,0.4492236,3,937700],["N'Djamena",0.5417978,0.4660935,3,989000],["Malabo",0.524398,0.4895758,3,155963],["Asmara",0.6081481,0.4568897,3,620802],["Zagreb",0.5444444,0.3565601,3,722526],["Tallinn",0.568689,0.2935182,3,394024],["Lilongwe",0.5938425,0.5392339,3,646750],["Guatemala City",0.2485308,0.458932,3,1024000],["Libreville",0.5262721,0.4989295,3,578156],["Suva",0.9956714,0.551232,3,175399],["Valparaíso",0.3010638,0.5973585,3,854000],["Nouakchott",0.4556241,0.4489041,3,742144],["Bamako",0.4777723,0.4645665,3,1494000],["Beirut",0.5986327,0.3998906,3,1846000],["Tbilisi",0.6244135,0.3722355,3,1100000],["Nur-Sultan",0.6984105,0.3339765,3,345604],["Vientiane",0.7849999,0.4492539,3,754000],["Brazzaville",0.5424521,0.5118366,3,1355000],["Conakry",0.4619939,0.4733951,3,1494000],["Yamoussoukro",0.4853458,0.4810152,3,206499],["Ottawa",0.2897168,0.3580744,3,1145000],["Belgrade",0.5568501,0.3604287,3,1099000],["Bandar Seri Begawan",0.8192591,0.4864187,3,296500],["Sucre",0.3187236,0.5538929,3,224838],["Belmopan",0.2534248,0.4513367,3,15220],["Bangui",0.5515508,0.4878587,3,831925],["Yaoundé",0.5319853,0.4892456,3,1611000],["Tirana",0.5550525,0.3737175,3,895350],["Yerevan",0.6236434,0.3779143,3,1102000],["Baku",0.6385008,0.3771346,3,2122300],["Phnom Penh",0.7914297,0.4676915,3,1466000],["La Paz",0.3106891,0.5464688,3,1590000],["Cotonou",0.5066788,0.4822886,3,762000],["Sofia",0.5647631,0.3686415,3,1185000],["Minsk",0.5765686,0.3215446,3,1805000],["Thimphu",0.7489973,0.4205817,3,98676],["Gaborone",0.5719776,0.5706766,3,208411],["Canberra",0.9142473,0.6048636,3,327700],["Ouagadougou",0.4957592,0.4653624,3,1149000],["Sarajevo",0.5510639,0.3641981,3,696731],["Naypyidaw",0.7669908,0.4439644,3,930000],["Nuku'alofa",0.0132762,0.5600974,3,42620],["Hargeisa",0.6224036,0.4733203,3,477876],["Victoria",0.6540278,0.5128379,3,33576],["São Tomé",0.5186935,0.4990626,3,88219],["Apia",0.022865,0.5388116,3,61916],["Valletta",0.5403186,0.3930298,3,368250],["Malé",0.7041914,0.4884008,3,112927],["Jerusalem",0.5977962,0.4068183,3,1029300],["Praia",0.4346759,0.4580886,3,113364],["Nassau",0.2851388,0.4279853,3,227940],["Nicosia",0.5926851,0.395532,3,224300],["Wellington",0.9854922,0.6261514,3,393400],["Hanoi",0.7940224,0.44021,2,4378000],["Ankara",0.5912846,0.3788358,2,3716000],["Budapest",0.5530038,0.3496721,2,1679000],["Sanaa",0.6227907,0.4568225,2,2008000],["Bucharest",0.5724944,0.3619325,2,1942000],["Damascus",0.6008279,0.4011323,2,2466000],["Lisbon",0.4745922,0.3831614,2,2812000],["Khartoum",0.5903673,0.4561499,2,4754000],["Oslo",0.5298556,0.2908511,2,835000],["Warsaw",0.5583482,0.3292707,2,1707000],["Pyongyang",0.8493132,0.3821027,2,3300000],["Dar es Salaam",0.6090733,0.518928,2,2930000],["Dublin",0.4826195,0.324145,2,1059000],["Monrovia",0.4700009,0.4824239,2,1041000],["Kuala Lumpur",0.7824686,0.491274,2,1448000],["Havana",0.2712052,0.4339184,2,2174000],["Prague",0.5400637,0.3387686,2,1162000],["Kuwait City",0.6332677,0.4145843,2,2063000],["Santo Domingo",0.3057507,0.4477799,2,2154000],["Accra",0.4993926,0.4845536,2,2121000],["Tripoli",0.5366111,0.4031555,2,2189000],["Tel Aviv",0.596578,0.4058248,2,3112000],["Helsinki",0.5692568,0.2894874,2,1115000],["København",0.5348932,0.3129739,2,1085000],["Abidjan",0.4888328,0.4851922,2,3802000],["Brasília",0.3668944,0.5444022,2,3716996],["Brussels",0.5120316,0.3355034,2,1743000],["Dhaka",0.7511295,0.4321289,2,12797394],["Luanda",0.5367569,0.5246433,2,5172900],["Algiers",0.5084684,0.3900461,2,3354000],["Yangon",0.7671243,0.4526925,2,4088000],["San Francisco",0.1600011,0.386488,1,3450000],["Denver",0.2083723,0.3795161,1,2313000],["Houston",0.2351432,0.413404,1,4459000],["Miami",0.2771499,0.4258131,1,5585000],["Atlanta",0.2656454,0.4003401,1,4506000],["Chicago",0.2565688,0.3717847,1,8990000],["Caracas",0.3141139,0.4706604,1,2985000],["Kyiv",0.584763,0.337255,1,2709000],["Dubai",0.6535749,0.4275817,1,1379000],["Tashkent",0.6924134,0.3738052,1,2184000],["Madrid",0.4897631,0.3771172,1,5567000],["Geneva",0.5170556,0.3549204,1,1240000],["Stockholm",0.5501842,0.2941167,1,1264000],["Bangkok",0.7792075,0.461428,1,6704000],["Lima",0.2859666,0.5337106,1,8012000],["Dakar",0.4514581,0.4586601,1,2604000],["Johannesburg",0.5778557,0.5753566,1,3435000],["Amsterdam",0.5136519,0.328721,1,1031000],["Casablanca",0.478838,0.4007992,1,3181000],["Seoul",0.8527716,0.387246,1,9796000],["Manila",0.8360563,0.4589808,1,11100000],["Monterrey",0.2213002,0.4261758,1,3712000],["Berlin",0.5372211,0.327938,1,3406000],["Ürümqi",0.7432585,0.364364,1,3575000],["Chengdu",0.789078,0.4104126,1,4123000],["Ōsaka",0.8763993,0.3971434,1,11294000],["Kinshasa",0.5425362,0.5120331,1,7843000],["New Delhi",0.7144444,0.4170347,1,317797],["Bengaluru",0.7154391,0.463655,1,6787000],["Athens",0.5659205,0.3857806,1,3242000],["Baghdad",0.6233109,0.4016694,1,5054000],["Addis Ababa",0.6074946,0.4747974,1,3100000],["Tehran",0.64284,0.3938031,1,7873000],["Vancouver",0.15799,0.342253,1,2313328],["Toronto",0.2794737,0.3649111,1,5213000],["Buenos Aires",0.3376875,0.6025852,1,12795000],["Kabul",0.6921703,0.3977254,1,3277000],["Vienna",0.5454575,0.3467744,1,2400000],["Melbourne",0.902703,0.6136309,1,4170000],["Taipei",0.8376898,0.4281311,1,6900273],["Auckland",0.9854529,0.610242,1,1377200],["Los Angeles",0.1715778,0.3993035,0,12500000],["Washington,  D.C.",0.2860795,0.382531,0,4338000],["New York",0.2944563,0.3759487,0,19040000],["London",0.4996704,0.3325499,0,8567000],["Istanbul",0.5804841,0.3748612,0,10061000],["Riyadh",0.6297791,0.4293596,0,4465000],["Cape Town",0.5512029,0.6002571,0,3215000],["Moscow",0.6044822,0.3126109,0,10452000],["Mexico City",0.2246307,0.4449201,0,19028000],["Lagos",0.5094155,0.4820588,0,9466000],["Rome",0.5346703,0.3715984,0,3339000],["Beijing",0.8233172,0.3789353,0,11106000],["Nairobi",0.6022631,0.5035597,0,3010000],["Jakarta",0.796743,0.517179,0,9125000],["Bogota",0.2942075,0.487213,0,7772000],["Cairo",0.5868001,0.4124087,0,11893000],["Shanghai",0.8373182,0.4086427,0,14987000],["Tokyo",0.8881929,0.3937584,0,35676000],["Mumbai",0.7024329,0.4460264,0,18978000],["Paris",0.5065361,0.3440221,0,9904000],["Santiago",0.3037486,0.598662,0,5720000],["Kolkata",0.7454698,0.4356195,0,14787000],["Rio de Janeiro",0.3799663,0.5653977,0,11748000],["São Paulo",0.3704806,0.5673608,0,18845000],["Sydney",0.9200349,0.6001009,0,4630000],["Singapore",0.788483,0.4964025,0,5183700],["Hong Kong",0.8171752,0.4364089,0,7206000]];

// Browser-only registry. Credentials are session-only; settings are non-secret.
(() => {
  const R = $,
    colors = {
      Reserved: '#9daec1',
      Processing: '#f4bd4d',
      'Pending QC': '#fb923c',
      'QC Passed': '#41d790',
      'QC Failed': '#f26980',
    },
    local = new Map(),
    remote = new Map();
  let archive = [],
    candidate = null,
    scan = null,
    quality = null,
    token = null,
    updated = null,
    connected = false,
    overlap = null,
    view = null,
    tiles = false,
    dragging = null,
    lastMatches = [],
    busy = false,
    authPending = false,
    authEpoch = 0,
    expiresAt = 0,
    activeSettings = null,
    sdkPromise = null,
    cropCache = null;
  const msg = (s) => {
      R('registryStatus').textContent = s;
      if (R('edit').open) R('editStatus').textContent = s;
    },
    num = (n) => (Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: 6 }) : '—'),
    safeId = (s) => /^[A-Za-z0-9_-]{10,}$/.test(s || ''),
    idFrom = (s) => {
      s = s.trim();
      return s.match(/\/folders\/([\w-]+)/)?.[1] || s.match(/\/d\/([\w-]+)/)?.[1] || s;
    },
    now = () => new Date().toISOString(),
    go = (id) => document.querySelector('.tab[data-tab="' + id + '"]').click(),
    jsonDownload = (o, name) =>
      download(new Blob([JSON.stringify(o)], { type: 'application/geo+json' }), name + '.geojson');
  const settings = () => ({
    client: R('driveClient').value.trim(),
    reg: folderId(R('driveRegistry').value),
    arc: folderId(R('driveArchive').value),
  });
  const driveState = (state, detail) => {
    const el = R('driveState');
    el.dataset.state = state;
    el.textContent = detail;
    R('catSync').textContent = state === 'idle' || state === 'ok' ? '' : detail;
    R('registryStatus').dataset.state = state;
    msg(state === 'idle' ? '' : state === 'ok' && remote.size ? '' : detail);
    sessionBar();
  };
  const problem = (detail) => driveState('error', '⚠ ' + detail);
  function fillDriveSettings(s) {
    R('driveClient').value = s.client;
    R('driveRegistry').value = s.reg;
    R('driveArchive').value = s.arc;
  }
  let savedDriveStorage;
  try {
    savedDriveStorage = localStorage;
  } catch {}
  fillDriveSettings(initialDriveSettings(savedDriveStorage));
  function validatedSettings() {
    let s = settings();
    if (!validClientId(s.client))
      throw Error(
        tr(
          'Enter the full OAuth web client ID ending in .apps.googleusercontent.com (not a client secret).',
          'กรอก OAuth web client ID ให้ครบ ลงท้าย .apps.googleusercontent.com (ไม่ใช่ Client secret)',
        ),
      );
    if (!s.reg || !s.arc)
      throw Error(
        tr(
          'Enter valid Google Drive folder URLs / IDs for both Registry and Archive.',
          'กรอก URL หรือ ID โฟลเดอร์ Google Drive ที่ถูกต้องทั้ง Registry และ Archive',
        ),
      );
    if (s.reg === s.arc) throw Error(tr('Choose two separate folders.', 'เลือกสองโฟลเดอร์แยกกัน'));
    return s;
  }
  function saveSettings(s) {
    try {
      localStorage.setItem('theos-drive-v4', JSON.stringify(s));
    } catch {
      driveState(
        'busy',
        tr(
          'Browser storage unavailable; settings will last for this session only.',
          'เบราว์เซอร์ไม่อนุญาตบันทึกค่า ใช้เฉพาะเซสชันนี้',
        ),
      );
    }
  }
  function lockDrive(on) {
    for (let k of [
      'driveClient',
      'driveRegistry',
      'driveArchive',
      'driveSave',
      'driveSaveOnly',
      'driveReset',
      'driveConnect',
      'driveRefresh',
      'catRefresh',
      'driveDisconnect',
    ])
      R(k).disabled = on;
  }
  const snapshotKey = 'theos-catalog-v511';
  let cachedAt = null, linkCache = new Map();
  function scopeKey(s) { return JSON.stringify([s.client, folderId(s.reg), folderId(s.arc)]); }
  function persistCatalog() {
    if (!activeSettings || !cachedAt) return;
    try {
      localStorage.setItem(snapshotKey, JSON.stringify({scope: scopeKey(activeSettings), at: cachedAt,
        records: [...remote.values()], assets: archive, links: [...manualLinks]}));
    } catch { R('catSync').textContent = tr('Catalog cache could not be saved (storage full or blocked).', 'บันทึก Catalog ไม่ได้ พื้นที่เต็มหรือถูกบล็อก'); }
  }
  function restoreCatalog() {
    try {
      const v = JSON.parse(localStorage.getItem(snapshotKey) || 'null');
      if (!v || v.scope !== scopeKey(settings()) || !Array.isArray(v.records) || !Array.isArray(v.assets) || !Array.isArray(v.links)) return;
      const next = tiffIndex(v.assets);
      for (const rec of v.records) if (!rec || typeof rec.job !== 'string' || !rec.props || !Array.isArray(rec.features)) return;
      activeSettings = settings(); cachedAt = v.at;
      for (const rec of v.records) remote.set(rec.job, rec);
      archive = v.assets; index = next;
      for (const pair of v.links) if (Array.isArray(pair) && remote.has(pair[0]) && index.ids.has(pair[1])) manualLinks.set(...pair);
    } catch { /* malformed or unavailable cache */ }
  }
  function expireSession() {
    resetQL();
    clearTimeout(expiryTimer); token = null; expiresAt = 0; connected = false; updated = null;
    cache.clear(); linkCache.clear(); previewCache.clear(); releasePreviews(); stopScan(); linkChoice = null;
    overlap = null; lastMatches = []; renderRegistry();
  }
  function clearOnline() {
    resetQL();
    cachedAt = null;
    try { localStorage.removeItem(snapshotKey); } catch {}
    clearTimeout(expiryTimer);
    if (remote.has(focusId)) resetSelection();
    stopScan();
    cache.clear(); linkCache.clear();
    previewCache.clear();
    index = tiffIndex([]);
    manualLinks.clear();
    releasePreviews();
    linkChoice = null;
    restrictJobs = null;
    clearTimeout(analysisAgeTimer);
    R('pickFiles').replaceChildren();
    R('pickJob').textContent = R('pickMsg').textContent = '';
    R('catalogGrid').replaceChildren();
    token = null;
    expiresAt = 0;
    connected = false;
    updated = null;
    remote.clear();
    archive = [];
    overlap = null;
    lastMatches = [];
    renderRegistry();
  }
  function folderOpen(k) {
    let id = settings()[k];
    if (!safeId(id))
      return problem(tr('Enter a valid folder URL / ID first.', 'กรอก URL หรือ ID โฟลเดอร์ที่ถูกต้องก่อน'));
    window.open('https://drive.google.com/drive/folders/' + id, '_blank', 'noopener');
  }
  R('openRegistry').onclick = () => folderOpen('reg');
  R('openArchive').onclick = R('catArchive').onclick = () => folderOpen('arc');
  function loadScript(url, check) {
    return new Promise((resolve, reject) => {
      if (check()) return resolve();
      let s = document.createElement('script');
      let timer = setTimeout(() => {
        s.remove();
        reject(Error('Script loading timed out: ' + url));
      }, 20000);
      s.src = url;
      s.async = true;
      s.onload = () => {
        clearTimeout(timer);
        check() ? resolve() : reject(Error('Library unavailable'));
      };
      s.onerror = () => {
        clearTimeout(timer);
        s.remove();
        reject(Error('Cannot load ' + url));
      };
      document.head.append(s);
    });
  }
  function preloadSDK() {
    if (location.protocol === 'file:') return Promise.resolve();
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    return (
      sdkPromise ||
      (sdkPromise = loadScript('https://accounts.google.com/gsi/client', () => window.google?.accounts?.oauth2).catch(
        (e) => {
          sdkPromise = null;
          throw e;
        },
      ))
    );
  }
  function authMessage(code) {
    const label = String(code || 'unknown');
    const help = {
      popup_failed_to_open: tr(
        'Google sign-in popup was blocked. Allow popups for this site, then click Connect again. In Brave, check Shields for this site.',
        'หน้าต่าง Google ถูกบล็อก อนุญาตป๊อปอัปของเว็บไซต์นี้แล้วกดเชื่อมต่ออีกครั้ง หากใช้ Brave ให้ตรวจ Shields',
      ),
      popup_closed: tr(
        'Sign-in window was closed before access was granted. Reconnect and approve access.',
        'ปิดหน้าต่างก่อนอนุญาตสิทธิ์ กรุณาเชื่อมต่อและอนุญาตใหม่',
      ),
      access_denied: tr(
        'Access denied. If the OAuth app is in Testing, add your Google account in Audience > Test users and check organization restrictions.',
        'ไม่ได้รับอนุญาต หาก OAuth อยู่ใน Testing ให้เพิ่มบัญชีที่ Audience > Test users และตรวจนโยบายองค์กร',
      ),
      origin_mismatch:
        tr(
          'Authorized JavaScript origins must include exactly this origin: ',
          'Authorized JavaScript origins ต้องมีค่านี้ตรงกัน: ',
        ) + location.origin,
      invalid_client: tr(
        'Check the full Web application client ID and OAuth configuration.',
        'ตรวจ Client ID แบบ Web application และการตั้งค่า OAuth',
      ),
      timeout: tr(
        'No Google response yet. Check the sign-in window, test-user access and popup settings, then try again.',
        'ยังไม่ได้รับคำตอบจาก Google ตรวจหน้าต่างเข้าสู่ระบบ สิทธิ์ผู้ทดสอบ และป๊อปอัป แล้วลองใหม่',
      ),
    };
    return (
      label +
      ' — ' +
      (help[label] ||
        tr(
          'Check OAuth consent, authorized JavaScript origin and test-user access.',
          'ตรวจ OAuth consent, JavaScript origin และสิทธิ์ผู้ทดสอบ',
        ))
    );
  }
  async function connectDrive() {
    if (busy || authPending) return;
    R('driveSetup').open = true;
    let s;
    try {
      s = validatedSettings();
      if (activeSettings && scopeKey(activeSettings) !== scopeKey(s)) clearOnline();
      activeSettings = s;
      saveSettings(s);
      if (
        location.protocol === 'file:' ||
        !(
          location.protocol === 'https:' ||
          (location.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(location.hostname))
        )
      )
        throw Error(
          tr(
            'Settings saved. Google OAuth needs the published HTTPS GitHub Pages site (or authorized localhost). Open the website, not index.html from your computer.',
            'บันทึกค่าแล้ว Google OAuth ต้องใช้เว็บไซต์ GitHub Pages แบบ HTTPS (หรือ localhost ที่อนุญาต) ไม่ใช่เปิด index.html จากเครื่อง',
          ),
        );
      if (token && Date.now() < expiresAt) {
        await refresh();
        return;
      }
      if (remote.size || index.list.length) expireSession();
      token = null;
      connected = false;
      updated = null;
      if (!window.google?.accounts?.oauth2) {
        lockDrive(true);
        authPending = true;
        driveState('busy', tr('Settings saved. Loading Google sign-in…', 'บันทึกค่าแล้ว กำลังโหลด Google Sign-in…'));
        try {
          await preloadSDK();
        } catch (e) {
          throw Error(
            tr(
              'Google sign-in could not load. Check internet, popup/Brave Shields or organization restrictions.',
              'โหลด Google Sign-in ไม่ได้ ตรวจอินเทอร์เน็ต ป๊อปอัป / Brave Shields หรือนโยบายองค์กร',
            ) +
              ' ' +
              e.message,
          );
        } finally {
          authPending = false;
          lockDrive(false);
        }
      }
      const epoch = ++authEpoch;
      authPending = true;
      lockDrive(true);
      driveState(
        'busy',
        tr(
          'Settings saved. Waiting for Google sign-in and consent…',
          'บันทึกค่าแล้ว รอเข้าสู่ระบบ Google และอนุญาตสิทธิ์…',
        ),
      );
      let timer;
      const finish = () => {
        if (epoch !== authEpoch) return false;
        clearTimeout(timer);
        authEpoch++;
        authPending = false;
        lockDrive(false);
        return true;
      };
      const fail = (code) => {
        if (finish()) {
          connected = false;
          token = null;
          updated = null;
          problem(authMessage(code));
          renderRegistry();
        }
      };
      try {
        let client = google.accounts.oauth2.initTokenClient({
          client_id: s.client,
          scope: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file',
          callback: async (resp) => {
            if (resp.error || !resp.access_token) {
              fail(resp.error || 'access_denied');
              return;
            }
            if (!finish()) return;
            token = resp.access_token;
            expiresAt = Date.now() + Math.max(0, (Number(resp.expires_in) || 3600) - 30) * 1000;
            connected = true;
            clearTimeout(expiryTimer);
            if (window.setTimeout)
              expiryTimer = setTimeout(
                () => {
                  if (busy) {
                    setTimeout(() => {
                      if (!authenticated()) {
                        expireSession();
                        problem(tr('Session expired. Reconnect Drive.', 'เซสชันหมดอายุ เชื่อมต่อ Drive อีกครั้ง'));
                      }
                    }, 31000);
                    return;
                  }
                  expireSession();
                  problem(tr('Session expired. Reconnect Drive.', 'เซสชันหมดอายุ เชื่อมต่อ Drive อีกครั้ง'));
                },
                Math.max(0, expiresAt - Date.now()),
              );
            await refresh();
          },
          error_callback: (e) => fail(e?.type),
        });
        timer = setTimeout(() => fail('timeout'), 90000);
        client.requestAccessToken({ prompt: '' });
      } catch (e) {
        fail(e?.message || 'invalid_client');
      }
    } catch (e) {
      problem(e.message);
      renderRegistry();
    }
  }
  R('driveSave').onclick = R('driveConnect').onclick = connectDrive;
  R('driveSaveOnly').onclick = () => {
    try {
      const s = validatedSettings();
      if (activeSettings && scopeKey(activeSettings) !== scopeKey(s)) clearOnline();
      activeSettings = s;
      localStorage.setItem('theos-drive-v4', JSON.stringify(s));
      driveState('idle', tr('Links saved in this browser. Connect to update.', 'บันทึกลิงก์ในเบราว์เซอร์แล้ว เชื่อมต่อเพื่ออัปเดต'));
    } catch(e) { problem(e.message); }
  };
  R('driveReset').onclick = () => {
    if (busy || authPending) return;
    clearOnline();
    activeSettings = null;
    fillDriveSettings(DEFAULT_DRIVE_SETTINGS);
    try {
      localStorage.removeItem('theos-drive-v4');
    } catch {}
    driveState(
      'idle',
      tr(
        'Default folders and client ID restored. Click Save & connect using your own Google account.',
        'คืนค่าโฟลเดอร์และ Client ID เริ่มต้นแล้ว กดบันทึกและเชื่อมต่อด้วยบัญชี Google ของคุณ',
      ),
    );
  };
  R('driveDisconnect').onclick = () => {
    if (busy || authPending) return;
    clearOnline();
    driveState(
      'idle',
      tr(
        'Disconnected. Reconnect to update online coverage.',
        'ตัดการเชื่อมต่อแล้ว เชื่อมต่อใหม่เพื่ออัปเดตข้อมูลออนไลน์',
      ),
    );
  };
  for (let k of ['driveClient', 'driveRegistry', 'driveArchive'])
    R(k).addEventListener('input', () => {
      if (activeSettings && scopeKey(activeSettings) !== scopeKey(settings())) {
        expireSession();
      }
      driveState(
        'idle',
        tr('Settings edited. Click Save & connect to apply.', 'แก้ไขค่าแล้ว กดบันทึกและเชื่อมต่อเพื่อใช้งาน'),
      );
    });
  async function driveGet(path, params = {}) {
    if (!token || Date.now() >= expiresAt) throw Error('Connect Google Drive first');
    let u = 'https://www.googleapis.com/drive/v3/' + path + '?' + new URLSearchParams(params);
    let res;
    try {
      res = await fetch(u, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw Error(
        tr(
          'Drive request failed or timed out. Check network access.',
          'เชื่อม Drive ไม่ได้หรือหมดเวลา ตรวจการเชื่อมต่ออินเทอร์เน็ต',
        ),
      );
    }
    if (!res.ok) {
      let b;
      try {
        b = await res.json();
      } catch {}
      let reason = b?.error?.errors?.[0]?.reason || b?.error?.status || '';
      if (res.status === 401) {
        expireSession();
        throw Error(
          tr(
            'Google session expired (401). Click Connect or Update Coverage again.',
            'เซสชัน Google หมดอายุ (401) กดเชื่อมต่อหรืออัปเดตใหม่',
          ),
        );
      }
      throw Error(
        'Drive HTTP ' +
          res.status +
          (reason ? ' (' + reason + ')' : '') +
          ' — ' +
          (res.status === 404
            ? tr(
                'folder/file not found or not shared with this account.',
                'ไม่พบโฟลเดอร์/ไฟล์หรือยังไม่ได้แชร์ให้บัญชีนี้',
              )
            : res.status === 403
              ? tr(
                  'check Drive API, folder access, organization policy and consent.',
                  'ตรวจ Drive API สิทธิ์โฟลเดอร์ นโยบายองค์กร และการอนุญาต',
                )
              : tr('check permissions or retry.', 'ตรวจสิทธิ์หรือลองใหม่')),
      );
    }
    return res;
  }
  async function listFolder(id) {
    if (!safeId(id)) throw Error('Invalid folder ID');
    let result = [],
      page;
    do {
      let body = await (
        await driveGet('files', {
          q: "'" + id + "' in parents and trashed=false",
          fields:
            'incompleteSearch,nextPageToken,files(version,id,name,mimeType,size,createdTime,modifiedTime,webViewLink,webContentLink,capabilities(canDownload))',
          pageSize: '1000',
          supportsAllDrives: 'true',
          includeItemsFromAllDrives: 'true',
          ...(page ? { pageToken: page } : {}),
        })
      ).json();
      if (body.incompleteSearch) throw Error('Drive search incomplete. Refresh before checking coverage.');
      result.push(...(body.files || []));
      page = body.nextPageToken;
    } while (page);
    return result;
  }
  function isSharedLink(f) { return /^THEOS_SHARED_LINK_[\w-]+\.json$/.test(f.name || ''); }
  async function readSharedLinks(files, s) {
    const links = new Map();
    const events = files.filter(isSharedLink).sort((a,b) =>
      String(a.createdTime || a.modifiedTime || '').localeCompare(String(b.createdTime || b.modifiedTime || '')) || a.id.localeCompare(b.id));
    // Preserve Drive ordering even when downloads finish in a different order.
    const diff = await fetchChanges(events, linkCache, async f => {
      if(Number(f.size)>65536) throw Error('Shared link exceeds 64 KiB');
      const e = await (await driveGet('files/' + f.id, {alt:'media',supportsAllDrives:'true'})).json();
      if (e.schema !== 'theos-shared-link-v1' || typeof e.job !== 'string' || !safeId(e.asset)) throw Error('Invalid shared link: ' + f.name);
      return [e];
    });
    linkCache = diff.cache;
    for (const e of diff.records) {
      if (e.registry === s.reg && e.archive === s.arc) links.set(e.job,e.asset);
    }
    return links;
  }
  async function writeSharedLink(s, job, asset) {
    if (!authenticated() || !s || !safeId(asset)) throw Error('Connect Google Drive first');
    const uid = crypto.randomUUID(), boundary = 'theos_' + uid;
    const metadata = {name:'THEOS_SHARED_LINK_' + uid + '.json',mimeType:'application/json',parents:[s.reg]};
    const event = {schema:'theos-shared-link-v1',registry:s.reg,archive:s.arc,job,asset};
    const body = '--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify(metadata)+'\r\n--'+boundary+'\r\nContent-Type: application/json\r\n\r\n'+JSON.stringify(event)+'\r\n--'+boundary+'--\r\n';
    const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id', {
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'multipart/related; boundary='+boundary},body,signal:AbortSignal.timeout(30000)});
    if (res.status === 401) expireSession();
    if (!res.ok) throw Error('Shared link not saved: Drive HTTP '+res.status+'; reconnect or check Registry write permission.');
    const result = await res.json();
    if (!result.id) throw Error('Drive did not confirm the shared link; refresh before retrying.');
    return result.id;
  }
  async function verifyFolder(id, label) {
    try {
      let f = await (
        await driveGet('files/' + id, { fields: 'id,name,mimeType,trashed', supportsAllDrives: 'true' })
      ).json();
      if (f.mimeType !== 'application/vnd.google-apps.folder' || f.trashed)
        throw Error(tr('Not an accessible active folder.', 'ไม่ใช่โฟลเดอร์ที่เข้าถึงได้'));
      return f.name;
    } catch (e) {
      throw Error(label + ': ' + e.message);
    }
  }
  function parseRecords(obj, name) {
    let features =
      obj.type === 'FeatureCollection'
        ? obj.features
        : obj.type === 'Feature'
          ? [obj]
          : [{ type: 'Feature', properties: {}, geometry: obj }];
    if (!Array.isArray(features) || features.length > 20000) throw Error('Unsupported feature count');
    let grouped = new Map();
    for (let f of features) {
      let p = f.properties || {},
        geometry = f.geometry;
      if (p.planningOnly)
        throw Error(tr('A planning AOI cannot be registered as completed work.', 'ไฟล์วางแผนไม่ใช่ทะเบียนงาน'));
      if (Array.isArray(p) || typeof p !== 'object') throw Error('Invalid properties');
      for (const k of [
        'jobId',
        'productId',
        'satellite',
        'sceneId',
        'status',
        'acquisitionTime',
        'archiveAsset',
        'updatedAt',
      ])
        if (p[k] != null && typeof p[k] !== 'string') throw Error('Invalid ' + k);
      if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type))
        throw Error('A registry must contain only Polygon or MultiPolygon features');
      let polys = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
      if (!polys?.length || polys.some((poly) => !poly.length)) throw Error('Empty geometry');
      for (let poly of polys)
        for (let ring of poly) {
          if (
            ring.length < 4 ||
            ring.some(
              (v) =>
                !Array.isArray(v) ||
                !Number.isFinite(v[0]) ||
                !Number.isFinite(v[1]) ||
                Math.abs(v[0]) > 180 ||
                Math.abs(v[1]) > 90,
            ) ||
            ring[0][0] !== ring.at(-1)[0] ||
            ring[0][1] !== ring.at(-1)[1]
          )
            throw Error('Invalid WGS84 ring');
        }
      let job = String(p.jobId || p.productId || name),
        rec = grouped.get(job) || { job, props: p, features: [], name };
      if (['sceneId', 'satellite', 'acquisitionTime', 'status', 'archiveAsset'].some((k) => rec.props[k] !== p[k]))
        throw Error('Inconsistent metadata for ' + job);
      rec.features.push({ type: 'Feature', properties: p, geometry });
      grouped.set(job, rec);
    }
    if (!grouped.size) throw Error('No polygon features');
    return [...grouped.values()];
  }
  function mergeInto(map, rec) {
    const old = map.get(rec.job),
      time = (r) => {
        let n = Date.parse(r.props.updatedAt);
        return Number.isFinite(n) ? n : -Infinity;
      };
    if (!old || time(rec) >= time(old)) map.set(rec.job, rec);
  }
  function all() {
    let m = new Map(remote);
    for (let rec of local.values()) if (!m.has(rec.job)) m.set(rec.job, rec);
    return [...m.values()];
  }
  async function refresh() {
    if (busy || authPending) return;
    if (!token || Date.now() >= expiresAt) {
      if (remote.size || index.list.length) expireSession();
      token = null;
      connected = false;
      updated = null;
      return connectDrive();
    }
    busy = true;
    R('regRemaining').disabled = true;
    lockDrive(true);
    try {
      let s = validatedSettings();
      driveState(
        'busy',
        tr(
          'Connected to Google. Checking registry and archive folders…',
          'เชื่อมต่อ Google แล้ว กำลังตรวจสิทธิ์ทั้งสองโฟลเดอร์…',
        ),
      );
      let [regName, arcName] = await Promise.all([verifyFolder(s.reg, 'Registry'), verifyFolder(s.arc, 'Archive')]);
      driveState('busy', tr('Folders verified. Reading registry and archive…', 'ตรวจโฟลเดอร์แล้ว กำลังอ่านข้อมูล…'));
      let [files, assets] = await Promise.all([listFolder(s.reg), listFolder(s.arc)]),
        fresh = new Map(),
        errs = [],
        geoFiles = files.filter((x) => /\.(geojson|json)$/i.test(x.name) && !isSharedLink(x));
      const [shared,diff] = await Promise.all([readSharedLinks(files,s),fetchChanges(
        geoFiles,
        cache,
        async (f) =>
          parseRecords(
            await (await driveGet('files/' + f.id, { alt: 'media', supportsAllDrives: 'true' })).json(),
            f.name,
          ),
        (i, n) => driveState('busy', tr('Reading registry ', 'กำลังอ่านทะเบียน ') + i + ' / ' + n),
      )]);
      for (const rec of diff.records) {
        const old = fresh.get(rec.job);
        if (
          old &&
          (!Number.isFinite(acqInstant(rec.props.updatedAt)) ||
            !Number.isFinite(acqInstant(old.props.updatedAt)) ||
            acqInstant(old.props.updatedAt) === acqInstant(rec.props.updatedAt))
        )
          throw Error(tr('Conflicting job IDs in Registry: ', 'พบรหัสงานซ้ำใน Registry ') + rec.job);
        mergeInto(fresh, rec);
      }
      cache = diff.cache;
      const selectedRemote = remote.has(focusId);
      stopScan();
      remote.clear();
      for (let [k, v] of fresh) remote.set(k, v);
      archive = assets;
      index = tiffIndex(assets);
      // Only confirmed records may be labelled as shared after a successful refresh.
      manualLinks.clear();
      for (const [job, id] of shared) {
        if (remote.has(job) && index.ids.has(id)) manualLinks.set(job, id);
      }
      updated = now(); cachedAt = updated;
      connected = true;
      overlap = null;
      lastMatches = [];
      view = null;
      if (selectedRemote) {
        if (remote.has(focusId)) selectRec(remote.get(focusId));
        else resetSelection();
      }
      clearTimeout(analysisAgeTimer);
      if (window.setTimeout)
        analysisAgeTimer = setTimeout(
          () => {
            sessionBar();
            renderAnalysis();
          },
          15 * 60000 + 50,
        );
      renderRegistry();
      let tiff = assets.filter((x) => /\.tiff?$/i.test(x.name)).length;
      driveState(
        'ok',
        '● ' +
          tr('Connected · Update successful', 'เชื่อมต่อแล้ว · อัปเดตสำเร็จ') +
          ' · ' +
          new Date(updated).toLocaleString() +
          '\nRegistry: ' +
          regName +
          ' · ' +
          geoFiles.length +
          ' GeoJSON · ' +
          remote.size +
          ' ' +
          tr('online jobs', 'งานออนไลน์') +
          '\nArchive: ' +
          arcName +
          ' · ' +
          tiff +
          ' GeoTIFF' +
          (!geoFiles.length
            ? '\n' +
              tr(
                'Registry is accessible but contains no GeoJSON files. Upload exported records directly into that folder, then click Update Coverage.',
                'เข้าถึง Registry ได้ แต่ยังไม่มี GeoJSON ให้นำไฟล์ที่ส่งออกไปวางในโฟลเดอร์โดยตรง แล้วกดอัปเดตพื้นที่',
              )
            : ''),
      );
      persistCatalog();
    } catch (e) {
      updated = null;
      previewCache.clear();
      stopScan();
      problem(
        e.message +
          ' · ' +
          tr(
            'Coverage is not confirmed current. Earlier records, if any, are stale.',
            'ข้อมูลพื้นที่ยังไม่ยืนยันว่าล่าสุด รายการเดิมอาจไม่เป็นปัจจุบัน',
          ),
      );
      renderRegistry();
    } finally {
      busy = false;
      lockDrive(false);
      renderAnalysis();
    }
  }
  R('driveRefresh').onclick = R('catRefresh').onclick = refresh;
  if (typeof window.setInterval === 'function') window.setInterval(() => {
    if (authenticated() && !busy && !authPending && !R('chooser').open && !R('edit').open && document.querySelector('.tab[data-tab="catalog"]')?.classList.contains('active')) refresh();
  }, 60000);

  R('regFiles').onchange = async () => {
    const errors = [],
      loaded = [];
    for (let file of R('regFiles').files) {
      try {
        if (file.size > 50 * 1024 ** 2) throw Error('GeoJSON > 50 MiB');
        const parsed = parseRecords(JSON.parse(await file.text()), file.name);
        for (let rec of parsed) {
          if (remote.has(rec.job)) {
            errors.push(rec.job + tr(' · online record takes priority', ' · ใช้รายการออนไลน์เป็นหลัก'));
            continue;
          }
          mergeInto(local, rec);
          loaded.push(rec);
        }
      } catch (e) {
        errors.push(file.name + ' · ' + e.message);
      }
    }
    R('regFiles').value = '';
    stopScan();
    view = null;
    if (errors.length) localErrors = true;
    if (!candidate && loaded.length === 1) selectRec(loaded[0]);
    else renderRegistry();
    msg(
      tr('Local records: ', 'งานในเครื่อง ') +
        local.size +
        (errors.length
          ? ' · ' + errors.join(' · ')
          : ' · ' +
            tr(
              'Session only. Verify the shared Registry before submitting.',
              'ใช้ในหน้านี้เท่านั้น ควรตรวจทะเบียนกลางก่อนใช้โควตา',
            )),
    );
  };
  function props(validate = true) {
    let job = R('regJob').value.trim(),
      scene = R('regScene').value.trim(),
      d = R('regDate').value;
    if (!job || !scene || !d) throw Error('Job ID, original scene ID and acquisition UTC required');
    let date = new Date(d + 'Z');
    if (!Number.isFinite(+date)) throw Error('Invalid UTC date');
    let status = R('regStatus').value;
    if (validate && status === 'QC Passed' && !(quality?.status === 'PASS'))
      throw Error('QC Passed requires assessed output with PASS');
    if (validate && status === 'QC Failed' && quality?.status === 'PASS')
      throw Error('QC status contradicts the assessed result.');
    return {
      jobId: job,
      productId: job,
      sceneId: scene,
      acquisitionTime: date.toISOString(),
      satellite: R('regSatellite').value,
      srModel: R('regModel').value.trim(),
      status,
      archiveAsset: R('regAsset').value.trim(),
      metadataVerified: sourceConfirmed,
      updatedAt: now(),
      ...(quality ? { qc: quality } : {}),
    };
  }
  function newJob() {
    stopScan();
    focusId = '';
    sourceConfirmed = false;
    snapshot = null;
    showRaster = true;
    R('regQuicklook').disabled = true;
    R('regJob').value = 'SR-' + (globalThis.crypto?.randomUUID?.() || Date.now().toString(36));
    R('regScene').value = '';
    R('regDate').value = '';
    R('regAsset').value = '';
    R('regStatus').value = 'Reserved';
    R('regSatellite').value = 'Other';
    R('regModel').value = '';
    quality = null;
    overlap = null;
    lastMatches = [];
  }
  function applyMetadata(p) {
    R('regJob').value = p.jobId;
    R('regScene').value = p.sceneId;
    R('regDate').value = Number.isFinite(acqInstant(p.acquisitionTime))
      ? new Date(acqInstant(p.acquisitionTime)).toISOString().slice(0, 23)
      : '';
    R('regSatellite').value = p.satellite;
    R('regStatus').value = 'Reserved';
  }
  function inferName(name) {
    applyMetadata(cropMetadata(name, R('regJob').value, now()));
  }
  R('footprintDialog').addEventListener('show-footprint', ({ detail }) => {
    pendingQuery++;
    newJob();
    scan = detail.stats;
    candidate = detail.footprint;
    const p = detail.props;
    applyMetadata(p);
    R('regStatus').value = p.status;
    R('regAsset').value = p.archiveAsset;
    view = null;
    go('registry');
    renderRegistry();
    msg(
      detail.planning
        ? tr(
            'Estimated footprint may include NoData. Choose Exact to register.',
            'ขอบเขตประมาณอาจรวม NoData ใช้ Exact ก่อนลงทะเบียน',
          )
        : tr(
            'Valid footprint ready. Verify scene, acquisition UTC and job ID in Details.',
            'ขอบเขตพร้อมแล้ว ตรวจรหัสฉาก เวลาถ่าย UTC และรหัสงานในรายละเอียด',
          ),
    );
  });
  async function loadCandidate(src, box, mask, q = null) {
    const stage = ++pendingQuery;
    candidate = null;
    scan = null;
    newJob();
    inferName(src.file.name);
    renderRegistry();
    const result = await generateArea(src, box, mask, { sourceFilename: src.file.name }, (v) => {
      if (stage === pendingQuery)
        msg(tr('Scanning valid pixels ', 'ตรวจพิกเซลที่มีข้อมูล ') + Math.round(v * 100) + '%');
    });
    if (stage !== pendingQuery) return false;
    scan = result.stats;
    candidate = result.footprint;
    quality = q;
    if (q) {
      R('regStatus').value = q.status === 'PASS' ? 'QC Passed' : q.status === 'FAIL' ? 'QC Failed' : 'Pending QC';
      R('regAsset').value = src.file.name;
    }
    view = null;
    renderRegistry();
    msg(
      tr(
        'Valid footprint ready. Verify original Scene ID and UTC before export.',
        'สร้างขอบเขตแล้ว ตรวจสอบรหัสฉากและ UTC ก่อนส่งออก',
      ),
    );
  }
  async function cropAction(toMap) {
    if (exporting || !r || !baseCanvas || !r.im) return;
    if (R('cropGeo').disabled) return;
    const src = r,
      box = coords(),
      kind = R('cropShape').value,
      mask = kind !== 'rect' && R('maskMode').value === 'mask' ? JSON.parse(JSON.stringify(shape)) : null,
      key = JSON.stringify([box, mask, src.noDataMode]);
    const say = (s) => (R('cropMsg').textContent = s);
    const controller = typeof managedCropTask === 'function' ? managedCropTask() : null;
    R('cropNoDataRule').disabled = true;
    try {
      exporting = true;
      R('cropGeo').disabled = R('cropMap').disabled = R('exportCrop').disabled = R('cropFile').disabled = true;
      R('cropProgress').hidden = false;
      R('cropProgress').value = 0;
      const method=typeof cropChoice==='function'?cropChoice():'valid';
      if(method!=='valid'){
        const props=cropMetadata(src.file.name,'SR-'+Date.now(),now());
        say(method==='adaptive'?'Adaptive…':'4 corners…');
        const answer=await scanFile({file:src.file,box,mode:src.noDataMode,props,planning:true,adaptive:method==='adaptive'},controller?.signal,v=>R('cropProgress').value=v);
        if(toMap)R('footprintDialog').dispatchEvent(new CustomEvent('show-footprint',{detail:{...answer,planning:true,props}}));
        else jsonDownload(answer.footprint,src.file.name.replace(/\.[^.]+$/,'')+'_'+method);
        const a=answer.info.estimate.areaKm2;
        say(method+' · '+(a==null?'':'≈ '+a.toFixed(6)+' km² · ')+tr('Planning only. Use Exact for registration.','วางแผนเท่านั้น ใช้ Exact เพื่อลงทะเบียน'));
        return;
      }
      let cached = cropCache;
      if (!cached || cached.src !== src || cached.key !== key) {
        say(tr('Scanning original pixels…', 'กำลังนับพิกเซลที่มีข้อมูล (ไม่รวม NoData)…'));
        const job =
          'SR-' +
          (globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));
        const metadata = {
          ...cropMetadata(src.file.name, job, now()),
          cropMode: mask ? 'mask' : 'bounds',
          cropPixelWindow: box,
        };
        const update = (v) => {
          R('cropProgress').value = v;
          say(tr('Scanning valid pixels ', 'ตรวจพิกเซลที่มีข้อมูล ') + Math.round(v * 100) + '%');
        };
        if (typeof generateArea === 'function') {
          const { stats, footprint } = await generateArea(src, box, mask, metadata, update, controller?.signal);
          cached = cropCache = { src, key, metadata, stats, footprint };
        } else {
          const stats = await scanValid(src, box, mask, true, update);
          cached = cropCache = { src, key, metadata, stats, footprint: makeFootprint(src, stats, metadata) };
        }
      }
      if (typeof recordInventory === 'function') recordInventory(src, box, mask, cached.stats.pixels);
      const info = num(cached.stats.pixels) + ' px · ' + num(cached.stats.areaKm2) + ' km²';
      if (toMap) {
        pendingQuery++;
        newJob();
        applyMetadata(cached.metadata);
        scan = cached.stats;
        candidate = cached.footprint;
        snapshot = getPreview(src);
        if (snapshot) snapshot.file = src.file;
        view = null;
        go('registry');
        renderRegistry();
        msg(
          tr(
            'Crop ready. Verify scene ID and acquisition UTC before registration.',
            'ขอบเขตพร้อมแล้ว ตรวจรหัสฉากและเวลาถ่าย UTC ก่อนลงทะเบียน',
          ),
        );
      } else {
        const stem = src.file.name.replace(/\.[^.]+$/, '');
        jsonDownload(cached.footprint, stem + '_valid_' + cached.metadata.jobId.slice(-12));
        say(
          tr('GeoJSON downloaded · ', 'ดาวน์โหลด GeoJSON แล้ว · ') +
            info +
            '\n' +
            tr(
              'Metadata inferred from filename; verify before shared registration. NoData excluded.',
              'Metadata อ้างอิงจากชื่อไฟล์ ตรวจสอบก่อนลงทะเบียนส่วนกลาง ไม่รวม NoData',
            ),
        );
      }
    } catch (e) {
      say(e.name === 'AbortError' ? tr('Scan cancelled.', 'ยกเลิกแล้ว') : '⚠ ' + e.message);
    } finally {
      if (controller) endCropTask();
      R('cropNoDataRule').disabled = false;
      exporting = false;
      R('cropFile').disabled = false;
      R('cropProgress').hidden = true;
      draw();
    }
  }
  R('cropFile').addEventListener('change', () => {
    cropCache = null;
    renderAnalysis();
  });
  R('cropMap').onclick = () => cropAction(true);
  R('cropGeo').onclick = () => cropAction(false);
  R('qcPublish').onclick = async () => {
    try {
      let row = rows[current],
        file = row && reportFiles.get(row);
      if (!file) throw Error('Select assessed image row first');
      go('registry');
      let src = await openRaster(file);
      src.noDataMode = row.settings.noDataMode==='fast'?'theos':row.settings.noDataMode || 'theos';
      if (!src.im)
        throw Error(
          tr('Registration requires the georeferenced SR GeoTIFF.', 'ลงทะเบียนด้วย GeoTIFF ผลลัพธ์ SR ที่มีพิกัด'),
        );
      try {
        let q = {
          status: row.status,
          passed: row.passed,
          values: row.values,
          thresholds: row.settings.thresholds,
          required: row.settings.required,
          method: row.method,
          noDataRule: row.noDataRule,
          processedAt: now(),
        };
        if ((await loadCandidate(src, [0, 0, src.w, src.h], null, q)) === false) return;
        const check = pendingQuery;
        try {
          let image = await createQuicklook(file, row);
          if (check !== pendingQuery) return;
          R('regQuicklook').onclick = async () =>
            download(await (await fetch(image)).blob(), R('regJob').value.replace(/[^\w.-]/g, '_') + '.jpg');
          R('regQuicklook').disabled = false;
        } catch {}
      } finally {
        src.bitmap?.close();
      }
    } catch (e) {
      msg(e.message);
    }
  };
  function registryExport(register) {
    try {
      if (!candidate || !scan) throw Error('Select crop or assessed output first');
      let p = props();
      if (
        !sourceConfirmed &&
        !confirm(
          tr(
            'I have verified the original scene, satellite and acquisition UTC. Export this registration?',
            'ตรวจสอบรหัสฉาก ดาวเทียม และเวลา UTC แล้ว ยืนยันส่งออกทะเบียนนี้หรือไม่',
          ),
        )
      )
        return;
      if (tagTake(p, p) !== 'match')
        throw Error(tr('Verify scene, acquisition UTC and satellite.', 'ตรวจสอบฉาก เวลา และดาวเทียม'));
      sourceConfirmed = true;
      p.metadataVerified = true;
      let obj = {
        type: 'FeatureCollection',
        features: candidate.features.map((f) => ({
          ...f,
          properties: { ...f.properties, ...p, metadataNote: 'Acquisition fields confirmed by operator.' },
        })),
      };
      jsonDownload(obj, p.jobId.replace(/[^\w.-]/g, '_'));
      if (register && !remote.has(p.jobId)) {
        for (let rec of parseRecords(obj, p.jobId)) mergeInto(local, rec);
        focusId = p.jobId;
        stopScan();
        renderRegistry();
      }
      renderAnalysis();
      msg(
        tr(
          'GeoJSON exported. Place it in the shared registry Drive; refresh after upload.',
          'ส่งออก GeoJSON แล้ว นำไปวางใน Drive ส่วนกลางแล้วกดอัปเดต',
        ),
      );
    } catch (e) {
      msg(e.message);
    }
  }
  R('regExport').onclick = () => registryExport(false);
  R('regLocal').onclick = () => registryExport(true);
  function selectRec(rec) {
    pendingQuery++;
    stopScan();
    focusId = rec.job;
    sourceConfirmed = rec.props.metadataVerified === true;
    view = null;
    snapshot = null;
    R('regQuicklook').disabled = true;
    R('regJob').value = rec.job;
    let p = rec.props;
    R('regScene').value = p.sceneId || '';
    R('regDate').value = Number.isFinite(acqInstant(p.acquisitionTime))
      ? new Date(acqInstant(p.acquisitionTime)).toISOString().slice(0, 23)
      : '';
    R('regSatellite').value = p.satellite || 'Other';
    R('regModel').value = p.srModel || '';
    R('regStatus').value = Object.hasOwn(colors, p.status) ? p.status : 'Reserved';
    R('regAsset').value = manualLinks.get(rec.job) || p.archiveAsset || '';
    quality = p.qc || null;
    candidate = { type: 'FeatureCollection', features: rec.features.map((f) => ({ ...f })) };
    scan = { pixels: p.validPixels, areaKm2: p.validAreaKm2 };
    overlap = null;
    lastMatches = [];
    renderRegistry();
  }
  function filterRecs(prefix) {
    let search = R(prefix + 'Search').value.toLowerCase(),
      from = R(prefix + 'From').value,
      to = R(prefix + 'To').value;
    return all().filter((rec) => {
      let p = rec.props,
        date = Number.isFinite(acqInstant(p.acquisitionTime))
          ? new Date(acqInstant(p.acquisitionTime)).toISOString().slice(0, 10)
          : '';
      return (
        (!search ||
          [rec.job, p.sceneId, p.satellite, p.archiveAsset, p.srModel, p.productId]
            .join(' ')
            .toLowerCase()
            .includes(search)) &&
        (!from || date >= from) &&
        (!to || (date && date <= to)) &&
        (prefix !== 'reg' || !R('regFilter').value || p.status === R('regFilter').value)
      );
    });
  }
  function geoArea(rec) {
    return Number.isFinite(rec.props.validAreaKm2) && rec.props.validAreaKm2 >= 0 ? rec.props.validAreaKm2 : null;
  }

  // Cached metadata is offline only until folders are verified again; explicit disconnect purges it.
  let expiryTimer,
    cache = new Map(),
    index = tiffIndex([]),
    focusId = '',
    snapshot = null,
    showRaster = true,
    othersOn = true;
  let jobLimit = 60,
    catLimit = 24,
    catMode = 'jobs',
    restrictJobs = null,
    linkChoice = null;
  let calcTimer,
    calcSeq = 0,
    calcWorker,
    calcError = '',
    inFlight = false,
    sourceConfirmed = false,
    analysisAgeTimer;
  let pendingQuery = 0,
    needsFit = false,
    localErrors = false;
  const manualLinks = new Map();
  const el = (tag, cls = '', label = '') => {
    let o = document.createElement(tag);
    o.className = cls;
    o.textContent = label;
    return o;
  };
  const button = (label, action, c = 'secondary', icon = '') => {
    const b = el('button', c);
    if (icon) b.innerHTML = ico(icon, 16);
    b.append(el('span', '', label));
    b.onclick = action;
    return b;
  };
  const pct = (f) =>
    f > 0 && f < 0.001
      ? '<0.1%'
      : f < 1 && f > 0.999
        ? '>99.9%'
        : (f * 100).toLocaleString('en-US', { maximumFractionDigits: 1 }) + '%';
  const km = (n) => (n == null ? '—' : (n > 0 && n < 0.000001 ? '<0.000001' : num(n)) + ' km²');
  const safeName = (s) =>
    String(s)
      .replace(/[^\w.-]/g, '_')
      .slice(0, 160);
  const formattedUTC = (s) =>
    Number.isFinite(acqInstant(s))
      ? new Date(acqInstant(s)).toISOString().replace('T', ' ').replace('.000Z', 'Z')
      : '—';
  const isRecent = () =>
    !!updated && !!token && Date.now() < expiresAt && Date.now() - Date.parse(updated) < 15 * 60000;
  const authenticated = () => !!token && Date.now() < expiresAt;
  const statusLabels = () => [
    tr('Processed', 'ทำ SR แล้ว'),
    tr('Reserved / running', 'จอง / กำลังทำ'),
    tr('Remaining', 'พื้นที่คงเหลือ'),
  ];
  function sessionBar() {
    let mode = R('driveState').dataset.state || 'idle';
    R('settingsOpen').dataset.state = mode === 'ok' && !isRecent() ? 'stale' : mode;
    let brief =
      mode === 'busy'
        ? tr('Syncing', 'กำลังเชื่อมต่อ')
        : mode === 'error'
          ? tr('Drive issue', 'ตรวจ Drive')
          : isRecent()
            ? 'Drive · ' + new Date(updated).toISOString().slice(11, 16) + ' UTC'
            : updated
              ? tr('Refresh Drive', 'อัปเดต Drive')
              : 'Drive';
    R('syncBrief').textContent = brief;
    R('driveConnect').hidden = authenticated();
    R('driveRefresh').hidden = !authenticated();
    R('driveDisconnect').hidden = !token && !remote.size && !index.list.length;
    R('regSub').textContent =
      num(remote.size) +
      tr(' online', ' งานออนไลน์') +
      '  ·  ' +
      local.size +
      tr(' local', ' ในเครื่อง') +
      '  ·  ' +
      (isRecent()
        ? tr('Updated ', 'อัปเดต ') + formattedUTC(updated).slice(0, 19) + ' UTC'
        : tr('Online coverage unverified', 'ยังไม่ยืนยันข้อมูลออนไลน์'));
    R('catSub').textContent =
      num(all().length) +
      tr(' jobs', ' งาน') +
      '  ·  ' +
      index.list.length +
      ' GeoTIFF  ·  ' +
      (isRecent()
        ? tr('Updated ', 'อัปเดต ') + formattedUTC(updated).slice(0, 19) + ' UTC'
        : cachedAt ? tr('Cached · reconnect to verify · ', 'ข้อมูลที่บันทึก · เชื่อมต่อเพื่อยืนยัน · ') + formattedUTC(cachedAt) : tr('Refresh to verify files', 'อัปเดตเพื่อตรวจสอบไฟล์'));
  }
  function stopScan() {
    clearTimeout(calcTimer);
    calcWorker?.terminate();
    calcWorker = null;
    calcSeq++;
    inFlight = false;
    calcError = '';
    overlap = null;
  }
  function resetSelection() {
    stopScan();
    pendingQuery++;
    focusId = '';
    sourceConfirmed = false;
    candidate = null;
    scan = null;
    snapshot = null;
    view = null;
    newJob();
  }
  function refreshUI() {
    sessionBar();
    renderAnalysis();
    renderStats();
    renderJobs();
    drawMap();
    if (!R('catalog').hidden) renderCatalog();
  }
  function renderRegistry() {
    refreshUI();window.studioUpdate?.();
    if (candidate && !overlap && !inFlight && !calcError) queueScan();
  }
  function queueScan() {
    stopScan();
    if (!candidate) return renderAnalysis();
    const seq = calcSeq;
    let p;
    try {
      p = props(false);
      if (tagTake(p, p) !== 'match')
        throw Error(tr('Choose the satellite in Details.', 'เลือกดาวเทียมในหน้ารายละเอียด'));
    } catch {
      calcError = tr(
        'Check the source scene ID, satellite and acquisition UTC in Details.',
        'ตรวจรหัสฉาก ดาวเทียม และเวลาถ่าย UTC ในหน้ารายละเอียด',
      );
      renderAnalysis();
      return;
    }
    if (!window.Worker || !window.AREA_SOURCE) {
      calcError = tr('Analysis worker unavailable. Reload this page.', 'โหลดส่วนคำนวณไม่ได้ กรุณาเปิดหน้านี้ใหม่');
      renderAnalysis();
      return;
    }
    inFlight = true;
    renderAnalysis();
    calcTimer = setTimeout(() => {
      const done = (value, error) => {
        if (seq !== calcSeq) return;
        calcWorker?.terminate();
        calcWorker = null;
        inFlight = false;
        overlap = value;
        calcError = error || '';
        renderAnalysis();
        drawMap();
      };
      try {
        let fs = candidate.features,
          box = scanBounds(fs),
          compact = (fs) => fs.map((f) => ({ geometry: f.geometry }));
        const records = [];
        for (let row of all()) {
          row.box ??= scanBounds(row.features);
          if (bboxHit(box, row.box))
            records.push({ job: row.job, props: row.props, features: compact(row.features), box: row.box });
        }
        const url = URL.createObjectURL(new Blob([window.AREA_SOURCE], { type: 'text/javascript' }));
        try {
          calcWorker = new Worker(url);
        } finally {
          URL.revokeObjectURL(url);
        }
        calcWorker.onmessage = ({ data }) => done(data.value, data.error);
        calcWorker.onerror = (e) => done(null, e.message || 'Geometry worker failed');
        calcWorker.postMessage({
          features: compact(fs),
          props: { ...p, validAreaKm2: scan?.areaKm2 },
          records,
          exclude: focusId,
        });
      } catch (err) {
        done(null, String(err.message || err));
      }
    }, 120);
  }
  function renderStats() {
    let recs = all(),
      processed = recs.filter((x) => ['QC Passed', 'Pending QC', 'QC Failed'].includes(x.props.status)),
      held = recs.filter((x) => ['Reserved', 'Processing'].includes(x.props.status)),
      sum = (rs) => rs.reduce((n, x) => n + (geoArea(x) || 0), 0);
    R('registryStats').innerHTML =
      stat(tr('Total jobs', 'งานทั้งหมด'), recs.length) +
      stat(tr('Processed', 'ทำ SR แล้ว'), km(sum(processed))) +
      stat(tr('QC passed', 'ผ่าน QC'), km(sum(processed.filter((x) => x.props.status === 'QC Passed')))) +
      stat(tr('Reserved / running', 'จอง / กำลังทำ'), km(sum(held)));
    let budget = Number(R('budget').value),
      used = sum(processed),
      missing = processed.filter((x) => geoArea(x) == null).length;
    R('budgetStatus').textContent =
      (missing ? tr('Unknown area for ', 'ไม่ทราบพื้นที่ ') + missing + tr(' jobs. ', ' งาน ') : '') +
      (budget > 0
        ? tr('Known usage ', 'พื้นที่ที่ทราบ ') +
          pct(used / budget) +
          ' · ' +
          (used > budget ? tr('Over by ', 'เกิน ') : tr('Balance ', 'เหลือ ')) +
          km(Math.abs(budget - used))
        : '');
  }
  function renderJobs() {
    window.studioUpdate?.();
    let a = filterRecs('reg');
    R('regRows').replaceChildren();
    R('recordCount').textContent =
      a.length +
      ' / ' +
      all().length +
      tr(' jobs · Filters only affect the list and map.', ' งาน · ตัวกรองมีผลกับรายการและแผนที่เท่านั้น');
    for (let rec of a.slice(0, jobLimit)) {
      const row = el('tr'),
        cell = el('td');
      cell.append(
        button(
          rec.job,
          () => {
            R('jobs').close();
            selectRec(rec);
          },
          'tertiary',
        ),
      );
      row.append(
        cell,
        ...[
          rec.props.sceneId || '—',
          formattedUTC(rec.props.acquisitionTime),
          num(geoArea(rec)),
          rec.props.status || '—',
        ].map((t) => el('td', '', t)),
      );
      R('regRows').append(row);
    }
    R('moreJobs').hidden = a.length <= jobLimit;
    R('clearLocal').disabled = !local.size && !localErrors;
  }
  function viewProducts(ids) {
    catMode = 'jobs';
    resetCatalog();
    restrictJobs = ids ? new Set(ids) : null;
    go('catalog');
    renderCatalog();
  }
  function renderAnalysis() {
    const title = R('currentScene'),
      box = R('analysis'),
      hits = R('hitList');
    box.replaceChildren();
    hits.replaceChildren();
    title.replaceChildren();
    const active = !!candidate,
      key = R('registryLegend');
    key.replaceChildren();
    for (const [i, n] of (active
      ? [tr('AOI', 'พื้นที่เลือก'), ...statusLabels().slice(0, 2), tr('Other scene', 'ฉากอื่น')]
      : Object.keys(colors)
    ).entries()) {
      if (active && i === 3 && !othersOn) continue;
      let e = el('span', 'legendItem', n);
      e.style.setProperty?.('--swatch', active ? ['#4ce2df', '#bb90ff', '#ffc865', '#9cacc1'][i] : colors[n]);
      key.append(e);
    }
    R('mapHint').textContent =
      snapshot && showRaster && !tiles
        ? tr('Source preview · approximate placement', 'ภาพต้นฉบับ · แสดงตำแหน่งโดยประมาณ')
        : tiles
          ? 'OpenStreetMap · EPSG:3857'
          : tr('Natural Earth · overview only', 'Natural Earth · ใช้ดูตำแหน่งโดยสังเขป');
    R('clearAOI').hidden = R('editJob').hidden = !active;
    R('regRemaining').hidden = !active;
    R('regRemaining').disabled = !canExport();
    R('useRemaining').hidden = !(canExport() && snapshot && snapshot.file === r?.file && overlap?.ratios[2] < 0.999999);
    R('printMap').hidden = !overlap || !active;
    R('regExisting').hidden = active && !focusId && !overlap?.hits.length;
    R('regExisting').disabled = !!(active && inFlight);
    R('regExisting').innerHTML =
      ico('archive', 17) +
      ' ' +
      (active
        ? focusId
          ? tr('View products', 'ดูผลิตภัณฑ์')
          : tr('View matching products', 'ดูผลิตภัณฑ์ที่ตรงกัน')
        : tr('View catalog', 'เปิดคลังภาพ'));
    R('regSelected').textContent =
      active && !scan
        ? tr('Planning boundary · image registration disabled', 'ขอบเขตวางแผน · โปรดเลือกภาพจริงเพื่อลงทะเบียน')
        : active
          ? 'Valid pixels: ' + num(scan?.pixels) + ' · ' + km(scan?.areaKm2)
          : '';
    R('showRaster').hidden = !snapshot;
    R('showRaster').setAttribute('aria-pressed', String(showRaster));
    R('otherDates').setAttribute('aria-pressed', String(othersOn));
    R('regExport').disabled = !candidate || !scan;
    R('regLocal').disabled = R('regExport').disabled || remote.has(R('regJob').value.trim());
    if (!active) {
      let b = el('div', 'blank');
      b.innerHTML = ico('focus', 38);
      b.append(
        el('h3', '', tr('Check before using quota', 'เช็กพื้นที่ก่อนใช้โควตา')),
        el(
          'p',
          '',
          tr(
            'Select a crop in Prepare or choose a registered job.',
            'เลือกขอบเขตจากหน้าเตรียมภาพ หรือเลือกงานที่มีอยู่ในทะเบียน',
          ),
        ),
        button(tr('Prepare an image', 'ไปเตรียมภาพ'), () => go('prep'), 'primary', 'draw'),
      );
      if (all().length) b.append(button(tr('Choose a job', 'เลือกงานในทะเบียน'), () => R('jobs').showModal()));
      box.append(b);
      if (all().length) {
        hits.append(el('strong', '', tr('Latest jobs', 'งานล่าสุด')));
        for (let rec of all()
          .sort((a, b) => String(b.props.updatedAt || '').localeCompare(String(a.props.updatedAt || '')))
          .slice(0, 4))
          hits.append(button(rec.job, () => selectRec(rec), 'hit', 'pin'));
      }
      return;
    }
    title.append(
      el('strong', 'sceneid', R('regScene').value || tr('Missing scene ID', 'ยังไม่มีรหัสฉาก')),
      el('small', '', R('regSatellite').value + ' · ' + (R('regDate').value.replace('T', ' ') || '—') + ' UTC'),
    );
    if (focusId)
      title.append(
        el(
          'small',
          '',
          tr('Inspecting ', 'กำลังดูงาน ') + focusId + tr(' · excluded from comparison', ' · เทียบกับงานอื่นเท่านั้น'),
        ),
      );
    let size = el('div', 'areatotal');
    size.append(
      el('strong', '', km(scan?.areaKm2 ?? overlap?.base)),
      el('span', '', scan?.pixels != null ? num(scan.pixels) + ' px' : tr('Approximate', 'โดยประมาณ')),
    );
    title.append(size);
    if (!sourceConfirmed)
      box.append(
        button(tr('Confirm scene & time', 'ตรวจสอบและยืนยันข้อมูลฉาก'), () => R('editJob').click(), 'verify', 'info'),
      );
    if (inFlight || calcError || !overlap) {
      box.append(
        el('p', calcError ? 'warning' : 'muted', calcError || tr('Calculating overlap…', 'กำลังคำนวณพื้นที่ซ้ำ…')),
      );
      return;
    }
    const { hits: matches, ratios, others, unknown, base } = overlap;
    if (!all().length || all().every((rec) => rec.job === focusId)) {
      box.append(
        el(
          'div',
          'caution',
          tr(
            'No other jobs loaded. Connect Drive or import registry records first.',
            'ยังไม่มีงานอื่นให้เทียบ กรุณาเชื่อมต่อ Drive หรือนำเข้าทะเบียน GeoJSON',
          ),
        ),
      );
      return;
    }
    let bar = el('div', 'segmented');
    for (let i = 0; i < 3; i++) {
      let piece = el('div', 'seg' + i);
      piece.style.width = ratios[i] * 100 + '%';
      bar.append(piece);
    }
    box.append(bar);
    for (let [i, name] of statusLabels().entries()) {
      let row = el('div', 'slice');
      row.append(
        el('b', 'dot seg' + i),
        el('span', '', name),
        el('strong', '', pct(ratios[i])),
        el('small', '', km(base * ratios[i])),
      );
      box.append(row);
    }
    let unknowns = unknown.length > 0 || localErrors;
    if (!isRecent() && remote.size)
      box.append(
        el('p', 'warning', tr('Stale data. Refresh to enable export.', 'ข้อมูลเดิมอาจล้าสมัย กรุณาอัปเดตก่อนส่งออก')),
      );
    if (unknown.length || localErrors)
      box.append(
        el(
          'p',
          'warning',
          tr('Unclassified records are excluded. Export paused.', 'ไม่รวมงานที่ตรวจไม่ได้ และปิดการส่งออกชั่วคราว'),
        ),
      );

    let recommendation = unknowns
      ? tr('Some jobs cannot be classified. Verify the inputs.', 'มีงานที่ตรวจไม่ได้ กรุณาตรวจข้อมูลก่อนส่งออก')
      : ratios[0] > 0.99999
        ? tr(
            'Existing SR covers this area. Review quality and model before reuse.',
            'มีงาน SR ครอบคลุมพื้นที่ ตรวจ QC และรุ่นโมเดลก่อนนำไปใช้',
          )
        : ratios[1] > 0
          ? tr('Check with the team before submitting reserved areas.', 'ตรวจสอบงานที่จองไว้กับทีมก่อนสั่งทำซ้ำ')
          : ratios[0] > 0
            ? tr('Review prior SR and export only the remainder.', 'ตรวจภาพเดิมและส่งออกเฉพาะส่วนคงเหลือ')
            : tr('No match in loaded records.', 'ไม่พบงานซ้ำในข้อมูลที่โหลด');
    box.append(el('p', unknowns ? 'warning' : 'decision', recommendation));
    if (!isRecent() || !remote.size || local.size || !sourceConfirmed)
      box.append(
        el(
          'p',
          'caution',
          (!isRecent()
            ? tr('Online data unverified. ', 'ยังไม่ยืนยันทะเบียนออนไลน์ ')
            : !remote.size
              ? tr('Online registry empty. ', 'ทะเบียนออนไลน์ว่าง ')
              : '') +
            (local.size ? tr('Includes local records. ', 'รวมงานในเครื่อง ') : '') +
            tr('Estimates only. Verify before processing.', 'เป็นค่าประมาณ ตรวจสอบก่อนใช้โควตา'),
        ),
      );
    const list = all(),
      byId = new Map(list.map((rec) => [rec.job, rec]));
    if (matches.some((m) => byId.get(m.job)?.props?.metadataVerified !== true))
      box.append(
        el(
          'p',
          'caution',
          tr(
            'Some matched scenes have unverified metadata. Check the originals.',
            'บางงานยังไม่ได้ยืนยันข้อมูลฉาก โปรดตรวจต้นฉบับ',
          ),
        ),
      );
    if (matches.some((m) => ['QC Failed', 'Pending QC'].includes(byId.get(m.job)?.props?.status)))
      box.append(
        el(
          'p',
          'caution',
          tr(
            'Processed includes pending and failed QC. Check quality before reuse.',
            'ทำ SR แล้วรวมงานที่รอตรวจหรือไม่ผ่าน QC ตรวจคุณภาพก่อนใช้ซ้ำ',
          ),
        ),
      );

    const group = (label, items, cls) => {
      if (!items.length) return;
      const g = el('details', cls);
      g.open = cls === 'same' || cls === 'unsure';
      g.append(el('summary', '', label + ' · ' + items.length));
      for (let hit of items.slice(0, 40)) {
        let rec = byId.get(hit.job);
        if (!rec) continue;
        let b = button(hit.job, () => viewProducts([hit.job]), 'hit');
        b.append(el('small', '', (rec.props.status || '—') + ' · ' + pct(hit.ratio)));
        g.append(b);
      }
      if (items.length > 40)
        g.append(button(tr('View all', 'ดูทั้งหมด'), () => viewProducts(items.map((x) => x.job)), 'tertiary'));
      hits.append(g);
    };
    group(tr('Same acquisition', 'ฉากและเวลาตรงกัน'), matches, 'same');
    group(tr('Review metadata', 'ต้องตรวจข้อมูล'), unknown, 'unsure');
    group(tr('Other acquisitions · excluded', 'ฉากหรือเวลาอื่น · ไม่นับซ้ำ'), others, 'other');
  }
  function canExport() {
    return !!(
      !scanBusy &&
      overlap?.remaining &&
      sourceConfirmed &&
      !overlap.unknown.length &&
      !localErrors &&
      !busy &&
      !inFlight &&
      (isRecent() || (!updated && !remote.size && local.size)) &&
      all().some((rec) => rec.job !== focusId)
    );
  }
  R('printMap').onclick = () => {
    if (overlap) window.print();
  };
  R('useRemaining').onclick = () => {
    if (!canExport() || !snapshot || snapshot.file !== r?.file || !r?.im || exporting) return;
    try {
      let data = parseGeoJSON(JSON.stringify(overlap.remaining)),
        next = aoiToRaster(data.polygons, data.epsg, r);
      if (!aoiHasPixels(next)) throw Error(tr('No remaining pixel centres', 'ไม่เหลือจุดกึ่งกลางพิกเซลในขอบเขต'));
      R('cropShape').value = 'aoi';
      R('maskMode').value = 'mask';
      resetShape();
      shape = next;
      setcoords(shapeBounds(shape));
      setMode('pan');
      fit();
      R('aoiFiles').value = '';
      R('aoiStatus').textContent = tr(
        'Remaining AOI from Coverage. Mask mode excludes prior work.',
        'ขอบเขตคงเหลือจากการตรวจพื้นที่ เลือกแบบ Mask เพื่อเว้นส่วนซ้ำ',
      );
      R('cropMsg').textContent = tr(
        'Review the boundary and NoData value. Confirm that your SR provider accepts masks.',
        'ตรวจขอบเขตและค่า NoData ก่อนส่งออก และตรวจว่าระบบ SR รองรับ Mask',
      );
      go('prep');
    } catch (e) {
      msg(e.message);
    }
  };
  R('regRemaining').onclick = () => {
    if (!canExport()) return renderAnalysis();
    let p = props(false);
    const info = {
      kind: 'remaining-aoi',
      sceneId: p.sceneId,
      satellite: p.satellite,
      acquisitionTime: p.acquisitionTime,
      srModel: p.srModel,
      sourceJob: p.jobId,
      estimatedAreaKm2: overlap.ratios[2] * overlap.base,
      registryUpdatedUTC: updated,
      localRecords: local.size,
      planningOnly: true,
      createdAt: now(),
    };
    jsonDownload({ ...overlap.remaining, properties: info }, safeName(p.jobId) + '_remaining');
    msg(
      tr(
        'Planning boundary saved. Reimport it as a shape mask to exclude prior work. A bounding rectangle can include it again.',
        'บันทึกขอบเขตแล้ว นำกลับเข้าแบบ Shape mask เพื่อเว้นส่วนที่ซ้ำ หากเลือกกรอบสี่เหลี่ยมอาจรวมส่วนที่ซ้ำอีกครั้ง',
      ),
    );
  };
  R('regExisting').onclick = () =>
    viewProducts(candidate ? [...(focusId ? [focusId] : []), ...(overlap?.hits || []).map((h) => h.job)] : null);
  R('regOverlap').onclick = () => {
    try {
      let p = props(false);
      if (tagTake(p, p) !== 'match') throw Error(tr('Choose a supported satellite.', 'เลือกดาวเทียมที่รองรับ'));
      sourceConfirmed = true;
      R('edit').close();
      queueScan();
      drawMap();
    } catch (e) {
      R('editStatus').textContent = e.message;
    }
  };
  for (const key of ['regScene', 'regDate', 'regSatellite', 'regJob'])
    R(key).addEventListener('input', () => {
      sourceConfirmed = false;
      queueScan();
      drawMap();
    });
  R('settingsOpen').onclick = () => R('config').showModal();
  R('editJob').onclick = () => {
    R('editStatus').textContent = '';
    R('edit').showModal();
  };
  R('openJobs').onclick = () => {
    renderJobs();
    R('jobs').showModal();
  };
  R('clearAOI').onclick = () => {
    resetSelection();
    renderRegistry();
  };
  R('openUsage').onclick = () => {
    renderStats();
    R('usage').showModal();
  };
  R('budget').oninput = renderStats;
  R('moreJobs').onclick = () => {
    jobLimit += 60;
    renderJobs();
  };
  R('clearLocal').onclick = () => {
    if (
      !confirm(
        tr(
          'Remove local records from this tab? Files on disk and Drive stay intact.',
          'ล้างงานในหน้านี้หรือไม่ ไฟล์ในเครื่องและบน Drive จะยังคงเดิม',
        ),
      )
    )
      return;
    if (local.has(focusId)) resetSelection();
    local.clear();
    localErrors = false;
    stopScan();
    renderRegistry();
  };
  R('clearFilters').onclick = () => {
    for (let k of ['regSearch', 'regFrom', 'regTo', 'regFilter']) R(k).value = '';
    jobLimit = 60;
    renderJobs();
    drawMap();
  };
  let waitSearch;
  for (let k of ['regSearch', 'regFrom', 'regTo', 'regFilter', 'catSearch', 'catFrom', 'catTo', 'catQC']) {
    R(k).oninput = () => {
      clearTimeout(waitSearch);
      waitSearch = setTimeout(() => {
        if (k.startsWith('cat')) {
          catLimit = 24;
          renderCatalog();
        } else {
          jobLimit = 60;
          renderJobs();
          drawMap();
        }
      }, 120);
    };
  }
  R('otherDates').onclick = () => {
    othersOn = !othersOn;
    renderAnalysis();
    drawMap();
  };
  R('showRaster').onclick = () => {
    showRaster = !showRaster;
    renderAnalysis();
    drawMap();
  };
  function getPreview(src) {
    try {
      if (src !== r || !baseCanvas?.width) return null;
      const c = document.createElement('canvas'),
        s = Math.min(1, 1500 / baseCanvas.width, 1500 / baseCanvas.height);
      c.width = Math.max(1, Math.round(baseCanvas.width * s));
      c.height = Math.max(1, Math.round(baseCanvas.height * s));
      c.getContext('2d').drawImage(baseCanvas, 0, 0, c.width, c.height);
      return {
        url: c.toDataURL('image/jpeg', 0.9),
        points: [
          [0, 0],
          [src.w, 0],
          [0, src.h],
        ].map((p) => pixelToLonLat(src, ...p)),
      };
    } catch {
      return null;
    }
  }

  // Cache only the small rendered image in this tab. Discard it when the account changes.
  let observer,
    renderId = 0,
    urls = [],
    previewLoads = 0,
    previewQueue = [],
    lightbox;
  const previewCache = new Map(),
    runs = new Set();
  function releasePreviews() {
    renderId++;
    observer?.disconnect();
    observer = null;
    previewQueue = [];
    for (const active of runs) active.abort();
    runs.clear();
    if (lightbox?.open) lightbox.close();
    for (const url of urls) URL.revokeObjectURL(url);
    urls = [];
  }
  function loadNext() {
    while (previewLoads < 2 && previewQueue.length) {
      const task = previewQueue.shift();
      previewLoads++;
      task().finally(() => {
        previewLoads--;
        loadNext();
      });
    }
  }
  function remember(key, value) {
    previewCache.delete(key);
    previewCache.set(key, value);
    let bytes = 0;
    for (const obj of previewCache.values()) bytes += obj.blob.size;
    while (previewCache.size > 40 || bytes > 12 * 1024 ** 2) {
      const first = previewCache.keys().next().value;
      bytes -= previewCache.get(first).blob.size;
      previewCache.delete(first);
    }
  }
  const mib = (bytes) => (Math.ceil(bytes / 104857.6) / 10).toLocaleString('en-US') + ' MiB';
  function previewKey(file, sidecar) {
    return JSON.stringify([file, sidecar].map((f) => f && [f.id, f.name, f.version, f.modifiedTime, f.size]));
  }
  async function mediaForPreview(file, signal, range = null, long = false) {
    if (!updated || !authenticated() || file.capabilities?.canDownload !== true || !/^[\w-]+$/.test(file.id))
      throw Error('HTTP_403');
    const opts = { Authorization: 'Bearer ' + token };
    if (range) opts.Range = 'bytes=' + range[0] + '-' + (range[1] - 1);
    const url = 'https://www.googleapis.com/drive/v3/files/' + file.id + '?alt=media&supportsAllDrives=true';
    const timeout = AbortSignal.timeout(long ? 240000 : 30000);
    const response = await fetch(url, {
      headers: opts,
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.any([signal, timeout]),
    });
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      throw Error('HTTP_' + response.status);
    }
    return response;
  }
  function encodePreview(draw, width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    draw(canvas.getContext('2d'));
    return new Promise((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(Error('DECODE'))), 'image/jpeg', 0.9),
    );
  }
  async function jpegForPreview(file, signal) {
    const res = await mediaForPreview(file, signal);
    const total = Number(res.headers.get('content-length')) || Number(file.size);
    if (!Number.isSafeInteger(total) || total <= 0 || total > 5000000) {
      res.body?.cancel().catch(() => {});
      throw Error('SIZE');
    }
    const blob = await readPreviewBytes(res, 0, total, total, 5000000);
    const header = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
    const type =
      header[0] === 255 && header[1] === 216 && header[2] === 255
        ? 'image/jpeg'
        : header[0] === 137 && header[1] === 80 && header[2] === 78 && header[3] === 71
          ? 'image/png'
          : '';
    if (!type) throw Error('DECODE');
    const bitmap = await createImageBitmap(blob.slice(0, blob.size, type));
    try {
      const [w, h] = quicklookDimensions(bitmap.width, bitmap.height, 700);
      const small = await encodePreview((ctx) => ctx.drawImage(bitmap, 0, 0, w, h), w, h);
      return { kind: 'quicklook', blob: small };
    } finally {
      bitmap.close();
    }
  }
  async function renderTiff(file, signal, explicit, progress) {
    if (!window.CATALOG_WORKER_SOURCE) throw Error('BUILD');
    const size = Number(file.size);
    const linked=explicit==='link';
    let remaining = linked ? 48*1024**2 : explicit ? 1024 ** 3 : 6 * 1024 ** 2,
      reads = 0;
    if (!Number.isSafeInteger(size) || size < 16) throw Error('SIZE');
    const url = URL.createObjectURL(new Blob([window.CATALOG_WORKER_SOURCE], { type: 'text/javascript' }));
    let worker, cancel, timer;
    try {
      worker = new Worker(url);
      const frame = await new Promise((resolve, reject) => {
        cancel = () => reject(Error('ABORT'));
        if (signal.aborted) return cancel();
        signal.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(() => reject(Error('TIME')), explicit ? 270000 : 50000);
        worker.onerror = () => reject(Error('WORKER'));
        worker.onmessage = async ({ data }) => {
          try {
            if (signal.aborted) return cancel();
            if (data.type === 'ready') return resolve(data);
            if (data.type !== 'read') throw Error(data.message || 'DECODE');
            const { start, end } = data;
            if (
              ![start, end].every(Number.isSafeInteger) ||
              start < 0 ||
              end <= start ||
              end > size ||
              end - start > remaining ||
              ++reads > (linked?180:12)
            )
              throw Error('BUDGET');
            if(linked){remaining-=end-start;progress(reads)}
            const isRange = start !== 0 || end !== size;
            const res = await mediaForPreview(file, signal, isRange ? [start, end] : null, explicit);
            const blob = await readPreviewBytes(res, start, end, size, linked?end-start:remaining, explicit&&!linked ? progress : undefined);
            if(!linked)remaining -= blob.size;
            if (!signal.aborted) worker.postMessage({ type: 'bytes', id:data.id, blob });
          } catch (err) {
            reject(err);
          }
        };
        worker.postMessage({ type: 'start', size, explicit });
      });
      signal.throwIfAborted();
      const blob = await encodePreview(
        (ctx) => ctx.putImageData(new ImageData(frame.rgba, frame.width, frame.height), 0, 0),
        frame.width,
        frame.height,
      );
      return { kind: frame.kind, blob };
    } finally {
      clearTimeout(timer);
      if (cancel) signal.removeEventListener('abort', cancel);
      worker?.terminate();
      URL.revokeObjectURL(url);
    }
  }
  function seeImage(src, caption, name, value, saveName) {
    if (!authenticated() || !updated) return;
    const dlg = el('dialog', 'catalogLightbox');
    lightbox = dlg;
    const head = el('div', 'sheethead'),
      close = button('×', () => dlg.close(), 'iconbtn');
    close.setAttribute('aria-label', tr('Close', 'ปิด'));
    head.append(el('strong', '', caption), close);
    const pic = new Image();
    pic.alt = name;
    pic.src = src;
    const foot = el('div', 'imageFoot');
    foot.append(el('span', '', name));
    if (value.kind !== 'detail' && saveName)
      foot.append(
        button(
          tr('Save preview JPG', 'บันทึกภาพย่อ JPG'),
          () => {
            if (authenticated() && updated) download(value.blob, saveName + '.jpg');
          },
          'secondary',
          'download',
        ),
      );
    dlg.append(head, pic, foot);
    if (value.kind === 'detail')
      dlg.append(
        el(
          'p',
          'muted',
          tr(
            'Center detail only. Create a shared JPG for a scene preview.',
            'ตัวอย่างเฉพาะส่วนกลาง สร้าง JPG ใน Archive เพื่อดูภาพรวม',
          ),
        ),
      );
    dlg.addEventListener(
      'close',
      () => {
        dlg.remove();
        if (lightbox === dlg) lightbox = null;
      },
      { once: true },
    );
    document.body.append(dlg);
    dlg.showModal();
  }

  function footprintGraphic(features) {
    const [x, y, X, Y] = scanBounds(features),
      w = X - x,
      h = Y - y;
    const proj = Math.max(0.1, Math.cos((Math.PI * (Y + y)) / 360)),
      scale = Math.min(210 / Math.max(w * proj, 1e-8), 95 / Math.max(h, 1e-8));
    const svg = svgEl('svg', { viewBox: '0 0 310 136', role: 'img', 'aria-label': 'Job footprint' });
    const d = features
      .map((f) =>
        rings(f)
          .map((poly) =>
            poly
              .map(
                (ring) =>
                  ring
                    .map(
                      ([u, v], i) =>
                        (i ? 'L' : 'M') +
                        (155 + (u - (X + x) / 2) * proj * scale).toFixed(2) +
                        ' ' +
                        (68 - (v - (y + Y) / 2) * scale).toFixed(2),
                    )
                    .join('') + 'Z',
              )
              .join(''),
          )
          .join(''),
      )
      .join('');
    svg.append(
      svgEl('path', {
        d,
        stroke: '#69ded9',
        'stroke-width': 1.4,
        fill: '#269b9d',
        'fill-opacity': 0.4,
        'fill-rule': 'evenodd',
      }),
    );
    return svg;
  }
  function previewFor(rec, a) {
    const file = a.file,
      id = renderId,
      stage = el('div', 'thumb'),
      badge = el('small', 'previewBadge');
    const name = file?.name || rec?.job || '';
    const placeholder = rec ? footprintGraphic(rec.features) : el('span', 'tiffPlaceholder');
    if (!rec) placeholder.innerHTML = ico('file', 36);
    badge.setAttribute('role', 'status');
    stage.append(placeholder, badge);
    badge.textContent = rec ? 'AOI' : 'GeoTIFF';
    if (!authenticated() || !updated || ['restricted', 'unknown', 'ambiguous'].includes(a.state)) {
      badge.textContent +=
        a.state === 'restricted'
          ? tr(' · Restricted', ' · จำกัดสิทธิ์')
          : a.state === 'ambiguous'
            ? tr(' · Select file', ' · เลือกไฟล์')
            : '';
      return stage;
    }
    const thumb = archivePreview(
      rec,
      index,
      file,
      rec && manualLinks.has(rec.job) && !!(rec.props.archiveAsset || rec.props.archiveFileId),
    );
    if (!thumb && (!file || a.state !== 'ready')) {
      badge.textContent += tr(' · No linked preview', ' · ยังไม่มีภาพย่อ');
      return stage;
    }
    const stamp = previewKey(file, thumb),
      size = Number(file?.size),
      large = size > 6 * 1024 ** 2;
    const mayLoad = large && size <= 16 * 1024 ** 2;
    const alive = () => id === renderId && stage.isConnected && authenticated() && updated;
    const saveName =
      file && index.stems.get(file.name.replace(/\.tiff?$/i, ''))?.length === 1
        ? file.name.replace(/\.tiff?$/i, '')
        : rec?.job;
    let run, last;
    const caption = (k) =>
      ({
        quicklook: tr('Quicklook', 'ภาพย่อ'),
        tiff: tr('Full scene', 'เต็มฉาก'),
        overview: tr('Full scene', 'เต็มฉาก'),
        detail: tr('Center detail', 'เฉพาะกลางภาพ'),
      })[k];
    function setBadge(message, state) {
      badge.textContent = message;
      stage.dataset.preview = state;
      badge.title = message;
    }
    function addFullButton() {
      if (!mayLoad) return;
      const label = tr('Full scene', 'ดูเต็มฉาก') + ' · ' + mib(size);
      const action = button(label, () => start(true), 'previewAction');
      action.title =
        tr('Read the full TIFF to build a preview', 'อ่านไฟล์ TIFF ทั้งหมดเพื่อสร้างภาพย่อ') + ' · ' + mib(size);
      stage.append(action);
    }
    async function show(value) {
      if (!alive()) return;
      const url = URL.createObjectURL(value.blob),
        img = new Image();
      urls.push(url);
      img.alt = name;
      img.src = url;
      await img.decode();
      if (!alive()) return;
      const view = el('button', 'previewOpen');
      view.setAttribute('aria-label', tr('Enlarge preview of ', 'ขยายภาพตัวอย่าง ') + name);
      view.title = tr('Enlarge preview', 'ขยายภาพตัวอย่าง');
      view.append(img);
      view.onclick = () => seeImage(url, caption(value.kind), name, value, saveName);
      stage.replaceChildren(view, badge);
      setBadge(caption(value.kind), value.kind);
      if (value.kind === 'detail') addFullButton();
      last = value;
    }
    function failed(err, explicit) {
      if (!alive()) return;
      const code = err.message || '';
      const denied = ['HTTP_401', 'HTTP_403', 'HTTP_404'].includes(code);
      const message =
        code === 'HTTP_401'
          ? tr('Reconnect Drive', 'เชื่อมต่อ Drive ใหม่')
          : code === 'HTTP_403'
            ? tr('Access denied', 'ไม่มีสิทธิ์อ่านไฟล์')
            : code === 'HTTP_404'
              ? tr('File not found', 'ไม่พบไฟล์')
              : code === 'HTTP_429'
                ? tr('Drive busy · try later', 'Drive ไม่ว่าง ลองใหม่ภายหลัง')
                : code === 'NODATA'
                  ? tr('No data in sample', 'ตัวอย่างไม่มีข้อมูล')
                  : ['RANGE', 'BUDGET'].includes(code)
                    ? mayLoad
                      ? tr('Full read needed', 'ต้องอ่านทั้งไฟล์')
                      : tr('Add a quicklook', 'เพิ่มภาพย่อ JPG')
                    : code === 'BUILD'
                      ? tr('Refresh the page', 'โหลดหน้าเว็บใหม่')
                      : ['LAYOUT', 'BLOCK', 'LIMIT'].includes(code) || code.includes('Unsupported')
                        ? tr('TIFF format needs a JPG', 'TIFF รูปแบบนี้ต้องใช้ JPG')
                        : tr('Preview unavailable', 'เปิดภาพย่อไม่ได้');
      if (!last) stage.replaceChildren(placeholder, badge);
      else {
        stage.querySelector('.previewAction')?.remove();
      }
      setBadge(last ? caption(last.kind) + ' · ' + tr('Load failed', 'โหลดไม่สำเร็จ') : message, 'error');
      if (file && !denied) {
        if (mayLoad && !explicit && !['LAYOUT', 'BLOCK', 'HTTP_429', 'BUILD'].includes(code)) addFullButton();
        else {
          const retry = button(tr('Retry', 'ลองใหม่'), () => start(false), 'previewAction');
          stage.append(retry);
        }
        const note = el(
          'div',
          'previewHint',
          tr('For a quicklook, add ', 'เพิ่มภาพย่อชื่อ ') +
            (saveName || rec?.job || 'preview') +
            '.jpg' +
            tr(' to Archive and refresh.', ' ใน Archive แล้วอัปเดต'),
        );
        if (!last && stage.isConnected && !stage.parentElement.querySelector('.previewHint')) stage.after(note);
      }
    }
    function start(explicit = false) {
      if (id !== renderId || run) return;
      const ctrl = new AbortController();
      runs.add(ctrl);
      run = ctrl;
      const current = () => alive() && !ctrl.signal.aborted;
      stage.parentElement?.querySelector('.previewHint')?.remove();
      stage.querySelector('.previewAction')?.remove();
      setBadge(explicit ? tr('Reading TIFF…', 'กำลังอ่าน TIFF…') : tr('Loading preview…', 'กำลังโหลดภาพ…'), 'loading');
      if (explicit) {
        stage.append(
          button(
            tr('Cancel', 'ยกเลิก'),
            () => {
              ctrl.abort();
              runs.delete(ctrl);
              run = null;
              if (last) show(last).catch(() => {});
              else failed(Error('RANGE'), false);
            },
            'previewAction',
          ),
        );
      }
      const task = async () => {
        try {
          if (!current()) return;
          let value = explicit ? null : previewCache.get(stamp);
          if (!value && !explicit && thumb) {
            try {
              value = await jpegForPreview(thumb, ctrl.signal);
            } catch (e) {
              throw e;
            }
          }
          if (!current()) return;
          if (!value && file && a.state === 'ready') {
            value = await renderTiff(file, ctrl.signal, explicit, (ratio) => {
              if (current())
                setBadge(
                  ratio === 1
                    ? tr('Decoding…', 'กำลังสร้างภาพ…')
                    : tr('Reading ', 'กำลังอ่าน ') + Math.round(ratio * 100) + '%',
                  'loading',
                );
            });
          }
          if (!current()) return;
          if (!value) throw Error('EMPTY');
          remember(stamp, value);
          await show(value);
        } catch (error) {
          if (current()) failed(error, explicit);
        } finally {
          if (run === ctrl) run = null;
          runs.delete(ctrl);
          ctrl.abort();
        }
      };
      if (explicit) previewQueue.unshift(task);
      else previewQueue.push(task);
      loadNext();
    }
    if(!thumb&&!previewCache.has(stamp)){
      stage.append(button(tr('Preview','ดูภาพตัวอย่าง'),()=>start(),'previewAction'));
      return stage;
    }
    stage.loadThumb = () => start();
    if (observer) observer.observe(stage);
    else
      Promise.resolve().then(() => {
        if (alive()) start();
      });
    return stage;
  }

  function resetCatalog() {
    restrictJobs = null;
    catLimit = 24;
    for (let k of ['catSearch', 'catFrom', 'catTo']) R(k).value = '';
    R('catQC').value = 'all';
  }
  function getAsset(rec) {
    let result = resolveAsset(rec, index, manualLinks.get(rec.job));
    if (!authenticated()) return { ...result, state: 'offline' };
    if (!updated) return { ...result, state: 'stale' };
    return result;
  }
  function assetMessage(a) {
    return (
      {
        offline: tr('Connect Drive to locate files', 'เชื่อมต่อ Drive เพื่อค้นหาไฟล์'),
        stale: tr('Refresh failed. Try again.', 'อัปเดตไม่สำเร็จ กรุณาลองอีกครั้ง'),
        missing: tr('Reference not found in Archive', 'ไม่พบไฟล์อ้างอิงใน Archive'),
        waiting: tr('Awaiting SR output', 'รอไฟล์ผลลัพธ์ SR'),
        ambiguous: tr('More than one file matches', 'มีไฟล์ชื่อตรงกันหลายรายการ'),
        unlinked: tr('Select the correct GeoTIFF', 'ยังไม่ได้ระบุ GeoTIFF'),
        restricted: tr('Download restricted by Drive', 'Drive จำกัดสิทธิ์ดาวน์โหลด'),
        unknown: tr('Check permissions in Drive', 'ตรวจสอบสิทธิ์ใน Drive'),
        ready: tr('Available', 'พร้อมดาวน์โหลด'),
      }[a.state] || '—'
    );
  }
  function downloadControls(row, a) {
    if (!a.file || !authenticated() || !updated) return;
    const web = archivePortalUrl(a.file),
      direct = archivePortalUrl(a.file, true);
    function anchor(text, url, cls, ic) {
      const link = el('a', cls);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.innerHTML = ico(ic, 16);
      link.append(el('span', '', text));
      link.onclick = (e) => {
        if (!authenticated() || !updated) {
          e.preventDefault();
          renderCatalog();
          R('config').showModal();
        }
      };
      row.append(link);
    }
    if (a.state === 'ready' && direct !== web) anchor(tr('Download', 'ดาวน์โหลด'), direct, 'primary', 'download');
    anchor(
      a.state === 'ready' && direct === web
        ? tr('Download via Drive', 'ดาวน์โหลดผ่าน Drive')
        : tr('Open in Drive', 'เปิดใน Drive'),
      web,
      'secondary',
      'link',
    );
  }
  function catalogCard(rec, a) {
    let card = el('article', 'product'),
      p = rec?.props || {},
      data = el('div', 'prodData'),
      actions = el('div', 'prodActions'),
      head = el('div', 'between');
    card.append(previewFor(rec, a), data, actions);
    if (rec) {
      let status = el(
        'span',
        'pill',
        String(p.status || '—') + (p.qc?.passed != null ? ' · ' + p.qc.passed + '/3' : ''),
      );
      status.dataset.quality = p.status === 'QC Passed' ? 'pass' : p.status === 'QC Failed' ? 'fail' : '';
      head.append(status, el('small', '', km(geoArea(rec))));
      data.append(
        head,
        el('h3', '', rec.job),
        el('p', 'sceneid', p.sceneId || '—'),
        el('p', '', [p.satellite, formattedUTC(p.acquisitionTime), p.srModel].filter(Boolean).join(' · ')),
      );
      actions.append(
        button(
          tr('Map', 'แผนที่'),
          () => {
            selectRec(rec);
            go('registry');
          },
          'secondary',
          'map',
        ),
      );
    } else
      data.append(
        el('h3', '', a.file.name),
        el('p', '', formattedUTC(a.file.modifiedTime)),
        el('p', '', a.file.size ? num(Math.round(Number(a.file.size) / 104857.6) / 10) + ' MiB' : '—'),
      );
    const info = el('div', 'assetInfo', assetMessage(a));
    info.dataset.state = a.state;
    data.append(info);
    if (rec && a.file) data.append(el('small', 'filename', a.file.name));
    if (rec && manualLinks.has(rec.job))
      data.append(
        el(
          'small',
          'manual',
          authenticated() && updated ? tr('Shared via Registry', 'แชร์ผ่าน Registry แล้ว') : tr('Cached link · reconnect to verify', 'ลิงก์เก่า · เชื่อมต่อเพื่อตรวจสอบ'),
        ),
      );
    downloadControls(actions, a);
    if(a.file&&a.state==='ready'&&authenticated()&&updated&&!archivePreview(null,index,a.file,true))
      actions.append(button(tr('Create shared JPG','สร้าง JPG ใน Archive'),()=>queueQL(a.file),'secondary'));
    if (rec && authenticated() && updated) {
      actions.append(
        button(
          a.file ? tr('Relink', 'เปลี่ยนไฟล์') : tr('Link file', 'จับคู่ไฟล์'),
          () => openPicker(rec, a),
          'tertiary',
          'link',
        ),
      );
    } else if (a.state === 'offline' || a.state === 'stale')
      actions.append(button(tr('Connect', 'เชื่อมต่อ'), () => R('config').showModal(), 'secondary'));
    return card;
  }
  function renderCatalog() {
    releasePreviews();
    sessionBar();
    if (window.IntersectionObserver)
      observer = new IntersectionObserver(
        (entries, watcher) => {
          if (watcher !== observer) return;
          for (let v of entries)
            if (v.isIntersecting) {
              observer.unobserve(v.target);
              v.target.loadThumb();
            }
        },
        { rootMargin: '180px' },
      );
    const raw = catMode === 'raw',
      filter = R('catQC').value;
    for (let k of ['catFrom', 'catTo', 'catQC']) R(k).closest('label').hidden = raw;
    R('catRaw').setAttribute('aria-pressed', String(raw));
    R('catJobs').setAttribute('aria-pressed', String(!raw));
    R('catSearch').placeholder = raw
      ? tr('Filename / ID', 'ชื่อไฟล์ / ID')
      : tr('Job, scene, satellite…', 'รหัสงาน ฉาก ดาวเทียม…');
    let grid = R('catalogGrid'),
      q = R('catSearch').value.trim().toLowerCase();
    grid.replaceChildren();
    let entries = raw
      ? cachedAt
        ? index.list
            .filter((f) => [f.name, f.id].join(' ').toLowerCase().includes(q))
            .map((file) => [
              null,
              {
                file,
                state:
                  !authenticated() || !updated ? 'offline' : file.capabilities?.canDownload === true
                    ? 'ready'
                    : file.capabilities?.canDownload === false
                      ? 'restricted'
                      : 'unknown',
              },
            ])
        : []
      : filterRecs('cat')
          .filter((rec) => !restrictJobs || restrictJobs.has(rec.job))
          .map((rec) => [rec, getAsset(rec)])
          .filter(([rec, a]) => {
            if (filter === 'strict')
              return rec.props.status === 'QC Passed' && rec.props.qc?.passed === 3 && rec.props.qc?.status === 'PASS';
            if (filter === 'unlinked') return ['missing', 'ambiguous', 'unlinked', 'waiting'].includes(a.state);
            if (filter === 'ready') return a.state === 'ready';
            return filter === 'all' || filter === rec.props.status;
          });
    R('catStatus').textContent =
      (restrictJobs ? tr('Matching AOI · ', 'ตรงกับพื้นที่ที่เลือก · ') : '') +
      num(entries.length) +
      (raw ? tr(' files', ' ไฟล์') : tr(' jobs', ' งาน')) +
      '  ·  ' +
      num(entries.filter(([, a]) => a.state === 'ready').length) +
      tr(' downloadable', ' พร้อมดาวน์โหลด');
    R('catMore').hidden = entries.length <= catLimit;
    if (!entries.length) {
      const empty = el('div', 'blank');
      const none = !(raw ? index.list.length : all().length);
      empty.innerHTML = ico(raw ? 'archive' : 'grid', 32);
      empty.append(
        el(
          'h3',
          '',
          !none
            ? tr('No results', 'ไม่พบผลลัพธ์')
            : raw
              ? tr('No GeoTIFFs to display', 'ยังไม่มีไฟล์ GeoTIFF')
              : tr('No registered jobs', 'ยังไม่มีงานในทะเบียน'),
        ),
      );
      if (!none) empty.append(button(tr('Reset filters', 'ล้างตัวกรอง'), () => R('catReset').click()));
      else if (!authenticated())
        empty.append(
          el(
            'p',
            '',
            tr(
              'Use your own Google account to access the shared folders.',
              'ใช้บัญชี Google ที่มีสิทธิ์เข้าถึงโฟลเดอร์กลาง',
            ),
          ),
          button(tr('Connect Drive', 'เชื่อมต่อ Drive'), connectDrive, 'primary', 'link'),
        );
      else if (!raw && index.list.length)
        empty.append(
          button(tr('Browse Archive files', 'ดูไฟล์ใน Archive'), () => R('catRaw').click(), 'primary', 'archive'),
        );
      else
        empty.append(
          el(
            'p',
            '',
            tr(
              'Place files directly in the configured folder and refresh.',
              'ตรวจสอบว่าไฟล์อยู่ในโฟลเดอร์ที่ตั้งค่าโดยตรง แล้วกดอัปเดต',
            ),
          ),
        );
      grid.append(empty);
    }
    for (let [rec, a] of entries.slice(0, catLimit)) grid.append(catalogCard(rec, a));
  }
  const qlActive=new Map();
  let qlTail=Promise.resolve();
  function resetQL(){
    for(const c of qlActive.values())c.abort();
    qlActive.clear();R('qlTasks').replaceChildren();
  }
  async function uploadQL(folder,name,blob,signal){
    if(blob.type!=='image/jpeg'||blob.size>5000000||!safeId(folder))throw Error('Invalid JPEG or Archive');
    const boundary='ql_'+crypto.randomUUID();
    const body=new Blob(['--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n',
      JSON.stringify({name,mimeType:'image/jpeg',parents:[folder]}),'\r\n--'+boundary+'\r\nContent-Type: image/jpeg\r\n\r\n',blob,'\r\n--'+boundary+'--\r\n']);
    const response=await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,size,version,modifiedTime,mimeType,capabilities(canDownload)',{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'multipart/related; boundary='+boundary},body,signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])});
    if(!response.ok)throw Error('Archive HTTP '+response.status);
    const out=await response.json();
    if(!out.id||out.name!==name)throw Error('Refresh Archive');
    return out;
  }
  function queueQL(file){
    if(!file||qlActive.has(file.id))return;
    const ctrl=new AbortController(),s=activeSettings,session=token;
    const row=el('div','row note'),label=el('span','');
    const show=text=>label.textContent=file.name+' · '+text;
    show(tr('Quicklook queued','รอสร้างภาพย่อ'));
    row.append(label,button(tr('Cancel','ยกเลิก'),()=>ctrl.abort(),'tertiary'));
    R('qlTasks').append(row);
    qlActive.set(file.id,ctrl);
    const check=()=>{
      ctrl.signal.throwIfAborted();
      if(!authenticated()||session!==token||!updated||scopeKey(activeSettings)!==scopeKey(s)||
        previewKey(file,null)!==previewKey(index.ids.get(file.id),null))throw Error('Refresh Catalog');
    };
    const run=async()=>{
      let value;
      try{
        check();
        if(archivePreview(null,index,file,true)){show(tr('Existing Quicklook reused','ใช้ภาพย่อเดิมแล้ว'));return}
        if(file.capabilities?.canDownload!==true)throw Error('Drive access denied');
        show(tr('Creating Quicklook…','กำลังสร้างภาพย่อ…'));
        value=await renderTiff(file,ctrl.signal,'link',n=>show(tr('Reading samples · ','อ่านข้อมูลตัวอย่าง · ')+n));
        check();
        if(!['sampled','overview','tiff'].includes(value.kind))throw Error('Incomplete view');
        const name='THEOS_QL_'+file.id+'_'+(file.version||file.modifiedTime||file.size)+'.jpg';
        const query="'"+s.arc+"' in parents and trashed=false and name='"+name.replace(/'/g,"\\'")+"'";
        const match=await (await driveGet('files',{q:query,fields:'files(id,name,size,version,modifiedTime,mimeType,capabilities(canDownload)),incompleteSearch,nextPageToken',supportsAllDrives:'true',includeItemsFromAllDrives:'true',pageSize:'2'})).json();
        check();
        if(match.incompleteSearch||match.nextPageToken||match.files?.length>1)throw Error('Check duplicate JPGs');
        show(tr('Saving JPEG…','กำลังบันทึก JPEG…'));
        const out=match.files?.[0]||await uploadQL(s.arc,name,value.blob,ctrl.signal);
        check();
        if(out.name!==name||!out.id||out.capabilities?.canDownload!==true)throw Error('Check Archive access');
        if(!archive.some(a=>a.id===out.id))archive.push(out);
        index=tiffIndex(archive);
        remember(previewKey(file,out),{kind:'quicklook',blob:value.blob});
        persistCatalog();
        show(tr('Quicklook ready · ','ภาพย่อพร้อม · ')+Math.ceil(value.blob.size/1024)+' KB');
        if(!R('catalog').hidden)renderCatalog();
      }catch(e){
        show(ctrl.signal.aborted?tr('Quicklook cancelled','ยกเลิกการสร้างภาพย่อ'):tr('Quicklook failed. Link retained. ','สร้างภาพย่อไม่สำเร็จ ลิงก์ยังอยู่ ')+e.message+
          tr(' · Add a matching JPG to Archive or retry.',' · เพิ่ม JPG ชื่อเดียวกับ TIFF ใน Archive หรือลองใหม่'));
        if(!ctrl.signal.aborted){
          row.append(button(tr('Retry','ลองใหม่'),()=>{row.remove();queueQL(index.ids.get(file.id))}));
          if(value)row.append(button(tr('Save JPG','บันทึก JPG'),()=>{if(authenticated()&&session===token)download(value.blob,file.name.replace(/\.tiff?$/i,'')+'.jpg')}));
        }
      }finally{
        if(qlActive.get(file.id)===ctrl)qlActive.delete(file.id);
        row.children[1]?.remove();
        row.append(button('×',()=>row.remove(),'tertiary'));
      }
    };
    qlTail=qlTail.then(run,run);
  }
  function openPicker(rec, a) {
    linkChoice = { rec, id: '', preferred: new Set((a.choices || []).map((f) => f.id)) };
    R('pickJob').textContent =
      rec.job + ' · ' + (rec.props.sceneId || '—') + ' · ' + formattedUTC(rec.props.acquisitionTime);
    R('pickFilter').value = '';
    R('saveLink').disabled = true;
    R('pickMsg').textContent = index.list.length
      ? tr('Select a file after checking the name, size and file ID.', 'ตรวจชื่อ ขนาด และ ID ก่อนเลือกไฟล์')
      : tr('No GeoTIFFs in this folder.', 'ไม่พบ GeoTIFF ในโฟลเดอร์นี้');
    renderPick();
    R('chooser').showModal();
  }
  function renderPick() {
    const list = R('pickFiles'),
      q = R('pickFilter').value.toLowerCase().trim();
    list.replaceChildren();
    const matches = index.list
      .filter((f) => [f.name, f.id].join(' ').toLowerCase().includes(q))
      .sort((a, b) => Number(linkChoice.preferred.has(b.id)) - Number(linkChoice.preferred.has(a.id)));
    for (let f of matches.slice(0, 80)) {
      let b = button(
        f.name,
        () => {
          linkChoice.id = f.id;
          R('saveLink').disabled = false;
          R('pickMsg').textContent = tr('Selected ', 'เลือก ') + f.name + ' · ' + f.id;
          renderPick();
        },
        'pick',
      );
      b.setAttribute('aria-pressed', String(f.id === linkChoice.id));
      b.append(
        el(
          'small',
          '',
          (f.size ? num(Math.round(f.size / 104857.6) / 10) + ' MiB · ' : '') +
            formattedUTC(f.modifiedTime) +
            ' · ' +
            f.id,
        ),
      );
      list.append(b);
    }
    if (matches.length > 80)
      list.append(el('p', '', tr('Showing 80. Narrow your search.', 'แสดง 80 รายการแรก ระบุชื่อเพิ่มเติมเพื่อค้นหา')));
    if (!matches.length) list.append(el('p', '', tr('No matching file.', 'ไม่พบไฟล์ที่ตรงกัน')));
  }
  R('pickFilter').oninput = () => {
    linkChoice.id = '';
    R('saveLink').disabled = true;
    R('pickMsg').textContent = '';
    renderPick();
  };
  R('pickFolder').onclick = () => folderOpen('arc');
  R('saveLink').onclick = async () => {
    if (!linkChoice || busy) return;
    const { rec, id } = linkChoice;
    const makeQL=R('linkQL').checked;
    if (!authenticated() || !updated || !index.ids.has(id) || !remote.has(rec.job))
      return (R('pickMsg').textContent = tr('Reconnect, refresh and select a registered job first.', 'เชื่อมต่อ อัปเดต และเลือกงานใน Registry ก่อน'));
    busy = true; lockDrive(true); R('saveLink').disabled = true;
    try {
      await writeSharedLink(activeSettings, rec.job, id);
      manualLinks.set(rec.job, id);
      persistCatalog();
      if (focusId === rec.job) R('regAsset').value = id;
      R('chooser').close(); linkChoice = null; renderCatalog();
      if(makeQL)queueQL(index.ids.get(id));
      R('catSync').textContent = tr('Shared link saved to Registry. Other users can refresh Catalog.', 'บันทึก Link กลางแล้ว ผู้ใช้อื่นกดอัปเดต Catalog ได้');
    } catch (e) {
      R('pickMsg').textContent = e.message;
    } finally { busy = false; lockDrive(false); R('saveLink').disabled = !linkChoice?.id; }
  };
  R('catJobs').onclick = () => {
    catMode = 'jobs';
    resetCatalog();
    renderCatalog();
  };
  R('catRaw').onclick = () => {
    catMode = 'raw';
    resetCatalog();
    renderCatalog();
  };
  R('catReset').onclick = () => {
    resetCatalog();
    renderCatalog();
  };
  R('catMore').onclick = () => {
    catLimit += 24;
    renderCatalog();
  };

  // Offline Natural Earth country boundaries + locator. Optional OSM tiles only on explicit opt-in.
  const countryNodes = new Map(),
    locatorNodes = new Map();
  function country(map, d, opts) {
    if (!map.has(d)) map.set(d, svgEl('path', { d, ...opts }));
    return map.get(d);
  }
  const M = R('registryMap'),
    ns = 'http://www.w3.org/2000/svg',
    svgEl = (tag, atts) => {
      let el = document.createElementNS(ns, tag);
      for (let [k, v] of Object.entries(atts)) el.setAttribute(k, v);
      return el;
    },
    world = (p) => [
      (p[0] + 180) / 360,
      (1 - Math.asinh(Math.tan((Math.max(-85.05112878, Math.min(85.05112878, p[1])) * Math.PI) / 180)) / Math.PI) / 2,
    ];
  const mapH = () => Math.max(250, (1000 * (M.clientHeight || 620)) / (M.clientWidth || 805)),
    ratio = () => mapH() / 1000,
    lonLat = ([x, y]) => [x * 360 - 180, (180 / Math.PI) * Math.atan(Math.sinh(Math.PI * (1 - 2 * y)))];
  function rings(f) {
    return f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
  }
  function bounds(features) {
    let x = Infinity,
      y = Infinity,
      X = -Infinity,
      Y = -Infinity;
    for (let f of features)
      for (let poly of rings(f))
        for (let ring of poly)
          for (let p of ring) {
            let [u, v] = world(p);
            x = Math.min(x, u);
            y = Math.min(y, v);
            X = Math.max(X, u);
            Y = Math.max(Y, v);
          }
    return Number.isFinite(x) ? [x, y, X, Y] : null;
  }
  function fitBounds(b, min = 0.000002) {
    if (!b) return worldView();
    let [x, y, X, Y] = b,
      hRatio = ratio(),
      w = Math.max(min, (X - x) * 1.25, ((Y - y) * 1.25) / hRatio),
      h = w * hRatio;
    return { x: (x + X - w) / 2, y: (y + Y - h) / 2, w, h };
  }
  function worldView() {
    let w = Math.max(1.04, 1.04 / ratio()),
      h = w * ratio();
    return { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
  }
  function fitMap(a) {
    return fitBounds(bounds([...a.flatMap((z) => z.features), ...(candidate?.features || [])]));
  }
  function drawMap(records = filterRecs('reg')) {
    if (!view) view = candidate ? fitBounds(bounds(candidate.features), 1e-7) : fitMap(records);
    const H = mapH(),
      h2 = (view.w * H) / 1000;
    if (Math.abs(h2 - view.h) > 1e-10) {
      view = { ...view, y: view.y + (view.h - h2) / 2, h: h2 };
    }
    const { x, y, w, h } = view,
      svg = svgEl('svg', {
        viewBox: '0 0 1000 ' + H,
        preserveAspectRatio: 'xMidYMid meet',
        role: 'img',
        'aria-label': tr('SR coverage world map', 'แผนที่โลกแสดงพื้นที่ SR'),
      });
    const P = (u, v) => [((u - x) / w) * 1000, ((v - y) / h) * H],
      project = (p) => P(...world(p)),
      visible = (u, v, pad = 0) => u >= x - pad && u <= x + w + pad && v >= y - pad && v <= y + h + pad;
    M.replaceChildren(svg);
    svg.append(svgEl('rect', { width: 1000, height: H, fill: '#112d40' }));
    const land = svgEl('g', {
      transform:
        'translate(' +
        (-x / w) * 1000 +
        ' ' +
        (-y / h) * H +
        ') scale(' +
        1000 / (w * 100000) +
        ' ' +
        H / (h * 100000) +
        ')',
    });
    for (let [name, b, d] of WORLD_BASEMAP)
      if (b[2] >= x && b[0] <= x + w && b[3] >= y && b[1] <= y + h)
        land.append(
          country(countryNodes, d, {
            fill: '#294b53',
            stroke: '#6e929d',
            'stroke-width': '.8',
            'vector-effect': 'non-scaling-stroke',
            'fill-rule': 'evenodd',
          }),
        );
    svg.append(land);
    // Geographic grid: real latitude/longitude intervals, not a decorative grid.
    const step = [0.0001, 0.001, 0.01, 0.1, 0.5, 1, 2, 5, 10, 20, 30, 60].find((s) => s >= (w * 360) / 7) || 60;
    let [lon0, lat1] = lonLat([x, y]),
      [lon1, lat0] = lonLat([x + w, y + h]);
    const grid = svgEl('g', { stroke: '#597d8d', 'stroke-opacity': 0.26, 'stroke-width': 0.7 });
    for (let l = Math.max(-180, Math.ceil(lon0 / step) * step); l <= Math.min(lon1, 180) + 1e-8; l += step) {
      let [px] = project([l, 0]);
      grid.append(svgEl('path', { d: 'M ' + px + ' 0 V' + H }));
    }
    for (let l = Math.max(-85, Math.ceil(lat0 / step) * step); l <= Math.min(lat1, 85) + 1e-8; l += step) {
      let [, py] = project([0, l]);
      grid.append(svgEl('path', { d: 'M0 ' + py + ' H1000' }));
    }
    svg.append(grid);
    if (tiles) {
      let z = Math.max(0, Math.min(19, Math.ceil(Math.log2(1000 / (256 * w))))),
        n = 2 ** z;
      for (let i = Math.max(0, Math.floor(x * n)); i <= Math.min(n - 1, Math.floor((x + w) * n)); i++)
        for (let j = Math.max(0, Math.floor(y * n)); j <= Math.min(n - 1, Math.floor((y + h) * n)); j++) {
          let im = svgEl('image', {
            x: ((i / n - x) / w) * 1000,
            y: ((j / n - y) / h) * H,
            width: 1000 / (n * w) + 0.15,
            height: H / (n * h) + 0.15,
            href: 'https://tile.openstreetmap.org/' + z + '/' + i + '/' + j + '.png',
          });
          svg.append(im);
        }
    } else {
      let used = [];
      function label(name, u, v, city = false) {
        if (!visible(u, v)) return;
        let [px, py] = P(u, v),
          len = name.length * (city ? 6 : 7);
        if (
          used.some(([a, b, c]) => Math.abs(a - px) < (c + len) / 2 + 8 && Math.abs(b - py) < 19) ||
          px < 30 ||
          px > 970 ||
          py < 16 ||
          py > H - 30
        )
          return;
        used.push([px, py, len]);
        if (city) svg.append(svgEl('circle', { cx: px, cy: py, r: 2.1, fill: '#c5d5db' }));
        let t = svgEl('text', {
          x: px,
          y: py + (city ? -6 : 0),
          fill: city ? '#d1dfe5' : '#e5eeeb',
          'font-size': city ? 12 : 14,
          'text-anchor': 'middle',
          'paint-order': 'stroke',
          stroke: '#152e3c',
          'stroke-width': 3,
          'stroke-linejoin': 'round',
          'pointer-events': 'none',
        });
        t.textContent = name;
        svg.append(t);
      }
      for (let [name, b, d, pos, rank] of [...WORLD_BASEMAP].sort((a, b) => a[4] - b[4]))
        if (w < 0.4 || rank <= 2) label(name, ...pos);
      if (w < 0.22)
        for (let [name, u, v, rank, pop] of WORLD_PLACES)
          if (w < 0.08 || rank <= 3 || pop >= 1000000) label(name, u, v, true);
    }
    if (snapshot && showRaster && candidate && !tiles) {
      let [[ax, ay], [bx, by], [cx, cy]] = snapshot.points.map(project);
      svg.append(
        svgEl('image', {
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          href: snapshot.url,
          opacity: 0.88,
          preserveAspectRatio: 'none',
          transform: 'matrix(' + [bx - ax, by - ay, cx - ax, cy - ay, ax, ay].join(' ') + ')',
          'pointer-events': 'none',
        }),
      );
    }
    const defs = svgEl('defs', {});
    for (const [id, col] of [
      ['done', '#b083ff'],
      ['held', '#ffc460'],
    ]) {
      const pattern = svgEl('pattern', {
        id: 'area-' + id,
        patternUnits: 'userSpaceOnUse',
        width: 11,
        height: 11,
        patternTransform: 'rotate(34)',
      });
      pattern.append(svgEl('rect', { width: 11, height: 11, fill: col, 'fill-opacity': id === 'done' ? 0.47 : 0.28 }));
      pattern.append(
        id === 'done'
          ? svgEl('path', { d: 'M4 0V11', stroke: '#e1c2ff', 'stroke-width': 2 })
          : svgEl('circle', { cx: 5, cy: 5, r: 2.3, fill: col }),
      );
      defs.append(pattern);
    }
    svg.append(defs);
    function add(features, color, click, selected = false, pattern = '') {
      if (!features.length) return;
      let b = bounds(features);
      if (!b || b[2] < x || b[0] > x + w || b[3] < y || b[1] > y + h) return;
      let d = features
        .map((f) =>
          rings(f)
            .map((poly) =>
              poly
                .map(
                  (ring) =>
                    ring
                      .map(
                        (p, i) =>
                          (i ? 'L' : 'M') +
                          project(p)
                            .map((a) => a.toFixed(3))
                            .join(' '),
                      )
                      .join(' ') + ' Z',
                )
                .join(' '),
            )
            .join(' '),
        )
        .join(' ');
      let path = svgEl('path', {
        d,
        fill: pattern ? 'url(#area-' + pattern + ')' : color,
        'fill-opacity': pattern ? 1 : selected ? 0.14 : 0.24,
        stroke: color,
        'stroke-width': selected ? 2.5 : 1,
        'stroke-dasharray': pattern === 'held' ? '7 5' : 'none',
        'pointer-events': click ? 'auto' : 'none',
        'fill-rule': 'evenodd',
      });
      function attach(el) {
        if (click) {
          el.style.cursor = 'pointer';
          el.addEventListener('click', (e) => {
            e.stopPropagation();
            if (!dragging?.moved) click();
          });
        } else el.style.pointerEvents = 'none';
      }
      attach(path);
      svg.append(path);
      if (Math.max(((b[2] - b[0]) / w) * 1000, ((b[3] - b[1]) / h) * H) < 14) {
        let [cx, cy] = P((b[0] + b[2]) / 2, (b[1] + b[3]) / 2);
        let marker = svgEl('g', {});
        marker.append(
          svgEl('circle', { cx, cy, r: selected ? 8 : 5, fill: color, stroke: '#0b2030', 'stroke-width': 2 }),
        );
        if (selected)
          marker.append(
            svgEl('circle', {
              cx,
              cy,
              r: 14,
              fill: 'none',
              stroke: color,
              'stroke-width': 1.5,
              'stroke-dasharray': '3 3',
            }),
          );
        let title = svgEl('title', {});
        title.textContent = tr('Location marker (not area scale)', 'หมุดตำแหน่ง (ไม่ใช่ขนาดพื้นที่)');
        marker.append(title);
        attach(marker);
        svg.append(marker);
      }
    }
    const currentProps = (() => {
      try {
        return props(false);
      } catch {
        return null;
      }
    })();
    for (let rec of records) {
      if (rec.job === focusId) continue;
      if (candidate && currentProps) {
        let take = tagTake(currentProps, rec.props);
        if (take === 'other' && !othersOn) continue;
        let col = take === 'match' ? '#8398a8' : '#91a1b7';
        add(rec.features, col, () => selectRec(rec));
      } else
        add(rec.features, Object.hasOwn(colors, rec.props.status) ? colors[rec.props.status] : '#92a1b2', () =>
          selectRec(rec),
        );
    }
    if (candidate) add(overlap?.target ? [overlap.target] : candidate.features, '#4be0d8', null, true);
    if (overlap?.pending) add([overlap.pending], '#ffc760', null, true, 'held');
    if (overlap?.feature) add([overlap.feature], '#d0a2ff', null, true, 'done');

    // World locator remains meaningful at native-pixel zoom.
    if (w < 0.75) {
      let iw = 156,
        ih = 156,
        ix = 1000 - iw - 12,
        iy = 12,
        g = svgEl('g', { 'pointer-events': 'none' });
      g.append(
        svgEl('rect', {
          x: ix,
          y: iy,
          width: iw,
          height: ih,
          rx: 5,
          fill: '#0d2636',
          stroke: '#86a4ae',
          'stroke-width': '1',
        }),
      );
      let clip = svgEl('clipPath', { id: 'locatorClip' });
      clip.append(svgEl('rect', { x: ix, y: iy, width: iw, height: ih, rx: 5 }));
      svg.append(clip);
      let countries = svgEl('g', { transform: 'translate(' + ix + ' ' + iy + ') scale(' + iw / 100000 + ')' });
      for (let [, b, d] of WORLD_BASEMAP)
        countries.append(
          country(locatorNodes, d, {
            fill: '#41656a',
            stroke: '#65898f',
            'stroke-width': '.35',
            'vector-effect': 'non-scaling-stroke',
            'fill-rule': 'evenodd',
          }),
        );
      g.append(countries);
      let b = bounds(candidate?.features || []) || [x, y, x + w, y + h],
        cx = ix + iw * Math.max(0, Math.min(1, (b[0] + b[2]) / 2)),
        cy = iy + ih * Math.max(0, Math.min(1, (b[1] + b[3]) / 2));
      g.append(svgEl('circle', { cx, cy, r: 5, fill: '#43aaff', stroke: 'white', 'stroke-width': 1.4 }));
      g.setAttribute('clip-path', 'url(#locatorClip)');
      svg.append(g);
    }
    let [lon, lat] = lonLat([x + w / 2, y + h / 2]),
      caption = svgEl('text', {
        x: 12,
        y: H - 12,
        fill: '#e4eff5',
        'font-size': 13,
        'paint-order': 'stroke',
        stroke: '#0b2030',
        'stroke-width': 4,
        'pointer-events': 'none',
      });
    caption.textContent =
      (tiles ? '© OpenStreetMap contributors' : 'Natural Earth · 1:110m · WGS84') +
      ' | ' +
      Math.abs(lat).toFixed(4) +
      '°' +
      (lat < 0 ? 'S' : 'N') +
      ' ' +
      Math.abs(lon).toFixed(4) +
      '°' +
      (lon < 0 ? 'W' : 'E');
    svg.append(caption);
    if (tiles) {
      let a = document.createElement('a');
      a.href = 'https://www.openstreetmap.org/copyright';
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = '© OpenStreetMap contributors';
      a.style.cssText = 'position:absolute;bottom:4px;right:5px;background:#fff;color:#123;padding:3px;font-size:11px';
      M.append(a);
    }
    R('mapAOI').disabled = !candidate;
  }
  function zoom(f) {
    if (!view) return;
    let w = Math.min(Math.max(1.04, 1.04 / ratio()), Math.max(1e-7, view.w * f)),
      h = w * ratio();
    view = { x: view.x + (view.w - w) / 2, y: view.y + (view.h - h) / 2, w, h };
    drawMap();
  }
  R('mapPlus').onclick = () => zoom(0.7);
  R('mapMinus').onclick = () => zoom(1.4);
  R('fitRegistry').onclick = () => {
    view = fitMap(filterRecs('reg'));
    drawMap();
  };
  R('mapWorld').onclick = () => {
    view = worldView();
    drawMap();
  };
  R('mapAOI').onclick = () => {
    if (candidate) {
      view = fitBounds(bounds(candidate.features), 1e-7);
      drawMap();
    }
  };
  R('mapFull').onclick = () => {
    let p = M.parentElement;
    if (document.fullscreenElement) document.exitFullscreen();
    else p.requestFullscreen?.();
  };
  R('mapTiles').onclick = () => {
    if (
      !tiles &&
      !confirm(
        tr(
          'Share map tile locations with OpenStreetMap? Keep offline for sensitive locations.',
          'เปิดแผนที่ถนนและส่งตำแหน่งแผ่นแผนที่ให้ OpenStreetMap หรือไม่ โปรดปิดสำหรับพื้นที่อ่อนไหว',
        ),
      )
    )
      return;
    tiles = !tiles;
    R('mapTiles').dataset.en = tiles ? 'Disable online street map' : 'Enable online street map';
    R('mapTiles').dataset.th = tiles ? 'ปิดแผนที่ถนนออนไลน์' : 'เปิดแผนที่ถนนออนไลน์';
    R('mapTiles').textContent = tr(R('mapTiles').dataset.en, R('mapTiles').dataset.th);
    renderAnalysis();
    drawMap();
  };
  M.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      if (sketch) return;
      zoom(e.deltaY > 0 ? 1.15 : 0.87);
    },
    { passive: false },
  );
  let frame = 0;

  // A map rectangle is a planning request. Only georeferenced pixels can create an image registration.
  let drawing = false,
    sketch = null,
    scanBusy = false;
  function toggleSketch(value) {
    drawing = value;
    R('drawAOI').setAttribute('aria-pressed', String(value));
    M.dataset.drawing = value ? 'yes' : 'no';
    R('drawTip').hidden = !value;
    if (!drawing) {
      sketch = null;
      R('selectionBox').hidden = true;
    }
  }
  function sketchPoint(event) {
    let rect = M.getBoundingClientRect();
    return [
      Math.min(rect.width, Math.max(0, event.clientX - rect.left)),
      Math.min(rect.height, Math.max(0, event.clientY - rect.top)),
    ];
  }
  function sketchMove(e) {
    const [u, v] = sketch.start,
      [x, y] = sketchPoint(e),
      outline = R('selectionBox');
    Object.assign(outline.style, {
      left: Math.min(x, u) + 'px',
      top: Math.min(y, v) + 'px',
      width: Math.abs(u - x) + 'px',
      height: Math.abs(v - y) + 'px',
    });
    outline.hidden = false;
    return [u, v, x, y];
  }
  function mapRectangle([u, v, x, y]) {
    const at = (a, b) => lonLat([view.x + (a / M.clientWidth) * view.w, view.y + (b / M.clientHeight) * view.h]);
    const left = Math.min(x, u),
      right = Math.max(x, u),
      top = Math.min(y, v),
      bottom = Math.max(y, v);
    const ring = [at(left, top), at(left, bottom), at(right, bottom), at(right, top), at(left, top)];
    if (
      right - left < 5 ||
      bottom - top < 5 ||
      ring.some((p) => Math.abs(p[0]) > 180 || Math.abs(p[1]) > 85.05113) ||
      ring[2][0] - ring[0][0] > 180
    )
      throw Error(tr('Zoom closer and draw within the map.', 'ซูมเข้าแล้ววาดกรอบภายในแผนที่'));
    return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } };
  }
  async function planArea(feature, metadata, fromMap) {
    if (scanBusy) return;
    const activePreview = fromMap && snapshot?.file && snapshot.file === r?.file;
    const prior =
      fromMap && candidate
        ? {
            sceneId: R('regScene').value,
            satellite: R('regSatellite').value,
            acquisitionTime: R('regDate').value + 'Z',
            srModel: R('regModel').value,
          }
        : metadata || {};
    const stamp = ++pendingQuery;
    let stats = null,
      foot = { type: 'FeatureCollection', features: [feature] };
    if (activePreview) {
      const image = r,
        shape = aoiToRaster([feature.geometry.coordinates], 4326, image),
        box = shapeBounds(shape);
      if (!aoiHasPixels(shape)) throw Error(tr('This box falls outside the source image.', 'กรอบอยู่นอกภาพต้นฉบับ'));
      scanBusy = true;
      R('drawAOI').disabled = true;
      try {
        const result = await generateArea(
          image,
          box,
          shape,
          { sourceFilename: image.file.name, cropPixelWindow: box, cropMode: 'map-draft' },
          (v) => {
            if (stamp === pendingQuery)
              msg(tr('Checking valid pixels ', 'กำลังตรวจพิกเซล ') + Math.round(100 * v) + '%');
          },
        );
        if (stamp !== pendingQuery || image !== r) return;
        stats = result.stats;
        foot = result.footprint;
      } finally {
        scanBusy = false;
        R('drawAOI').disabled = false;
      }
    }
    if (stamp !== pendingQuery) return;
    const keepVerified = fromMap && sourceConfirmed;
    newJob();
    candidate = foot;
    scan = stats;
    if (!activePreview) snapshot = null;
    sourceConfirmed = keepVerified;
    applyMetadata({
      jobId: R('regJob').value,
      sceneId: prior.sceneId || '',
      satellite: prior.satellite || 'Other',
      acquisitionTime: prior.acquisitionTime,
    });
    R('regModel').value = prior.srModel || '';
    view = null;
    renderRegistry();
    msg(
      stats
        ? tr('Selected source pixels inside the box.', 'เลือกเฉพาะพิกเซลที่มีข้อมูลภายในกรอบแล้ว')
        : tr(
            'Planning area only. No raster mask or valid pixel count.',
            'ใช้วางแผนเท่านั้น ยังไม่ได้ตัด NoData หรือนับพิกเซลจากภาพ',
          ),
    );
    if (!sourceConfirmed && !document.fullscreenElement && !R('edit').open) R('editJob').click();
  }
  R('drawAOI').onclick = () => toggleSketch(!drawing);
  R('planFile').onchange = async () => {
    const f = R('planFile').files[0];
    R('planFile').value = '';
    if (!f) return;
    try {
      if (f.size > 30 * 1024 ** 2) throw Error('GeoJSON > 30 MiB');
      const text = await f.text(),
        obj = JSON.parse(text),
        p = obj.type === 'FeatureCollection' ? obj.features?.[0]?.properties : obj.properties;
      if (
        obj.features?.some((f) =>
          ['sceneId', 'satellite', 'acquisitionTime', 'jobId'].some((k) => f.properties?.[k] !== p?.[k]),
        )
      )
        throw Error(tr('Use a single scene and job for the AOI.', 'เลือกไฟล์ AOI ของฉากและงานเดียว'));
      const polygons = parseGeoJSON(text).polygons;
      await planArea(
        { type: 'Feature', properties: {}, geometry: { type: 'MultiPolygon', coordinates: polygons } },
        p,
        false,
      );
    } catch (e) {
      msg(e.message);
    }
  };
  M.onpointerdown = (e) => {
    if (e.button !== 0) return;
    if (drawing) {
      e.preventDefault();
      M.setPointerCapture(e.pointerId);
      sketch = { start: sketchPoint(e) };
      dragging = null;
      return;
    }
    dragging = { x: e.clientX, y: e.clientY, view: { ...view }, moved: false };
  };
  M.onpointermove = (e) => {
    if (sketch) {
      sketchMove(e);
      return;
    }
    if (!dragging || !e.buttons) return;
    const dx = e.clientX - dragging.x,
      dy = e.clientY - dragging.y;
    if (Math.abs(dx) + Math.abs(dy) < 5 && !dragging.moved) return;
    dragging.moved = true;
    view = {
      ...dragging.view,
      x: dragging.view.x - (dx / M.clientWidth) * dragging.view.w,
      y: dragging.view.y - (dy / M.clientHeight) * dragging.view.h,
    };
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        drawMap();
      });
  };
  M.onpointerup = async (e) => {
    if (sketch) {
      const coords = sketchMove(e);
      toggleSketch(false);
      dragging = { moved: true };
      setTimeout(() => (dragging = null), 0);
      try {
        await planArea(mapRectangle(coords), null, true);
      } catch (err) {
        msg(err.message);
      }
    } else setTimeout(() => (dragging = null), 0);
  };
  M.onpointerleave = () => (dragging = null);
  M.onpointercancel = () => {
    dragging = null;
    toggleSketch(false);
  };
  document.addEventListener?.('keydown', (e) => {
    if (e.key === 'Escape' && drawing) toggleSketch(false);
  });

  if (window.ResizeObserver)
    new ResizeObserver(() => {
      if (M.clientWidth && M.clientHeight) drawMap();
    }).observe(M);
  for (let icon of document.querySelectorAll?.('[data-icon]') || []) icon.innerHTML = ico(icon.dataset.icon, 18);
  R('lang').addEventListener('change', () => {
    renderRegistry();
    if (R('driveState').dataset.state === 'idle') msg('');
  });
  document.querySelector('.tab[data-tab=registry]').addEventListener('click', () => {
    if (!candidate && !all().length) view = null;
    renderRegistry();
  });
  document.querySelector('.tab[data-tab=catalog]').addEventListener('click', renderCatalog);
  for (let tab of document.querySelectorAll?.('.tab') || [])
    if (tab.dataset.tab !== 'catalog') tab.addEventListener('click', releasePreviews);
  window.studioRegistry={
    snapshot:()=>({list:all(),shown:filterRecs('reg'),assets:index.list,updated,live:isRecent(),productKey:r=>getAsset(r).file?.id||r.props.archiveFileId||r.props.productId||r.job,canDownload:r=>getAsset(r).state==='ready'}),
    select:id=>{let rec=all().find(r=>r.job===id);if(rec){go('registry');selectRec(rec);renderRegistry()}},
    ready:()=>authenticated()&&!!updated,list:listFolder,media:driveGet
  };
  newJob();
  restoreCatalog();
  renderRegistry();
  R('driveSetup').open = true;
  driveState(
    'idle',
    tr(
      'Not connected. Shared folders and client ID are prefilled for new users. Click Save & connect with your own authorized Google account, or import GeoJSON locally.',
      'ยังไม่เชื่อมต่อ ผู้ใช้ใหม่มีค่าที่ตั้งไว้แล้ว กดบันทึกและเชื่อมต่อด้วยบัญชี Google ของตนเองที่ได้รับสิทธิ์ หรือนำเข้า GeoJSON ในเครื่อง',
    ),
  );
})();

// SPDX-License-Identifier: MIT
// Shared convolutional filters across bands. Residuals for the four subpixels.


const srName='THEOS-residual-2x-v1';
function srValidate(m){
 if(!m||m.architecture!==srName||![8,16].includes(m.bits)||!Number.isInteger(m.bands)||m.bands<1||
 !Number.isFinite(m.scale)||m.scale<1||m.scale>65535||!Array.isArray(m.weights)||m.weights.length!==104||
 !m.weights.every(x=>Number.isFinite(x)&&Math.abs(x)<32))throw Error('Invalid residual ×2 model');
 return m;
}
function srForward(x,w,h,y){
 for(let i=0;i<8;i++){
   let s=0;for(let k=0;k<9;k++)s+=x[k]*w[9*i+k];h[i]=Math.max(s,0);
 }
 for(let p=0;p<4;p++){
   let s=0;for(let i=0;i<8;i++)s+=w[72+p*8+i]*h[i];y[p]=s;
 }
}
function srInput(r){
 const g=geoInfo(r);
 if(!r.im||r.hasInternalMask||g.alpha||!g.format.every(v=>v===1)||![8,16].includes(g.bits[0])||
 !g.bits.every(v=>v===g.bits[0])||r.n>8||r.fd.PhotometricInterpretation===3||
 ![null,0].includes(r.im.getGDALNoData()))throw Error('Use unsigned 8/16-bit TIFF, 1–8 bands, DN 0 or no NoData tag, no alpha, palette or masks.');
 return g.bits[0];
}
function srCoords(f,x,y){
 const t=f.ModelTransformation,p=f.ModelTiepoint,s=f.ModelPixelScale;
 if(t)return [t[0]*x+t[1]*y+t[3],t[4]*x+t[5]*y+t[7]];
 if(p&&s)return [p[3]+s[0]*(x-p[0]),p[4]-s[1]*(y-p[1])];
 return [];
}
function srPair(l,h){
 const a=srInput(l), b=srInput(h);
 if(l.w*2!==h.w||l.h*2!==h.h||l.n!==h.n||a!==b||Math.min(l.w,l.h)<8||
 geoInfo(l).crs!==geoInfo(h).crs)throw Error('Check bands, type and CRS. HR must be exactly twice LR in each axis.');
 for(const [u,v] of [[0,0],[1,0],[0,1],[1,1]]){
  const [r,s]=[l,h].map(t=>{let d=t.geo?.GTRasterTypeGeoKey===2?.5:0;return srCoords(t.fd,t.w*u-d,t.h*v-d)});
  if(r.length!==s.length||r.some((x,i)=>Math.abs(x-s[i])>1e-7))throw Error('Misaligned LR and HR grids');
 }
 return a;
}
function srPairs(entries){
 const splits={train:new Map(),val:new Map(),test:new Map()},unique=new Map();
 for(const {file,path} of entries){
  const m=path.match(/(?:^|\/)(train|val|test)\/(LR|HR)\/([^/]+)\.tiff?$/i);
  if(!m)continue;
  const split=m[1].toLowerCase(),k=m[3].toLowerCase(),role=m[2].toUpperCase(), pair=splits[split].get(k)||{};
  if(unique.has(k)&&unique.get(k)!==split)throw Error('Scene name repeated between splits: '+k);
  if(pair[role])throw Error('Duplicate '+role+' tile '+k);
  unique.set(k,split);pair[role]=file;splits[split].set(k,pair);
 }
 for(const [s,ps] of Object.entries(splits)){
  if(!ps.size)throw Error('Missing '+s+'/LR and '+s+'/HR GeoTIFF pairs');
  for(const [n,p] of ps)if(!p.LR||!p.HR)throw Error('Unpaired tile '+n);
 }
 return splits;
}
async function srTrain(entries,progress=()=>{}){
 const sets=srPairs(entries),data={train:[],val:[],test:[]};
 let bits=0,bands=0,seed=47,scale=1;
 const rand=()=>((seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296);
 const seen=new Map();
 for(const [split,items] of Object.entries(sets)){
  if(items.size>100)throw Error('Pilot limit 100 pairs per split');
  for(const {LR,HR} of items.values()){
   let l=await openRaster(LR),h=await openRaster(HR);
   const b=srPair(l,h);
   if(bits&&(b!==bits||l.n!==bands))throw Error('Mixed data types or bands across pairs');
   bits=b;bands=l.n;
   if(h.w*h.h*bands>16e6)throw Error('Use chips ≤ 16 million HR samples each including bands.');
   const channels=Array.from({length:bands},(_,i)=>i);
   const a=await read(l,0,0,l.w,l.h,channels),z=await read(h,0,0,h.w,h.h,channels);
   for(const arr of [a,z]){
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',arr))).join('.');
    if(seen.has(digest)&&seen.get(digest)!==split)throw Error('Repeated image between splits');
    seen.set(digest,split);
   }
   const ok=validRule(l),valid=validRule(h),target=Math.min(4096,Math.ceil(24576/items.size));
   let got=0;
   for(let t=0;t<target*12&&got<target;t++){
    let x=1+Math.floor(rand()*(l.w-2)),y=1+Math.floor(rand()*(l.h-2)),c=Math.floor(rand()*bands);
    const center=a[(y*l.w+x)*bands+c],patch=[],truth=[];
    for(let j=-1;j<=1;j++)for(let i=-1;i<=1;i++){
     const k=(y+j)*l.w+x+i;if(ok(a,k))patch.push(a[k*bands+c]-center);
    }
    for(let p=0;p<4;p++){
      const k=(2*y+(p>>1))*h.w+2*x+(p&1);if(valid(z,k))truth.push(z[k*bands+c]-center);
    }
    if(patch.length!==9||truth.length!==4)continue;
    if(split==='train')scale=Math.max(scale,...patch.map(Math.abs),...truth.map(Math.abs));
    data[split].push([patch,truth]);got++;
   }
   if(got<32)throw Error('Too few valid examples in '+LR.name);
   progress(split+' · '+LR.name);
  }
 }
 for(const items of Object.values(data))for(const pair of items)for(const v of pair)for(let i=0;i<v.length;i++)v[i]/=scale;
 let w=Array.from({length:104},()=>.48*(rand()-.5)),step=0,epoch=0,best=Infinity,weights;
 const m=new Float64Array(104),v=m.slice(),grad=m.slice(),h=new Float64Array(8),out=new Float64Array(4);
 const rmse=(items,nearest=false)=>{
   let loss=0;
   for(const [x,y] of items){
    srForward(x,w,h,out);for(let p=0;p<4;p++)loss+=((nearest?0:out[p])-y[p])**2;
   }
   return scale*Math.sqrt(loss/(4*items.length));
 };
 for(let e=1;e<=18;e++){
  for(let k=0;k<data.train.length;k+=32){
   grad.fill(0);
   for(let t=k;t<Math.min(k+32,data.train.length);t++){
    const [x,y]=data.train[t];srForward(x,w,h,out);
    for(let i=0;i<8;i++){
     if(h[i]<=0)continue;
     let dh=0;
     for(let j=0;j<4;j++){
      const p=72+j*8+i,err=(out[j]-y[j])/32;
      grad[p]+=err*h[i];dh+=err*w[p];
     }
     for(let q=0;q<9;q++)grad[9*i+q]+=dh*x[q];
    }
   }
   step++;
   for(let p=0;p<104;p++){
    m[p]=.9*m[p]+.1*grad[p];v[p]=.999*v[p]+.001*grad[p]**2;
    w[p]-=.004*(m[p]/(1-.9**step))/(Math.sqrt(v[p]/(1-.999**step))+1e-8);
   }
  }
  const score=rmse(data.val);
  if(score<best){best=score;weights=w.slice();epoch=e}
  progress('Epoch '+e+'/18 · validation RMSE '+score.toFixed(4));
 }
 w=weights;
 return srValidate({architecture:srName,bits,bands,scale,weights,epoch,validationRMSE:best,testRMSE:rmse(data.test),
 nearestRMSE:rmse(data.test,true),seed:47,patches:Object.fromEntries(Object.keys(data).map(k=>[k,data[k].length]))});
}
function srGrid(r){
 const fd={...r.fd},d=r.geo?.GTRasterTypeGeoKey===2?.5:0;
 if(fd.ModelTransformation){
  const t=Array.from(fd.ModelTransformation);
  for(let i=0;i<16;i+=4){t[i]/=2;t[i+1]/=2;t[i+3]-=(t[i]+t[i+1])*d}
  fd.ModelTransformation=t;
 }else if(fd.ModelPixelScale&&fd.ModelTiepoint){
  fd.ModelPixelScale=Array.from(fd.ModelPixelScale,(x,i)=>i<2?x/2:x);
  fd.ModelTiepoint=Array.from(fd.ModelTiepoint,(x,i)=>i%6<2?2*x+d:x);
 }
 return fd;
}
async function srRun(file,method,model,progress=()=>{}){
 if(!['cubic','lanczos','cnn'].includes(method))throw Error('Unknown SR method');
 const r=await openRaster(file),bits=srInput(r),bands=r.n,w=r.w,h=r.h;
 if(w*h*4*bands*bits/8>256*1024**2)throw Error('Research output exceeds 256 MiB. Use a smaller crop.');
 if(method==='cnn'&&(srValidate(model).bands!==bands||model.bits!==bits))throw Error('Model bands or bit depth do not match source');
 const kernel=method==='lanczos'?(t)=>t===0?1:t>=3?0:3*Math.sin(Math.PI*t)*Math.sin(Math.PI*t/3)/(Math.PI*t)**2:
 (t)=>t<=1?1.5*t**3-2.5*t*t+1:t<2?-.5*t**3+2.5*t*t-4*t+2:0;
 const ok=validRule(r),samples=Array.from({length:bands},(_,i)=>i),high=2**bits-1,
 patch=new Float64Array(9),hidden=new Float64Array(8),out=new Float64Array(4);
 const radius=method==='lanczos'?3:method==='cubic'?2:1,side=2*radius+1,
 coeff=Array.from({length:4},(_,p)=>Array.from({length:side*side},(_,q)=>kernel(Math.abs(q%side-radius-((p%2)*.5-.25)))*kernel(Math.abs(Math.floor(q/side)-radius-(Math.floor(p/2)*.5-.25)))));
 const virtual={...r,w:2*w,h:2*h,fd:srGrid(r),im:{getGDALNoData:()=>r.im.getGDALNoData(),
 readRasters:async({window:[x0,y0,x1,y1]})=>{
  const start=Math.max(0,Math.floor(y0/2)-radius),end=Math.min(h,Math.ceil(y1/2)+radius);
  const a=await read(r,0,start,w,end-start,samples);
  const result=new (bits===8?Uint8Array:Uint16Array)((x1-x0)*(y1-y0)*bands);
  const ids=new Int32Array(side*side);
  for(let y=Math.floor(y0/2);y<Math.ceil(y1/2);y++)for(let x=0;x<w;x++){
   const idx=(y-start)*w+x;
   if(!ok(a,idx))continue;
   for(let j=-radius,k=0;j<=radius;j++)for(let i=-radius;i<=radius;i++,k++){
    const q=(Math.max(0,Math.min(h-1,y+j))-start)*w+Math.max(0,Math.min(w-1,x+i));
    ids[k]=ok(a,q)?q:idx;
   }
   for(let c=0;c<bands;c++){
    const center=a[idx*bands+c];
    if(method==='cnn'){
     for(let k=0;k<9;k++)patch[k]=(a[ids[k]*bands+c]-center)/model.scale;
     srForward(patch,model.weights,hidden,out);
     for(let p=0;p<4;p++)out[p]=center+model.scale*out[p];
    }else{
     for(let p=0;p<4;p++){
      let s=0,t=0;
      for(let k=0;k<ids.length;k++){s+=a[ids[k]*bands+c]*coeff[p][k];t+=coeff[p][k]}
      out[p]=s/t;
     }
    }
    for(let p=0;p<4;p++){
     const yy=y*2+(p>>1);if(yy<y0||yy>=y1)continue;
     const off=((yy-y0)*w*2+2*x+(p&1))*bands;
     result[off+c]=Math.min(high,Math.max(0,Math.round(out[p])));
     if(c===bands-1&& !ok(result,off/bands))for(let u=0;u<bands;u++)result[off+u]=a[idx*bands+u];
    }
   }
  }
  return result;
 }}};
 return cropTiff(virtual,0,0,w*2,h*2,progress);
}

function useServer(){return $('route6').value==='server'}
function privateConfig(){
  const base=new URL($('api6').value.trim());
  if((base.protocol!=='https:' && !(base.protocol==='http:'&&['127.0.0.1','localhost'].includes(base.hostname)))||
    base.username||base.password||base.search||base.hash||base.pathname!=='/')throw Error('Enter a dedicated HTTPS origin or localhost.');
  const key=$('key6').value.trim();
  if(!/^[A-Za-z0-9_-]{32,256}$/.test(key))throw Error('Enter a worker key, 32–256 characters.');
  return {origin:base.origin,key};
}
async function privateCall(path,body=null,signal=AbortSignal.timeout(12000),cfg=privateConfig()){
  const res=await fetch(cfg.origin+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+cfg.key},
    body,signal,cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer',redirect:'error'});
  if(!res.ok)throw Error('CPU '+res.status+' · '+(await res.text()).slice(0,240));
  return res;
}
function serverWorker(type){
 const ctrl=new AbortController(), signal=ctrl.signal;
 const task={terminate:()=>ctrl.abort(),async postMessage(d){
   const send=data=>{if(!signal.aborted)task.onmessage({data})};
   try{
    const cfg=privateConfig(),files=d.files||[d.file];
    if(!files.every(f=>/\.tiff?$/i.test(f.name)&&f.size<=1e10))throw Error('Private worker accepts only TIFF up to 10 GB per file.');
    if(!confirm(tr('Send full files for processing? Only send approved data.','ยืนยันส่งทั้งไฟล์เพื่อประมวลผล ใช้เฉพาะข้อมูลที่ได้รับอนุญาต')+'\n'+cfg.origin+'\n'+files.length+' · '+(files.reduce((a,f)=>a+f.size,0)/1e6).toFixed(2)+' MB\n'+files.slice(0,5).map(f=>f.name).join('\n')))throw Error(tr('Transfer cancelled','ยกเลิกการส่งแล้ว'));
    const {files:unused,file:unused2,...settings}=d;
    if(type==='qc')delete settings.model;
    for(let i=0;i<files.length;i++){
      const f=files[i];
      send({type:'progress',i,total:files.length,name:'CPU · '+f.name,...(type==='sr'?{progress:'CPU · '+f.name}:type==='footprint'?{progress:0}:{})});
      const json=new TextEncoder().encode(JSON.stringify({...settings,name:f.name,bytes:f.size}));
      if(json.length>1048576)throw Error('Metadata exceeds 1 MiB.');
      const size=new DataView(new ArrayBuffer(4));size.setUint32(0,json.length);
      const data=await privateCall('/v1/'+type,new Blob([size,json,f],{type:'application/octet-stream'}),signal,cfg);
      if(type==='sr')send({result:{blob:await data.blob(),validPixels:Number(data.headers.get('X-Valid'))}});
      else if(type==='qc'){
        const ans=await data.json();send({type:'model',sources:ans.sources});
        send({type:'row',row:ans.row,i:i+1,total:files.length});
      }else send({result:await data.json()});
    }
    if(type==='qc')send({type:'done'});
   }catch(e){if(!signal.aborted){if(type==='qc')send({type:'error',message:e.message});else send({error:e.message})}}
 }};
 return task;
}

// Small uncompressed OOXML workbook. Inline strings never become formulas.
function xlsxReport(rows){
 const xml=s=>String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
 const table=[['Image','Width','Height','Valid px','Valid km²','Grid px','Estimated km²','NoData rule','NIQE','BRISQUE','PIQE','Passed','QC','Required','Seconds','NoData px','Evaluated px','Errors','Engine','NIQE limit','BRISQUE limit','PIQE limit','Method'],...rows.map(r=>[r.name,r.w,r.h,r.pixels,r.areaKm2,r.gridPixels,r.estimatedAreaKm2,r.noDataRule,...r.values,r.passed,r.status,r.settings.required,r.seconds,r.noDataPixels,r.evaluatedValidPixels,r.errors.join(' | '),r.engine||'Local',...r.settings.thresholds,r.method])];
 const sheet=table.map((line,i)=>'<row r="'+(i+1)+'">'+line.map((v,k)=>{const ref=String.fromCharCode(65+k)+(i+1);return v==null?'':Number.isFinite(v)?'<c r="'+ref+'"><v>'+v+'</v></c>':'<c r="'+ref+'" t="inlineStr"><is><t>'+xml(v)+'</t></is></c>'}).join('')+'</row>').join('');
 const ns='http://schemas.openxmlformats.org/',office=ns+'officeDocument/2006/relationships',main=ns+'spreadsheetml/2006/main';
 const rel=(k,v)=>'<Relationships xmlns="'+ns+'package/2006/relationships"><Relationship Id="rId1" Type="'+office+'/'+k+'" Target="'+v+'"/></Relationships>';
 const files={'[Content_Types].xml':'<Types xmlns="'+ns+'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
 '_rels/.rels':rel('officeDocument','xl/workbook.xml'),'xl/_rels/workbook.xml.rels':rel('worksheet','worksheets/sheet1.xml'),
 'xl/workbook.xml':'<workbook xmlns="'+main+'" xmlns:r="'+office+'"><sheets><sheet name="Image assessment" sheetId="1" r:id="rId1"/></sheets></workbook>',
 'xl/worksheets/sheet1.xml':'<worksheet xmlns="'+main+'"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="1" width="65" customWidth="1"/><col min="2" max="23" width="18" customWidth="1"/></cols><sheetData>'+sheet+'</sheetData><autoFilter ref="A1:W'+table.length+'"/></worksheet>'};
 const txt=new TextEncoder(),parts=[],dir=[],word=n=>[n&255,(n>>>8)&255],long=n=>[...word(n),...word(n>>>16)];
 let pos=0,len=0;
 for(const [name,v] of Object.entries(files)){
  const key=txt.encode(name),a=txt.encode(v);let c=-1;
  for(const n of a){c^=n;for(let j=0;j<8;j++)c=(c>>>1)^((c&1)?0xedb88320:0)}
  const body=[...word(20),...word(0),...word(0),...word(0),...word(33),...long(~c),...long(a.length),...long(a.length),...word(key.length),...word(0)];
  const header=new Uint8Array([...long(0x04034b50),...body,...key]),entry=new Uint8Array([...long(0x02014b50),...word(20),...body,...word(0),...word(0),...word(0),...long(0),...long(pos),...key]);
  parts.push(header,a);dir.push(entry);pos+=header.length+a.length;len+=entry.length;
 }
 return new Blob([...parts,...dir,new Uint8Array([...long(0x06054b50),...long(0),...word(dir.length),...word(dir.length),...long(len),...long(pos),0,0])],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
}

(() => {
 const el=$, go=id=>document.querySelector('.tab[data-tab="'+id+'"]').click();
 const put=(id,v)=>el(id).textContent=String(v??'');
 const digits=v=>Number.isFinite(v)?v.toLocaleString('en-US',{maximumFractionDigits:6}):'—';
 const time=x=>x&&Number.isFinite(Date.parse(x))?new Date(x).toISOString().slice(0,16).replace('T',' ')+' UTC':'—';
 const metric=(k,v,n='')=>'<div>'+esc(k)+'<strong>'+esc(String(v))+'</strong><small>'+esc(n)+'</small></div>';
 const item=(h,p,a='')=>'<div class="mini6"><div><b>'+esc(h)+'</b><small>'+esc(p)+'</small></div>'+a+'</div>';
 const empty=s=>'<p class="muted">'+esc(s)+'</p>';
 for(const b of document.querySelectorAll('[data-goto]'))b.onclick=()=>go(b.dataset.goto);
 el('covRollup').ontoggle=()=>{if(el('covRollup').open)summary()};
 let unionKey='',task=null;
 const complete=r=>['Pending QC','QC Passed','QC Failed'].includes(r.props.status);
 function summary(){

   const s=window.studioRegistry.snapshot(),recs=s.list,done=recs.filter(complete);
   const ids=ls=>new Set(ls.map(r=>s.productKey(r))).size;
   const images=ls=>new Set(ls.filter(r=>r.props.sceneId).map(r=>[r.props.satellite,r.props.sceneId,r.props.acquisitionTime].join('|'))).size;
   const total=ls=>ls.reduce((sum,x)=>sum+(Number.isFinite(x.props.validAreaKm2)?x.props.validAreaKm2:0),0);
   const label=tr('Source scenes','ฉากต้นฉบับ'),short=tr('Registry jobs','งานในทะเบียน'),product=tr('Processed products','ผลิตภัณฑ์ที่ทำแล้ว');
   put('regCount',label+' '+images(s.shown)+' / '+images(recs)+'　·　'+short+' '+s.shown.length+' / '+recs.length+'　·　'+product+' '+ids(s.shown.filter(complete))+' / '+ids(done));
   if(!el('covRollup').open&&!task)return;
   put('fresh',s.live?tr('Verified','ตรวจล่าสุด')+' · '+time(s.updated):tr('Online data unverified','ยังไม่ยืนยันข้อมูลออนไลน์'));
   el('summary6').innerHTML=metric(label,images(recs),short+' · '+recs.length)+
     metric(product,ids(done),tr('Known sum','พื้นที่ทราบค่า')+' · '+digits(total(done))+' km²')+
     metric(tr('QC passed','ผ่าน QC'),done.filter(r=>r.props.status==='QC Passed').length,tr('Pending QC','รอตรวจ')+' · '+done.filter(r=>r.props.status==='Pending QC').length)+
     metric('Archive TIFF',s.updated?s.assets.length:'—',tr('Downloadable jobs','งานที่ดาวน์โหลดได้')+' · '+(s.updated?recs.filter(s.canDownload).length:'—'));
   const list=recs.slice().sort((a,b)=>(Date.parse(b.props.updatedAt)||0)-(Date.parse(a.props.updatedAt)||0)).slice(0,5);
   el('recent6').innerHTML=list.map((r,i)=>item(r.props.sceneId||r.job,(r.props.status||'—')+' · '+time(r.props.acquisitionTime)+' · '+digits(r.props.validAreaKm2)+' km²','<button class="secondary" data-rec="'+i+'">'+tr('Map','แผนที่')+'</button>')).join('')||empty(tr('Import a registry in Coverage or connect Drive to load your jobs.','นำเข้าทะเบียนในหน้าตรวจพื้นที่ หรือเชื่อมต่อ Drive'));
   for(const b of el('recent6').querySelectorAll('button'))b.onclick=()=>window.studioRegistry.select(list[b.dataset.rec].job);
   el('areas6').innerHTML=['Reserved','Processing','Pending QC','QC Passed','QC Failed'].map(k=>{
     let group=recs.filter(x=>x.props.status===k);
     if(!group.length)return '';
     const missing=group.filter(x=>!Number.isFinite(x.props.validAreaKm2)).length;
     return item(k,group.length+' '+tr('jobs','งาน')+(missing?' · '+missing+' '+tr('areas unknown','งานไม่ทราบพื้นที่'):''),'<span>'+digits(total(group))+' km²</span>');
   }).join('')||empty(tr('No registered work in this view.','ไม่มีงานที่ลงทะเบียน'));
   const key=JSON.stringify(done.map(x=>[x.job,x.props.updatedAt,x.props.validAreaKm2,s.updated]));
   if(key!==unionKey){unionKey=key;task?.terminate();task=null;put('unique6','')}
   el('union6').disabled=!done.length||!!task;
 }
 el('union6').onclick=()=>{
   const fs=window.studioRegistry.snapshot().list.filter(complete).flatMap(x=>x.features);
   if(!fs.length||task)return;
   const url=URL.createObjectURL(new Blob([window.AREA_SOURCE],{type:'text/javascript'}));
   task=new Worker(url);URL.revokeObjectURL(url);el('union6').disabled=true;put('unique6','…');
   const finish=v=>{put('unique6',v);task?.terminate();task=null;el('union6').disabled=false};
   task.onmessage=({data})=>finish(data.error||'≈ '+digits(data.value?.area)+' km²');
   task.onerror=e=>finish(e.message);task.postMessage({summary:true,features:fs});
 };
 const storeOp=(op,record)=>new Promise((ok,fail)=>{
   const req=indexedDB.open('THEOS6-QC',1);
   req.onupgradeneeded=()=>req.result.createObjectStore('batches',{keyPath:'id'});
   req.onerror=()=>fail(req.error);
   req.onsuccess=()=>{
     const db=req.result,tx=db.transaction('batches',op==='getAll'?'readonly':'readwrite');
     const coll=tx.objectStore('batches'),res=op==='getAll'?coll.getAll():coll[op](record);
     tx.oncomplete=()=>{db.close();ok(res.result)};tx.onabort=()=>{db.close();fail(tx.error)};
   };
 });
 function qualitySummary(batches){
   try{
     const latest=new Map();
     for(const b of [...batches].sort((a,b)=>String(a.id).localeCompare(String(b.id))))for(const r of b.rows){const key=r.fileKey||r.name;latest.delete(key);latest.set(key,r)}
     const list=[...latest.values()], valid=list.filter(r=>['PASS','FAIL'].includes(r.status));
     const rate=valid.length?(100*valid.filter(r=>r.status==='PASS').length/valid.length).toFixed(1)+'%':'—';
     el('qcHistory6').innerHTML=metric(tr('Assessed','ภาพทั้งหมด'),list.length)+
       ['PASS','FAIL','ERROR'].map(k=>metric(k,list.filter(r=>r.status===k).length)).join('')+
       metric(tr('Pass rate','อัตราผ่าน'),rate)+['NIQE','BRISQUE','PIQE'].map((k,i)=>{
         const scores=valid.map(r=>r.values?.[i]).filter(Number.isFinite);
         return metric(tr('Mean ','เฉลี่ย ')+k,scores.length?(scores.reduce((a,b)=>a+b,0)/scores.length).toFixed(3):'—');
       }).join('');
     el('qcHistoryList6').innerHTML=list.slice(-10).reverse().map(r=>item(r.name,r.status+' · '+(r.values||[]).map(digits).join(' / '))).join('');
   }catch(e){put('qcHistoryList6','Local history unavailable: '+e.message)}
 }
 let refreshTimer;
 window.saveQualityAuto=async(row,file,settings,src)=>{
   try{
     const id=new Date().toISOString()+'-'+Math.random().toString(36).slice(2);
     const record={...row,fileKey:JSON.stringify([file?.name,file?.size,file?.lastModified])};
     await storeOp('put',{id,rows:[record],sources:src,fields:Object.fromEntries(fields().map(x=>[x.id,x.type==='checkbox'?x.checked:x.value])),title:row.name});
     clearTimeout(refreshTimer);refreshTimer=setTimeout(()=>{if(!el('qc').hidden)history()},300);
   }catch(e){put('reportLog6','Auto-save failed: '+e.message)}
 };
 const fields=()=>[...document.querySelectorAll('#qc [id^=report],#advice')].filter(x=>x.matches('input,select,textarea'));
 let saving=false;
 async function history(){
  try{
    const list=(await storeOp('getAll')).reverse();qualitySummary(list);
    el('saved6').innerHTML=list.map((b,i)=>item(b.title,time(b.id.slice(0,24))+' · '+b.rows.length+' '+tr('images','ภาพ'),'<button class="secondary" data-restore="'+i+'">'+tr('Open','เปิด')+'</button><button class="secondary" data-remove="'+i+'">'+tr('Delete','ลบ')+'</button>')).join('')||empty(tr('Save a batch to reopen it here.','กดเก็บในเครื่องเพื่อเปิดผลภายหลัง'));
    for(const b of el('saved6').querySelectorAll('[data-restore]'))b.onclick=()=>{
      if(worker||saving||reportGenerating)return;
      if(rows.length&&!confirm(tr('Replace the current results in this tab?','แทนผลในแท็บนี้ด้วยผลที่เก็บไว้หรือไม่')))return;
      const record=list[b.dataset.restore];
      for(const f of fields())if(f.id in record.fields)f[f.type==='checkbox'?'checked':'value']=record.fields[f.id];
      rows=record.rows;sources=record.sources;current=0;render();reports();put('reportLog6',tr('Restored results. Original TIFFs are needed to reprocess.','เปิดผลเดิมแล้ว หากประมวลผลซ้ำให้เลือก TIFF ต้นฉบับ'));
    };
    for(const b of el('saved6').querySelectorAll('[data-remove]'))b.onclick=async()=>{
      if(confirm(tr('Delete this saved batch?','ลบผลที่เก็บไว้ชุดนี้หรือไม่'))){await storeOp('delete',list[b.dataset.remove].id);history()}
    };
  }catch(e){put('saved6',e.message);put('qcHistoryList6',e.message)}
 }
 el('keep6').onclick=async()=>{
   if(!rows.length||worker||reportGenerating||saving)return;
   saving=true;reports();
   try{
    const batch=rows.slice(),cfg=Object.fromEntries(fields().map(x=>[x.id,x.type==='checkbox'?x.checked:x.value]));
    const copy=[];
    for(const row of batch){
      let savedPreview=null;
      if(cfg.reportQuicklook!=='off'){
        savedPreview=row.savedPreview;
        if(!savedPreview&&reportFiles.get(row))try{row.savedPreview=savedPreview=await createQuicklook(reportFiles.get(row),row)}catch{}
      }
      copy.push({...row,savedPreview});
    }
    await storeOp('put',{id:new Date().toISOString(),rows:copy,sources,fields:cfg,title:cfg.reportTitle||batch[0].name});
    put('reportLog6',tr('Saved in this browser.','เก็บไว้ในเบราว์เซอร์นี้แล้ว'));await history();
   }catch(e){put('reportLog6',e.message)}finally{saving=false;reports()}
 };
 function reports(){
   const s=stats();
   el('reportNumbers').innerHTML=metric(tr('Images','ภาพ'),s.total)+metric('PASS',s.pass)+metric('FAIL',s.fail)+metric('ERROR',s.err);
   put('summaryReport',rows.length?(rows[0].settings.required+'/3 · '+rows[0].noDataRule+' · '+el('coverageSummary').textContent):tr('Run Quality first.','เริ่มจากตรวจคุณภาพ'));
   for(const id of ['keep6','reportHtml6','reportCSV6','reportJSON6','excel6'])el(id).disabled=!rows.length||!!worker||reportGenerating||saving;
 }
 for(const [id,ref] of [['reportHtml6','print'],['reportCSV6','csv'],['reportJSON6','json']])el(id).onclick=()=>el(ref).click();
 el('excel6').onclick=()=>download(xlsxReport(rows),'THEOS_SR_QC.xlsx');
 new MutationObserver(()=>{put('reportLog6',el('reportMsg').textContent);reports()}).observe(el('reportMsg'),{childList:true,subtree:true});
 window.studioUpdate=()=>{if(!el('registry').hidden)summary();if(!el('qc').hidden)reports()};
 for(const b of document.querySelectorAll('.tab'))b.addEventListener('click',()=>{window.studioUpdate();if(b.dataset.tab==='qc')history()});
 function hint(){
   const mode=el('qcNoDataRule').value;
   put('inventoryHint',mode==='fast'?tr('Fast QC skips the area scan. Large images use five samples. Area includes NoData.','QC ด่วน ข้ามการนับพื้นที่ ภาพใหญ่ใช้ 5 กรอบตัวอย่าง พื้นที่รวม NoData'):mode.startsWith('single:')?tr('A zero in this band is excluded even when other bands have data. Use Precision to confirm the footprint.','พิกเซลที่แบนด์นี้เป็นศูนย์ถูกตัดออก แม้แบนด์อื่นมีข้อมูล ใช้ Precision เพื่อยืนยันขอบเขต'):tr('Check the NoData tags and the selected bands.','ตรวจแท็ก NoData และแบนด์ที่ใช้'));
 }
 el('qcNoDataRule').addEventListener('change',hint);el('reset').addEventListener('click',hint);
 el('lang').addEventListener('change',()=>{window.studioUpdate();if(!el('qc').hidden)history();hint()});
 el('routeButton').onclick=()=>el('endpointDialog').showModal();
 el('route6').onchange=()=>{put('routeButton',useServer()?'Server':'Local');put('pingMsg','');if(!useServer())el('key6').value=''};
 el('ping6').onclick=async()=>{
  try{const d=await (await privateCall('/health')).json();put('pingMsg',d.service+(d.busy?' · busy':''))}catch(e){put('pingMsg',e.message)}
 };
 const checks=el('stepNara').querySelectorAll('input');
 for(const box of checks)box.onchange=()=>put('naraDone',[...checks].filter(x=>x.checked).length+' / '+checks.length);
 for(const id of ['naraRoute','srRoute','trainRoute'])el(id).onclick=()=>{
   for(const [b,p] of [['naraRoute','stepNara'],['srRoute','stepSR'],['trainRoute','stepTrain']]){
     el(b).className=b===id?'primary':'secondary';el(p).hidden=b!==id;
   }
   el('srRunBox').hidden=id==='naraRoute';
 };
 let dataset=[],model=null,job=null,result=null,input=null,reading=false;
 const log=v=>put('srMsg',v);
 function locks(){
   for(const id of ['srStart','train6','trainFolder','readSet','srFile','importNet','srMethod'])el(id).disabled=!!job||reading;
   el('exportNet').disabled=!model;el('srStop').disabled=!job;
   for(const id of ['saveSR','compareSR','assessSR'])el(id).disabled=!result;
 }
 el('trainFolder').onchange=()=>{dataset=Array.from(el('trainFolder').files,file=>({file,path:file.webkitRelativePath}));put('trainCount',dataset.length+' files')};
 el('readSet').onclick=async()=>{
  const api=window.studioRegistry,id=folderId(el('dataset6').value);
  try{
   reading=true;dataset=[];locks();put('trainCount','…');
   if(!id||!api.ready())throw Error('Enter the parent folder and connect Drive first.');
   const unique=(a,n)=>{const t=a.filter(x=>x.name===n&&x.mimeType==='application/vnd.google-apps.folder');if(t.length!==1)throw Error('Expected one folder named '+n);return t[0].id};
   let bytes=0;
   const root=await api.list(id);
   for(const s of ['train','val','test']){
     const children=await api.list(unique(root,s));
     for(const scale of ['LR','HR']){
       const items=await api.list(unique(children,scale));
       for(const f of items.filter(f=>/\.tiff?$/i.test(f.name))){
         if(!/^[\w-]+$/.test(f.id)||f.capabilities?.canDownload!==true||!Number.isFinite(+f.size)||+f.size<1||/[/\\]/.test(f.name))throw Error('Check files and download permissions.');
         if((bytes+=+f.size)>268435456||dataset.length>=180)throw Error('Drive dataset exceeds 256 MiB or 180 files.');
         const path=[s,scale,f.name].join('/');log(path);
         const blob=await (await api.media('files/'+f.id,{alt:'media',supportsAllDrives:'true'})).blob();
         if(blob.size!==+f.size||!api.ready())throw Error('File or session changed. Refresh.');
         dataset.push({path,file:new File([blob],f.name)});
       }
     }
   }
   put('trainCount',dataset.length+' files');log(tr('Dataset ready','อ่านชุดฝึกแล้ว'));
  }catch(e){dataset=[];put('trainCount','');log(e.message)}finally{reading=false;locks()}
 };
 el('srFile').onchange=()=>{result=null;put('srDetail','');locks()};
 el('importNet').onchange=async()=>{
  try{
   const f=el('importNet').files[0];if(!f||f.size>65536)throw Error('Expected small model JSON');
   model=srValidate(JSON.parse(await f.text()));el('srMethod').value='cnn';log(tr('Model ready','โหลดโมเดลแล้ว'));
   put('netInfo',model.architecture+' · '+model.bits+' bit · '+model.bands+' bands');locks();
  }catch(e){model=null;put('netInfo','');locks();log(e.message)}
 };
 el('exportNet').onclick=()=>download(new Blob([JSON.stringify(model)],{type:'application/json'}),'THEOS_Residual_x2.json');
 function run(train){
  if(job)return;
  const end=()=>{job?.terminate();job=null;locks()};
  try{
   if(train&&!dataset.length)throw Error('Select a training folder first');
   const file=el('srFile').files[0],method=el('srMethod').value;
   if(!train&&!file)throw Error('Select a TIFF first');
   if(!train&&method==='cnn'&&!model)throw Error('Train or load a model first');
   if(!train){input=file;result=null;put('srDetail','')}
   else {model=null;put('netInfo','')}
   const url=URL.createObjectURL(new Blob([window.SR_SOURCE],{type:'text/javascript'}));
   job=(!train&&useServer())?serverWorker('sr'):new Worker(url);URL.revokeObjectURL(url);locks();log(tr('Running…','เริ่มประมวลผล…'));
   job.onerror=e=>{log(e.message);end()};
   job.onmessage=({data:d})=>{
    if(d.progress!=null){log(d.progress);return}
    if(d.error)log(d.error);
    else if(d.model){
     model=d.model;el('srMethod').value='cnn';log('Test RMSE '+model.testRMSE.toFixed(3)+' DN · Nearest '+model.nearestRMSE.toFixed(3)+' DN');
     put('netInfo',model.architecture+' · '+model.bits+' bit · '+model.bands+' bands · epoch '+model.epoch);
    }else{
     result=new File([d.result.blob],file.name.replace(/\.tiff?$/i,'')+'_'+method+'_x2_research.tif',{type:'image/tiff'});
     log(tr('Research TIFF ready','ภาพทดลองพร้อมแล้ว'));put('srDetail',result.name+' · '+digits(result.size)+' bytes · '+digits(d.result.validPixels)+' valid pixels');
    }
    end();
   };
   job.postMessage(train?{train:dataset}:{file,method,model:method==='cnn'?model:null});
  }catch(e){log(e.message);end()}
 }
 function load(k,f){let transfer=new DataTransfer();transfer.items.add(f);el(k).files=transfer.files;el(k).dispatchEvent(new Event('change',{bubbles:true}))}
 el('srStart').onclick=()=>run(false);el('train6').onclick=()=>run(true);
 el('srStop').onclick=()=>{job?.terminate();job=null;locks();log(tr('Stopped','หยุด'))};
 el('saveSR').onclick=()=>download(result,result.name);
 el('compareSR').onclick=()=>{go('compare');load('beforeFile',input);load('afterFile',result)};
 el('assessSR').onclick=()=>{if(worker)return;go('qc');load('files',result)};
 hint();locks();go('prep');
})();
