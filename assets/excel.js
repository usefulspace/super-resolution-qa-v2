// Small uncompressed OOXML workbook. Inline strings never become formulas.
export function xlsxReport(rows){
 const xml=s=>String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
 const table=[['Image','Width','Height','Valid px','Valid km²','Grid px','Estimated km²','NoData rule','NIQE','BRISQUE','PIQE','Passed','QC','Required','Seconds','NoData px','Evaluated px','Errors','Engine','NIQE limit','BRISQUE limit','PIQE limit','Method'],...rows.map(r=>[r.name,r.w,r.h,r.pixels,r.areaKm2,r.gridPixels,r.estimatedAreaKm2,r.noDataRule,...r.values,r.passed,r.status,r.settings.required,r.seconds,r.noDataPixels,r.evaluatedValidPixels,r.errors.join(' | '),r.engine||'Local',...r.settings.thresholds,r.method])];
 const sheet=table.map((line,i)=>'<row r="'+(i+1)+'">'+line.map((v,k)=>{const ref=String.fromCharCode(65+k)+(i+1);return v==null?'':Number.isFinite(v)?'<c r="'+ref+'"><v>'+v+'</v></c>':'<c r="'+ref+'" t="inlineStr"><is><t>'+xml(v)+'</t></is></c>'}).join('')+'</row>').join('');
 const ns='http://schemas.openxmlformats.org/',office=ns+'officeDocument/2006/relationships',main=ns+'spreadsheetml/2006/main';
 const rel=(k,v)=>'<Relationships xmlns="'+ns+'package/2006/relationships"><Relationship Id="rId1" Type="'+office+'/'+k+'" Target="'+v+'"/></Relationships>';
 const files={'[Content_Types].xml':'<Types xmlns="'+ns+'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
 '_rels/.rels':rel('officeDocument','xl/workbook.xml'),'xl/_rels/workbook.xml.rels':rel('worksheet','worksheets/sheet1.xml'),
 'xl/workbook.xml':'<workbook xmlns="'+main+'" xmlns:r="'+office+'"><sheets><sheet name="Image assessment" sheetId="1" r:id="rId1"/></sheets></workbook>',
 'xl/worksheets/sheet1.xml':'<worksheet xmlns="'+main+'"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" state="frozen"/></sheetView></sheetViews><cols><col min="1" max="1" width="65" customWidth="1"/><col min="2" max="23" width="18" customWidth="1"/></cols><sheetData>'+sheet+'</sheetData><autoFilter ref="A1:W'+table.length+'"/></worksheet>'};
 const txt=new TextEncoder(),parts=[],dir=[],word=n=>[n&255,(n>>>8)&255],long=n=>[...word(n),...word(n>>>16)];
 let pos=0,len=0;
 for(const [name,v] of Object.entries(files)){
  const key=txt.encode(name),a=txt.encode(v);let c=-1;
  for(const n of a){c^=n;for(let j=0;j<8;j++)c=(c>>>1)^((c&1)?0xedb88320:0)}
  const body=[...word(20),...word(0),...word(0),...word(0),...word(33),...long(~c),...long(a.length),...long(a.length),...word(key.length),...word(0)];
  const header=new Uint8Array([...long(0x04034b50),...body,...key]),entry=new Uint8Array([...long(0x02014b50),...word(20),...body,...word(0),...word(0),...word(0),...long(0),...long(pos),...key]);
  parts.push(header,a);dir.push(entry);pos+=header.length+a.length;len+=entry.length;
 }
 return new Blob([...parts,...dir,new Uint8Array([...long(0x06054b50),...long(0),...word(dir.length),...word(dir.length),...long(len),...long(pos),0,0])],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
}
