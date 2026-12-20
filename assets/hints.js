// Bilingual, local contextual help. No changes to calculation or input values.
export const parameterHints={
linkQL:['After saving the link, reuse a matching image or create a small JPEG in the Archive folder.','หลังบันทึกลิงก์ ระบบจะใช้ภาพย่อที่มีอยู่หรือสร้าง JPEG ขนาดเล็กในโฟลเดอร์ Archive'], 
cropMethod:['Auto estimates full scenes and scans cropped areas. Select Exact for registration.','Auto ประมาณภาพเต็มและตรวจกรอบตัดจริง เลือก Exact เพื่อลงทะเบียน'],
srMethod:['Choose interpolation or load trained weights.','เลือกวิธีประมาณค่าหรือโมเดลที่ฝึกแล้ว'],
dataset6:['Root of the restricted six-folder dataset.','ใช้โฟลเดอร์แม่ที่มีชุดฝึกครบทั้งหกโฟลเดอร์'],
route6:['Local is the default. Send only approved TIFFs to your own server.','ค่าเริ่มต้นคำนวณในเครื่อง ส่งเฉพาะภาพที่ได้รับอนุญาต'],
api6:['Enter an approved HTTPS origin with no path.','กรอกต้นทาง HTTPS ที่อนุมัติแล้วโดยไม่มีพาธ'],
key6:['Temporary key from your private server administrator.','ใช้รหัสที่ผู้ดูแลเซิร์ฟเวอร์ออกให้เท่านั้น'],

fpNoData:["Single checks the selected band. Precision excludes all-zero data bands including NIR. A nonzero NoData tag takes priority. Tags only keeps untagged zeros.","THEOS ตัดพิกเซลที่ทุกแบนด์รวม NIR เป็นศูนย์ ถ้าไฟล์กำหนด NoData ค่าอื่นจะใช้ค่าที่กำหนดก่อน เลือกเฉพาะค่าที่ระบุในไฟล์เพื่อเก็บศูนย์ที่ไม่มีแท็ก"],
cropNoDataRule:["Single checks the selected band. Precision excludes all-zero data bands including NIR. A nonzero NoData tag takes priority. Tags only keeps untagged zeros.","THEOS ตัดพิกเซลที่ทุกแบนด์รวม NIR เป็นศูนย์ ถ้าไฟล์กำหนด NoData ค่าอื่นจะใช้ค่าที่กำหนดก่อน เลือกเฉพาะค่าที่ระบุในไฟล์เพื่อเก็บศูนย์ที่ไม่มีแท็ก"],
qcNoDataRule:["Fast estimates the full grid including borders. Single checks the selected band. Precision excludes all-zero data bands including NIR. A nonzero NoData tag takes priority. Tags only keeps untagged zeros.","THEOS ตัดพิกเซลที่ทุกแบนด์รวม NIR เป็นศูนย์ ถ้าไฟล์กำหนด NoData ค่าอื่นจะใช้ค่าที่กำหนดก่อน เลือกเฉพาะค่าที่ระบุในไฟล์เพื่อเก็บศูนย์ที่ไม่มีแท็ก"],

fpKind:['Adaptive samples outer edges. Exact traces valid pixels. Corners include the full grid.','สแกนเต็มภาพเพื่อตัดขอบดำ กรอบด่วนใช้วางแผนและรวมพื้นที่ไม่มีข้อมูล'],
fpRole:['Source creates a Reserved draft. SR output creates a Pending QC draft linked by filename.','ภาพต้นฉบับสร้างร่างจองพื้นที่ ผลลัพธ์ SR สร้างร่างรอตรวจ QC พร้อมชื่อไฟล์ในคลัง'],

budget:["Optional area budget to compare against the per-job sum. Local only.","ใส่โควตาพื้นที่เพื่อเทียบกับผลรวมรายงาน เก็บเฉพาะในหน้าต่างนี้"],
pickFilter:["Search files listed directly inside the connected Archive folder.","ค้นหาเฉพาะไฟล์ที่อยู่ในโฟลเดอร์ Archive ที่เชื่อมต่อ"],
driveClient:["Google Cloud OAuth web client ID, not a secret.", "OAuth client ID จาก Google Cloud ไม่ใช่รหัสลับ"],
driveRegistry:["Private registry folder URL or ID.", "URL หรือ ID โฟลเดอร์ GeoJSON ส่วนตัว"],
driveArchive:["Private archive folder URL or ID.", "URL หรือ ID โฟลเดอร์ภาพส่วนตัว"],
regSearch:["Search job, source scene or satellite.", "ค้นหางาน ฉาก หรือดาวเทียม"],
regFrom:["Inclusive acquisition start date UTC.", "วันเริ่มต้นถ่ายภาพ UTC"],
regTo:["Inclusive acquisition end date UTC.", "วันสิ้นสุดถ่ายภาพ UTC"],
regFilter:["Filter displayed status only. Overlap checks all loaded records.", "กรองเฉพาะแผนที่ ตรวจซ้ำจากรายการทั้งหมด"],
regJob:["Stable unique job ID. Reuse ID to update status.", "รหัสงานไม่ซ้ำ ใช้รหัสเดิมเมื่ออัปเดตสถานะ"],
regScene:["Verify exact original scene ID, not crop filename.", "ตรวจรหัสฉากต้นฉบับ ไม่ใช่ชื่อไฟล์ตัด"],
regDate:["Original acquisition time in UTC, not processing date.", "เวลาถ่ายต้นฉบับ UTC ไม่ใช่วันประมวลผล"],
regSatellite:["Select the original acquisition satellite.", "เลือกดาวเทียมที่ถ่ายภาพต้นฉบับ"],
regModel:["Record SR model and scale if known.", "ระบุโมเดลและอัตราขยายถ้าทราบ"],
regStatus:["Job status; QC Passed requires actual QC result.", "สถานะงาน ผ่าน QC ต้องมีผลตรวจจริง"],
regAsset:["Exact unique archive filename or file ID.", "ชื่อไฟล์ในคลังที่ไม่ซ้ำหรือ ID ไฟล์"],
catSearch:["Search product or source scene.", "ค้นหาผลิตภัณฑ์หรือฉาก"],
catFrom:["Acquisition start date UTC.", "วันเริ่มถ่าย UTC"],
catTo:["Acquisition end date UTC.", "วันสิ้นสุดถ่าย UTC"],
catQC:["Show all jobs by default, or filter by QC, status or download availability.","เริ่มจากงานทั้งหมด เลือกคัดตาม QC สถานะงาน หรือความพร้อมดาวน์โหลด"],

 required:['The default requires all three metrics. The optional 2/3 rule still needs three scores.','ค่าเริ่มต้นผ่านครบสามเกณฑ์ ทางเลือก 2/3 ต้องคำนวณได้ครบทั้งสามตัว'], 
 compareSplit:['Drag the divider to reveal more of either image.','ลากเส้นแบ่งเพื่อดูภาพก่อนและหลังมากขึ้น'],
 compareFormat:['Export rendered 8-bit previews without georeferencing. PNG is lossless; JPEG is lossy.','ส่งออกภาพแสดงผล 8 บิตไม่มีพิกัด PNG ไม่สูญเสียข้อมูลภาพแสดงผล JPEG มีการบีบอัดสูญเสีย'],

 niqe:['Naturalness Image Quality Evaluator: compares image statistics with a pristine-image model. Lower is better. Default maximum 5.5; a higher score can indicate unnatural texture, noise or artefacts. Not proof of geometric or radiometric accuracy.','ดัชนีความเป็นธรรมชาติของภาพ เปรียบเทียบสถิติภาพกับโมเดลภาพคุณภาพดี ยิ่งต่ำยิ่งดี ค่าเกณฑ์เริ่มต้นไม่เกิน 5.5 คะแนนสูงอาจบ่งชี้พื้นผิวไม่เป็นธรรมชาติ สัญญาณรบกวน หรือสิ่งแปลกปลอม ไม่ใช่หลักฐานความถูกต้องทางเรขาคณิตหรือรังสี'],
 brisque:['Blind/Referenceless Image Spatial Quality Evaluator: estimates perceptual distortion using natural-scene statistics and a trained model. Lower is better. Default maximum 45.','ประเมินความผิดเพี้ยนทางการรับรู้โดยใช้สถิติภาพธรรมชาติและโมเดลที่ฝึกไว้ ยิ่งต่ำยิ่งดี ค่าเกณฑ์เริ่มต้นไม่เกิน 45'],
 piqe:['Perception-based Image Quality Evaluator: measures local distortions in active image blocks without a reference image. Lower is better (typically 0–100). Default maximum 40.','ประเมินความผิดเพี้ยนเฉพาะบริเวณในบล็อกภาพที่มีรายละเอียดโดยไม่ใช้ภาพอ้างอิง ยิ่งต่ำยิ่งดี (โดยทั่วไป 0–100) ค่าเกณฑ์เริ่มต้นไม่เกิน 40'],
 cutoff:['Sampling starts when the longer image dimension is at least this value (pixels). Enter any positive integer or choose a suggested value. Default 5,000; otherwise full-scene QC, subject to the 25 MP safety limit. Sampling uses five distinct windows, up to 1,024 × 1,024 px each, with at least 95% valid pixels.','เริ่มสุ่มเมื่อด้านที่ยาวที่สุดของภาพมีขนาดตั้งแต่ค่านี้ขึ้นไป (พิกเซล) เลือกค่าที่แนะนำหรือกรอกจำนวนเต็มบวกเอง ค่าเริ่มต้น 5,000 หากเล็กกว่าจะประเมินเต็มภาพ ภายใต้เพดาน 25 ล้านพิกเซล สุ่ม 5 กรอบที่ตำแหน่งไม่ซ้ำ ขนาดสูงสุดกรอบละ 1,024 × 1,024 พิกเซล และต้องมีพิกเซลที่ใช้ได้อย่างน้อย 95%'],
 seed:['Initial integer for reproducible random sampling (0–4,294,967,295). Default 42. Same image and settings give the same sample locations; changing it may change scores. No effect on full-scene QC.','จำนวนเต็มเริ่มต้นสำหรับสุ่มตำแหน่งซ้ำได้ (0–4,294,967,295) ค่าเริ่มต้น 42 ภาพและเงื่อนไขเดิมให้ตำแหน่งสุ่มเดิม เปลี่ยน Seed อาจทำให้คะแนนเปลี่ยน ไม่มีผลกับการประเมินเต็มภาพ'],
 bands:['One or three distinct 1-based band numbers, separated by commas. Default 1,2,3. Specify red, green, blue in that order for RGB; single-band imagery automatically uses band 1. Check the product band order.','ระบุหมายเลขแบนด์เริ่มจาก 1 จำนวน 1 หรือ 3 แบนด์ที่ไม่ซ้ำกัน คั่นด้วยจุลภาค ค่าเริ่มต้น 1,2,3 สำหรับ RGB ให้เรียงแดง เขียว น้ำเงิน ภาพแบนด์เดียวใช้แบนด์ 1 อัตโนมัติ ตรวจสอบลำดับแบนด์ของผลิตภัณฑ์'],
 stretch:['Percentile stretch for preview only. Default 2–98% ignores extreme values to improve contrast; Min–Max uses the full display range. Exported DN and QC are unchanged.','ยืดช่วงความเข้มสำหรับแสดงภาพเท่านั้น ค่าเริ่มต้น 2–98% ลดอิทธิพลค่าสุดโต่งเพื่อเพิ่มความชัด ส่วน Min–Max ใช้ช่วงเต็ม ไม่เปลี่ยน DN ที่ส่งออกหรือ QC'],
 gamma:['Nonlinear preview brightness adjustment. Default 1.25; larger values brighten mid-tones. Does not modify exported DN or QC.','ปรับความสว่างช่วงกลางแบบไม่เชิงเส้นเฉพาะภาพแสดงผล ค่าเริ่มต้น 1.25 ค่าสูงขึ้นทำให้โทนกลางสว่างขึ้น ไม่เปลี่ยน DN ที่ส่งออกหรือ QC'],
 brightness:['Adds a brightness offset to the preview. Default 0. Positive brightens, negative darkens; source DN and QC remain unchanged.','เพิ่มหรือลดความสว่างเฉพาะภาพแสดงผล ค่าเริ่มต้น 0 ค่าบวกเพิ่มความสว่าง ค่าลบลดความสว่าง ไม่เปลี่ยน DN หรือ QC'],
 cropShape:['Rectangle: drag or enter exact bounds. Circle: drag from centre to radius. Polygon: click vertices and Finish polygon. Import boundary: load GeoJSON, KML or SHP + PRJ. Coordinates are source pixels, not ground metres.','สี่เหลี่ยม: ลากกรอบหรือกรอกขนาด วงกลม: ลากจากศูนย์กลางกำหนดรัศมี Polygon: คลิกจุดยอดแล้วปิดรูป นำเข้าขอบเขต: โหลด GeoJSON, KML หรือ SHP + PRJ พิกัดเป็นพิกเซลต้นฉบับ ไม่ใช่เมตรบนพื้นดิน'],
 maskMode:['Bounding rectangle retains all pixels inside the enclosing box (recommended for NaraSpace). Shape mask sets TIFF pixels outside the shape to NoData, or PNG outside to transparency. Confirm vendor compatibility.','กรอบสี่เหลี่ยมครอบเก็บพิกเซลทั้งหมดในกรอบ (แนะนำสำหรับ NaraSpace) แบบ Shape mask กำหนดนอกขอบ TIFF เป็น NoData หรือ PNG โปร่งใส ควรตรวจสอบการรองรับของผู้ให้บริการ'],
 maskNoData:['Integer fill for TIFF pixels outside the shape. Preserve existing NoData when present; choose a value within the output bit depth that does not collide with original valid DN. Default 0 when no existing value.','จำนวนเต็มสำหรับพิกเซล TIFF นอกขอบ หากมี NoData เดิมให้ใช้ค่าเดิม เลือกค่าที่อยู่ในช่วงบิตผลลัพธ์และไม่ซ้ำกับ DN ที่มีข้อมูล ค่าเริ่มต้น 0 เมื่อไม่มีค่าเดิม'],
 x:['Left edge of crop in source pixels, measured from image origin (0,0). Editable for rectangles only.','ขอบซ้ายของกรอบตัดเป็นพิกเซลต้นฉบับจากจุดกำเนิด (0,0) กรอกได้เมื่อเลือกสี่เหลี่ยม'],
 y:['Top edge of crop in source pixels, measured downward from image origin (0,0). Editable for rectangles only.','ขอบบนของกรอบตัด นับพิกเซลลงจากจุดกำเนิด (0,0) กรอกได้เมื่อเลือกสี่เหลี่ยม'],
 cw:['Crop width in original pixels. For circle/polygon this is the enclosing rectangle width, calculated automatically.','ความกว้างกรอบตัดเป็นพิกเซลต้นฉบับ สำหรับวงกลม/Polygon คือความกว้างกรอบครอบที่คำนวณอัตโนมัติ'],
 ch:['Crop height in original pixels. For circle/polygon this is the enclosing rectangle height, calculated automatically.','ความสูงกรอบตัดเป็นพิกเซลต้นฉบับ สำหรับวงกลม/Polygon คือความสูงกรอบครอบที่คำนวณอัตโนมัติ'],
 outputDepth:['Preserve original DN or promote 8 to 16 without scaling. Reducing 16 to 8 maps the full DN range linearly and loses precision; masked or NoData pixels use reserved zero. NaraSpace requires 16-bit.','คงค่า DN หรือเพิ่ม 8 เป็น 16 โดยไม่ปรับสเกล การลด 16 เป็น 8 ปรับช่วง DN เต็มแบบเชิงเส้นและสูญเสียความละเอียด ใช้ศูนย์สำหรับ NoData หรือ mask ระบบ NaraSpace ต้องการ 16 บิต'],
 aoiEPSG:['Optional source EPSG for SHP if its .prj is missing. Supported: 4326, 3857, 32601–32660, 32701–32760. Do not guess the CRS.','EPSG ต้นทางของ SHP หากไม่มี .prj รองรับ 4326, 3857, 32601–32660, 32701–32760 อย่าคาดเดาระบบพิกัด'],
 reportTitle:['Custom document title. Leave blank for the default title in the chosen report language.','ตั้งชื่อเอกสารเอง หากเว้นว่างจะใช้ชื่อเริ่มต้นตามภาษารายงาน'],
 reportDate:['Date displayed on the report, independent of actual processing time. Default is today on your device.','วันที่แสดงในรายงาน แยกจากเวลาประมวลผลจริง ค่าเริ่มต้นคือวันที่ปัจจุบันของอุปกรณ์'],
 reportLang:['Choose English or Thai for the report independently of the portal interface. Original file names and raw error diagnostics remain unchanged.','เลือกภาษาอังกฤษหรือไทยสำหรับรายงานโดยไม่ขึ้นกับภาษาหน้าจอ ชื่อไฟล์และข้อความข้อผิดพลาดต้นฉบับจะไม่ถูกแปล'],
 reportRef:['Optional reference number or document ID for traceability.','เลขที่เอกสารหรือรหัสอ้างอิงสำหรับตรวจสอบย้อนหลัง (ไม่บังคับ)'],
 reportAuthor:['Optional name of the report preparer.','ชื่อผู้จัดทำรายงาน (ไม่บังคับ)'],
 reportReviewer:['Optional name of the person reviewing the report.','ชื่อผู้ตรวจทานรายงาน (ไม่บังคับ)'],
 reportCoverage:['Include image dimensions, pixel counts, CRS, and sum of known valid data areas. Excludes explicit NoData; sums may overlap.','รวมขนาดภาพ จำนวนพิกเซล CRS และผลรวมพื้นที่ข้อมูลจริง ไม่รวม NoData แต่อาจมีพื้นที่ซ้อนทับ ไม่ใช่พื้นที่บนพื้นดินที่ไม่ซ้ำ'],
 reportSummary:['Include counts by QC status, number of metrics passed, and average metric scores.','รวมจำนวนภาพตามสถานะ QC จำนวนดัชนีที่ผ่าน และค่าเฉลี่ยคะแนน'],
 reportQuicklook:['Add a full-scene thumbnail from the exact assessed image to the per-image report. Select size or Off. Preview stretch is display-only.','เพิ่มภาพย่อเต็มฉากจากไฟล์ที่ตรวจสอบจริง เลือกขนาดหรือปิด การปรับความสว่างมีผลเฉพาะการแสดงผล'],
 reportResults:['Include per-image NIQE, BRISQUE, PIQE, thresholds and QC decision.','รวม NIQE, BRISQUE, PIQE เกณฑ์ และผล QC รายภาพ'],
 reportTime:['Include elapsed processing time for each image in seconds.','รวมเวลาประมวลผลแต่ละภาพเป็นวินาที'],
 reportMethod:['Include sampling method, seed, bands, cutoff and original error diagnostics. Off by default.','รวมวิธีสุ่ม Seed แบนด์ Cutoff และข้อความข้อผิดพลาดต้นฉบับ ปิดไว้เป็นค่าเริ่มต้น'],
 advice:['Include review suggestions for failed metrics or incomplete calculations. Off by default; suggestions are not confirmed diagnoses.','รวมข้อแนะนำสำหรับดัชนีที่ไม่ผ่านหรือคำนวณไม่ครบ ปิดไว้เป็นค่าเริ่มต้น ข้อแนะนำไม่ใช่การวินิจฉัยที่ยืนยันแล้ว'],
 reportSign:['Include preparer and reviewer signature/date fields.','รวมช่องชื่อ ลายมือชื่อ และวันที่สำหรับผู้จัดทำและผู้ตรวจทาน']
};

