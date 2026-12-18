// Preview rendering only: source DN never modified.
export function previewRanges(a,n,nodata=null,percent=2){
 let lists=Array.from({length:n},()=>[]),step=Math.max(1,Math.floor(a.length/n/120000));
 for(let i=0;i<a.length/n;i+=step){let allZero=true,allNoData=nodata!=null;for(let j=0;j<n;j++){let v=a[i*n+j];if(v!==0)allZero=false;if(v!==nodata)allNoData=false}if(allZero||allNoData)continue;for(let j=0;j<n;j++){let v=a[i*n+j];if(Number.isFinite(v))lists[j].push(v)}}
 return lists.map(v=>{v.sort((a,b)=>a-b);if(!v.length)return [0,1];let lo=v[Math.floor((v.length-1)*percent/100)],hi=v[Math.floor((v.length-1)*(100-percent)/100)];return [lo,hi>lo?hi:lo+1]})
}
export function renderPreview(a,n,ranges,gamma=1,brightness=0,nodata=null){let out=new Uint8ClampedArray(a.length/n*4);for(let i=0;i<a.length/n;i++){let allZero=true,allNoData=nodata!=null;for(let j=0;j<n;j++){if(a[i*n+j]!==0)allZero=false;if(a[i*n+j]!==nodata)allNoData=false}for(let j=0;j<3;j++){let k=n===1?0:j,v=a[i*n+k],range=ranges[k],x=Math.max(0,Math.min(1,(v-range[0])/(range[1]-range[0])));out[i*4+j]=allZero||allNoData||!Number.isFinite(v)?0:255*Math.max(0,Math.min(1,Math.pow(x,1/gamma)+brightness/100))}out[i*4+3]=255}return out}
export function viewTransform(W,H,w,h,zoom,cx,cy){let s=Math.min(W/w,H/h)*zoom;return {s,tx:W/2-cx*s,ty:H/2-cy*s}}
export function imagePoint(px,py,tr,w,h){return [Math.max(0,Math.min(w,(px-tr.tx)/tr.s)),Math.max(0,Math.min(h,(py-tr.ty)/tr.s))]}
export function zoomAround(view,next,px,py,W,H,w,h){let t=viewTransform(W,H,w,h,view.zoom,view.cx,view.cy),[x,y]=imagePoint(px,py,t,w,h),s=Math.min(W/w,H/h)*next;return {zoom:next,cx:Math.max(0,Math.min(w,x-(px-W/2)/s)),cy:Math.max(0,Math.min(h,y-(py-H/2)/s))}}

// Visible source window and bounded screen-resolution read. At >=1 canvas pixel
// per source pixel, never resample: all visible source pixels are requested.
export function visibleDetail(W,H,w,h,{s,tx,ty}){
 if(![W,H,w,h,s,tx,ty].every(Number.isFinite)||s<=0)return null;
 const x=Math.max(0,Math.floor(-tx/s)),y=Math.max(0,Math.floor(-ty/s));
 const right=Math.min(w,Math.ceil((W-tx)/s)),bottom=Math.min(h,Math.ceil((H-ty)/s));
 const aw=right-x,ah=bottom-y;if(aw<=0||ah<=0)return null;
 return {x,y,w:aw,h:ah,pw:Math.min(aw,Math.max(1,Math.ceil(aw*s))),ph:Math.min(ah,Math.max(1,Math.ceil(ah*s)))};
}
export function compareTransform(W,H,w,h,zoom,dx,dy){
 const s=Math.min(W/w,H/h)*zoom;
 return {s,tx:(W-w*s)/2+dx,ty:(H-h*s)/2+dy};
}
