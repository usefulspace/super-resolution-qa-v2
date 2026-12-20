import * as geo from '../assets/geometry.js';
import * as archive from '../assets/archive.js';
import {ico} from '../assets/icons.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {folderId,validClientId,cropMetadata,DEFAULT_DRIVE_SETTINGS,initialDriveSettings} from '../assets/registry-support.js';
import {scanValid,makeFootprint} from '../assets/footprint.js';
const code=readFileSync(new URL('../assets/registry.js',import.meta.url),'utf8'),worldCode=readFileSync(new URL('../assets/world-basemap.js',import.meta.url),'utf8');
test('Drive settings accept folder URLs and raw IDs; reject non-folder URLs, other hosts and secrets',()=>{
 assert.equal(folderId('  https://drive.google.com/drive/u/0/folders/ABCDEFGHIJKL?usp=sharing '),'ABCDEFGHIJKL');
 assert.equal(folderId('ABCDEFGHIJKL'),'ABCDEFGHIJKL');assert.equal(folderId('https://drive.google.com/open?id=ABCDEFGHIJKL'),'ABCDEFGHIJKL');
 assert.equal(folderId('https://drive.google.com/file/d/ABCDEFGHIJKL/view'),'');assert.equal(folderId('https://example.com/drive/folders/ABCDEFGHIJKL'),'');
 assert.equal(validClientId('1234-abcd.apps.googleusercontent.com'),true);assert.equal(validClientId('0000-fake-secret'),false);
});
test('filename metadata is explicit and unverified; never invent acquisition date',()=>{
 const p=cropMetadata('IMG_T2V_20240122102043_ORTHO_PMS_32_rect_crop_sr.tif','SR-id','2026-12-12T00:00:00Z');
 assert.equal(p.acquisitionTime,'2024-01-22T10:20:43.000Z');assert.equal(p.sceneId,'IMG_T2V_20240122102043_ORTHO_PMS_32');assert.equal(p.satellite,'THEOS-2');assert.equal(p.metadataVerified,false);
 assert.equal(cropMetadata('unknown.tif','SR-id','now').acquisitionTime,null);assert.equal(cropMetadata('IMG_T2V_20240230010101_test.tif','id','now').acquisitionTime,null);
});
function fixture(protocol='https:',stored=null,usePrefill=false,snapshot=null){
 const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
 class El {
  constructor(tag='div'){this.tag=tag;this.children=[];this.style={};this.dataset={};this.value='';this.textContent='';this.disabled=false;this.hidden=true;this.events={};this.attrs={};this.clientWidth=800;this.clientHeight=620}
  remove(){} close(){} closest(){return this} setAttribute(k,v){this.attrs[k]=String(v)} append(...x){this.children.push(...x)} replaceChildren(...x){this.children=x} addEventListener(k,fn){(this.events[k]??=[]).push(fn)} querySelectorAll(){return []} click(){this.onclick?.();for(let fn of this.events.click||[])fn()} get parentElement(){return this}
 }
 const elements=Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new El()]));
 const tabs={},storage=new Map(),downloads=[],requests=[];if(stored!==null)storage.set('theos-drive-v4',stored);if(snapshot!==null)storage.set('theos-catalog-v511',snapshot);
 const $=id=>{assert.ok(elements[id],'Missing HTML ID: '+id);return elements[id]};
 const document={createElement:tag=>new El(tag),createElementNS:(ns,tag)=>new El(tag),querySelector:s=>tabs[s]??=(new El()),head:new El()};
 const mocks={folderError:false,empty:true,oauthError:null,expired:false,assets:[]};
 const google={accounts:{oauth2:{initTokenClient:opts=>({requestAccessToken:()=>{if(mocks.oauthError)opts.error_callback({type:mocks.oauthError});else opts.callback({access_token:'TEST_TOKEN',expires_in:3600})}}),revoke:()=>{}}}};
 const source={file:{name:'IMG_T2V_20240122102043_ORTHO_PMS_32.tif'},w:3,h:2,n:1,fd:{ModelPixelScale:[2,3,0],ModelTiepoint:[0,0,0,500000,1500000,0]},geo:{GTModelTypeGeoKey:1,ProjectedCSTypeGeoKey:32647},im:{getGDALNoData:()=>9,readRasters:async({window:[x,y,X,Y]})=>Uint16Array.from(Array.from({length:Y-y},(_,j)=>[0,9,1,2,9,3].slice((y+j)*3+x,(y+j)*3+X)).flat())}};
 for(let k of ['regSearch','regFrom','regTo','regFilter','catSearch','catFrom','catTo','regScene','regDate'])$(k).value='';
 $('cropShape').value='rect';$('catQC').value='all';$('driveClient').value='123-abcd.apps.googleusercontent.com';$('driveRegistry').value='https://drive.google.com/drive/folders/REGISTRY012345';$('driveArchive').value='ARCHIVE012345';
 const ctx=vm.createContext({...geo,...archive,ico,$,document,window:{google},google,location:{protocol,hostname:'usefulspace.github.io',origin:'https://usefulspace.github.io'},localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},tr:(e,h)=>e,esc:String,stat:(k,v)=>k+': '+v+';',fmt:String,URL,URLSearchParams,Blob,AbortController,AbortSignal,folderId,validClientId,cropMetadata,DEFAULT_DRIVE_SETTINGS,initialDriveSettings,scanValid,makeFootprint,download:(b,n)=>downloads.push([b,n]),now:()=>new Date().toISOString(),r:source,baseCanvas:{},shape:null,coords:()=>[0,0,3,2],exporting:false,draw:()=>{},setTimeout,clearTimeout,requestAnimationFrame:fn=>setTimeout(fn,0),crypto:{randomUUID:()=> 'test-unique-job'},fetch:async (u,opts)=>{
  const url=new URL(u);requests.push(url);
  if(opts?.method==='POST'){ if(mocks.writeError)return new Response('{}',{status:403}); mocks.upload=opts.body; return new Response(JSON.stringify({id:'EVENT0123456'})); }
  if(mocks.events?.[url.pathname.split('/').pop()])return new Response(JSON.stringify(mocks.events[url.pathname.split('/').pop()]));
  if(mocks.expired)return new Response('{}',{status:401});
  if(mocks.folderError&&url.pathname.endsWith('REGISTRY012345'))return new Response(JSON.stringify({error:{status:'NOT_FOUND'}}),{status:404});
  if(url.pathname.endsWith('/files'))return new Response(JSON.stringify({files:url.searchParams.get('q')?.includes('ARCHIVE012345')?mocks.assets:[]}));
  return new Response(JSON.stringify({id:'ok',name:url.pathname.endsWith('REGISTRY012345')?'Registry folder':'Archive folder',mimeType:'application/vnd.google-apps.folder',trashed:false}));
 }});
 vm.runInContext(worldCode+'\n'+code.replace(/\}\)\(\);\s*$/, 'globalThis.sharedTest={readSharedLinks,writeSharedLink,prepareLink(f){const rec={job:"test",props:{}};remote.set("test",rec);linkChoice={rec,id:f.id};renderCatalog=()=>{};renderTiff=async()=>({kind:"sampled",blob:new Blob(["JPEG"],{type:"image/jpeg"})})},wait:()=>qlTail,linked:()=>manualLinks.get("test")};})();'),ctx);
 if(usePrefill)return {$,tabs,storage,downloads,requests,mocks,ctx};
 $('driveClient').value='123-abcd.apps.googleusercontent.com';$('driveRegistry').value='https://drive.google.com/drive/folders/REGISTRY012345';$('driveArchive').value='ARCHIVE012345';
 return {$,tabs,storage,downloads,requests,mocks,ctx};
}
function walk(el){return [el,...el.children.flatMap(walk)]}
async function until(fn){for(let i=0;i<100;i++){if(fn())return;await new Promise(r=>setTimeout(r,5))}assert.fail('Timed out')}
test('offline world map contains real Natural Earth country polygons and Thai reference city',()=>{
 const f=fixture(),countries=vm.runInContext('WORLD_BASEMAP',f.ctx),places=vm.runInContext('WORLD_PLACES',f.ctx);
 assert.equal(countries.length,177);assert.ok(countries.find(x=>x[0]==='Thailand')?.[2].length>100);
 assert.ok(places.some(x=>x[0]==='Bangkok'));const els=walk(f.$('registryMap'));assert.ok(els.filter(e=>e.tag==='path').length>=177);assert.equal(els.filter(e=>e.tag==='image').length,0);assert.ok(els.some(e=>e.textContent.includes('Natural Earth')));
});
test('Crop downloads exact valid footprint on page 1 and map reuses the same job without downloading again',async()=>{
 let f=fixture();await f.$('cropGeo').onclick();assert.equal(f.downloads.length,1);assert.ok(f.downloads[0][1].endsWith('.geojson'));assert.match(f.$('cropMsg').textContent,/4 px/);assert.equal(Object.keys(f.tabs).filter(x=>x.includes('data-tab="registry"')).length,0);
 let geo=JSON.parse(await f.downloads[0][0].text());assert.equal(geo.features.length,1);assert.equal(geo.features[0].geometry.coordinates.length,2);assert.equal(geo.features[0].properties.validPixels,4);assert.equal(geo.features[0].properties.validAreaKm2,24/1e6);assert.equal(geo.features[0].properties.metadataVerified,false);
 // Fake draw re-enables buttons after async crop, as main.js does in the real UI.
 f.$('cropGeo').disabled=false;await f.$('cropMap').onclick();assert.equal(f.downloads.length,1);assert.equal(f.$('regJob').value,geo.features[0].properties.jobId);assert.equal(f.$('mapAOI').disabled,false);assert.match(f.$('regSelected').textContent,/Valid pixels: 4/);
});
test('Save & connect verifies both folders, empty registry is distinguished from failure',async()=>{
 let f=fixture();await f.$('driveSave').onclick();await until(()=>f.$('driveState').dataset.state==='ok');
 assert.equal(f.requests.length,4);assert.match(f.$('driveState').textContent,/Update successful/);assert.match(f.$('driveState').textContent,/contains no GeoJSON/);assert.ok(f.storage.has('theos-drive-v4'));
 f.mocks.folderError=true;await f.$('driveRefresh').onclick();assert.equal(f.$('driveState').dataset.state,'error');assert.match(f.$('driveState').textContent,/Registry: Drive HTTP 404/);assert.match(f.$('driveState').textContent,/not confirmed current/);
});
test('File opening and popup failures are actionable; Update prompts connection when disconnected',async()=>{
 let local=fixture('file:');await local.$('driveSave').onclick();assert.equal(local.$('driveState').dataset.state,'error');assert.match(local.$('driveState').textContent,/HTTPS/);assert.equal(local.requests.length,0);
 let f=fixture();f.mocks.oauthError='popup_failed_to_open';await f.$('driveRefresh').onclick();assert.match(f.$('driveState').textContent,/popup was blocked/);assert.equal(f.requests.length,0);assert.equal(f.$('driveConnect').disabled,false);
});

