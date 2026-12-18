import test from 'node:test';
import assert from 'node:assert/strict';
import {scanValid,makeFootprint,pixelToLonLat} from '../assets/footprint.js';
const raster=(values,w,h,nd=null,extras=[])=>({w,h,n:1,geo:{GTModelTypeGeoKey:1,ProjectedCSTypeGeoKey:32647},fd:{ModelPixelScale:[2,3,0],ModelTiepoint:[0,0,0,500000,1500000,0],ExtraSamples:extras},im:{getGDALNoData:()=>nd,readRasters:async({window:[x,y,X,Y]})=>Uint16Array.from(Array.from({length:Y-y},(_,j)=>values.slice((y+j)*w+x,(y+j)*w+X)).flat())}});
test('explicit NoData removed, zero remains valid when not tagged, evaluated windows union',async()=>{
 let r=raster([0,9,1,2,9,3],3,2,9),s=await scanValid(r,[0,0,3,2],null,true,()=>{},[{x:0,y:0,w:2,h:2},{x:0,y:0,w:3,h:1}]);assert.equal(s.pixels,4);assert.equal(s.noDataPixels,2);assert.equal(s.evaluatedValidPixels,3);assert.equal(s.areaKm2,24/1e6);assert.deepEqual(s.rects,[[0,0,1,2],[2,0,3,2]]);
 let f=makeFootprint(r,s,{jobId:'a'});assert.equal(f.features.length,1);assert.equal(f.features[0].geometry.type,'MultiPolygon');assert.equal(f.features[0].geometry.coordinates.length,2);assert.equal(f.features[0].properties.validPixels,4);let ring=f.features[0].geometry.coordinates[0][0];assert.deepEqual(ring[0],ring.at(-1));assert.ok(Math.abs(ring[0][0]-99)<1e-7);
});
test('shape crop uses pixel centers and does not count exterior',async()=>{let r=raster(Array(16).fill(1),4,4),s=await scanValid(r,[0,0,4,4],{type:'circle',cx:2,cy:2,radius:1.1},true);assert.equal(s.pixels,4);assert.equal(s.noDataPixels,0);assert.equal(s.outsidePixels,12);assert.deepEqual(s.rects,[[1,1,3,3]])});
test('unknown CRS and unsupported masks fail honestly',async()=>{let r=raster([1],1,1);r.hasInternalMask=true;await assert.rejects(scanValid(r),/mask/);r.geo={};assert.throws(()=>pixelToLonLat(r,0,0),/CRS/);});
