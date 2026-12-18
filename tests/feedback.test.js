import test from 'node:test';
import assert from 'node:assert/strict';
import {classify} from '../assets/qc.js';
import {cropTiff,openRaster,read} from '../assets/raster.js';
import {assessedPixels,assessedCoverageTotals} from '../assets/coverage.js';
test('documented and strict QC decisions, incomplete scores always ERROR',()=>{
 for(const [required,expected] of [[2,'PASS'],[3,'FAIL']])assert.equal(classify([7,30,30],[5.5,45,40],required).status,expected);
 assert.equal(classify([5,30,30],[5.5,45,40],3).status,'PASS');
 assert.equal(classify([null,30,30],[5.5,45,40],2).status,'ERROR');
});
test('16 to 8 converts full DN range, retains NoData without valid collision',async()=>{
 const src={w:4,h:1,n:1,geo:{},fd:{BitsPerSample:[16],SampleFormat:[1],PhotometricInterpretation:1,GDAL_NODATA:'65535'},im:{readRasters:async()=>new Uint16Array([0,32768,65534,65535]),getGDALNoData:()=>65535}};
 let res=await cropTiff(src,0,0,4,1,()=>{},{outputDepth:'8'}),r=await openRaster(new File([res.blob],'test.tif'));
 assert.equal(r.fd.BitsPerSample[0],8);assert.equal(r.im.getGDALNoData(),0);assert.deepEqual(Array.from(await read(r,0,0,4,1,[0])),[1,128,255,0]);
});
test('sample coverage uses union not sum; unknown area stays unknown',()=>{
 const row={pixelAreaM2:4,samples:[{x:0,y:0,w:10,h:10},{x:5,y:5,w:10,h:10}]};
 assert.equal(assessedPixels(row),175);assert.equal(assessedCoverageTotals([row]).areaKm2,.0007);assert.equal(assessedCoverageTotals([{samples:row.samples}]).areaKnown,0);
});
