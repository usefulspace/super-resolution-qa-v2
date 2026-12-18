import test from 'node:test';import assert from 'node:assert/strict';
import {parseGeoJSON,parseShapefile,parsePrj,projectAOIPoint,aoiToRaster} from '../assets/aoi.js';
import {shapeContains,aoiHasPixels} from '../assets/shapes.js';
import {cropTiff,openRaster,read} from '../assets/raster.js';
const ring=[[2,2],[8,2],[8,8],[2,8],[2,2]],hole=[[4,4],[6,4],[6,6],[4,6],[4,4]];
function shp(rings){const n=rings.reduce((s,r)=>s+r.length,0),len=44+4*rings.length+16*n,b=new ArrayBuffer(108+len),d=new DataView(b);d.setInt32(0,9994);d.setInt32(24,b.byteLength/2);d.setInt32(28,1000,true);d.setInt32(32,5,true);d.setInt32(100,1);d.setInt32(104,len/2);d.setInt32(108,5,true);d.setInt32(144,rings.length,true);d.setInt32(148,n,true);let offset=0;for(let i=0;i<rings.length;i++){d.setInt32(152+4*i,offset,true);for(const p of rings[i]){let q=152+4*rings.length+16*offset++;d.setFloat64(q,p[0],true);d.setFloat64(q+8,p[1],true)}}return b}
test('GeoJSON multipolygon, SHP rings and verified PRJ',()=>{
 const json=JSON.stringify({type:'FeatureCollection',features:[{type:'Feature',geometry:{type:'MultiPolygon',coordinates:[[ring,hole],[[[10,10],[12,10],[12,12],[10,10]]]]}}]});
 const g=parseGeoJSON(json);assert.equal(g.epsg,4326);assert.equal(g.polygons.length,2);assert.equal(g.polygons[0].length,2);
 const s=parseShapefile(shp([ring,hole]));assert.equal(s.length,1);assert.equal(s[0].length,2);
 assert.equal(parsePrj('PROJCS["WGS_1984_UTM_Zone_47N",GEOGCS["GCS_WGS_1984"]]'),32647);assert.throws(()=>parsePrj('PROJCS["Unknown"]'),/Unsupported/);
 assert.throws(()=>parseShapefile(new ArrayBuffer(10)),/Invalid/);
});
test('AOI projection, rotated affine, holes, overlap and unsupported CRS',()=>{
 const p=projectAOIPoint([100.5,13.75],4326,32647);assert.ok(Math.abs(p[0]-662176.2905)<.02);assert.ok(Math.abs(p[1]-1520582.4944)<.02);
 const q=projectAOIPoint(p,32647,4326);assert.ok(Math.abs(q[0]-100.5)<1e-7);assert.ok(Math.abs(q[1]-13.75)<1e-7);
 const r={w:10,h:10,geo:{GTModelTypeGeoKey:1,ProjectedCSTypeGeoKey:32647},fd:{ModelTransformation:[2,1,0,100,1,-2,0,200,0,0,1,0,0,0,0,1]}};
 const world=poly=>poly.map(rr=>rr.map(([x,y])=>[100+2*x+y,200+x-2*y]));
 const shape=aoiToRaster([world([ring,hole])],32647,r);assert.deepEqual(shape.bounds,[2,2,6,6]);assert.equal(shapeContains(shape,3.5,3.5),true);assert.equal(shapeContains(shape,4.5,4.5),false);assert.ok(aoiHasPixels(shape));
 assert.throws(()=>aoiToRaster([world([ring])],32647,{...r,geo:{}}),/CRS/);
 assert.throws(()=>aoiToRaster([[[[1000,1000],[1010,1000],[1010,1010]]]],32647,r),/overlap/);
});
test('AOI union mask GeoTIFF roundtrip preserves DN and excludes holes',async()=>{
 const r={w:10,h:10,n:1,geo:{GTModelTypeGeoKey:1,ProjectedCSTypeGeoKey:32647,ProjLinearUnitsGeoKey:9001},fd:{BitsPerSample:[16],SampleFormat:[1],ModelPixelScale:[1,1,0],ModelTiepoint:[0,0,0,100,200,0],GeoKeyDirectory:[1,1,0,3,1024,0,1,1,3072,0,1,32647,3076,0,1,9001]},im:{readRasters:async({window:[x,y,xe,ye]})=>Uint16Array.from({length:(xe-x)*(ye-y)},(_,i)=>100+(y+Math.floor(i/(xe-x)))*10+x+i%(xe-x))}};
 let world=rr=>rr.map(([x,y])=>[100+x,200-y]),shape=aoiToRaster([[world(ring),world(hole)]],32647,r);
 const out=await cropTiff(r,...shape.bounds,()=>{},{shape,noData:0});assert.equal(out.maskedPixels,4);
 const t=await openRaster(new File([out.blob],'aoi.tif')),a=await read(t,0,0,t.w,t.h,[0]);assert.equal(a[0],122);assert.equal(a[2*6+2],0);assert.equal(t.geo.ProjectedCSTypeGeoKey,32647);
});