test('v4.1.1 fresh browsers receive all three project defaults and no auto-connect',()=>{
 const f=fixture('https:',null,true);
 assert.equal(f.$('driveClient').value,'966742918231-l6oe0s4tn2c7osiehj0pkrmakov2hvn1.apps.googleusercontent.com');
 assert.equal(folderId(f.$('driveRegistry').value),'1oUuHf8wVm6OZflsQZDdXts_39WPOKWol');
 assert.equal(folderId(f.$('driveArchive').value),'1CSt2F7kcy3DM64d12SSJNLi8p1CCRZtS');
 assert.equal(f.requests.length,0);
 assert.equal(f.$('driveState').dataset.state,'idle');
});
test('saved custom configuration persists; reset restores default without network, even after custom connection',async()=>{
 const saved={client:'1234-custom.apps.googleusercontent.com',reg:'REGISTRY012345',arc:'ARCHIVE012345'};
 const f=fixture('https:',JSON.stringify(saved),true);
 assert.equal(f.$('driveClient').value,saved.client);
 assert.equal(f.$('driveRegistry').value,saved.reg);
 assert.equal(f.$('driveArchive').value,saved.arc);
 await f.$('driveSave').onclick();await until(()=>f.$('driveState').dataset.state==='ok');
 const before=f.requests.length;f.$('driveReset').onclick();
 assert.equal(f.requests.length,before);
 assert.equal(f.$('driveClient').value,DEFAULT_DRIVE_SETTINGS.client);
 assert.equal(f.$('driveRegistry').value,DEFAULT_DRIVE_SETTINGS.reg);
 assert.equal(f.$('driveArchive').value,DEFAULT_DRIVE_SETTINGS.arc);
 assert.equal(f.storage.has('theos-drive-v4'),false);
 assert.equal(f.$('driveState').dataset.state,'idle');
});
test('corrupt, incomplete, duplicate and inaccessible storage fall back to defaults',()=>{
 for(const value of ['invalid JSON','{}',JSON.stringify({client:DEFAULT_DRIVE_SETTINGS.client,reg:'REGISTRY012345',arc:'REGISTRY012345'})]){
  assert.deepEqual(initialDriveSettings({getItem:()=>value}),DEFAULT_DRIVE_SETTINGS);
 }
 assert.deepEqual(initialDriveSettings({getItem:()=>{throw Error('storage denied')}}),DEFAULT_DRIVE_SETTINGS);
});

