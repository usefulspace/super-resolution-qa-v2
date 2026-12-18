import test from 'node:test';
import assert from 'node:assert/strict';
import {quicklookDimensions,createQuicklook} from '../assets/quicklook.js';
import {cropTiff} from '../assets/raster.js';
import {makeReport} from '../assets/report.js';
const row={name:'IMG_A_very_long_scene_sr.tif',w:4,h:3,pixels:12,areaKm2:0.000048,values:[5,43,44],flags:[true,true,false],passed:2,status:'PASS',seconds:1.2,settings:{thresholds:[5.5,45,40],required:2,bands:[1],seed:42,cutoff:5000},errors:[]};
test('full-scene thumbnail dimensions preserve aspect ratio and avoid upscaling',()=>{
 assert.deepEqual(quicklookDimensions(4886,3422),[480,336]);
 assert.deepEqual(quicklookDimensions(100,40),[100,40]);
 assert.deepEqual(quicklookDimensions(10,10000),[1,480]);
});
test('quality report includes optional embedded per-row JPEG, placeholder, alignment and shared threshold',()=>{
 const data='data:image/jpeg;base64,/9j/2Q==';
 const rows=[{...row,quicklook:data},{...row,name:'second.tif',quicklook:'https://example.invalid/image'}];
 let html=makeReport(rows,{lang:'EN',results:true,time:true,coverage:true,quicklook:'standard'});
 assert.match(html,/class="quality-table" style="--quicklook-width:30mm"/);
 assert.equal((html.match(/<img class="quicklook-img"/g)||[]).length,1);
 assert.match(html,/src="data:image\/jpeg;base64,\/9j\/2Q=="/);
 assert.match(html,/class="quicklook-missing">Unavailable/);
 assert.doesNotMatch(html,/example.invalid/);
 assert.match(html,/class="q-limit-row"/); assert.match(html,/class="q-header-limit" scope="col">≤ 5.5<\/th>/); assert.match(html,/class="q-header-limit" scope="col">≤ 45<\/th>/); assert.match(html,/class="q-header-limit" scope="col">≤ 40<\/th>/); assert.match(html,/class="q-result-summary"/); assert.match(html,/q-pill PASS/); assert.match(html,/q-pill FAIL/); assert.match(html,/class="q-center q-overall"><span class="q-pill PASS"/); assert.doesNotMatch(html,/q-row-limit">/);
 assert.match(html,/IMG_<wbr>A_<wbr>very_<wbr>long_<wbr>scene_<wbr>sr.tif/);
 assert.match(html,/12 px · 0.000048 km²/);
 for(const [size,mm] of [['compact',22],['large',36]])assert.match(makeReport(rows,{results:true,quicklook:size}),new RegExp('--quicklook-width:'+mm+'mm'));
 html=makeReport(rows,{results:true,quicklook:'off'});assert.doesNotMatch(html,/<img class="quicklook-img"|<th class="q-thumb">/);
 html=makeReport([{...row,quicklook:data}],{lang:'TH',results:true,quicklook:'standard'});assert.match(html,/ภาพย่อ/);
 html=makeReport([row,{...row,settings:{...row.settings,thresholds:[6,45,40]}}],{results:true});assert.match(html,/Thresholds indicated per row/);assert.match(html,/≤ 6/);
});
test('quicklook reads exact TIFF source, validates dimensions and renders its selected bands',async()=>{
 const src={w:4,h:3,n:1,geo:{},fd:{BitsPerSample:[16],SampleFormat:[1],PhotometricInterpretation:1},im:{readRasters:async()=>Uint16Array.from([1,2,3,4,5,6,7,8,9,10,11,12])}};
 const file=new File([(await cropTiff(src,0,0,4,3)).blob],'same_name.tif');
 const originalDocument=globalThis.document,originalImageData=globalThis.ImageData;
 let captured;
 globalThis.ImageData=class{constructor(a,w,h){Object.assign(this,{data:a,w,h})}};
 globalThis.document={createElement:()=>({getContext:()=>({putImageData:d=>captured=d}),toDataURL:()=> 'data:image/jpeg;base64,/9j/2Q=='})};
 try{assert.equal(await createQuicklook(file,row),'data:image/jpeg;base64,/9j/2Q==');
  assert.equal(captured.w,4);assert.equal(captured.h,3);assert.equal(captured.data.length,48);
  assert.ok(captured.data[0]<captured.data[44]);await assert.rejects(createQuicklook(file,{...row,w:5}),/dimensions/);
 }finally{globalThis.document=originalDocument;globalThis.ImageData=originalImageData}
});
