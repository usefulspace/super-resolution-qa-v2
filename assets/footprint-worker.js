import { coverage } from './coverage.js';
import { openRaster, preflight } from './raster.js';
import { adaptiveEnvelope, scanValid, makeFootprint, pixelToLonLat } from './footprint.js';

self.onmessage = async ({ data }) => {
  try {
    const { file, shape, props, mode, planning } = data;
    const image = await openRaster(file);
    if (!image.im) throw Error('Select a GeoTIFF file.');
    image.noDataMode = mode;
    const box = data.box || [0, 0, image.w, image.h];
    const [x, y, w, h] = box;
    const meta = { ...props, sourceFilename: file.name, cropPixelWindow: box };
    let last = -1,
      stats = null,
      footprint = null,
      warning = '';
    const info = {
      w: image.w,
      h: image.h,
      n: image.n,
      big: !!image.im.bigTIFF,
      bytes: file.size,
      checks: await preflight(image),
    };
    if(data.adaptive){
      footprint=await adaptiveEnvelope(image,box,meta,v=>{
        const pct=Math.floor(v*100);if(last!==pct){last=pct;self.postMessage({progress:v})}
      });
      const p=footprint.features[0].properties;
      info.estimate={pixels:p.estimatedPixels,areaKm2:p.estimatedAreaKm2,rows:p.sampledRows,gaps:p.internalGapsObserved};
    } else if (planning) {
      const m2=coverage(image).pixelAreaM2;info.estimate={pixels:w*h,areaKm2:m2==null?null:w*h*m2/1e6};
      const rect = [x, y, x + w, y + h];
      const feature = makeFootprint(image, { rects: [rect], pixels: w * h }, {}).features[0];
      feature.properties = {
        sourceFilename: file.name,
        planningOnly: true,validPixels:null,validAreaKm2:null,pixelCountVerified:false,estimatedPixels:w*h,estimatedAreaKm2:info.estimate.areaKm2,
        sceneId: meta.sceneId,
        satellite: meta.satellite,
        acquisitionTime: meta.acquisitionTime,
        footprintMethod: 'bounds-only',
        metadataVerified: false,
      };
      footprint = { type: 'FeatureCollection', features: [feature] };
    } else {
      const result = await scanValid(image, box, shape, true, (v) => {
        const pct = Math.floor(v * 100);
        if (last !== pct) {
          self.postMessage({ progress: v });
          last = pct;
        }
      });
      const { rects, ...summary } = result;
      stats = summary;
      try {
        footprint = makeFootprint(image, result, meta);
      } catch (e) {
        warning = e.message;
      }
    }
    self.postMessage({ result: { stats, footprint, warning, info } });
  } catch (err) {
    self.postMessage({ error: String(err.message || err) });
  }
};
