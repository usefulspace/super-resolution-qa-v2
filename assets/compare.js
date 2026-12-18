import {openRaster,previewRaster,read} from './raster.js';
import {previewRanges,renderPreview,visibleDetail,compareTransform} from './viewer.js';
export function initComparison(){
 const el=id=>document.getElementById(id),c=el('compareCanvas'),ctx=c.getContext('2d'),items={},seq={},t=(e,h)=>el('lang').value==='TH'?h:e;
 let zoom=1,dx=0,dy=0,drag=null,version=0,timer=null,busy=false,pending=false;
 const transform=item=>compareTransform(c.width,c.height,item.r.w,item.r.h,zoom,dx,dy);
 const fit=()=>{zoom=1;dx=dy=0;refresh()};
 function draw(){
  const W=c.width,H=c.height,split=+el('compareSplit').value/100*W;ctx.fillStyle='#071521';ctx.fillRect(0,0,W,H);
  for(const [key,start,end] of [['before',0,split],['after',split,W]]){
   const item=items[key];if(!item)continue;let {s,tx,ty}=transform(item);
   ctx.save();ctx.beginPath();ctx.rect(start,0,end-start,H);ctx.clip();
   ctx.imageSmoothingEnabled=s<1;ctx.drawImage(item.canvas,tx,ty,item.r.w*s,item.r.h*s);
   if(item.detail){let d=item.detail;ctx.imageSmoothingEnabled=s<1;ctx.drawImage(d.canvas,tx+d.x*s,ty+d.y*s,d.w*s,d.h*s)}
   ctx.restore();
  }
  ctx.strokeStyle='#64e3ff';ctx.lineWidth=3;ctx.beginPath();ctx.moveTo(split,0);ctx.lineTo(split,H);ctx.stroke();ctx.fillStyle='#64e3ff';ctx.beginPath();ctx.arc(split,H/2,18,0,Math.PI*2);ctx.fill();ctx.fillStyle='#071521';ctx.font='bold 22px sans-serif';ctx.textAlign='center';ctx.fillText('↔',split,H/2+7);
  ctx.font='bold 22px sans-serif';ctx.textAlign='left';ctx.fillStyle='#071521cc';ctx.fillRect(15,15,150,42);ctx.fillRect(W-165,15,150,42);ctx.fillStyle='#fff';ctx.fillText(t('Before','ก่อน SR'),29,43);ctx.fillText(t('After','หลัง SR'),W-151,43);
  el('compareZoom').textContent=Math.round(zoom*100)+'%';
  el('compareDetail').textContent=['before','after'].filter(k=>items[k]).map(k=>{let it=items[k],label=k==='before'?t('Before','ก่อน SR'):t('After','หลัง SR'),hit=it.detail?.version===version;return label+': '+(it.outside===version?t('Outside image','นอกขอบภาพ'):it.failed===version?t('Detail read failed','อ่านรายละเอียดไม่สำเร็จ'):hit?(it.detail.pw===it.detail.w&&it.detail.ph===it.detail.h?t('Native pixels','พิกเซลต้นฉบับ'):t('Source detail','รายละเอียดต้นฉบับ')):t('Preview / loading detail','ภาพย่อ / กำลังอ่านรายละเอียด'))}).join(' · ');el('saveBefore').disabled=!items.before;el('saveAfter').disabled=!items.after;el('saveSplit').disabled=!items.before||!items.after;
 }
 function refresh(){
  version++;draw();clearTimeout(timer);timer=setTimeout(()=>{pending=true;loadDetail()},100);
 }
 // A single read queue prevents runaway TIFF/bitmap decompression while panning.
 async function loadDetail(){
  if(busy)return;busy=true;
  try{while(pending){pending=false;let v=version;
   for(const key of ['before','after']){
    const item=items[key];if(!item||v!==version)continue;
    let q=visibleDetail(c.width,c.height,item.r.w,item.r.h,transform(item));if(!q){item.outside=v;draw();continue}
    try{
     const raw=await read(item.r,q.x,q.y,q.w,q.h,item.bands,q.pw,q.ph);
     if(v!==version||items[key]!==item)continue;
     const tile=document.createElement('canvas');tile.width=q.pw;tile.height=q.ph;
     tile.getContext('2d').putImageData(new ImageData(renderPreview(raw,item.bands.length,item.ranges,1.25,0,item.nd),q.pw,q.ph),0,0);
     item.detail={...q,canvas:tile,version:v};item.failed=null;draw();
    }catch(e){if(v===version&&items[key]===item){item.failed=v;draw()}}
   }
  }}finally{busy=false}
 }
 function status(){
  if(!items.before||!items.after){el('compareStatus').textContent=t('Select both images of the same scene.','เลือกภาพทั้งสองของพื้นที่เดียวกัน');return}
  el('compareStatus').textContent=t('Normalized visual comparison, not automatically co-registered. Confirm matching coverage, orientation and alignment; contrast is stretched independently.','เปรียบเทียบเชิงภาพโดยไม่ได้จัดแนวพิกัดอัตโนมัติ โปรดยืนยันพื้นที่ ทิศทางและตำแหน่งตรงกัน ปรับคอนทราสต์แยกแต่ละภาพ');
 }
 for(const key of ['before','after']){
  el(key+'File').onchange=async()=>{
   const f=el(key+'File').files[0];if(!f)return;let token=seq[key]=(seq[key]||0)+1;items[key]?.r.bitmap?.close();delete items[key];refresh();status();el(key+'Info').textContent=t('Loading…','กำลังโหลด…');let r;
   try{r=await openRaster(f);let ratio=Math.min(1,2048/Math.max(r.w,r.h)),w=Math.max(1,Math.round(r.w*ratio)),h=Math.max(1,Math.round(r.h*ratio)),bands=r.n>=3?[0,1,2]:[0],raw=await previewRaster(r,bands,w,h),nd=r.im?.getGDALNoData()??null,canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
    let ranges=previewRanges(raw,bands.length,nd,2);canvas.getContext('2d').putImageData(new ImageData(renderPreview(raw,bands.length,ranges,1.25,0,nd),w,h),0,0);if(seq[key]!==token)return;items[key]={canvas,name:f.name,r,bands,nd,ranges};el(key+'Info').textContent=f.name+' · '+r.w+' × '+r.h+' px';fit();status();
   }catch(e){if(seq[key]===token){el(key+'Info').textContent=e.message;status()}}finally{if(items[key]?.r!==r)r?.bitmap?.close()}
  }
 }
 function setZoom(k,x=c.width/2,y=c.height/2){let next=Math.max(1,Math.min(48,zoom*k)),ratio=next/zoom;dx=(dx-(x-c.width/2))*ratio+x-c.width/2;dy=(dy-(y-c.height/2))*ratio+y-c.height/2;zoom=next;if(zoom===1)dx=dy=0;refresh()}
 el('compareMinus').onclick=()=>setZoom(1/1.4);el('comparePlus').onclick=()=>setZoom(1.4);el('compareFit').onclick=fit;el('compareSplit').oninput=draw;
 c.onwheel=e=>{e.preventDefault();setZoom(e.deltaY<0?1.15:1/1.15,...pos(e))};
 const pos=e=>{const b=c.getBoundingClientRect();return [(e.clientX-b.left)*c.width/b.width,(e.clientY-b.top)*c.height/b.height]};
 c.onpointerdown=e=>{c.setPointerCapture(e.pointerId);drag={pan:e.shiftKey,p:pos(e)};if(!drag.pan){el('compareSplit').value=Math.max(0,Math.min(100,drag.p[0]/c.width*100));draw()}};
 c.onpointermove=e=>{if(!drag)return;let p=pos(e);if(drag.pan){dx+=p[0]-drag.p[0];dy+=p[1]-drag.p[1]}else el('compareSplit').value=Math.max(0,Math.min(100,p[0]/c.width*100));drag.p=p;if(drag.pan)refresh();else draw()};
 c.onpointerup=c.onpointercancel=()=>drag=null;
 function save(canvas,name){if(!canvas)return;const format=el('compareFormat').value;let out=document.createElement('canvas');out.width=canvas.width;out.height=canvas.height;let g=out.getContext('2d');g.fillStyle='#071521';g.fillRect(0,0,out.width,out.height);g.drawImage(canvas,0,0);out.toBlob(blob=>{if(!blob)return;let url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=name+'.'+(format==='jpeg'?'jpg':'png');a.click();setTimeout(()=>URL.revokeObjectURL(url),2000)},'image/'+format,.95)}
 el('saveBefore').onclick=()=>save(items.before?.canvas,'Before_'+items.before?.name.replace(/\.[^.]+$/,''));el('saveAfter').onclick=()=>save(items.after?.canvas,'After_'+items.after?.name.replace(/\.[^.]+$/,''));el('saveSplit').onclick=()=>save(c,'THEOS_SR_Before_After');
 el('lang').addEventListener('change',()=>{draw();status()});
 new ResizeObserver(()=>{let b=c.getBoundingClientRect();if(!b.width||!b.height)return;const d=Math.min(2,window.devicePixelRatio||1,Math.sqrt(4e6/(b.width*b.height))),w=Math.round(b.width*d),h=Math.round(b.height*d);if(w===c.width&&h===c.height)return;dx*=w/c.width;dy*=h/c.height;c.width=w;c.height=h;refresh()}).observe(c);draw();status();
}
