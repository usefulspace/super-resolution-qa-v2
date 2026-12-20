import { createQuicklook } from './quicklook.js';
import { initComparison } from './compare.js';
import { parseCutoff } from './settings.js';
import { parseGeoJSON, parseKML, parseShapefile, parsePrj, supportedAOICRS, aoiToRaster } from './aoi.js';
import { initParameterHints } from './hints.js';
import { shapeBounds, shapeArea, validPolygon, aoiHasPixels } from './shapes.js';
import { makeReport } from './report.js';
import { coverageTotals, assessedCoverageTotals } from './coverage.js';
import { validModels, downloadModels } from './models.js';
import { previewRanges, renderPreview, viewTransform, imagePoint, zoomAround, visibleDetail } from './viewer.js';
import {
  openRaster,
  read,
  preflight,
  cropTiff,
  geoInfo,
  TIFF,
  previewRaster,
  cropBitmap,
  cropBytes,
  MEMORY_CROP_LIMIT,
} from './raster.js';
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
