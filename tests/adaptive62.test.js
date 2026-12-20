import test from 'node:test';
import assert from 'node:assert/strict';
import {adaptiveEnvelope} from '../assets/footprint.js';
function image(fn){
 return {file:{name:'Synthetic.tif'},w:1024,h:1024,n:1,geo:{GTModelTypeGeoKey:1,ProjectedCSTypeGeoKey:32647},fd:{ModelPixelScale:[1,1,0],ModelTiepoint:[0,0,0,500000,1500000,0]},im:{readRasters:async({window:[x,y,X]})=>Uint8Array.from({length:X-x},(_,i)=>+fn(i+x,y))}};
}
const run=async fn=>(await adaptiveEnvelope(image(fn),[0,0,1024,1024],{})).features[0].properties;
test('Blank margins and full width are estimated without scanning the whole scene',async()=>{
 const p=await run((x,y)=>y>=33&&y<997&&x>=2&&x<1002);assert.equal(p.estimatedPixels,964000);assert.ok(p.sampledRows<110);assert.ok(p.planningOnly);assert.equal(p.validAreaKm2,null);
});
test('Rotated diamond changes direction at its widest row',async()=>{
 const p=await run((x,y)=>Math.abs(x-512)+Math.abs(y-512)<=490);
 assert.equal(p.estimatedPixels,1+2*490*491)
});
test('Enclosed gaps stay unverified',async()=>{
 const p=await run((x,y)=>x<200||x>=400);assert.equal(p.internalGapsObserved,true);assert.equal(p.pixelCountVerified,false);assert.equal(p.validPixels,null)
});
test('Empty samples do not invent a valid footprint',async()=>{await assert.rejects(run(()=>false),/No data/)});
