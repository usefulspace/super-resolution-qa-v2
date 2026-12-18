from screen import *
from urllib.parse import urlparse,parse_qs
geo=json.load(open(fx/'demo.geojson'))
records=[];fail=[False];can=[True]
asset=dict(id='BINARY_SR_FILE_0001',name='THEOS_RESULT_1.tif',capabilities={'canDownload':True},size=str(f.stat().st_size),modifiedTime='2026-11-18T04:00:00Z',mimeType='image/tiff',webContentLink='https://drive.google.com/uc?export=download&id=BINARY_SR_FILE_0001')
folders={};dataset={}
for relative in ['','train','val','test','train/LR','train/HR','val/LR','val/HR','test/LR','test/HR']:
 contents=[]
 for item in (fx/'datasets'/relative).iterdir():
  ident='demo0000000_'+str(item.relative_to(fx/'datasets')).replace('/','_').replace('.','_')
  if item.is_dir():contents.append(dict(id=ident,name=item.name,mimeType='application/vnd.google-apps.folder'))
  else:
   dataset[ident]=item
   contents.append(dict(id=ident,name=item.name,mimeType='image/tiff',size=str(item.stat().st_size),capabilities={'canDownload':True}))
 folders['demo0000000_'+relative.replace('/','_')]=contents
def serve(r):
 u=urlparse(r.request.url);params=parse_qs(u.query)
 def finish(obj,status=200):r.fulfill(status=status,json=obj,headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'*'})
 if r.request.method=='OPTIONS':return finish({})
 if fail[0]:return finish({'error':{'status':'UNAUTHENTICATED'}},401)
 if r.request.method=='POST':
  if not can[0]:return finish({'error':'denied'},403)
  data=[json.loads(v) for v in r.request.post_data.splitlines() if v.startswith('{')]
  meta,e=data;meta.update(dict(id='shared00000000001',modifiedTime='2026-12-18T08:12:13Z',createdTime='2026-12-18T08:12:13Z'))
  records.append((meta,e));return finish({'id':meta['id']})
 if 'alt' in params:
  fid=u.path.split('/')[-1]
  if fid in dataset:return r.fulfill(status=200,body=dataset[fid].read_bytes(),content_type='image/tiff',headers={'Access-Control-Allow-Origin':'*'})
  if asset['id'] in u.path:return r.fulfill(status=200,body=f.read_bytes(),content_type='image/tiff',headers={'Access-Control-Allow-Origin':'*'})
  if fid.startswith('shared'):return finish(records[-1][1])
  return finish(geo)
 if 'q'in params:
  folder=params['q'][0].split("'")[1]
  if folder in folders:return finish(dict(files=folders[folder]))
  items=([dict(id='REG_GEOJSON_000111',name='demo.geojson',modifiedTime='2026-11-11T08:21:17Z',size='3412')]+[x[0] for x in records] if folder=='MOCK_REGISTRY_001' else [asset])
  return finish(dict(files=items))
 return finish({'name':'TEST DATA','mimeType':'application/vnd.google-apps.folder'})
def testpage(b):
 p=page(b)
 p.add_init_script("""window.google={accounts:{oauth2:{initTokenClient:o=>({requestAccessToken:()=>o.callback({access_token:'TEST_TOKEN',expires_in:3600})})}}};""")
 p.route('https://www.googleapis.com/**',serve)
 p.goto(url);return p
def connect(p):
 p.click('#settingsOpen')
 p.fill('#driveClient','123-test.apps.googleusercontent.com')
 p.fill('#driveRegistry','MOCK_REGISTRY_001')
 p.fill('#driveArchive','MOCK_ARCHIVE_001')
 p.click('#driveSave')
 wait(p,'document.querySelector("#driveState").dataset.state==="ok"',6000)
 p.keyboard.press('Escape');tab(p,'catalog')
 wait(p,'document.querySelectorAll(".product").length>0')
def pick(p):
 p.get_by_role('button',name='Link file',exact=True).first.click()
 p.locator('#pickFiles button').first.click()
 p.click('#saveLink')
with sync_playwright()as t:
 b=boot(t);p=testpage(b)
 try:
  connect(p)
  print('Start',p.inner_text('#catStatus'));pick(p)
  wait(p,"!document.querySelector('#chooser').open",5000)
  print('Saved',len(records),p.inner_text('#catSync'),p.inner_text('#catStatus'))
  assert len(records)==1 and 'Shared via Registry' in p.inner_text('#catalogGrid')
  p=testpage(b);connect(p)
  assert p.locator('#catalogGrid a').count()>=1
  assert 'Shared via Registry' in p.inner_text('#catalogGrid')
  print('User B',p.inner_text('#catStatus'),'link',p.locator('#catalogGrid a').first.get_attribute('href')[:33])
  p.locator("#catalogGrid .previewOpen img").first.wait_for(timeout=12000)
  print("Verified preview",p.locator("#catalogGrid .previewOpen img").first.evaluate("e=>[e.naturalWidth,e.naturalHeight]"))
  snap(p,'catalog',1540,915)
  can[0]=False;pick(p);wait(p,"document.querySelector('#pickMsg').textContent.includes('403')",6000)
  assert len(records)==1;print('Read-only restriction checked');p.keyboard.press('Escape')
  fail[0]=True;p.click('#catRefresh')
  wait(p,'document.querySelector("#driveState").dataset.state==="error"')
  print('401',p.inner_text('#catSub'),p.inner_text('#catStatus'))
  assert p.evaluate('studioRegistry.snapshot().list.length===4&&!studioRegistry.snapshot().updated')
  fail[0]=False;p.click('#catRefresh')
  wait(p,"studioRegistry.snapshot().live===true")
  assert p.evaluate('JSON.stringify(localStorage).indexOf("TEST_TOKEN")===-1')
  print('Reconnected',p.inner_text('#catStatus'))
  p.reload();connect(p)
  print('Reload',p.inner_text('#catStatus'));assert p.locator('#catalogGrid a').count()>=1
  tab(p,'sr');p.click('#trainRoute');p.fill('#dataset6','demo0000000_');p.click('#readSet')
  wait(p,'!document.querySelector("#readSet").disabled')
  print('Train set',p.inner_text('#trainCount'),p.inner_text('#srMsg'));p.click('#train6');wait(p,'document.querySelector("#srStop").disabled')
  print('Validation',p.inner_text('#srMsg'));assert 'RMSE' in p.inner_text('#srMsg')
  assert not errors,errors
  print('OK')
 except Exception:
  print('Diagnostic',p.inner_text('#driveState')[:260],p.inner_text('#pickMsg'),p.inner_text('#catStatus'))
  snap(p,'fail-team');traceback.print_exc();sys.exit(1)
