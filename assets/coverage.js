// Nominal raster grid area; not a polygon union or NoData-excluded footprint.
export function coverage(r){
 const pixels=Number.isSafeInteger(r.w*r.h)&&r.w>0&&r.h>0?r.w*r.h:null;
 const f=r.fd||{},g=r.geo||{},epsg=g.ProjectedCSTypeGeoKey,unit=g.ProjLinearUnitsGeoKey;
 const utm=(epsg>=32601&&epsg<=32660)||(epsg>=32701&&epsg<=32760);
 const metre=g.GTModelTypeGeoKey===1&&(unit===9001||(!unit&&utm));
 const t=f.ModelTransformation,s=f.ModelPixelScale;
 const cell=t?.length>=16?Math.abs(t[0]*t[5]-t[1]*t[4]):s?.length>=2&&f.ModelTiepoint?Math.abs(s[0]*s[1]):null;
 const ok=metre&&Number.isFinite(cell)&&cell>0&&pixels!==null;
 return {pixels,areaKm2:ok?pixels*cell/1e6:null,pixelAreaM2:ok?cell:null,crs:epsg||g.GeographicTypeGeoKey||null};
}
export function coverageTotals(rows){
 const p=rows.filter(r=>Number.isFinite(r.pixels)),a=rows.filter(r=>Number.isFinite(r.areaKm2));
 return {pixels:p.reduce((s,r)=>s+r.pixels,0),pixelKnown:p.length,areaKm2:a.reduce((s,r)=>s+r.areaKm2,0),areaKnown:a.length,count:rows.length};
}

// Count the union of evaluated pixel windows within each raster; never double-count overlapping windows.
export function assessedPixels(row){
 if(Object.hasOwn(row,"evaluatedValidPixels"))return row.evaluatedValidPixels;
 const a=(row.samples||[]).filter(s=>[s.x,s.y,s.w,s.h].every(Number.isFinite)&&s.w>0&&s.h>0);
 if(!a.length)return null;
 const xs=[...new Set(a.flatMap(s=>[s.x,s.x+s.w]))].sort((a,b)=>a-b);let total=0;
 for(let i=1;i<xs.length;i++){let left=xs[i-1],right=xs[i],ys=a.filter(s=>s.x<right&&s.x+s.w>left).map(s=>[s.y,s.y+s.h]).sort((a,b)=>a[0]-b[0]);let end=-Infinity,len=0;for(let [y,z] of ys){len+=Math.max(0,z-Math.max(y,end));end=Math.max(end,z)}total+=(right-left)*len}
 return total;
}
export function assessedCoverageTotals(rows){
 return coverageTotals(rows.map(r=>{let pixels=assessedPixels(r);return {pixels,areaKm2:Number.isFinite(pixels)&&Number.isFinite(r.pixelAreaM2)?pixels*r.pixelAreaM2/1e6:null}}));
}
