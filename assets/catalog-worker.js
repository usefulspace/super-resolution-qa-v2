// One worker per TIFF. Main thread authorizes reads and owns cancellation.
import { catalogRaster } from './catalog-preview.js';
let seq=0;const replies=new Map();
function read(start, end) {
  return new Promise((resolve) => {
    const id=++seq;replies.set(id,resolve);
    self.postMessage({ type: 'read', id, start, end });
  });
}
self.onmessage = async ({ data }) => {
  if (data.type === 'bytes') {
    const resolve=replies.get(data.id);replies.delete(data.id);resolve?.(data.blob);
    return;
  }
  try {
    const result = await catalogRaster(data.size, read, data.explicit);
    self.postMessage({ type: 'ready', ...result }, [result.rgba.buffer]);
  } catch (error) {
    self.postMessage({ type: 'error', message: error.message });
  }
};
