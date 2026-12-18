// Original raster pixel coordinates, evaluated at pixel centres.
export function shapeBounds(s){
 if(s.type==='aoi')return s.bounds.slice();
 let p=s.type==='circle'?[[s.cx-s.radius,s.cy-s.radius],[s.cx+s.radius,s.cy+s.radius]]:s.points;
 let xs=p.map(v=>v[0]),ys=p.map(v=>v[1]),x=Math.floor(Math.min(...xs)),y=Math.floor(Math.min(...ys)),xe=Math.ceil(Math.max(...xs)),ye=Math.ceil(Math.max(...ys));return [x,y,xe-x,ye-y];
}
export function shapeArea(s){
 if(s.type==='aoi')return null; // imported union area is only counted during mask export
 if(s.type==='circle')return Math.PI*s.radius*s.radius;
 return Math.abs(s.points.reduce((a,p,i)=>{let q=s.points[(i+1)%s.points.length];return a+p[0]*q[1]-p[1]*q[0]},0))/2;
}
const aoiScanCache=new WeakMap();
function aoiIntervals(s,y){let cache=aoiScanCache.get(s);if(cache?.y===y)return cache.intervals;let intervals=[];for(const poly of s.polygons){let cross=[];for(const r of poly)for(let i=0,j=r.length-1;i<r.length;j=i++){let [a,b]=r[i],[c,d]=r[j];if((b>y)!==(d>y))cross.push((c-a)*(y-b)/(d-b)+a)}cross.sort((a,b)=>a-b);for(let i=0;i+1<cross.length;i+=2)intervals.push([cross[i],cross[i+1]])}intervals.sort((a,b)=>a[0]-b[0]);let merged=[];for(const v of intervals){let last=merged.at(-1);if(last&&v[0]<=last[1])last[1]=Math.max(last[1],v[1]);else merged.push(v)}aoiScanCache.set(s,{y,intervals:merged});return merged}
export function aoiHasPixels(s){let [x,y,w,h]=s.bounds;for(let row=y;row<y+h;row++){if(aoiIntervals(s,row+.5).some(([a,b])=>Math.max(x,Math.ceil(a-.5))<Math.min(x+w,Math.ceil(b-.5))))return true}return false}
export function shapeContains(s,x,y){
 if(s.type==='aoi'){const a=aoiIntervals(s,y);let l=0,h=a.length;while(l<h){let m=(l+h)>>1;if(a[m][1]<=x)l=m+1;else h=m}return l<a.length&&a[l][0]<=x&&x<a[l][1]}
 if(s.type==='circle')return (x-s.cx)**2+(y-s.cy)**2<=s.radius**2;
 let inside=false,p=s.points;for(let i=0,j=p.length-1;i<p.length;j=i++){let [a,b]=p[i],[c,d]=p[j];if((b>y)!==(d>y)&&x<(c-a)*(y-b)/(d-b)+a)inside=!inside}return inside;
}
export function validPolygon(p){
 if(p.length<3||p.length>500||p.some(v=>!v.every(Number.isFinite))||new Set(p.map(v=>v.join(','))).size!==p.length||shapeArea({type:'polygon',points:p})<=0)return false;
 const orient=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
 const on=(a,b,c)=>Math.min(a[0],b[0])<=c[0]&&c[0]<=Math.max(a[0],b[0])&&Math.min(a[1],b[1])<=c[1]&&c[1]<=Math.max(a[1],b[1]);
 for(let i=0;i<p.length;i++)for(let j=i+1;j<p.length;j++){if(j===i+1||(i===0&&j===p.length-1))continue;let a=p[i],b=p[(i+1)%p.length],c=p[j],d=p[(j+1)%p.length],u=orient(a,b,c),v=orient(a,b,d),w=orient(c,d,a),z=orient(c,d,b);if((u*v<0&&w*z<0)||(!u&&on(a,b,c))||(!v&&on(a,b,d))||(!w&&on(c,d,a))||(!z&&on(c,d,b)))return false}return true;
}