test('Save links without OAuth; cached archive survives reload and HTTP 401; explicit disconnect purges cache',async()=>{
 const f=fixture();f.$('driveSaveOnly').onclick();assert.equal(f.requests.length,0);assert.ok(f.storage.has('theos-drive-v4'));
 f.mocks.assets=[{id:'FILE012345678',name:'sample.tif',capabilities:{canDownload:true}}];
 await f.$('driveConnect').onclick();await until(()=>f.$('driveState').dataset.state==='ok');
 const key='theos-catalog-v511',saved=f.storage.get(key);assert.ok(saved);assert.ok(!saved.includes('TEST_TOKEN'));
 const g=fixture('https:',f.storage.get('theos-drive-v4'),true,saved);g.$('catRaw').onclick();assert.match(g.$('catStatus').textContent,/1 files/);assert.match(g.$('catStatus').textContent,/0 downloadable/);assert.equal(g.requests.length,0);
 f.mocks.expired=true;await f.$('driveRefresh').onclick();f.$('catRaw').onclick();assert.match(f.$('catStatus').textContent,/1 files/);assert.match(f.$('catStatus').textContent,/0 downloadable/);assert.equal(f.storage.get(key),saved);
 f.$('driveDisconnect').onclick();assert.equal(f.storage.has(key),false);assert.ok(f.storage.has('theos-drive-v4'));
});

