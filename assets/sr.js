// SPDX-License-Identifier: MIT
// Shared convolutional filters across bands. Residuals for the four subpixels.
import {openRaster,geoInfo,cropTiff,read} from './raster.js';
import {validRule} from './validity.js';
const srName='THEOS-residual-2x-v1';
export function srValidate(m){
 if(!m||m.architecture!==srName||![8,16].includes(m.bits)||!Number.isInteger(m.bands)||m.bands<1||
 !Number.isFinite(m.scale)||m.scale<1||m.scale>65535||!Array.isArray(m.weights)||m.weights.length!==104||
 !m.weights.every(x=>Number.isFinite(x)&&Math.abs(x)<32))throw Error('Invalid residual ×2 model');
 return m;
}
function srForward(x,w,h,y){
 for(let i=0;i<8;i++){
   let s=0;for(let k=0;k<9;k++)s+=x[k]*w[9*i+k];h[i]=Math.max(s,0);
 }
 for(let p=0;p<4;p++){
   let s=0;for(let i=0;i<8;i++)s+=w[72+p*8+i]*h[i];y[p]=s;
 }
}
function srInput(r){
 const g=geoInfo(r);
 if(!r.im||r.hasInternalMask||g.alpha||!g.format.every(v=>v===1)||![8,16].includes(g.bits[0])||
 !g.bits.every(v=>v===g.bits[0])||r.n>8||r.fd.PhotometricInterpretation===3||
 ![null,0].includes(r.im.getGDALNoData()))throw Error('Use unsigned 8/16-bit TIFF, 1–8 bands, DN 0 or no NoData tag, no alpha, palette or masks.');
 return g.bits[0];
}
function srCoords(f,x,y){
 const t=f.ModelTransformation,p=f.ModelTiepoint,s=f.ModelPixelScale;
 if(t)return [t[0]*x+t[1]*y+t[3],t[4]*x+t[5]*y+t[7]];
 if(p&&s)return [p[3]+s[0]*(x-p[0]),p[4]-s[1]*(y-p[1])];
 return [];
}
function srPair(l,h){
 const a=srInput(l), b=srInput(h);
 if(l.w*2!==h.w||l.h*2!==h.h||l.n!==h.n||a!==b||Math.min(l.w,l.h)<8||
 geoInfo(l).crs!==geoInfo(h).crs)throw Error('Check bands, type and CRS. HR must be exactly twice LR in each axis.');
 for(const [u,v] of [[0,0],[1,0],[0,1],[1,1]]){
  const [r,s]=[l,h].map(t=>{let d=t.geo?.GTRasterTypeGeoKey===2?.5:0;return srCoords(t.fd,t.w*u-d,t.h*v-d)});
  if(r.length!==s.length||r.some((x,i)=>Math.abs(x-s[i])>1e-7))throw Error('Misaligned LR and HR grids');
 }
 return a;
}
export function srPairs(entries){
 const splits={train:new Map(),val:new Map(),test:new Map()},unique=new Map();
 for(const {file,path} of entries){
  const m=path.match(/(?:^|\/)(train|val|test)\/(LR|HR)\/([^/]+)\.tiff?$/i);
  if(!m)continue;
  const split=m[1].toLowerCase(),k=m[3].toLowerCase(),role=m[2].toUpperCase(), pair=splits[split].get(k)||{};
  if(unique.has(k)&&unique.get(k)!==split)throw Error('Scene name repeated between splits: '+k);
  if(pair[role])throw Error('Duplicate '+role+' tile '+k);
  unique.set(k,split);pair[role]=file;splits[split].set(k,pair);
 }
 for(const [s,ps] of Object.entries(splits)){
  if(!ps.size)throw Error('Missing '+s+'/LR and '+s+'/HR GeoTIFF pairs');
  for(const [n,p] of ps)if(!p.LR||!p.HR)throw Error('Unpaired tile '+n);
 }
 return splits;
}
export async function srTrain(entries,progress=()=>{}){
 const sets=srPairs(entries),data={train:[],val:[],test:[]};
 let bits=0,bands=0,seed=47,scale=1;
 const rand=()=>((seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296);
 const seen=new Map();
 for(const [split,items] of Object.entries(sets)){
  if(items.size>100)throw Error('Pilot limit 100 pairs per split');
  for(const {LR,HR} of items.values()){
   let l=await openRaster(LR),h=await openRaster(HR);
   const b=srPair(l,h);
   if(bits&&(b!==bits||l.n!==bands))throw Error('Mixed data types or bands across pairs');
   bits=b;bands=l.n;
   if(h.w*h.h*bands>16e6)throw Error('Use chips ≤ 16 million HR samples each including bands.');
   const channels=Array.from({length:bands},(_,i)=>i);
   const a=await read(l,0,0,l.w,l.h,channels),z=await read(h,0,0,h.w,h.h,channels);
   for(const arr of [a,z]){
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',arr))).join('.');
    if(seen.has(digest)&&seen.get(digest)!==split)throw Error('Repeated image between splits');
    seen.set(digest,split);
   }
   const ok=validRule(l),valid=validRule(h),target=Math.min(4096,Math.ceil(24576/items.size));
   let got=0;
   for(let t=0;t<target*12&&got<target;t++){
    let x=1+Math.floor(rand()*(l.w-2)),y=1+Math.floor(rand()*(l.h-2)),c=Math.floor(rand()*bands);
    const center=a[(y*l.w+x)*bands+c],patch=[],truth=[];
    for(let j=-1;j<=1;j++)for(let i=-1;i<=1;i++){
     const k=(y+j)*l.w+x+i;if(ok(a,k))patch.push(a[k*bands+c]-center);
    }
    for(let p=0;p<4;p++){
      const k=(2*y+(p>>1))*h.w+2*x+(p&1);if(valid(z,k))truth.push(z[k*bands+c]-center);
    }
    if(patch.length!==9||truth.length!==4)continue;
    if(split==='train')scale=Math.max(scale,...patch.map(Math.abs),...truth.map(Math.abs));
    data[split].push([patch,truth]);got++;
   }
   if(got<32)throw Error('Too few valid examples in '+LR.name);
   progress(split+' · '+LR.name);
  }
 }
 for(const items of Object.values(data))for(const pair of items)for(const v of pair)for(let i=0;i<v.length;i++)v[i]/=scale;
 let w=Array.from({length:104},()=>.48*(rand()-.5)),step=0,epoch=0,best=Infinity,weights;
 const m=new Float64Array(104),v=m.slice(),grad=m.slice(),h=new Float64Array(8),out=new Float64Array(4);
 const rmse=(items,nearest=false)=>{
   let loss=0;
   for(const [x,y] of items){
    srForward(x,w,h,out);for(let p=0;p<4;p++)loss+=((nearest?0:out[p])-y[p])**2;
   }
   return scale*Math.sqrt(loss/(4*items.length));
 };
 for(let e=1;e<=18;e++){
  for(let k=0;k<data.train.length;k+=32){
   grad.fill(0);
   for(let t=k;t<Math.min(k+32,data.train.length);t++){
    const [x,y]=data.train[t];srForward(x,w,h,out);
    for(let i=0;i<8;i++){
     if(h[i]<=0)continue;
     let dh=0;
     for(let j=0;j<4;j++){
      const p=72+j*8+i,err=(out[j]-y[j])/32;
      grad[p]+=err*h[i];dh+=err*w[p];
     }
     for(let q=0;q<9;q++)grad[9*i+q]+=dh*x[q];
    }
   }
   step++;
   for(let p=0;p<104;p++){
    m[p]=.9*m[p]+.1*grad[p];v[p]=.999*v[p]+.001*grad[p]**2;
    w[p]-=.004*(m[p]/(1-.9**step))/(Math.sqrt(v[p]/(1-.999**step))+1e-8);
   }
  }
  const score=rmse(data.val);
  if(score<best){best=score;weights=w.slice();epoch=e}
  progress('Epoch '+e+'/18 · validation RMSE '+score.toFixed(4));
 }
 w=weights;
 return srValidate({architecture:srName,bits,bands,scale,weights,epoch,validationRMSE:best,testRMSE:rmse(data.test),
 nearestRMSE:rmse(data.test,true),seed:47,patches:Object.fromEntries(Object.keys(data).map(k=>[k,data[k].length]))});
}
export function srGrid(r){
 const fd={...r.fd},d=r.geo?.GTRasterTypeGeoKey===2?.5:0;
 if(fd.ModelTransformation){
  const t=Array.from(fd.ModelTransformation);
  for(let i=0;i<16;i+=4){t[i]/=2;t[i+1]/=2;t[i+3]-=(t[i]+t[i+1])*d}
  fd.ModelTransformation=t;
 }else if(fd.ModelPixelScale&&fd.ModelTiepoint){
  fd.ModelPixelScale=Array.from(fd.ModelPixelScale,(x,i)=>i<2?x/2:x);
  fd.ModelTiepoint=Array.from(fd.ModelTiepoint,(x,i)=>i%6<2?2*x+d:x);
 }
 return fd;
}
export async function srRun(file,method,model,progress=()=>{}){
 if(!['cubic','lanczos','cnn'].includes(method))throw Error('Unknown SR method');
 const r=await openRaster(file),bits=srInput(r),bands=r.n,w=r.w,h=r.h;
 if(w*h*4*bands*bits/8>256*1024**2)throw Error('Research output exceeds 256 MiB. Use a smaller crop.');
 if(method==='cnn'&&(srValidate(model).bands!==bands||model.bits!==bits))throw Error('Model bands or bit depth do not match source');
 const kernel=method==='lanczos'?(t)=>t===0?1:t>=3?0:3*Math.sin(Math.PI*t)*Math.sin(Math.PI*t/3)/(Math.PI*t)**2:
 (t)=>t<=1?1.5*t**3-2.5*t*t+1:t<2?-.5*t**3+2.5*t*t-4*t+2:0;
 const ok=validRule(r),samples=Array.from({length:bands},(_,i)=>i),high=2**bits-1,
 patch=new Float64Array(9),hidden=new Float64Array(8),out=new Float64Array(4);
 const radius=method==='lanczos'?3:method==='cubic'?2:1,side=2*radius+1,
 coeff=Array.from({length:4},(_,p)=>Array.from({length:side*side},(_,q)=>kernel(Math.abs(q%side-radius-((p%2)*.5-.25)))*kernel(Math.abs(Math.floor(q/side)-radius-(Math.floor(p/2)*.5-.25)))));
 const virtual={...r,w:2*w,h:2*h,fd:srGrid(r),im:{getGDALNoData:()=>r.im.getGDALNoData(),
 readRasters:async({window:[x0,y0,x1,y1]})=>{
  const start=Math.max(0,Math.floor(y0/2)-radius),end=Math.min(h,Math.ceil(y1/2)+radius);
  const a=await read(r,0,start,w,end-start,samples);
  const result=new (bits===8?Uint8Array:Uint16Array)((x1-x0)*(y1-y0)*bands);
  const ids=new Int32Array(side*side);
  for(let y=Math.floor(y0/2);y<Math.ceil(y1/2);y++)for(let x=0;x<w;x++){
   const idx=(y-start)*w+x;
   if(!ok(a,idx))continue;
   for(let j=-radius,k=0;j<=radius;j++)for(let i=-radius;i<=radius;i++,k++){
    const q=(Math.max(0,Math.min(h-1,y+j))-start)*w+Math.max(0,Math.min(w-1,x+i));
    ids[k]=ok(a,q)?q:idx;
   }
   for(let c=0;c<bands;c++){
    const center=a[idx*bands+c];
    if(method==='cnn'){
     for(let k=0;k<9;k++)patch[k]=(a[ids[k]*bands+c]-center)/model.scale;
     srForward(patch,model.weights,hidden,out);
     for(let p=0;p<4;p++)out[p]=center+model.scale*out[p];
    }else{
     for(let p=0;p<4;p++){
      let s=0,t=0;
      for(let k=0;k<ids.length;k++){s+=a[ids[k]*bands+c]*coeff[p][k];t+=coeff[p][k]}
      out[p]=s/t;
     }
    }
    for(let p=0;p<4;p++){
     const yy=y*2+(p>>1);if(yy<y0||yy>=y1)continue;
     const off=((yy-y0)*w*2+2*x+(p&1))*bands;
     result[off+c]=Math.min(high,Math.max(0,Math.round(out[p])));
     if(c===bands-1&& !ok(result,off/bands))for(let u=0;u<bands;u++)result[off+u]=a[idx*bands+u];
    }
   }
  }
  return result;
 }}};
 return cropTiff(virtual,0,0,w*2,h*2,progress);
}
