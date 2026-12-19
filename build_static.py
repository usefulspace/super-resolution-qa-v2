"""Generate classic scripts for direct file:// opening; no npm or bundler required."""
from pathlib import Path
import re,json,base64
p=Path('assets')
def join(names):
    output=[]
    for name in names:
        s=(p/name).read_text(encoding='utf-8')
        s=re.sub(r'^import\s+[^;]+;\s*$', '', s,flags=re.M)
        s=re.sub(r'\bexport\s+(?=(?:async\s+)?function\b|const\b)', '', s)
        # Reports travel independently. Include Thai glyphs even on clients without Thai system fonts.
        if name=='report.js':
            note=(p/'fonts/Noto-license.txt').read_text(encoding='utf-8')
            font_css='/* '+note.replace('*/','* /')+' */'+chr(10)
            for label,weights in [('Regular','400 500'),('Bold','600 900')]:
                encoded=base64.b64encode((p/f'fonts/NotoSansThai-{label}.ttf').read_bytes()).decode('ascii')
                font_css+='@font-face{font-family:ReportThai;font-weight:'+weights+';src:url(data:font/ttf;base64,'+encoded+') format("truetype");unicode-range:U+0E00-0E7F}'+chr(10)
            marker='const REPORT_CSS=`'
            assert marker in s
            s=s.replace(marker, 'const REPORT_CSS='+json.dumps(font_css)+' + `')
        output.append(s)
    return '\n'.join(output)
(p/'app.js').write_text("'use strict';\n"+join(['tiff.js','shapes.js','validity.js','raster.js','viewer.js','models.js','coverage.js','quicklook.js','report.js','aoi.js','hints.js','settings.js','compare.js','footprint.js','main.js','footprint-ui.js','registry-support.js','geometry.js','archive.js','icons.js','world-basemap.js','registry.js','sr.js','compute.js','excel.js','studio.js']),encoding='utf-8')
(p/'worker-bundle.js').write_text('window.QC_WORKER_SOURCE='+json.dumps("'use strict';\n"+join(['tiff.js','shapes.js','validity.js','raster.js','metrics.js','coverage.js','aoi.js','footprint.js','qc.js','worker.js']))+';\n',encoding='utf-8')
poly=(p/'vendor/poly.js').read_text(encoding='utf-8')
area=poly+'\n'+join(['geometry.js'])+"\nself.onmessage=e=>{try{self.postMessage({value:planCoverage(e.data,self.polygonClipping)})}catch(err){self.postMessage({error:String(err.message||err)})}}"
(p/'area-worker.js').write_text('window.AREA_SOURCE='+json.dumps(area)+';\n',encoding='utf-8')
# The catalog worker receives only authorized image bytes.
preview=join(['tiff.js','viewer.js','catalog-preview.js','catalog-worker.js'])
with (p/'worker-bundle.js').open('a',encoding='utf-8') as f:
    f.write("window.CATALOG_WORKER_SOURCE="+json.dumps("'use strict';\n"+preview)+";\n")

scan=join(['tiff.js','shapes.js','validity.js','raster.js','coverage.js','aoi.js','footprint.js','footprint-worker.js'])
with (p/'worker-bundle.js').open('a',encoding='utf-8') as f:
    f.write("window.FOOTPRINT_SOURCE="+json.dumps("'use strict';\n"+scan)+";\n")

research=join(['tiff.js','shapes.js','validity.js','raster.js','sr.js','sr-worker.js'])
with (p/'worker-bundle.js').open('a',encoding='utf-8') as f:
    f.write("window.SR_SOURCE="+json.dumps("'use strict';\n"+research)+";\n")

with (p/'worker-bundle.js').open('a',encoding='utf-8') as f:
    source=join(['tiff.js','shapes.js','validity.js','raster.js'])+"\nself.onmessage=async({data:d})=>{try{const r=await openRaster(d.file);const raw=await previewRaster(r,d.bands,d.w,d.h);self.postMessage({raw},[raw.buffer]);}catch(e){self.postMessage({error:String(e.message||e)})}};"
    f.write("window.CROP_PREVIEW_SOURCE="+json.dumps(source)+";\n")
