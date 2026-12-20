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
