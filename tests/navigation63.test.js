import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const html=fs.readFileSync('index.html','utf8'),js=fs.readFileSync('assets/studio.js','utf8');
test('Start in Prepare, with coverage and QC inside their own panels',()=>{
 assert.deepEqual([...html.matchAll(/data-tab="([^"]+)"/g)].map(x=>x[1]),['prep','registry','catalog','compare','qc','guide']);
 assert.ok(js.includes("locks();go('prep')"));assert.doesNotMatch(html,/id="home"/);
 for(const [id,ids] of [['qc',['qcHistory6','qcHistoryList6','saved6']],['registry',['recent6','areas6','unique6','summary6','union6']]]){
  const panel=html.split('<section id="'+id+'"')[1].split('</section>')[0];
  for(const key of ids)assert.ok(panel.includes('id="'+key+'"'),key);
 }
 assert.ok(js.includes("indexedDB.open('THEOS6-QC',1)"));
});
test('Latest result per image, error excluded from means and rate',()=>{
 const nodes={},ctx={el:id=>nodes[id]??={},tr:x=>x,metric:(k,v)=>k+'='+v+';',item:()=>'',digits:String,put:()=>assert.fail()};
 vm.runInNewContext(js.slice(js.indexOf('function qualitySummary'),js.indexOf('let refreshTimer')),ctx);
 ctx.qualitySummary([{id:'1',rows:[{name:'A',status:'FAIL',values:[15,1,1]}]},{id:'2',rows:[{name:'A',status:'PASS',values:[1,2,3]},{name:'B',status:'ERROR',values:[90,null,null]}]}]);
 assert.match(nodes.qcHistory6.innerHTML,/Assessed=2;PASS=1;FAIL=0;ERROR=1;Pass rate=100.0%;Mean NIQE=1.000/);
});
