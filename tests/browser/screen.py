from playwright.sync_api import sync_playwright
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
import os,threading,subprocess,time,secrets,sys,traceback,json
from pathlib import Path
out=Path(os.environ['QA_OUTPUT']).resolve()
fx=Path(os.environ['QA_INPUT']).resolve()
out.mkdir(parents=True, exist_ok=True)
assert out != Path.cwd() and Path.cwd().resolve() not in out.parents, 'Write QA outputs outside the site'
f=next(fx.glob('IMG*.tif'))
class Quiet(SimpleHTTPRequestHandler):
 def log_message(self,*a):pass
host=ThreadingHTTPServer(('127.0.0.1',0),Quiet)
threading.Thread(target=host.serve_forever,daemon=True).start()
url='http://127.0.0.1:'+str(host.server_port)
errors=[]
def page(b,u=None,w=1440,h=950):
 p=b.new_page(viewport=dict(width=w,height=h))
 p.on("pageerror",lambda exc: (errors.append(str(exc)),print('JS error',str(exc.stack)[:280])))
 p.on('dialog',lambda d:d.accept())
 p.set_default_timeout(6000)
 if u:p.goto(u)
 return p
def wait(p,js,tm=15000):
 p.wait_for_function(js,timeout=tm)
def tab(p,s):
 p.locator('[data-tab="'+s+'"]').click()
def dl(p,k,n):
 with p.expect_download(timeout=12000)as d:p.locator('#'+k).click()
 d.value.save_as(out/n)
def snap(p,name,w=1440,h=900):
 if w:p.set_viewport_size({'width':w,'height':h})
 p.wait_for_timeout(260)
 p.screenshot(path=out/(name+'.png'))
 print(name,p.evaluate('[document.documentElement.scrollWidth,innerWidth,document.body.dataset.page]'))
def boot(t):
 return t.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH'),args=['--disable-dev-shm-usage','--disable-gpu'])
if __name__=='__main__':
 with sync_playwright() as t:
  b=boot(t)
  p=page(b,url)
  snap(p,'start',1360,790)
  for w in [1440,1180,390]:
   p.set_viewport_size({'width':w,'height':900})
   for tt in ['home','prep','registry','catalog','sr','compare','qc','reports','guide']:
    tab(p,tt);p.wait_for_timeout(60)
    assert p.evaluate('document.documentElement.scrollWidth<=innerWidth+1'),(tt,w)
    if tt=='home':snap(p,'home'+str(w),w)
  b.close()
