function useServer(){return $('route6').value==='server'}
function privateConfig(){
  const base=new URL($('api6').value.trim());
  if((base.protocol!=='https:' && !(base.protocol==='http:'&&['127.0.0.1','localhost'].includes(base.hostname)))||
    base.username||base.password||base.search||base.hash||base.pathname!=='/')throw Error('Enter a dedicated HTTPS origin or localhost.');
  const key=$('key6').value.trim();
  if(!/^[A-Za-z0-9_-]{32,256}$/.test(key))throw Error('Enter a worker key, 32–256 characters.');
  return {origin:base.origin,key};
}
async function privateCall(path,body=null,signal=AbortSignal.timeout(12000),cfg=privateConfig()){
  const res=await fetch(cfg.origin+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+cfg.key},
    body,signal,cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer',redirect:'error'});
  if(!res.ok)throw Error('CPU '+res.status+' · '+(await res.text()).slice(0,240));
  return res;
}
function serverWorker(type){
 const ctrl=new AbortController(), signal=ctrl.signal;
 const task={terminate:()=>ctrl.abort(),async postMessage(d){
   const send=data=>{if(!signal.aborted)task.onmessage({data})};
   try{
    const cfg=privateConfig(),files=d.files||[d.file];
    if(!files.every(f=>/\.tiff?$/i.test(f.name)&&f.size<=1e10))throw Error('Private worker accepts only TIFF up to 10 GB per file.');
    if(!confirm(tr('Send full files for processing? Only send approved data.','ยืนยันส่งทั้งไฟล์เพื่อประมวลผล ใช้เฉพาะข้อมูลที่ได้รับอนุญาต')+'\n'+cfg.origin+'\n'+files.length+' · '+(files.reduce((a,f)=>a+f.size,0)/1e6).toFixed(2)+' MB\n'+files.slice(0,5).map(f=>f.name).join('\n')))throw Error(tr('Transfer cancelled','ยกเลิกการส่งแล้ว'));
    const {files:unused,file:unused2,...settings}=d;
    if(type==='qc')delete settings.model;
    for(let i=0;i<files.length;i++){
      const f=files[i];
      send({type:'progress',i,total:files.length,name:'CPU · '+f.name,...(type==='sr'?{progress:'CPU · '+f.name}:type==='footprint'?{progress:0}:{})});
      const json=new TextEncoder().encode(JSON.stringify({...settings,name:f.name,bytes:f.size}));
      if(json.length>1048576)throw Error('Metadata exceeds 1 MiB.');
      const size=new DataView(new ArrayBuffer(4));size.setUint32(0,json.length);
      const data=await privateCall('/v1/'+type,new Blob([size,json,f],{type:'application/octet-stream'}),signal,cfg);
      if(type==='sr')send({result:{blob:await data.blob(),validPixels:Number(data.headers.get('X-Valid'))}});
      else if(type==='qc'){
        const ans=await data.json();send({type:'model',sources:ans.sources});
        send({type:'row',row:ans.row,i:i+1,total:files.length});
      }else send({result:await data.json()});
    }
    if(type==='qc')send({type:'done'});
   }catch(e){if(!signal.aborted){if(type==='qc')send({type:'error',message:e.message});else send({error:e.message})}}
 }};
 return task;
}