export function initParameterHints(){
 const popup=document.createElement('div');popup.id='parameterTooltip';popup.className='parameter-tooltip';popup.setAttribute('role','tooltip');popup.hidden=true;document.body.append(popup);
 let active=null,pinned=false,leaveTimer=null;
 const language=()=>document.getElementById('lang').value==='TH'?1:0;
 function place(){
  if(!active||popup.hidden)return;
  const a=active.getBoundingClientRect(),pad=8,w=popup.offsetWidth,h=popup.offsetHeight;
  const x=Math.max(pad,Math.min(a.left+a.width/2-w/2,window.innerWidth-w-pad));
  let y=a.top-h-9;if(y<pad)y=a.bottom+9;
  y=Math.max(pad,Math.min(y,window.innerHeight-h-pad));popup.style.left=x+'px';popup.style.top=y+'px';
 }
 function hide(){clearTimeout(leaveTimer);if(active)active.setAttribute('aria-expanded','false');active=null;pinned=false;popup.hidden=true}
 function show(el){(el.closest('dialog')||document.body).append(popup);clearTimeout(leaveTimer);if(active!==el){hide();active=el}popup.textContent=parameterHints[el.dataset.hint][language()];popup.hidden=false;el.setAttribute('aria-expanded','true');place()}
 for(const [id,translations] of Object.entries(parameterHints)){
  const input=document.getElementById(id),label=input?.closest('label');if(!label)continue;label.removeAttribute('title');
  const icon=document.createElement('span');icon.className='parameter-hint';icon.textContent='i';icon.tabIndex=0;icon.setAttribute('role','button');icon.dataset.hint=id;icon.setAttribute('aria-expanded','false');icon.setAttribute('aria-controls',popup.id);icon.setAttribute('aria-label','Information: '+id);
  const description=document.createElement('span');description.className='sr-only';description.id='hint-description-'+id;description.textContent=translations[language()];document.body.append(description);input.setAttribute('aria-describedby',description.id);icon.setAttribute('aria-describedby',description.id);
  if(input.type==='checkbox')label.append(icon);else label.insertBefore(icon,input);
  icon.addEventListener('pointerenter',e=>{if(e.pointerType!=='touch'&&!pinned)show(icon)});
  icon.addEventListener('pointerleave',()=>{if(active===icon&&!pinned&&document.activeElement!==icon)leaveTimer=setTimeout(hide,180)});
  icon.addEventListener('focus',()=>{if(!pinned)show(icon)});
  icon.addEventListener('blur',()=>{if(active===icon&&!pinned)hide()});
  icon.addEventListener('click',e=>{e.preventDefault();e.stopPropagation();if(active===icon&&pinned)hide();else{show(icon);pinned=true}});
  icon.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();icon.click()}else if(e.key==='Escape'){e.preventDefault();hide()}});
 }
 popup.addEventListener('pointerenter',()=>clearTimeout(leaveTimer));popup.addEventListener('pointerleave',()=>{if(!pinned&&document.activeElement!==active)leaveTimer=setTimeout(hide,180)});document.addEventListener('pointerdown',e=>{if(!e.target.closest('.parameter-hint,.parameter-tooltip'))hide()});
 document.querySelectorAll('.tab').forEach(b=>b.addEventListener('click',hide));document.addEventListener('keydown',e=>{if(e.key==='Escape')hide()});window.addEventListener('resize',()=>place());window.addEventListener('scroll',()=>{if(pinned)place();else hide()},true);
 document.getElementById('lang').addEventListener('change',()=>{for(const [id,t] of Object.entries(parameterHints)){const d=document.getElementById('hint-description-'+id);if(d)d.textContent=t[language()];const b=document.querySelector('[data-hint="'+id+'"]');if(b)b.setAttribute('aria-label',(language()?'ข้อมูล: ':'Information: ')+id)}if(active)show(active)});
}
