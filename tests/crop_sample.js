import fs from 'node:fs';import crypto from 'node:crypto';
import {openRaster,read,cropTiff,preflight} from '../assets/raster.js';
let p=process.argv[2],output=process.argv[3];let f=new File([fs.readFileSync(p)],p),r=await openRaster(f),x=20,y=10,w=4800,h=3400;
let res=await cropTiff(r,x,y,w,h),orig=await read(r,x,y,w,h,[0,1,2]),re=await openRaster(new File([res.blob],'crop.tif')),b=await read(re,0,0,w,h,[0,1,2]);
let hash=a=>crypto.createHash('sha256').update(Buffer.from(a.buffer,a.byteOffset,a.byteLength)).digest('hex');if(hash(orig)!==hash(b))throw Error('DN mismatch');
if(output)fs.writeFileSync(output,Buffer.from(await res.blob.arrayBuffer()));console.log(JSON.stringify({width:w,height:h,hash:hash(b),mins:res.mins,maxs:res.maxs,checks:await preflight(re),tiepoint:re.fd.ModelTiepoint}));
