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
export function lzw(input, expected) {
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
export async function fromBlob(blob, options = {}) {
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
