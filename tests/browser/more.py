from screen import *
with sync_playwright() as t:
 b=boot(t);p=page(b,url)
 p.click('#settingsOpen')
 p.fill('#driveClient','1234567890-demo.apps.googleusercontent.com')
 p.fill('#driveRegistry','https://drive.google.com/drive/folders/EXAMPLE_REGISTRY')
 p.fill('#driveArchive','https://drive.google.com/drive/folders/EXAMPLE_ARCHIVE')
 p.locator('#config').screenshot(path=out/'configExample.png')
 p.keyboard.press('Escape')
 tab(p,'prep');p.set_input_files('#cropFile',f);wait(p,'!document.querySelector("#cropGeo").disabled')
 for k,v in [('x',10),('y',12),('cw',384),('ch',384)]:
  p.fill('#'+k,str(v));p.locator('#'+k).blur()
 dl(p,'exportCrop','croptest.tif')
 dl(p,'cropGeo','geo6.geojson')
 print('CROP',p.inner_text('#area'));assert '147,312' in p.inner_text('#area')
 p.click('#cropMap');p.click('#editJob')
 p.locator('#edit').screenshot(path=out/'edit.png')
 p.keyboard.press('Escape')
 prior=json.load(open(out/'geo6.geojson'))
 job=prior['features'][0]
 job['properties'].update({'jobId':'DEMO-WEST','productId':'DEMO-WEST','status':'QC Passed','metadataVerified':True,'metadataNote':'Synthetic example only'})
 def move(g):
  if isinstance(g[0],list):
   for z in g:move(z)
  else:g[0]-=.00087
 move(job['geometry']['coordinates'])
 (out/'prior-west.geojson').write_text(json.dumps(prior))
 p.set_input_files('#regFiles',out/'prior-west.geojson')
 p.wait_for_timeout(1000);snap(p,'overlap',1512,936);print('ANALYSIS',p.inner_text('#analysis')[:340])
 assert '50.7%' in p.inner_text('#analysis') and '49.3%' in p.inner_text('#analysis')
 if (out/'report.html').exists():
  p.goto((out/'report.html').as_uri());p.wait_for_timeout(240)
  print('Report headings',p.locator('h2').all_inner_texts()[:5])
  p.emulate_media(media='print');p.pdf(path=out/'reporttest.pdf',format='A4',print_background=True,prefer_css_page_size=True)
 tabpage=page(b,url);tab(tabpage,'qc');tabpage.set_input_files('#files',fx/'zero.tif');tabpage.select_option('#qcNoDataRule','theos');tabpage.click('#run')
 wait(tabpage,'!document.querySelector("#run").disabled')
 print('Zero',tabpage.evaluate('rows.map(r=>[r.status,r.errors])'))
 assert tabpage.evaluate('rows[0].status')=='ERROR'
 print('END',errors)
