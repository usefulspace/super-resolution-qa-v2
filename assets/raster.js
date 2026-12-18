import { validRule, validityPolicy } from './validity.js';
import { shapeContains } from './shapes.js';
import { fromBlob } from './tiff.js';
export const TIFF = /\.tiff?$/i;
export async function openRaster(file) {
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
export async function read(r, x, y, w, h, bands, width = w, height = h) {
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
export function geoInfo(r) {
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
export async function preflight(r) {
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
export const MEMORY_CROP_LIMIT = 512 * 1024 ** 2;
export function cropBytes(r, w, h, depth) {
  const bytes = w * h * r.n * (depth === '8' ? 1 : depth === '16' ? 2 : geoInfo(r).bits[0] / 8);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw Error('Invalid output size');
  return bytes;
}
export async function cropTiff(r, x, y, w, h, onProgress = () => {}, options = {}) {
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

export async function previewRaster(r, bands, w, h) {
  if (!r.im) return read(r, 0, 0, r.w, r.h, bands, w, h);
  // Keep working windows bounded; extremely large compressed source strips can still require high RAM.
  let out = new Float32Array(w * h * bands.length);
  let step = Math.max(1, Math.min(32, Math.floor(((4e6 / (Math.max(1, r.w) * bands.length)) * h) / r.h)));
  for (let y = 0; y < h; y += step) {
    let end = Math.min(h, y + step),
      sy = Math.floor((y * r.h) / h),
      ey = Math.max(sy + 1, Math.floor((end * r.h) / h)),
      a = await read(r, 0, sy, r.w, ey - sy, bands, w, end - y);
    out.set(a, y * w * bands.length);
  }
  return out;
}

export async function cropBitmap(r, x, y, w, h, shape = null) {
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
