// The preview worker receives byte slices, never an OAuth token or an arbitrary URL.
import { fromBlob } from './tiff.js';
import { previewRanges, renderPreview } from './viewer.js';
const MIB = 1024 ** 2;
export const autoTiffBytes = 6 * MIB;
export const fullTiffBytes = 1024 * MIB;

// A seekable Blob facade for the existing TIFF decoder. Only cache a small number
// of requested regions. TIFF offsets and the end passed to slice are exclusive.
export function rangedTiff(size, read, budget=autoTiffBytes, maxReads=12) {
  let parts = [],
    used = 0,
    count = 0;
  async function get(a, b, hint = false) {
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b <= a || b > size) throw Error('BOUNDS');
    const cached = parts.find((p) => a >= p.start && b <= p.end);
    if (cached) return cached.blob.slice(a - cached.start, b - cached.start);
    const end = hint ? Math.min(size, Math.max(a + 32768, b)) : b;
    if (count >= maxReads || used + end - a > budget) throw Error('BUDGET');
    count++;
    used += end - a;
    const blob = await read(a, end);
    if (blob.size !== end - a) throw Error('TRUNCATED');
    parts.push({ start: a, end, blob });
    return blob.slice(0, b - a);
  }
  return {
    size,
    available: () => budget - used,
    prefetch: (a, b) => get(a, b),
    slice: (a, b) => ({ arrayBuffer: async () => (await get(a, b, b - a < 512 && a === 0)).arrayBuffer() }),
  };
}
function describeTiff(im) {
  const fd = im.getFileDirectory(),
    w = im.getWidth(),
    h = im.getHeight(),
    n = im.getSamplesPerPixel();
  const bits = fd.BitsPerSample || [],
    b = bits[0] / 8,
    fmt = fd.SampleFormat || [1],
    tiled = !!fd.TileOffsets;
  const tw = tiled ? fd.TileWidth : w,
    th = tiled ? fd.TileLength : Math.min(h, fd.RowsPerStrip || h);
  const offsets = tiled ? fd.TileOffsets : fd.StripOffsets,
    counts = tiled ? fd.TileByteCounts : fd.StripByteCounts;
  const planar = fd.PlanarConfiguration || 1;
  if (
    ![w, h, n, tw, th].every((v) => Number.isSafeInteger(v) && v > 0 && v <= 10000000) ||
    n > 128 ||
    !offsets ||
    !counts ||
    ![1, 2].includes(b) ||
    bits.some((k) => k !== b * 8) ||
    !fmt.every((k) => k === fmt[0] && [1, 2].includes(k)) ||
    (b === 1 && fmt[0] === 2) ||
    ![1, 2].includes(planar) ||
    fd.NewSubfileType & 4 ||
    ![0, 1, 2].includes(fd.PhotometricInterpretation ?? 1)
  )
    throw Error('LAYOUT');
  const bands = n >= 3 ? [0, 1, 2] : [0],
    raw = !tiled && planar === 1 && (fd.Compression || 1) === 1 && (fd.Predictor || 1) === 1;
  return { im, fd, w, h, n, b, fmt: fmt[0], tw, th, tiled, planar, bands, offsets, counts, raw };
}
function outputSize(w, h) {
  const k = Math.min(1, 512 / Math.max(w, h));
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
}
function blockSpan(info, first, last, size) {
  const { offsets, counts } = info;
  let begin = Infinity,
    end = 0;
  if (last >= offsets.length || last >= counts.length || last < first || last - first > 200000)
    throw Error('LAYOUT');
  for (let i = first; i <= last; i++) {
    const a = offsets[i],
      b = a + counts[i];
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b <= a || b > size) throw Error('BOUNDS');
    begin = Math.min(begin, a);
    end = Math.max(end, b);
  }
  return [begin, end];
}
// Avoid decoding a huge one-strip image when only a small window is needed.
async function rawRows(input, info, box, width, height) {
  const { w, n, b, fmt, bands, th, offsets, counts, im } = info,
    [x, y, x1, y1] = box;
  const stride = n * b,
    rowBytes = w * stride,
    le = im.littleEndian;
  const spans = [];
  for (let i = 0; i < height; i++) {
    const sy = y + Math.floor(((i + 0.5) * (y1 - y)) / height);
    const k = Math.floor(sy / th),
      local = (sy % th) * rowBytes,
      begin = offsets[k] + local + x * stride,
      end = offsets[k] + local + x1 * stride;
    if (
      !Number.isSafeInteger(begin) ||
      !Number.isSafeInteger(end) ||
      begin < 1 ||
      end > input.size ||
      !Number.isSafeInteger(counts[k]) ||
      local + x1 * stride > counts[k] ||
      end - begin > 32 * MIB
    )
      throw Error('BOUNDS');
    spans.push([begin, end]);
  }
  if (input.prefetch && !input.sparse)
    await input.prefetch(Math.min(...spans.map((s) => s[0])), Math.max(...spans.map((s) => s[1])));
  if(input.sparse){
    let pos=0;
    async function next(){
      while(pos<spans.length){
        const i=pos++;
        await input.prefetch(...spans[i]);
      }
    }
    await Promise.all([next(),next(),next()]);
  }
  const raw = new Float32Array(height * width * bands.length);
  for (let j = 0; j < height; j++) {
    const dv = new DataView(await input.slice(...spans[j]).arrayBuffer());
    for (let i = 0; i < width; i++) {
      const col = Math.floor(((i + 0.5) * (x1 - x)) / width);
      for (const c of bands) {
        const pos = col * stride + c * b;
        raw[(j * width + i) * bands.length + c] =
          b === 1 ? dv.getUint8(pos) : fmt === 2 ? dv.getInt16(pos, le) : dv.getUint16(pos, le);
      }
    }
  }
  return raw;
}
async function sampleTiff(input, info, box, kind) {
  const { im, bands, n, tw, th, planar, b, fd } = info;
  let [width, height] = outputSize(box[2] - box[0], box[3] - box[1]);
  if(input.sparse){
    height=Math.min(height,160,Math.floor(input.available()/(info.w*n*b)));
    if(height<24)throw Error('BUDGET');
    width=Math.max(1,Math.round(height*info.w/info.h));
    if(width>520)throw Error('LAYOUT');
  }
  let pixels;
  if (info.raw) pixels = await rawRows(input, info, box, width, height);
  else {
    const maxBlock = tw * th * (planar === 2 ? 1 : n) * b;
    if (!Number.isSafeInteger(maxBlock) || maxBlock > 40 * MIB) throw Error('BLOCK');
    pixels = await im.readRasters({ window: box, samples: bands, width, height });
  }
  const nd = im.getGDALNoData(),
    channels = bands.length;
  if (!pixels.some((v) => Number.isFinite(v) && v !== nd)) throw Error('NODATA');
  const ranges = previewRanges(pixels, channels, nd, 2);
  for (let i = 0; i < ranges.length; i++) {
    const [lo, hi] = ranges[i];
    // A constant display band should keep its colour in flat test images.
    if (hi - lo <= 1) ranges[i] = [0, b === 1 ? 255 : Math.max(1, hi * 1.12)];
  }
  const rgba = renderPreview(pixels, channels, ranges, 1.2, 0, nd);
  if (channels === 1 && fd.PhotometricInterpretation === 0)
    for (let i = 0; i < rgba.length; i += 4) rgba[i] = rgba[i + 1] = rgba[i + 2] = 255 - rgba[i];
  return { rgba, width, height, kind };
}
export async function catalogRaster(size, read, explicit = false) {
  if (!Number.isSafeInteger(size) || size < 16) throw Error('SIZE');
  const link=explicit==='link';
  if (!link && explicit && size > fullTiffBytes) throw Error('LIMIT');
  const partial = link ? size>16*MIB : !explicit && size > autoTiffBytes;
  const input = partial ? (link?rangedTiff(size,read,48*MIB,180):rangedTiff(size, read)) : await read(0, size);
  if (input.size !== size) throw Error('TRUNCATED');
  const tiff = await fromBlob(input, { preview: true }),
    primary = describeTiff(await tiff.getImage(0));
  const { w, h, tw, th, n, b, planar, raw } = primary;
  let overviews = [];
  for (let i = 1; i < (await tiff.getImageCount()); i++) {
    const im = await tiff.getImage(i),
      fd = im.getFileDirectory();
    if (!(fd.NewSubfileType & 1) || fd.NewSubfileType & 4) continue;
    try {
      const info = describeTiff(im);
      if (
        info.w < w &&
        info.h < h &&
        Math.abs((info.w * h) / w - info.h) < 2 + info.h * 0.01 &&
        info.bands.length === primary.bands.length &&
        info.w * info.h * info.b * info.n <= 48 * MIB
      )
        overviews.push(info);
    } catch {}
  }
  const cost = (i) => Math.abs(Math.log2(Math.max(i.w, i.h) / 512));
  overviews.sort((a, b) => cost(a) - cost(b));
  for (const info of overviews) {
    let span;
    try {
      span = blockSpan(info, 0, info.offsets.length - 1, size);
    } catch {
      continue;
    }
    if (partial) {
      if (span[1] - span[0] > input.available()) continue;
      await input.prefetch(...span);
    }
    try {
      return await sampleTiff(input, info, [0, 0, info.w, info.h], 'overview');
    } catch (e) {
      if (!partial) continue;
      throw e;
    }
  }
  if (!partial) return sampleTiff(input, primary, [0, 0, w, h], 'tiff');

  if(link){
    if(!raw)throw Error('NEED_OVERVIEW');
    input.sparse=true;
    return sampleTiff(input,primary,[0,0,w,h],'sampled');
  }
  // Large non-pyramidal TIFF. Fetch a genuine central detail with one contiguous
  // byte range for normal, uncompressed THEOS strips. Never present it as a scene.
  if (raw) {
    const rows = Math.min(h, 210, Math.floor(input.available() / (w * n * b)));
    if (rows < 8) throw Error('BUDGET');
    const cols = Math.min(w, Math.round(rows * 1.85));
    const x = Math.floor((w - cols) / 2),
      y = Math.floor((h - rows) / 2);
    return sampleTiff(input, primary, [x, y, x + cols, y + rows], 'detail');
  }
  if (planar !== 1) throw Error('BUDGET');
  const nx = Math.ceil(w / tw),
    ny = Math.ceil(h / th),
    tx = Math.floor(w / 2 / tw),
    ty = Math.floor(h / 2 / th);
  let top = ty,
    bottom = ty;
  if (!primary.tiled) {
    const rows = Math.min(ny, Math.max(1, Math.ceil(160 / th)));
    top = Math.max(0, ty - Math.floor(rows / 2));
    bottom = Math.min(ny - 1, top + rows - 1);
  }
  let [start, end] = blockSpan(primary, top * nx + tx, bottom * nx + tx, size);
  while (end - start > input.available() && bottom > top) {
    if (ty - top > bottom - ty) top++;
    else bottom--;
    [start, end] = blockSpan(primary, top * nx + tx, bottom * nx + tx, size);
  }
  if (end - start > input.available()) throw Error('BUDGET');
  const y = top * th,
    y1 = Math.min(h, (bottom + 1) * th);
  if (y1 - y < 8) throw Error('BUDGET');
  const cols = Math.min(tw, Math.round((y1 - y) * 1.85)),
    x = primary.tiled ? tx * tw : Math.floor((w - cols) / 2);
  await input.prefetch(start, end);
  return sampleTiff(input, primary, [x, y, Math.min(w, x + cols), y1], 'detail');
}
