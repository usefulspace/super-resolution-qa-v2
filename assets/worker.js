import { evaluate, loadModel } from './qc.js';
self.onmessage = async ({ data }) => {
  try {
    let model = data.model || null;
    self.postMessage({ type: 'model', sources: model?.sources || {}, available: !!model });
    for (let i = 0; i < data.files.length; i++) {
      self.postMessage({ type: 'progress', i, total: data.files.length, name: data.files[i].name });
      let row = await evaluate(data.files[i], data.settings, model, (ratio,sampling) =>
        self.postMessage({ type: 'inventory', sampling, i, ratio, total: data.files.length, name: data.files[i].name }),
      );
      self.postMessage({ type: 'row', row, i: i + 1, total: data.files.length });
    }
    self.postMessage({ type: 'done' });
  } catch (e) {
    self.postMessage({ type: 'error', message: e.message });
  }
};
