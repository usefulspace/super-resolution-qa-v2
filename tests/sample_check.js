import fs from 'node:fs';import crypto from 'node:crypto';
import {openRaster,read,preflight,cropTiff} from '../assets/raster.js';import {scores} from '../assets/metrics.js';
for(const p of process.argv.slice(2)){
 let f=new File([fs.readFileSync(p)],p.split('/').at(-1)),r=await openRaster(f);let start=performance.now(),a=await read(r,0,0,r.w,r.h,[0,1,2]);let hash=crypto.createHash('sha256').update(Buffer.from(a.buffer,a.byteOffset,a.byteLength)).digest('hex');
 let mins=[Infinity,Infinity,Infinity],maxs=[0,0,0],sat=[0,0,0];for(let i=0;i<a.length;i++){let j=i%3,v=a[i];mins[j]=Math.min(mins[j],v);maxs[j]=Math.max(maxs[j],v);if(v===4095)sat[j]++}
 let decoded=(performance.now()-start)/1000;let model=fs.existsSync('data/trained.json')?JSON.parse(fs.readFileSync('data/trained.json','utf8')):null;let result=scores(a,r.w,r.h,3,model);
 console.log(JSON.stringify({name:f.name,width:r.w,height:r.h,mins,maxs,sat4095:sat,hash,decodeSeconds:decoded,seconds:(performance.now()-start)/1000,result,preflight:await preflight(r)}));
}
