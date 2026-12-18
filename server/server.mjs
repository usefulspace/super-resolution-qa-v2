import http from 'node:http';
import {Worker} from 'node:worker_threads';
import {timingSafeEqual} from 'node:crypto';
import {mkdtemp,rm,open} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
const origin=process.env.SR_ORIGIN,keys=(process.env.SR_KEYS||'').split(',').map(k=>k.trim());
if(!origin||new URL(origin).origin!==origin||!keys.every(k=>/^[\w-]{32,256}$/.test(k)))throw Error('Set exact SR_ORIGIN and SR_KEYS (comma-separated random keys, 32+ characters each).');
const auth=txt=>keys.some(k=>{const b=Buffer.from(txt||''),a=Buffer.from('Bearer '+k);return a.length===b.length&&timingSafeEqual(a,b)});
let busy=false;
const server=http.createServer(async(req,res)=>{
 if(req.method==='POST')res.setHeader('Connection','close');
 const reply=(n,v)=>{if(!res.headersSent&&!res.destroyed){res.writeHead(n,{'Content-Type':typeof v==='string'?'text/plain':'application/json'});res.end(typeof v==='string'?v:JSON.stringify(v))}};
 if(req.headers.origin!==origin)return reply(403,'Origin not allowed');
 res.setHeader('Access-Control-Allow-Origin',origin);
 res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');
 res.setHeader('Access-Control-Allow-Headers','Authorization,Content-Type');
 res.setHeader('Access-Control-Expose-Headers','X-Valid');
 res.setHeader('Vary','Origin');res.setHeader('Cache-Control','no-store');
 if(req.method==='OPTIONS')return reply(204,'');
 if(!auth(req.headers.authorization))return reply(401,'Worker key rejected');
 if(req.url==='/health'&&req.method==='GET')return reply(200,{service:'THEOS SR 6.0 · CPU available',busy});
 const type=req.url.match(/^\/v1\/(qc|footprint|sr)$/)?.[1];
 if(!type||req.method!=='POST')return reply(404,'Unknown operation');
 const size=Number(req.headers['content-length']);
 if(req.headers['content-type']!=='application/octet-stream'||!Number.isSafeInteger(size)||size>1e10+1048580||size<10)return reply(413,'Invalid content size');
 if(busy)return reply(429,'Worker busy. Retry later.');
 busy=true;
 let dir,worker,timer,file,aborted=false,data;
 res.on('close',()=>{aborted=true;worker?.terminate()});
 try{
   dir=await mkdtemp(join(tmpdir(),'theos6-'));
   const path=join(dir,'source.tif');
   file=await open(path,'wx',0o600);
   let header=Buffer.alloc(0),o,total=0;
   for await(let chunk of req){
     if(!o){
       header=Buffer.concat([header,chunk]);
       if(header.length<4)continue;
       const n=header.readUInt32BE(0);
       if(n>1048576)throw Error('Metadata too large');
       if(header.length<4+n)continue;
       o=JSON.parse(header.subarray(4,n+4).toString());
       if(typeof o.name!=='string'||!/^([^/\\\0]+)\.tiff?$/i.test(o.name)||o.bytes!==size-4-n||o.bytes>1e10)throw Error('Invalid filename or size');
       chunk=header.subarray(n+4);header=null;
     }
     if(chunk.length)await file.writeFile(chunk);total+=chunk.length;
   }
   await file.close(); file=null;
   if(!o||total!==o.bytes||aborted)throw Error('Incomplete request');
   data=await new Promise((ok,fail)=>{
      worker=new Worker(new URL('./compute.mjs',import.meta.url),{workerData:{type,path,options:o},resourceLimits:{maxOldGenerationSizeMb:1536}});
      timer=setTimeout(()=>{worker.terminate();fail(Error('Worker timed out'))},3600000);
      worker.once('message',ok);worker.once('error',fail);worker.once('exit',()=>fail(Error('Worker interrupted')));
   });
 }catch{data=null}
 finally{
   clearTimeout(timer);await worker?.terminate().catch(()=>{});await file?.close().catch(()=>{});
   if(dir)await rm(dir,{recursive:true,force:true}).catch(()=>console.error('Temporary directory cleanup needed',dir));
   if(!data?.blob)busy=false;
 }
 if(!data)return reply(400,'Invalid request or interrupted worker. Check disk space and size.');
 if(data.error)return reply(422,data.error);
 if(!data.blob)return reply(200,data);
 try{
    if(aborted||res.destroyed)return;
    res.writeHead(200,{'Content-Type':'image/tiff','Content-Length':data.blob.size,'X-Valid':data.validPixels});
    await pipeline(Readable.fromWeb(data.blob.stream()),res);
 }catch{res.destroy()}finally{busy=false}
});
server.requestTimeout=3600000;
server.listen(Number(process.env.PORT||8790),'127.0.0.1',()=>console.log('Private worker · 127.0.0.1:'+server.address().port));
