// One worker per TIFF. Main thread authorizes reads and owns cancellation.
import { catalogRaster } from './catalog-preview.js';
let deliver;
function read(start, end) {
  return new Promise((resolve) => {
    deliver = resolve;
    self.postMessage({ type: 'read', start, end });
  });
}
self.onmessage = async ({ data }) => {
  if (data.type === 'bytes') {
    deliver(data.blob);
    return;
  }
  try {
    const result = await catalogRaster(data.size, read, data.explicit);
    self.postMessage({ type: 'ready', ...result }, [result.rgba.buffer]);
  } catch (error) {
    self.postMessage({ type: 'error', message: error.message });
  }
};
