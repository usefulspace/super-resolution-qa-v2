import test from 'node:test';import assert from 'node:assert/strict';
import {shapeBounds,shapeContains,validPolygon} from '../assets/shapes.js';
import {cropTiff,openRaster,read} from '../assets/raster.js';
test('circle and concave polygon bounds and membership; reject crossing edges',()=>{
 const c={type:'circle',cx:5,cy:5,radius:3};assert.deepEqual(shapeBounds(c),[2,2,6,6]);assert.ok(shapeContains(c,5.5,5.5));assert.ok(!shapeContains(c,2.5,2.5));
 const p=[[1,1],[8,1],[8,3],[3,3],[3,8],[1,8]];assert.ok(validPolygon(p));assert.ok(shapeContains({type:'polygon',points:p},2.5,6.5));assert.ok(!shapeContains({type:'polygon',points:p},5.5,6.5));assert.ok(!validPolygon([[1,1],[8,7],[1,8],[7,1]]));
});
test('mask crop TIFF preserves inside DN, outside NoData and shifted georeferencing',async()=>{
 const src={w:10,h:10,n:1,geo:{GTModelTypeGeoKey:1,ProjectedCSTypeGeoKey:32647,ProjLinearUnitsGeoKey:9001},fd:{BitsPerSample:[16],SampleFormat:[1],ModelPixelScale:[1,1,0],ModelTiepoint:[0,0,0,100,200,0],GeoKeyDirectory:[1,1,0,3,1024,0,1,1,3072,0,1,32647,3076,0,1,9001]},im:{readRasters:async({window:[x,y,xe,ye]})=>Uint16Array.from({length:(xe-x)*(ye-y)},(_,i)=>100+(y+Math.floor(i/(xe-x)))*10+x+i%(xe-x))}};
 for(const shape of [{type:'circle',cx:5,cy:5,radius:3},{type:'polygon',points:[[2,2],[8,2],[2,8]]}]){
  const b=shapeBounds(shape),out=await cropTiff(src,...b,()=>{},{shape,noData:0}),r=await openRaster(new File([out.blob],'mask.tif')),a=await read(r,0,0,r.w,r.h,[0]);
  assert.equal(r.im.getGDALNoData(),0);assert.deepEqual(Array.from(r.fd.ModelTiepoint),[-2,-2,0,100,200,0]);let missing=0;
  for(let i=0;i<a.length;i++){let x=b[0]+i%b[2],y=b[1]+Math.floor(i/b[2]);if(shapeContains(shape,x+.5,y+.5))assert.equal(a[i],100+y*10+x);else{assert.equal(a[i],0);missing++}}
  assert.equal(out.maskedPixels,missing);assert.ok(missing>0);
 }
 await assert.rejects(()=>cropTiff(src,2,2,6,6,()=>{},{shape:{type:'circle',cx:5,cy:5,radius:3},noData:155}),/collides/);
});
