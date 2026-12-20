import { validRule } from './validity.js';
import { scanValid } from './footprint.js';
import { coverage } from './coverage.js';
import { scores } from './metrics.js';
import { openRaster, read } from './raster.js';
let trained = null;
export async function loadModel() {
  if (!trained) {
    let r = await fetch(new URL('../data/trained.json', location.href));
    if (!r.ok) throw Error('Trained models missing. Run the GitHub Pages workflow.');
    let m = await r.json();
    if (
      m.niqe?.mu?.length !== 36 ||
      m.niqe?.cov?.length !== 36 ||
      m.brisque?.sv?.length !== m.brisque?.coef?.length ||
      !m.brisque?.coef?.length ||
      m.brisque?.lo?.length !== 36 ||
      m.brisque?.hi?.length !== 36
    )
      throw Error('Invalid trained model');
    trained = m;
  }
  return trained;
}
export const classify = (v, t, required = 3) => {
  let flags = v.map((x, i) => (Number.isFinite(x) ? x <= t[i] : null)),
    passed = flags.filter((x) => x === true).length;
  return { flags, passed, status: flags.includes(null) ? 'ERROR' : passed >= required ? 'PASS' : 'FAIL' };
};
export async function evaluate(file, settings, model, progress = () => {}) {
  let started = performance.now(),
    row = {
      name: file.webkitRelativePath || file.name,
      values: [null, null, null],
      samples: [],
      errors: [],
      settings,
      method: '',
      w: 0,
      h: 0,
    };
  let r;
  try {
    r = await openRaster(file);
    const fast=settings.noDataMode==='fast'; r.noDataMode = fast?'theos':settings.noDataMode || 'theos';
    row.w = r.w;
    row.h = r.h;
    Object.assign(row, coverage(r));
    row.evaluatedValidPixels = null;
    row.gridPixels = row.pixels;
    row.pixels = null;
    row.areaKm2 = null;
    let inventory=null;
    if(fast){
      row.noDataRule='Estimated grid incl. NoData / QC windows all bands';
      row.estimatedPixels=row.gridPixels;
      row.estimatedAreaKm2=row.pixelAreaM2==null?null:row.gridPixels*row.pixelAreaM2/1e6;
    }else{
    inventory = await scanValid(r, undefined, null, false, progress);
    row.noDataRule = inventory.noDataRule;
    Object.assign(row, { pixels: inventory.pixels, areaKm2: inventory.areaKm2, noDataPixels: inventory.noDataPixels });
    if (!inventory.pixels) throw Error('No valid pixels. Check the NoData setting.');
    }
    row.inventorySeconds=(performance.now()-started)/1000;
    let bands = r.n === 1 ? [0] : settings.bands.map((x) => x - 1);
    if (
      ![1, 3].includes(bands.length) ||
      bands.some((x) => !Number.isInteger(x) || x < 0 || x >= r.n) ||
      new Set(bands).size !== bands.length
    )
      throw Error('Select one or three valid distinct band indices');
    let large = Math.max(r.w, r.h) >= settings.cutoff;
    row.method = large ? '5-crop' : 'Full scene';
    if (!large && r.w * r.h > 25e6) throw Error('Browser full-scene limit 25 MP; select 5000 px sampling cutoff');
    let uniqueValid = 0,
      state = settings.seed >>> 0,
      rand = () => {
        state = (Math.imul(1664525, state) + 1013904223) >>> 0;
        return state / 4294967296;
      };
    let cw = large ? Math.min(1024, r.w) : r.w,
      ch = large ? Math.min(1024, r.h) : r.h;
    if (Math.min(cw, ch) < 192) throw Error('Minimum dimension 192 px');
    let seen = new Set();
    for (let tries = 0; tries < (large ? 200 : 1) && row.samples.length < (large ? 5 : 1); tries++) {
      progress((row.samples.length+1)/(large?6:2),true);
      let x = large ? Math.floor(rand() * (r.w - cw + 1)) : 0,
        y = large ? Math.floor(rand() * (r.h - ch + 1)) : 0,
        key = x + ',' + y;
      if (seen.has(key)) continue;
      seen.add(key);
      // Compare to earlier accepted windows during this scan, so each valid pixel is counted once.
      let a,checked;
      if(fast&&r.im&&!r.hasInternalMask&&r.n*cw*ch<=8*1024*1024){
        // Reuse the decoded window for both validity and scoring.
        const all=await read(r,x,y,cw,ch,Array.from({length:r.n},(_,i)=>i));
        const keep=validRule(r);
        const prior=row.samples.filter(s=>x<s.x+s.w&&s.x<x+cw&&y<s.y+s.h&&s.y<y+ch);
        let pixels=0,overlap=0;
        for(let i=0;i<cw*ch;i++){
          if(!keep(all,i))continue;
          pixels++;
          if(prior.length){
            const xx=x+i%cw,yy=y+Math.floor(i/cw);
            for(const s of prior)if(xx>=s.x&&xx<s.x+s.w&&yy>=s.y&&yy<s.y+s.h){overlap++;break}
          }
        }
        checked={pixels,evaluatedValidPixels:overlap};
        if(pixels/(cw*ch)>=0.95){
          if(bands.length===r.n&&bands.every((v,i)=>v===i))a=all;
          else{
            a=new all.constructor(cw*ch*bands.length);
            for(let i=0,k=0;i<cw*ch;i++)for(let j=0;j<bands.length;j++)a[k++]=all[i*r.n+bands[j]];
          }
        }
      }else checked=large||!inventory?await scanValid(r,[x,y,cw,ch],null,false,()=>{},row.samples):inventory;
      const valid=checked.pixels,ratio=valid/(cw*ch);
      if (large && ratio < 0.95) continue;
      if (!large && ratio < 0.95) throw Error('Full-scene valid coverage below 95%; use a valid crop or sampling.');
      uniqueValid += valid - (checked.evaluatedValidPixels || 0);
      a ??= await read(r, x, y, cw, ch, bands);
      let res = scores(a, cw, ch, bands.length, model);
      row.samples.push({ x, y, w: cw, h: ch, valid: ratio, ...res });
      row.errors.push(...res.errors);
    }
    if (row.samples.length !== (large ? 5 : 1)) throw Error('Insufficient valid distinct samples');
    row.values = [0, 1, 2].map((i) =>
      row.samples.every((s) => Number.isFinite(s.values[i]))
        ? row.samples.reduce((sum, s) => sum + s.values[i], 0) / row.samples.length
        : null,
    );
    row.evaluatedValidPixels = uniqueValid;
  } catch (e) {
    row.errors.push(e.message);
  } finally {
    r?.bitmap?.close();
  }
  return {
    ...row,
    ...classify(row.values, settings.thresholds, settings.required),
    seconds: (performance.now() - started) / 1000,
  };
}
