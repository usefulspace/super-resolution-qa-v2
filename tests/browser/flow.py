from screen import *
from PIL import Image
from openpyxl import load_workbook
def main(p,service):
 p.set_default_timeout(7000)
 p.set_input_files('#regFiles',fx/'demo.geojson')
 wait(p,"studioRegistry.snapshot().list.length===4")
 p.click('#union6')
 wait(p,"document.querySelector('#unique6').textContent.includes('km')")
 print('UNION',p.inner_text('#unique6'));assert '27.516282' in p.inner_text('#unique6')
 p.evaluate("scrollTo(0,0)");snap(p,'dashboard',1440,1000)
 tab(p,'registry');snap(p,'map',1440,880)
 tab(p,'prep');p.set_input_files('#cropFile',f)
 wait(p,'!document.querySelector("#exportCrop").disabled')
 snap(p,'prep',1440,840)
 dl(p,'cropGeo','out.geojson')
 assert json.load(open(out/'out.geojson'))['features'][0]['properties']['validPixels']==259952
 print('GEO',json.load(open(out/'out.geojson'))['features'][0]['properties'].get('validPixels'))
 p.click('#fpOpen')
 p.select_option('#fpNoData','single:1');p.click('#fpStart')
 wait(p,"document.querySelector('#fpResults').innerText.includes('259,888')")
 snap(p,'fp',1440,920)
 p.select_option('#fpKind','bounds');p.click('#fpStart')
 wait(p,"document.querySelector('#fpResults').innerText.includes('262,144')")
 p.click('#fpClose')
 tab(p,'sr');snap(p,'nara',1440,820)
 p.click('#trainRoute');p.set_input_files('#trainFolder',fx/'datasets')
 p.click('#train6');wait(p,'document.querySelector("#srStop").disabled')
 print('NET',p.inner_text('#srMsg'));assert 'RMSE' in p.inner_text('#srMsg')
 snap(p,'train',1420,830);dl(p,'exportNet','weights.json')
 p.click('#srRoute');p.set_input_files('#srFile',f);p.click('#srStart')
 wait(p,'document.querySelector("#srStop").disabled')
 print('SR',p.inner_text('#srMsg'),p.inner_text('#srDetail'))
 assert '1,039,808' in p.inner_text('#srDetail');dl(p,'saveSR','srres.tif');snap(p,'sr',1420,820)
 p.click('#compareSR')
 wait(p,'!!document.querySelector("#afterInfo").textContent.includes("1024")')
 p.wait_for_timeout(250)
 for k in range(9):p.click('#comparePlus')
 dl(p,'saveSplit','split.png');p.select_option('#compareFormat','jpeg');dl(p,'saveAfter','after.jpg')
 print('IMG',Image.open(out/'split.png').size,Image.open(out/'after.jpg').size)
 p.click('#compareFit');snap(p,'compare',1440,890)
 tab(p,'qc');p.set_input_files('#files',f)
 assert p.input_value('#required')=='3' and p.input_value('#qcNoDataRule')=='single:1'
 for mode in ['fast','single:1','theos']:
  p.select_option('#qcNoDataRule',mode);p.click('#run')
  wait(p,'!document.querySelector("#run").disabled')
  print('QC',mode,p.inner_text('#status'),p.evaluate('rows.map(r=>[r.pixels,r.estimatedPixels,r.status,r.values,r.errors])'))
  row=p.evaluate('rows[0]')
  assert row and row['pixels']=={'theos':259952,'single:1':259888,'fast':None}[mode]
  if mode=='fast':assert row['estimatedPixels']==262144
  assert row['status']!='ERROR'
 p.evaluate('scrollTo(0,0)');snap(p,'quality',1440,1050)
 tab(p,'reports');p.click('#keep6')
 wait(p,'!!document.querySelector("[data-restore]")')
 snap(p,'reports',1440,820)
 dl(p,'excel6','batch.xlsx');assert load_workbook(out/'batch.xlsx').active.cell(2,4).value==259952
 dl(p,'reportJSON6','batch.json');dl(p,'reportCSV6','batch.csv')
 dl(p,'reportHtml6','report.html')
 print("REPORT",len((out/'report.html').read_text()),'base64 jpg',('data:image/jpeg' in (out/'report.html').read_text()))
 p.reload();tab(p,'reports');p.click('[data-restore]');dl(p,'reportHtml6','restored.html')
 assert 'data:image/jpeg' in (out/'restored.html').read_text()
 p.select_option('#lang','TH');tab(p,'home');print("LANG",p.inner_text('h1'))
 p.reload();assert p.input_value('#lang')=='EN'
 assert not errors,errors
 if not service:return
 uri,key=service
 p.click('#routeButton');snap(p,'compute',1440,820);p.select_option('#route6','server');p.fill('#api6',uri);p.fill('#key6',key);p.click('#ping6')
 wait(p,"document.querySelector('#pingMsg').innerText.includes('available')")
 p.keyboard.press('Escape')
 tab(p,'qc');p.set_input_files('#files',[f,f]);p.click('#run')
 wait(p,'!document.querySelector("#run").disabled')
 print('SERVER QC',p.inner_text('#status'),p.evaluate('rows.map(r=>[r.pixels,r.status,r.values,r.errors])'))
 assert p.evaluate('rows.length==2&&rows.every(r=>r.pixels===259888)')
 tab(p,'prep');p.click('#fpOpen');p.set_input_files('#fpFiles',f);p.click('#fpStart')
 wait(p,"document.querySelector('#fpResults').innerText.includes('259,952')")
 p.click('#fpClose')
 tab(p,'sr');p.click('#srRoute');p.set_input_files('#srFile',f);p.click('#srStart')
 wait(p,'document.querySelector("#srStop").disabled');print('SERVER SR',p.inner_text('#srMsg'),p.inner_text('#srDetail'))
 dl(p,'saveSR','serverres.tif')
 print('OK all interfaces')
if __name__=='__main__':
 key=secrets.token_hex(32)
 worker=subprocess.Popen(['node','server/server.mjs'],env={**os.environ,'SR_ORIGIN':url,'SR_KEYS':key,'PORT':'18790'})
 try:
  with sync_playwright()as t:
   b=boot(t);p=page(b)
   try:
    offline='offline' in sys.argv
    if offline:
     p.context.set_offline(True);p.goto(Path('dist/index.html').resolve().as_uri())
    else:p.goto(url)
    main(p,None if offline else ('http://127.0.0.1:18790',key))
   except Exception:
    print('DEBUG',p.evaluate("""[...['fpResults','cropMsg','srMsg','srDetail','trainCount','status','afterInfo','reportMsg','pingMsg'].map(k=>document.getElementById(k)?.textContent?.slice(-200))]"""))
    snap(p,'fail');traceback.print_exc();sys.exit(1)
 finally:worker.terminate();worker.wait()
