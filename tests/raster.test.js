import test from 'node:test';
import assert from 'node:assert/strict';
let api;try{api=await import('../assets/raster.js')}catch(e){if(e.code!=='ERR_MODULE_NOT_FOUND'||process.env.CI)throw e}
test('16-bit crop roundtrip preserves DN, projection, shifted tiepoint and strip format',{skip:!api},async()=>{
 const {cropTiff,openRaster,read,preflight}=api;
 const W=400,H=400;
 const src={w:W,h:H,n:1,geo:{GTModelTypeGeoKey:1,ProjectedCSTypeGeoKey:32647,ProjLinearUnitsGeoKey:9001},fd:{BitsPerSample:[16],SampleFormat:[1],PhotometricInterpretation:1,ModelPixelScale:[10,10,0],ModelTiepoint:[0,0,0,700000,1500000,0],GeoKeyDirectory:[1,1,0,3,1024,0,1,1,3072,0,1,32647,3076,0,1,9001]},im:{readRasters:async({window})=>{let [x,y,x1,y1]=window,o=new Uint16Array((x1-x)*(y1-y));for(let j=y;j<y1;j++)for(let i=x;i<x1;i++)o[(j-y)*(x1-x)+i-x]=(j*W+i)%65536;return o}}};
 const res=await cropTiff(src,20,40,200,200);
 const f=new File([res.blob],'crop.tif'),r=await openRaster(f);
 assert.equal(r.w,200);assert.equal(r.h,200);assert.equal(r.geo.ProjectedCSTypeGeoKey,32647);assert.deepEqual(Array.from(r.fd.ModelTiepoint),[-20,-40,0,700000,1500000,0]);
 const a=await read(r,0,0,200,200,[0]);assert.equal(a[0],16020);assert.equal(a[39999],(239*W+219)%65536);
 assert.ok((await preflight(r)).every(([,v])=>v));
});
test('8-bit TIFF native export and explicit lossless uint16 promotion, no CRS required',async()=>{
 const {cropTiff,openRaster,read,preflight}=api;let src={w:32,h:32,n:1,geo:{},fd:{BitsPerSample:[8],SampleFormat:[1],PhotometricInterpretation:1},im:{readRasters:async({window})=>{let [x,y,x1,y1]=window,a=new Uint8Array((x1-x)*(y1-y));for(let j=y;j<y1;j++)for(let i=x;i<x1;i++)a[(j-y)*(x1-x)+i-x]=(j*32+i)%256;return a}}};
 for(let promote16 of [false,true]){let res=await cropTiff(src,1,2,20,20,()=>{},{promote16}),r=await openRaster(new File([res.blob],'8bit.tif')),a=await read(r,0,0,20,20,[0]);assert.equal(r.fd.BitsPerSample[0],promote16?16:8);assert.equal(a[0],65);assert.deepEqual(Array.from(a),Array.from(await src.im.readRasters({window:[1,2,21,22]})));let checks=await preflight(r);assert.equal(checks.find(([k])=>k==='16 bit')[1],promote16);assert.equal(checks.find(([k])=>k==='Projected metres')[1],false)}
});
