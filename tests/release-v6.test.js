import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {srGrid,srPairs,srValidate,srRun} from '../assets/sr.js';
import {validRule} from '../assets/validity.js';
import {scanValid} from '../assets/footprint.js';
import {cropTiff,openRaster} from '../assets/raster.js';
import {classify,evaluate} from '../assets/qc.js';
import {coverageTotals} from '../assets/coverage.js';
import {xlsxReport} from '../assets/excel.js';

const pairs=['train','val','test'].flatMap(s=>['LR','HR'].map(kind=>({path:'root/'+s+'/'+kind+'/'+s+'.tif',file:{name:s+'.tif'}})));
test('Dataset pairing requires matching tiles in six folders',()=>{
  assert.equal(srPairs(pairs).test.size,1);
  assert.throws(()=>srPairs(pairs.slice(1)),/Unpaired/);
  assert.throws(()=>srPairs(pairs.concat(pairs[0])),/Duplicate/);
  assert.throws(()=>srPairs(pairs.map(e=>({...e,path:e.path.replace('val.tif','test.tif')}))),/between splits/);
});
test('Residual network rejects malformed models without executing user code',()=>{
  const net={architecture:'THEOS-residual-2x-v1',bits:16,bands:4,scale:20,weights:Array(104).fill(0)};
  assert.equal(srValidate(net),net);
  for(const patch of [{weights:Array(104).fill(NaN)},{bits:64},{weights:[1]},{scale:0},{architecture:'abc'}]){
    assert.throws(()=>srValidate({...net,...patch}));
  }
});
test('Doubled grid keeps the area boundary for pixel-is-area and pixel-is-point products',()=>{
  const fd={ModelPixelScale:[.5,.5,0],ModelTiepoint:[0,0,0,500,600,0]};
  assert.deepEqual(srGrid({fd}).ModelPixelScale,[.25,.25,0]);
  assert.deepEqual(srGrid({fd}).ModelTiepoint,fd.ModelTiepoint);
  const geo={GTRasterTypeGeoKey:2};
  assert.deepEqual(srGrid({fd,geo}).ModelTiepoint,[.5,.5,0,500,600,0]);
  const mat=[2,1,0,10,1,-2,0,20,0,0,1,0,0,0,0,1];
  assert.deepEqual(srGrid({geo,fd:{ModelTransformation:mat}}).ModelTransformation.slice(0,8),[1,.5,0,9.25,.5,-1,0,20.25]);
});
test('Reference band excludes zero, rejects invalid bands, observes explicit nonzero NoData and alpha',()=>{
  const r={n:3,fd:{ExtraSamples:[2]}}, a=[0,8,1,9,0,1,7,7,0];
  assert.deepEqual([0,1,2].map(i=>validRule(r,'single:1')(a,i)),[false,true,false]);
  assert.deepEqual([0,1,2].map(i=>validRule(r,'theos')(a,i)),[true,true,false]);
  for(const i of [0,3,4])assert.throws(()=>validRule(r,'single:'+i),/reference/);
  assert.equal(validRule({...r,im:{getGDALNoData:()=>9}},'single:1')(a,1),false);
});
test('Separate planes fetch only the selected band and alpha, and merge scan runs',async()=>{
 const r={w:3,h:2,n:4,fd:{BitsPerSample:[16,16,16,16],PlanarConfiguration:2,ExtraSamples:[2]},noDataMode:'single:2',
 im:{readRasters:async({samples})=>{assert.deepEqual(samples,[1,3]);return Uint16Array.from([0,1,2,1,4,0,0,1,3,1,0,1])}}};
 const s=await scanValid(r,undefined,null,true);
 assert.equal(s.pixels,2);assert.deepEqual(s.rects,[[1,0,2,2]]);
});
test('Strict default rejects two passing scores. A missing score always gives ERROR.',()=>{
 const t=[5.5,45,40];
 assert.equal(classify([6,40,36],t).status,'FAIL');
 assert.equal(classify([6,40,36],t,2).status,'PASS');
 assert.equal(classify([null,40,36],t,2).status,'ERROR');
 assert.equal(classify(t,t).status,'PASS');
});
const raster=async(n=210)=>{
 const r={n:1,w:n,h:n,geo:{},fd:{BitsPerSample:[8],SampleFormat:[1],PhotometricInterpretation:1,GDAL_NODATA:'0'},
   im:{getGDALNoData:()=>0,readRasters:async({window:[x,y,X,Y]})=>Uint8Array.from({length:(X-x)*(Y-y)},(_,i)=>i%n===0?0:22+((i*31+7)%132))}};
 return new File([(await cropTiff(r,0,0,n,n)).blob],'demo.tif');
};
test('Fast estimate is kept outside valid totals, with real evaluated windows',async()=>{
 const settings={noDataMode:'fast',bands:[1],cutoff:5000,seed:42,required:3,thresholds:[5.5,45,40]};
 const model=JSON.parse(readFileSync(new URL('../data/trained.json',import.meta.url),'utf8'));
 const r=await evaluate(await raster(),settings,model);
 assert.equal(r.estimatedPixels,44100);assert.equal(r.pixels,null);assert.equal(r.evaluatedValidPixels,43890);
 assert.equal(coverageTotals([r]).pixelKnown,0);assert.ok(r.values.every(Number.isFinite));
});
test('Both interpolation baselines double dimensions and preserve zero borders',async()=>{
 const f=await raster(16);
 for(const method of ['cubic','lanczos']){
  const product=await srRun(f,method);
  const r=await openRaster(new File([product.blob],'output.tif'));
  assert.deepEqual([r.w,r.h,r.n],[32,32,1]);assert.equal((await scanValid(r)).pixels,960);
 }
});
test('Excel exports untrusted names as text, escapes XML and writes measurements as numbers',async()=>{
 const b=await xlsxReport([{name:'=A1&<',values:[3,21,27],settings:{required:3,thresholds:[5.5,45,40]},pixels:785,errors:[]}]);
 const raw=await b.text();assert.ok(raw.startsWith('PK'));assert.ok(raw.includes('=A1&amp;&lt;'));
 assert.ok(raw.includes('<c r="D2"><v>785</v>'));assert.ok(!raw.includes('<f>'));
});
