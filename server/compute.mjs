import {parentPort,workerData} from 'node:worker_threads';
import {diskFile} from './disk.mjs';
import {readFileSync} from 'node:fs';
import {evaluate} from '../assets/qc.js';
import {srRun} from '../assets/sr.js';
const {type,path,options:o}=workerData;
try{
 const file=await diskFile(path,o.name);
 if(type==='qc'){
   const model=JSON.parse(readFileSync(new URL('../data/trained.js',import.meta.url),'utf8').trim().replace(/^window.QC_MODELS=/,'').replace(/;$/,''));
   const s=o.settings;
   if(!Array.isArray(s?.thresholds)||s.thresholds.length!==3||!s.thresholds.every(x=>Number.isFinite(x)&&x>=0)||![2,3].includes(s.required)||!Number.isInteger(s.cutoff)||s.cutoff<1||!Array.isArray(s.bands)||!['fast','theos','metadata'].includes(s.noDataMode)&&!/^single:[1-8]$/.test(s.noDataMode))throw Error('Invalid QC configuration');
   const row=await evaluate(file,s,model);
   row.engine='Private CPU · bundled model';
   parentPort.postMessage({row,sources:model.sources});
 }else if(type==='footprint'){
   globalThis.self={postMessage:m=>{if(m.result)parentPort.postMessage(m.result);if(m.error)parentPort.postMessage({error:m.error})}};
   await import('../assets/footprint-worker.js');
   await self.onmessage({data:{...o,file}});
 }else if(type==='sr'){
   const {blob,validPixels}=await srRun(file,o.method,o.model);
   parentPort.postMessage({blob,validPixels});
 }
}catch(e){parentPort.postMessage({error:e.message})}
