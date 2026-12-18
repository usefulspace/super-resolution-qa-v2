import {openRaster,previewRaster} from './raster.js';
import {previewRanges,renderPreview} from './viewer.js';
export const quicklookSizes={compact:22,standard:30,large:36};
export function quicklookDimensions(w,h,max=480){
 if(!Number.isFinite(w)||!Number.isFinite(h)||w<=0||h<=0)throw Error('Invalid image dimensions');
 let scale=Math.min(1,max/Math.max(w,h));return [Math.max(1,Math.round(w*scale)),Math.max(1,Math.round(h*scale))];
}
// Use the exact assessed File, not a filename lookup or a generated substitute.
export async function createQuicklook(file,row){
 let raster;
 try{
  raster=await openRaster(file);
  if(raster.w!==row.w||raster.h!==row.h)throw Error('Source dimensions do not match QC row');
  const bands=raster.n===1?[0]:row.settings.bands.map(x=>x-1);
  if(![1,3].includes(bands.length)||bands.some(b=>!Number.isInteger(b)||b<0||b>=raster.n)||new Set(bands).size!==bands.length)throw Error('Invalid assessed bands');
  const [w,h]=quicklookDimensions(raster.w,raster.h),raw=await previewRaster(raster,bands,w,h),nd=raster.im?.getGDALNoData()??null;
  const canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
  const rgba=renderPreview(raw,bands.length,previewRanges(raw,bands.length,nd,2),1.25,0,nd);
  canvas.getContext('2d').putImageData(new ImageData(rgba,w,h),0,0);
  const data=canvas.toDataURL('image/jpeg',0.82);
  if(!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(data))throw Error('Quicklook JPEG encoding failed');
  return data;
 }finally{raster?.bitmap?.close()}
}
