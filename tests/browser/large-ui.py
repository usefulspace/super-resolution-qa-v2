from screen import *
with sync_playwright() as t:
 b=boot(t);p=page(b,url)
 tab(p,'prep');p.click('#fpOpen');p.set_input_files('#fpFiles',[fx/'BigTIFF.tif',fx/'TenGB.tif'])
 for mode in ['bounds','valid']:
  p.select_option('#fpKind',mode);p.click('#fpStart')
  wait(p,'!document.querySelector("#fpStart").disabled',190000)
  v=p.inner_text('#fpResults');print(v);assert '10.00 GB' in v
  if mode=='valid':assert v.count('Valid 3 px')==2
 assert not errors
 print('OK')
