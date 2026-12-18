"""Write a self-contained release into dist/index.html. First run build_static.py."""
from pathlib import Path
import base64
import re
import html
import json

def inline_file(path):
    types={'.woff':'font/woff','.ttf':'font/ttf','.png':'image/png','.svg':'image/svg+xml'}
    return 'data:'+types[path.suffix]+';base64,'+base64.b64encode(path.read_bytes()).decode()

assets=Path('assets')
out=Path('dist')
out.mkdir(exist_ok=True)
page=Path('index.html').read_text(encoding='utf-8').replace('?v=600"','"')
for sheet in ['style.css','v5.css']:
    style=(assets/sheet).read_text(encoding='utf-8')
    style=re.sub(r'url\(([^)]+)\)',lambda m:'url("'+inline_file(assets/m.group(1).strip('"\' '))+'")',style)
    page=page.replace(f'<link rel="stylesheet" href="./assets/{sheet}">','<style>'+style+'</style>')
page=page.replace('./assets/logo.svg',inline_file(assets/'logo.svg'))
manual=Path('manual.html').read_text(encoding='utf-8').replace('href="./index.html"','href="#" onclick="window.close();return false"')
manual=re.sub(r'/\* LOCAL_FONTS \*/.*?/\* END_FONTS \*/','',manual,flags=re.S)
fonts='\n'.join(re.findall(r'@font-face\s*\{[^}]+\}',(assets/'v5.css').read_text(encoding='utf-8')))
fonts=re.sub(r'url\(([^)]+)\)',lambda m:'url("'+inline_file(assets/m.group(1).strip('"\' '))+'")',fonts)
manual=manual.replace('</style>',fonts+'\nbody{font-family:Inter,Thai,sans-serif}</style>')
page=page.replace('href="./manual.html"','href="#"')
def script_embed(match):
    path=Path(match.group(1))
    js=path.read_text(encoding='utf-8')
    if path.name=='app.js':
        if "'./manual.html#'" not in js: raise ValueError('manual link missing')
        js=js.replace("'./manual.html#'", "manualUrl+'#'")
        js="'use strict';\nconst manualUrl=URL.createObjectURL(new Blob(["+json.dumps(manual)+"],{type:'text/html;charset=utf-8'}));\n"+js
    js=re.sub(r'</script',lambda m:r'<\/script',js,flags=re.I)
    return '<script>'+js+'</script>'
page=re.sub(r'<script src="([^"]+)"></script>',script_embed,page)
notices='\n\n'.join((assets/item).read_text(encoding='utf-8') for item in ['SR-LICENSE.txt','fonts/Inter-license.txt','fonts/Noto-license.txt','vendor/polygon-clipping-license.md'])
page=page.rsplit('</body>',1)[0]+'<template id="bundled-notices">'+html.escape(notices)+'</template></body></html>'
if re.search(r'<(?:link|script|img)\b[^>]*(?:href|src)="\./',page):raise ValueError('unresolved resource')
(out/'index.html').write_text(page,encoding='utf-8')
print('dist/index.html',len(page.encode('utf-8')),'bytes')

