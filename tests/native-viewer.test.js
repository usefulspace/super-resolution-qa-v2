import test from 'node:test';
import assert from 'node:assert/strict';
import {visibleDetail,compareTransform} from '../assets/viewer.js';
import {cropTiff,openRaster,read} from '../assets/raster.js';
test('high zoom requests native pixels from visible source window instead of preview',async()=>{
 const W=5000,H=20;
 const src={w:W,h:H,n:1,geo:{},fd:{BitsPerSample:[16],SampleFormat:[1],PhotometricInterpretation:1},im:{readRasters:async({window:[x,y,x1,y1]})=>Uint16Array.from({length:(x1-x)*(y1-y)},(_,i)=>(x+i%(x1-x))*7+Math.floor(i/(x1-x))+y)}};
 const file=new File([(await cropTiff(src,0,0,W,H)).blob],'native.tif'),r=await openRaster(file);
 const q=visibleDetail(1000,500,W,H,{s:4,tx:-8000,ty:210});
 assert.deepEqual(q,{x:2000,y:0,w:250,h:20,pw:250,ph:20});
 const raw=await read(r,q.x,q.y,q.w,q.h,[0],q.pw,q.ph);
 assert.equal(raw.length,5000);assert.equal(raw[0],14000);assert.equal(raw[249],15743);assert.equal(raw[250],14001);
});
test('before/after share normalized display coordinates at different source resolutions',()=>{
 const a=compareTransform(1440,800,6000,4000,12,50,-30),b=compareTransform(1440,800,12000,8000,12,50,-30);
 assert.equal(a.tx,b.tx);assert.equal(a.ty,b.ty);assert.equal(a.s,b.s*2);
 const qa=visibleDetail(1440,800,6000,4000,a),qb=visibleDetail(1440,800,12000,8000,b);
 assert.equal(qa.w,qa.pw);assert.equal(qb.w,qb.pw);assert.ok(Math.abs(qa.x*2-qb.x)<=1);
});
test('fit downsampling bounded by viewport and out-of-view returns null',()=>{
 const q=visibleDetail(1000,500,12000,6000,{s:1/12,tx:0,ty:0});
 assert.equal(q.pw,1000);assert.equal(q.ph,500);assert.equal(q.w,12000);
 assert.equal(visibleDetail(1000,500,100,100,{s:2,tx:1200,ty:200}),null);
});