test('shared link upload and independent reader, deterministic concurrent ordering and write denial',async()=>{
 const a=fixture(),b=fixture();
 for(const f of [a,b]){await f.$('driveConnect').onclick();await until(()=>f.$('driveState').dataset.state==='ok');}
 const settings={reg:'REGISTRY012345',arc:'ARCHIVE012345'};
 await a.ctx.sharedTest.writeSharedLink(settings,'job-1','FILE012345678');
 assert.match(a.mocks.upload,/THEOS_SHARED_LINK_/);assert.match(a.mocks.upload,/REGISTRY012345/);
 const event=JSON.parse(a.mocks.upload.split('Content-Type: application/json\r\n\r\n')[1].split('\r\n')[0]);
 b.mocks.events={EVENT0123456:event,EVENT0123457:{...event,asset:'FILE987654321'}};
 const files=[{id:'EVENT0123457',name:'THEOS_SHARED_LINK_b.json',createdTime:'2026-12-18T01:00:01Z'},{id:'EVENT0123456',name:'THEOS_SHARED_LINK_a.json',createdTime:'2026-12-18T01:00:00Z'}];
 assert.equal((await b.ctx.sharedTest.readSharedLinks(files,settings)).get('job-1'),'FILE987654321');
 assert.equal((await b.ctx.sharedTest.readSharedLinks(files.slice(1),settings)).get('job-1'),'FILE012345678');
 assert.equal((await b.ctx.sharedTest.readSharedLinks(files,{...settings,arc:'OTHER0123456'})).size,0);
 a.mocks.writeError=true;await assert.rejects(a.ctx.sharedTest.writeSharedLink(settings,'job-1','FILE012345678'),/403/);
});
test('Shared events do not refetch unchanged JSON and reflect deletion and version changes',async()=>{
 const u=fixture();await u.$('driveConnect').onclick();await until(()=>u.$('driveState').dataset.state==='ok');
 const s={reg:'REGISTRY012345',arc:'ARCHIVE012345'},id='EVENT0123456';
 const record={schema:'theos-shared-link-v1',job:'demo',registry:s.reg,archive:s.arc,asset:'FILE012345678'};
 u.mocks.events={[id]:record};
 const f={id,name:'THEOS_SHARED_LINK_a.json',version:1,modifiedTime:'2026-05-15T01:00:00Z',size:'256'};
 const read=async files=>(await u.ctx.sharedTest.readSharedLinks(files,s)).get('demo');
 assert.equal(await read([f]),record.asset); const n=u.requests.length;
 assert.equal(await read([f]),record.asset);assert.equal(u.requests.length,n);
 record.asset='FILE987654321'; f.version=2;assert.equal(await read([f]),record.asset);
 assert.equal(u.requests.length,n+1);assert.equal(await read([]),undefined);
 await assert.rejects(read([{...f,size:75000}]),/64 KiB/);
});
test('Save link triggers one JPEG upload, reuses it, and retains link on Archive denial',async()=>{
 for(const deny of [false,true]){
  const t=fixture(),file={id:'IMG01234567890',name:'sample.tif',version:'2',size:'12800065536',capabilities:{canDownload:true}};
  t.mocks.assets=[file];await t.$('driveConnect').onclick();await until(()=>t.$('driveState').dataset.state==='ok');
  const original=t.ctx.fetch;let uploads=0;
  t.ctx.fetch=async(u,opts)=>{
    if(opts?.body instanceof Blob){
      uploads++;const data=await opts.body.text();assert.match(data,/image\/jpeg/);assert.match(data,/ARCHIVE012345/);
      return new Response(JSON.stringify({name:'THEOS_QL_IMG01234567890_2.jpg',id:'JPEG123456789',size:'4',capabilities:file.capabilities}),{status:deny?403:200});
    }
    if(new URL(u).searchParams.get('q')?.includes('THEOS_QL_'))return new Response('{"files":[]}');
    return original(u,opts);
  };
  t.$('linkQL').checked=true;
  for(let i=0;i<(deny?1:2);i++){
    t.ctx.sharedTest.prepareLink(file);await t.$('saveLink').onclick();await t.ctx.sharedTest.wait();
    assert.equal(t.ctx.sharedTest.linked(),file.id);
  }
  assert.equal(uploads,1);
  assert.match(t.$('qlTasks').children.at(-1).children[0].textContent,deny?/403/:/reused/);
 }
});
