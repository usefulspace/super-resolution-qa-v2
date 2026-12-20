import test from 'node:test';
import assert from 'node:assert/strict';
import {catalogRaster} from '../assets/catalog-preview.js';
import {tiffIndex,archivePreview} from '../assets/archive.js';
import fs from 'node:fs';
import vm from 'node:vm';
function big(){
 const w=40000,h=40000,n=4,bytes=w*h*n*2,size=65536+bytes;
 const a=new ArrayBuffer(32768),d=new DataView(a);
 function u(p,v){d.setBigUint64(p,BigInt(v),true)}
 d.setUint16(0,0x4949,true);d.setUint16(2,43,true);d.setUint16(4,8,true);u(8,16);
 const tags=[[256,4,w],[257,4,h],[258,3,16,4],[259,3,1],[262,3,2],[273,16,65536],[277,3,4],[278,4,h],[279,16,bytes],[284,3,1]];
 u(16,tags.length);tags.forEach(([tag,type,val,num=1],i)=>{
  const j=24+i*20;d.setUint16(j,tag,true);d.setUint16(j+2,type,true);u(j+4,num);u(j+12,val);
  if(num===4)for(let k=0;k<4;k++)d.setUint16(j+12+2*k,16,true);
 });
 const calls=[];
 const read=async(l,r)=>{calls.push([l,r]);assert.ok(r-l<=320000&&r<=size);
 return l===0?new Blob([a]):new Blob([new Uint8Array(r-l).fill(1+Math.floor(230*l/size))])};
 return {read,calls,size};
}
test('12.8 GB virtual BigTIFF samples both ends and stays within 48 MiB',async()=>{
 const {size,read,calls}=big();
 const frame=await catalogRaster(size,read,'link');
 assert.equal(frame.kind,'sampled');assert.ok(frame.height>=150);
 assert.ok(calls.at(-1)[1]>size*.99);assert.ok(calls[1][0]<size*.01);
 assert.ok(calls.reduce((t,[a,b])=>t+b-a,0)<=48*1024**2);
 assert.ok(frame.rgba[0]<frame.rgba.at(-4));
});
test('Concurrent worker responses may arrive out of order',async()=>{
 const {size,read}=big(),window={};
 vm.runInNewContext(fs.readFileSync('assets/worker-bundle.js','utf8'),{window});
 const frame=await new Promise((ok,fail)=>{
  const self={postMessage:d=>{
   if(d.type==='ready')ok(d);else if(d.type==='error')fail(Error(d.message));
   else read(d.start,d.end).then(blob=>setTimeout(()=>self.onmessage({data:{type:'bytes',id:d.id,blob}}),d.id%3));
  }};
  vm.runInNewContext(window.CATALOG_WORKER_SOURCE,{self,Blob,TextDecoder});
  self.onmessage({data:{type:'start',size,explicit:'link'}});
 });
 assert.equal(frame.kind,'sampled');assert.ok(frame.rgba[0]<frame.rgba.at(-4));
});
test('Uploaded preview tied to asset and version, existing sidecars also work',()=>{
 const f={id:'file1',name:'scene.tif',version:'3',capabilities:{canDownload:true}};
 const jpg={id:'jpeg1',name:'THEOS_QL_file1_3.jpg',size:1234,capabilities:f.capabilities};
 const idx=tiffIndex([f,jpg]);
 assert.equal(archivePreview(null,idx,f),jpg);
 assert.equal(archivePreview(null,idx,{...f,version:'4'}),null);
 assert.equal(archivePreview(null,idx,{...f,capabilities:{canDownload:false}}),null);
 const side={...jpg,name:'scene.jpg'};
 assert.equal(archivePreview(null,tiffIndex([side,f]),f),side);
});
