from screen import *
with sync_playwright() as t:
 b=boot(t)
 for index in [url,Path('dist/index.html').resolve().as_uri()]:
  p=page(b,index)
  for lg in ['EN','TH']:
   p.select_option('#lang',lg);tab(p,'guide')
   with p.expect_popup() as popped: p.locator('#manualLink').click()
   q=popped.value;q.wait_for_load_state()
   print('manual',index[:5],lg,q.locator('html').get_attribute('lang'),q.locator('article:visible').count(),q.locator('h1:visible').inner_text())
   assert q.locator('article:visible').count()==18 and q.locator('html').get_attribute('lang')==lg.lower()
   q.locator('nav:visible a').last.click()
   q.set_viewport_size({'width':390,'height':855});q.wait_for_timeout(250)
   assert q.evaluate('document.documentElement.scrollWidth<=innerWidth')
   q.close()
  p.close()
 assert not errors
 b.close()
