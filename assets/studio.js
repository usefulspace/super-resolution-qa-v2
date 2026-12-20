(() => {
 const el=$, go=id=>document.querySelector('.tab[data-tab="'+id+'"]').click();
 const put=(id,v)=>el(id).textContent=String(v??'');
 const digits=v=>Number.isFinite(v)?v.toLocaleString('en-US',{maximumFractionDigits:6}):'—';
 const time=x=>x&&Number.isFinite(Date.parse(x))?new Date(x).toISOString().slice(0,16).replace('T',' ')+' UTC':'—';
 const metric=(k,v,n='')=>'<div>'+esc(k)+'<strong>'+esc(String(v))+'</strong><small>'+esc(n)+'</small></div>';
 const item=(h,p,a='')=>'<div class="mini6"><div><b>'+esc(h)+'</b><small>'+esc(p)+'</small></div>'+a+'</div>';
 const empty=s=>'<p class="muted">'+esc(s)+'</p>';
 for(const b of document.querySelectorAll('[data-goto]'))b.onclick=()=>go(b.dataset.goto);
 el('covRollup').ontoggle=()=>{if(el('covRollup').open)summary()};
 let unionKey='',task=null;
 const complete=r=>['Pending QC','QC Passed','QC Failed'].includes(r.props.status);
 function summary(){

   const s=window.studioRegistry.snapshot(),recs=s.list,done=recs.filter(complete);
   const ids=ls=>new Set(ls.map(r=>s.productKey(r))).size;
   const images=ls=>new Set(ls.filter(r=>r.props.sceneId).map(r=>[r.props.satellite,r.props.sceneId,r.props.acquisitionTime].join('|'))).size;
   const total=ls=>ls.reduce((sum,x)=>sum+(Number.isFinite(x.props.validAreaKm2)?x.props.validAreaKm2:0),0);
   const label=tr('Source scenes','ฉากต้นฉบับ'),short=tr('Registry jobs','งานในทะเบียน'),product=tr('Processed products','ผลิตภัณฑ์ที่ทำแล้ว');
   put('regCount',label+' '+images(s.shown)+' / '+images(recs)+'　·　'+short+' '+s.shown.length+' / '+recs.length+'　·　'+product+' '+ids(s.shown.filter(complete))+' / '+ids(done));
   if(!el('covRollup').open&&!task)return;
   put('fresh',s.live?tr('Verified','ตรวจล่าสุด')+' · '+time(s.updated):tr('Online data unverified','ยังไม่ยืนยันข้อมูลออนไลน์'));
   el('summary6').innerHTML=metric(label,images(recs),short+' · '+recs.length)+
     metric(product,ids(done),tr('Known sum','พื้นที่ทราบค่า')+' · '+digits(total(done))+' km²')+
     metric(tr('QC passed','ผ่าน QC'),done.filter(r=>r.props.status==='QC Passed').length,tr('Pending QC','รอตรวจ')+' · '+done.filter(r=>r.props.status==='Pending QC').length)+
     metric('Archive TIFF',s.updated?s.assets.length:'—',tr('Downloadable jobs','งานที่ดาวน์โหลดได้')+' · '+(s.updated?recs.filter(s.canDownload).length:'—'));
   const list=recs.slice().sort((a,b)=>(Date.parse(b.props.updatedAt)||0)-(Date.parse(a.props.updatedAt)||0)).slice(0,5);
   el('recent6').innerHTML=list.map((r,i)=>item(r.props.sceneId||r.job,(r.props.status||'—')+' · '+time(r.props.acquisitionTime)+' · '+digits(r.props.validAreaKm2)+' km²','<button class="secondary" data-rec="'+i+'">'+tr('Map','แผนที่')+'</button>')).join('')||empty(tr('Import a registry in Coverage or connect Drive to load your jobs.','นำเข้าทะเบียนในหน้าตรวจพื้นที่ หรือเชื่อมต่อ Drive'));
   for(const b of el('recent6').querySelectorAll('button'))b.onclick=()=>window.studioRegistry.select(list[b.dataset.rec].job);
   el('areas6').innerHTML=['Reserved','Processing','Pending QC','QC Passed','QC Failed'].map(k=>{
     let group=recs.filter(x=>x.props.status===k);
     if(!group.length)return '';
     const missing=group.filter(x=>!Number.isFinite(x.props.validAreaKm2)).length;
     return item(k,group.length+' '+tr('jobs','งาน')+(missing?' · '+missing+' '+tr('areas unknown','งานไม่ทราบพื้นที่'):''),'<span>'+digits(total(group))+' km²</span>');
   }).join('')||empty(tr('No registered work in this view.','ไม่มีงานที่ลงทะเบียน'));
   const key=JSON.stringify(done.map(x=>[x.job,x.props.updatedAt,x.props.validAreaKm2,s.updated]));
   if(key!==unionKey){unionKey=key;task?.terminate();task=null;put('unique6','')}
   el('union6').disabled=!done.length||!!task;
 }
 el('union6').onclick=()=>{
   const fs=window.studioRegistry.snapshot().list.filter(complete).flatMap(x=>x.features);
   if(!fs.length||task)return;
   const url=URL.createObjectURL(new Blob([window.AREA_SOURCE],{type:'text/javascript'}));
   task=new Worker(url);URL.revokeObjectURL(url);el('union6').disabled=true;put('unique6','…');
   const finish=v=>{put('unique6',v);task?.terminate();task=null;el('union6').disabled=false};
   task.onmessage=({data})=>finish(data.error||'≈ '+digits(data.value?.area)+' km²');
   task.onerror=e=>finish(e.message);task.postMessage({summary:true,features:fs});
 };
 const storeOp=(op,record)=>new Promise((ok,fail)=>{
   const req=indexedDB.open('THEOS6-QC',1);
   req.onupgradeneeded=()=>req.result.createObjectStore('batches',{keyPath:'id'});
   req.onerror=()=>fail(req.error);
   req.onsuccess=()=>{
     const db=req.result,tx=db.transaction('batches',op==='getAll'?'readonly':'readwrite');
     const coll=tx.objectStore('batches'),res=op==='getAll'?coll.getAll():coll[op](record);
     tx.oncomplete=()=>{db.close();ok(res.result)};tx.onabort=()=>{db.close();fail(tx.error)};
   };
 });
 function qualitySummary(batches){
   try{
     const latest=new Map();
     for(const b of [...batches].sort((a,b)=>String(a.id).localeCompare(String(b.id))))for(const r of b.rows){const key=r.fileKey||r.name;latest.delete(key);latest.set(key,r)}
     const list=[...latest.values()], valid=list.filter(r=>['PASS','FAIL'].includes(r.status));
     const rate=valid.length?(100*valid.filter(r=>r.status==='PASS').length/valid.length).toFixed(1)+'%':'—';
     el('qcHistory6').innerHTML=metric(tr('Assessed','ภาพทั้งหมด'),list.length)+
       ['PASS','FAIL','ERROR'].map(k=>metric(k,list.filter(r=>r.status===k).length)).join('')+
       metric(tr('Pass rate','อัตราผ่าน'),rate)+['NIQE','BRISQUE','PIQE'].map((k,i)=>{
         const scores=valid.map(r=>r.values?.[i]).filter(Number.isFinite);
         return metric(tr('Mean ','เฉลี่ย ')+k,scores.length?(scores.reduce((a,b)=>a+b,0)/scores.length).toFixed(3):'—');
       }).join('');
     el('qcHistoryList6').innerHTML=list.slice(-10).reverse().map(r=>item(r.name,r.status+' · '+(r.values||[]).map(digits).join(' / '))).join('');
   }catch(e){put('qcHistoryList6','Local history unavailable: '+e.message)}
 }
 let refreshTimer;
 window.saveQualityAuto=async(row,file,settings,src)=>{
   try{
     const id=new Date().toISOString()+'-'+Math.random().toString(36).slice(2);
     const record={...row,fileKey:JSON.stringify([file?.name,file?.size,file?.lastModified])};
     await storeOp('put',{id,rows:[record],sources:src,fields:Object.fromEntries(fields().map(x=>[x.id,x.type==='checkbox'?x.checked:x.value])),title:row.name});
     clearTimeout(refreshTimer);refreshTimer=setTimeout(()=>{if(!el('qc').hidden)history()},300);
   }catch(e){put('reportLog6','Auto-save failed: '+e.message)}
 };
 const fields=()=>[...document.querySelectorAll('#qc [id^=report],#advice')].filter(x=>x.matches('input,select,textarea'));
 let saving=false;
 async function history(){
  try{
    const list=(await storeOp('getAll')).reverse();qualitySummary(list);
    el('saved6').innerHTML=list.map((b,i)=>item(b.title,time(b.id.slice(0,24))+' · '+b.rows.length+' '+tr('images','ภาพ'),'<button class="secondary" data-restore="'+i+'">'+tr('Open','เปิด')+'</button><button class="secondary" data-remove="'+i+'">'+tr('Delete','ลบ')+'</button>')).join('')||empty(tr('Save a batch to reopen it here.','กดเก็บในเครื่องเพื่อเปิดผลภายหลัง'));
    for(const b of el('saved6').querySelectorAll('[data-restore]'))b.onclick=()=>{
      if(worker||saving||reportGenerating)return;
      if(rows.length&&!confirm(tr('Replace the current results in this tab?','แทนผลในแท็บนี้ด้วยผลที่เก็บไว้หรือไม่')))return;
      const record=list[b.dataset.restore];
      for(const f of fields())if(f.id in record.fields)f[f.type==='checkbox'?'checked':'value']=record.fields[f.id];
      rows=record.rows;sources=record.sources;current=0;render();reports();put('reportLog6',tr('Restored results. Original TIFFs are needed to reprocess.','เปิดผลเดิมแล้ว หากประมวลผลซ้ำให้เลือก TIFF ต้นฉบับ'));
    };
    for(const b of el('saved6').querySelectorAll('[data-remove]'))b.onclick=async()=>{
      if(confirm(tr('Delete this saved batch?','ลบผลที่เก็บไว้ชุดนี้หรือไม่'))){await storeOp('delete',list[b.dataset.remove].id);history()}
    };
  }catch(e){put('saved6',e.message);put('qcHistoryList6',e.message)}
 }
 el('keep6').onclick=async()=>{
   if(!rows.length||worker||reportGenerating||saving)return;
   saving=true;reports();
   try{
    const batch=rows.slice(),cfg=Object.fromEntries(fields().map(x=>[x.id,x.type==='checkbox'?x.checked:x.value]));
    const copy=[];
    for(const row of batch){
      let savedPreview=null;
      if(cfg.reportQuicklook!=='off'){
        savedPreview=row.savedPreview;
        if(!savedPreview&&reportFiles.get(row))try{row.savedPreview=savedPreview=await createQuicklook(reportFiles.get(row),row)}catch{}
      }
      copy.push({...row,savedPreview});
    }
    await storeOp('put',{id:new Date().toISOString(),rows:copy,sources,fields:cfg,title:cfg.reportTitle||batch[0].name});
    put('reportLog6',tr('Saved in this browser.','เก็บไว้ในเบราว์เซอร์นี้แล้ว'));await history();
   }catch(e){put('reportLog6',e.message)}finally{saving=false;reports()}
 };
 function reports(){
   const s=stats();
   el('reportNumbers').innerHTML=metric(tr('Images','ภาพ'),s.total)+metric('PASS',s.pass)+metric('FAIL',s.fail)+metric('ERROR',s.err);
   put('summaryReport',rows.length?(rows[0].settings.required+'/3 · '+rows[0].noDataRule+' · '+el('coverageSummary').textContent):tr('Run Quality first.','เริ่มจากตรวจคุณภาพ'));
   for(const id of ['keep6','reportHtml6','reportCSV6','reportJSON6','excel6'])el(id).disabled=!rows.length||!!worker||reportGenerating||saving;
 }
 for(const [id,ref] of [['reportHtml6','print'],['reportCSV6','csv'],['reportJSON6','json']])el(id).onclick=()=>el(ref).click();
 el('excel6').onclick=()=>download(xlsxReport(rows),'THEOS_SR_QC.xlsx');
 new MutationObserver(()=>{put('reportLog6',el('reportMsg').textContent);reports()}).observe(el('reportMsg'),{childList:true,subtree:true});
 window.studioUpdate=()=>{if(!el('registry').hidden)summary();if(!el('qc').hidden)reports()};
 for(const b of document.querySelectorAll('.tab'))b.addEventListener('click',()=>{window.studioUpdate();if(b.dataset.tab==='qc')history()});
 function hint(){
   const mode=el('qcNoDataRule').value;
   put('inventoryHint',mode==='fast'?tr('Fast QC skips the area scan. Large images use five samples. Area includes NoData.','QC ด่วน ข้ามการนับพื้นที่ ภาพใหญ่ใช้ 5 กรอบตัวอย่าง พื้นที่รวม NoData'):mode.startsWith('single:')?tr('A zero in this band is excluded even when other bands have data. Use Precision to confirm the footprint.','พิกเซลที่แบนด์นี้เป็นศูนย์ถูกตัดออก แม้แบนด์อื่นมีข้อมูล ใช้ Precision เพื่อยืนยันขอบเขต'):tr('Check the NoData tags and the selected bands.','ตรวจแท็ก NoData และแบนด์ที่ใช้'));
 }
 el('qcNoDataRule').addEventListener('change',hint);el('reset').addEventListener('click',hint);
 el('lang').addEventListener('change',()=>{window.studioUpdate();if(!el('qc').hidden)history();hint()});
 el('routeButton').onclick=()=>el('endpointDialog').showModal();
 el('route6').onchange=()=>{put('routeButton',useServer()?'Server':'Local');put('pingMsg','');if(!useServer())el('key6').value=''};
 el('ping6').onclick=async()=>{
  try{const d=await (await privateCall('/health')).json();put('pingMsg',d.service+(d.busy?' · busy':''))}catch(e){put('pingMsg',e.message)}
 };
 const checks=el('stepNara').querySelectorAll('input');
 for(const box of checks)box.onchange=()=>put('naraDone',[...checks].filter(x=>x.checked).length+' / '+checks.length);
 for(const id of ['naraRoute','srRoute','trainRoute'])el(id).onclick=()=>{
   for(const [b,p] of [['naraRoute','stepNara'],['srRoute','stepSR'],['trainRoute','stepTrain']]){
     el(b).className=b===id?'primary':'secondary';el(p).hidden=b!==id;
   }
   el('srRunBox').hidden=id==='naraRoute';
 };
 let dataset=[],model=null,job=null,result=null,input=null,reading=false;
 const log=v=>put('srMsg',v);
 function locks(){
   for(const id of ['srStart','train6','trainFolder','readSet','srFile','importNet','srMethod'])el(id).disabled=!!job||reading;
   el('exportNet').disabled=!model;el('srStop').disabled=!job;
   for(const id of ['saveSR','compareSR','assessSR'])el(id).disabled=!result;
 }
 el('trainFolder').onchange=()=>{dataset=Array.from(el('trainFolder').files,file=>({file,path:file.webkitRelativePath}));put('trainCount',dataset.length+' files')};
 el('readSet').onclick=async()=>{
  const api=window.studioRegistry,id=folderId(el('dataset6').value);
  try{
   reading=true;dataset=[];locks();put('trainCount','…');
   if(!id||!api.ready())throw Error('Enter the parent folder and connect Drive first.');
   const unique=(a,n)=>{const t=a.filter(x=>x.name===n&&x.mimeType==='application/vnd.google-apps.folder');if(t.length!==1)throw Error('Expected one folder named '+n);return t[0].id};
   let bytes=0;
   const root=await api.list(id);
   for(const s of ['train','val','test']){
     const children=await api.list(unique(root,s));
     for(const scale of ['LR','HR']){
       const items=await api.list(unique(children,scale));
       for(const f of items.filter(f=>/\.tiff?$/i.test(f.name))){
         if(!/^[\w-]+$/.test(f.id)||f.capabilities?.canDownload!==true||!Number.isFinite(+f.size)||+f.size<1||/[/\\]/.test(f.name))throw Error('Check files and download permissions.');
         if((bytes+=+f.size)>268435456||dataset.length>=180)throw Error('Drive dataset exceeds 256 MiB or 180 files.');
         const path=[s,scale,f.name].join('/');log(path);
         const blob=await (await api.media('files/'+f.id,{alt:'media',supportsAllDrives:'true'})).blob();
         if(blob.size!==+f.size||!api.ready())throw Error('File or session changed. Refresh.');
         dataset.push({path,file:new File([blob],f.name)});
       }
     }
   }
   put('trainCount',dataset.length+' files');log(tr('Dataset ready','อ่านชุดฝึกแล้ว'));
  }catch(e){dataset=[];put('trainCount','');log(e.message)}finally{reading=false;locks()}
 };
 el('srFile').onchange=()=>{result=null;put('srDetail','');locks()};
 el('importNet').onchange=async()=>{
  try{
   const f=el('importNet').files[0];if(!f||f.size>65536)throw Error('Expected small model JSON');
   model=srValidate(JSON.parse(await f.text()));el('srMethod').value='cnn';log(tr('Model ready','โหลดโมเดลแล้ว'));
   put('netInfo',model.architecture+' · '+model.bits+' bit · '+model.bands+' bands');locks();
  }catch(e){model=null;put('netInfo','');locks();log(e.message)}
 };
 el('exportNet').onclick=()=>download(new Blob([JSON.stringify(model)],{type:'application/json'}),'THEOS_Residual_x2.json');
 function run(train){
  if(job)return;
  const end=()=>{job?.terminate();job=null;locks()};
  try{
   if(train&&!dataset.length)throw Error('Select a training folder first');
   const file=el('srFile').files[0],method=el('srMethod').value;
   if(!train&&!file)throw Error('Select a TIFF first');
   if(!train&&method==='cnn'&&!model)throw Error('Train or load a model first');
   if(!train){input=file;result=null;put('srDetail','')}
   else {model=null;put('netInfo','')}
   const url=URL.createObjectURL(new Blob([window.SR_SOURCE],{type:'text/javascript'}));
   job=(!train&&useServer())?serverWorker('sr'):new Worker(url);URL.revokeObjectURL(url);locks();log(tr('Running…','เริ่มประมวลผล…'));
   job.onerror=e=>{log(e.message);end()};
   job.onmessage=({data:d})=>{
    if(d.progress!=null){log(d.progress);return}
    if(d.error)log(d.error);
    else if(d.model){
     model=d.model;el('srMethod').value='cnn';log('Test RMSE '+model.testRMSE.toFixed(3)+' DN · Nearest '+model.nearestRMSE.toFixed(3)+' DN');
     put('netInfo',model.architecture+' · '+model.bits+' bit · '+model.bands+' bands · epoch '+model.epoch);
    }else{
     result=new File([d.result.blob],file.name.replace(/\.tiff?$/i,'')+'_'+method+'_x2_research.tif',{type:'image/tiff'});
     log(tr('Research TIFF ready','ภาพทดลองพร้อมแล้ว'));put('srDetail',result.name+' · '+digits(result.size)+' bytes · '+digits(d.result.validPixels)+' valid pixels');
    }
    end();
   };
   job.postMessage(train?{train:dataset}:{file,method,model:method==='cnn'?model:null});
  }catch(e){log(e.message);end()}
 }
 function load(k,f){let transfer=new DataTransfer();transfer.items.add(f);el(k).files=transfer.files;el(k).dispatchEvent(new Event('change',{bubbles:true}))}
 el('srStart').onclick=()=>run(false);el('train6').onclick=()=>run(true);
 el('srStop').onclick=()=>{job?.terminate();job=null;locks();log(tr('Stopped','หยุด'))};
 el('saveSR').onclick=()=>download(result,result.name);
 el('compareSR').onclick=()=>{go('compare');load('beforeFile',input);load('afterFile',result)};
 el('assessSR').onclick=()=>{if(worker)return;go('qc');load('files',result)};
 hint();locks();go('prep');
})();
