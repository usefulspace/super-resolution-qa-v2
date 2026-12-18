import {diskFile} from '../server/disk.mjs';
import {openRaster,previewRaster} from '../assets/raster.js';
import {scanValid,makeFootprint} from '../assets/footprint.js';
import assert from 'node:assert/strict';
for(const path of process.argv.slice(2)){
 const file=await diskFile(path,path),r=await openRaster(file);
 console.log(file.size,r.w,r.h);
 await previewRaster(r,[0,1,2],640,Math.round(r.h*640/r.w));
 for(const [mode,n] of [['single:1',2],['theos',3]]){
   const start=performance.now();r.noDataMode=mode;
   const result=await scanValid(r,undefined,null,true);
   const g=makeFootprint(r,result,{});
   console.log(mode,(performance.now()-start)/1000,result.pixels,g.features[0].geometry.type);
   assert.equal(result.pixels,n);assert.equal(result.areaKm2,n*0.25/1e6);
 }
 await file.close();
}
