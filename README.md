# THEOS SR 6.4.0

คลังภาพ → จับคู่ไฟล์ → เลือก TIFF → บันทึก Link กลาง เปิดตัวเลือกสร้าง JPG ไว้เพื่อใช้ภาพย่อเดิมหรือบันทึก JPEG ใน Archive อัตโนมัติ เปิดแท็บไว้จนเสร็จ รายการที่มีลิงก์แล้วกดสร้าง JPG ใน Archive ได้เลย ให้ทีมกดอัปเดต ใช้ผ่าน GitHub Pages พร้อมสิทธิ์เขียน Drive ไฟล์ใหญ่แบบไม่บีบอัดที่ไม่มี Overview ใช้แถวตัวอย่างสูงสุด 160 แถว หากเป็น TIFF บีบอัดหรือแบ่งไทล์ที่ไม่มี Overview ที่อ่านได้ ให้เพิ่ม JPG ชื่อเดียวกับ TIFF ใช้ภาพย่อเพื่อดูเท่านั้น

Catalog → Link file → select the TIFF → Save shared link. Keep Create a shared JPG checked to reuse an existing preview or save a JPEG to Archive in the background. Keep this tab open. For existing links click Create shared JPG. Refresh Catalog on other devices. Use GitHub Pages with Drive write access. Large raw TIFFs use up to 160 sampled rows when no suitable overview exists. Large compressed or tiled files without usable overviews may require a matching JPG. JPEGs are for display only.

Generated previews use THEOS_QL_&lt;Drive ID&gt;_&lt;version&gt;.jpg. No original file is overwritten. Background generation is capped at 48 MiB of reads. Test coverage uses virtual BigTIFF and mock Drive responses. Real browser and Drive integration pending.

# THEOS SR 6.3.0

Start in Prepare. Registry metrics and unique area moved to Coverage. Quality history and scores moved to Quality & Reports. IndexedDB THEOS6-QC v1 is unchanged. Keep the same browser profile and origin for saved records. Older browser scripts referencing the removed home tab are historical.

# THEOS SR 6.2.0
คู่มือฉบับย่ออยู่ต้น manual.html เปิด index.html หรือนำไฟล์ทั้งชุดขึ้น GitHub Pages โดยให้ index.html อยู่ที่ root ใช้ python build_static.py หลังแก้ source แล้วรัน npm test หลีกเลี่ยงการใช้ make_site.py ของรุ่นเก่าสร้างทับหน้าใหม่

- Prepare → Quick GeoJSON ทำงานโดยไม่ต้องเปิด Preview การประมาณ Adaptive และ 4 มุมทำในเครื่อง
- Auto ใช้ Exact เมื่อวาด AOI หรือตัดกรอบย่อย ใน Quick GeoJSON ตรวจคำในชื่อไฟล์ AOI, mask, crop, clip, subset, circle, polygon, cutline เท่านั้น ที่เหลือใช้ Adaptive เปลี่ยนเป็น Exact เองได้
- Adaptive ใช้กรอบนอก แถวตัวอย่างอาจพลาดช่องว่าง ใช้ Exact และตรวจ NoData ก่อนลงทะเบียน เลือก Shape mask เพื่อให้ตรงรูป AOI
- Fast QC เป็นค่าเริ่มต้น การนับพื้นที่ทั้งหมดเลือกได้ด้วย Precision ข้อมูล Quality ใน Dashboard เก็บเฉพาะเบราว์เซอร์
- 82 Node tests passed. Test Kit synthetic original and SR x2 tested via bundled worker code in Node, equivalent scores in Fast and Precision. Exact valid counts 259952 / 1039808. Synthetic uncompressed 6144 × 6144 UInt16 4-band image with sloping borders, median of 3 runs for footprint processing excluding open, Adaptive 36 ms (65 rows, 36569358 estimated), Exact 461 ms (36574848 valid). Fast QC 5.13 s vs Precision 5.34 s in one run. Real imagery, browser UI, private server and Drive not verified. Legacy browser test scripts and documents below refer to earlier versions.

## Historical notes for 6.1
# THEOS SR • 6.1.0

พอร์ทัลเตรียมภาพ ตรวจพื้นที่ซ้ำ ประเมินคุณภาพ และจัดการผลิตภัณฑ์ Super Resolution สำหรับทีม THEOS รุ่นนี้ต่อยอดจากชุด 5.2.0 Shared Catalog และอ่านทะเบียนรูปแบบเดิม พอร์ทัลเปิดเป็นภาษาอังกฤษและใช้ Local ก่อนทุกครั้ง

## เริ่มในเครื่อง

- เปิด index.html จากชุดที่แตกไฟล์แล้ว หรือเปิดไฟล์ Offline HTML ที่แจกแยกคู่กัน หน้า Help › Open full user manual / Print มีคำแนะนำภาษาอังกฤษและไทย 18 บท
- ทดสอบภาพ GeoTIFF และชุดฝึกจาก Test Kit แยกต่างหาก อ่าน START_HERE_TH.txt แล้วลองใน Local โดยยังไม่เชื่อม Drive
- สำหรับการทดสอบเว็บ เปิดเทอร์มินัลในโฟลเดอร์นี้ ใช้ `python -m http.server 8000 --bind 127.0.0.1` แล้วเปิด http://127.0.0.1:8000 ใช้โหมดนี้เฉพาะเครื่องทดสอบ
- ผลตรวจและข้อจำกัดอยู่ใน [TEST_RESULTS_V6.md](TEST_RESULTS_V6.md) ส่วนเซิร์ฟเวอร์ทางเลือกอยู่ใน [server/README.md](server/README.md)

## ใช้งานรายโมดูล

| เมนู | จุดเริ่มและผลลัพธ์ |
|---|---|
| Dashboard | แยกจำนวนฉาก งาน ผลิตภัณฑ์ที่ประมวลผล และ TIFF ใน Archive กด Calculate unique area เมื่อต้องการรวมรูปทรงที่ซ้อนกัน |
| Prepare | เปิดและตัดภาพตามพิกเซลหรือขอบเขต เลือกความลึกข้อมูล ส่งออกภาพหรือ GeoJSON และสร้าง Image footprints สำหรับหลายไฟล์ |
| Coverage | เลือก AOI ตรวจฉากเดียวกันด้วยดาวเทียมและเวลา UTC ดูลายม่วงและจุดจองงาน ส่งออกพื้นที่เหลือและรายการลงทะเบียน |
| Catalog | ดู Products เทียบ Archive files จับคู่ไฟล์ด้วย Save shared link และตรวจว่าบัญชีที่สองเห็นลิงก์หลัง Refresh |
| Super Resolution | ใช้รายการตรวจ NaraSpace หรือทดลอง Research ×2 และ Train a model จากภาพคู่ในเครื่องหรือ Drive |
| Compare | นำเข้าภาพคู่ ขยายภาพ ลากเส้นแบ่ง ส่งออกภาพประกอบเป็น PNG หรือ JPG |
| Quality | เลือกไฟล์ผล SR ตั้งเกณฑ์ แบนด์ วิธีนับ และการสุ่ม แล้วตรวจบันทึกรายภาพ |
| Reports | HTML สำหรับพิมพ์ PDF, Excel, CSV, JSON และประวัติในโปรไฟล์เบราว์เซอร์ |
| Help | คู่มือ การแก้ปัญหา และพารามิเตอร์สำหรับโมเดล QC |

## การติดตั้งแทนรุ่นเดิม

1. สำรอง commit และค่าตั้งปัจจุบัน แยกสาขาสำหรับทดสอบ ตรวจว่าไม่มี secret อยู่ใน repository หรือประวัติการเผยแพร่ เปลี่ยน secret ที่เคยเปิดเผยและปิดการใช้งานค่าเดิม
2. แตกไฟล์ ZIP แล้ววางไฟล์ภายในที่รากเดียวกับ index.html เดิม รักษา workflow เดิมที่ใช้เผยแพร่ หากอัปโหลดจากหน้าเว็บเฉพาะไฟล์ที่จำเป็น ใช้ index.html, manual.html, assets และ data พร้อมกัน ห้ามนำไฟล์ Test Kit หรือรายงานผู้ใช้ขึ้น repository
3. ถ้า Pages ใช้ branch ตรง ให้ตรวจ branch และโฟลเดอร์ต้นทาง เช่น main และ /(root) ถ้าใช้ Actions ให้ทดสอบขั้นตอน build เดิมและการคัดลอก manual.html และ assets ให้ครบ กรณีต้องการเผยแพร่เฉพาะเว็บ รัน `python make_site.py` แล้วใช้โฟลเดอร์ site ที่สร้างใหม่เป็น artifact
4. ตรวจหน้าโครงการที่คาดไว้ https://usefulspace.github.io/super-resolution-qa/ หลัง deployment สำเร็จ อ่านเลขรุ่น 6.1.0 สลับภาษา เปิดคู่มือ และทดสอบข้อมูลอ้างอิงก่อนอนุญาตใช้งานจริง
5. ถ้าผลต่างจากเกณฑ์รับมอบ ให้ย้อน commit รุ่นนี้แล้วเผยแพร่ใหม่ หลีกเลี่ยงการลบ GeoJSON หรือไฟล์เชื่อมโยงใน Drive ระหว่างย้อนรุ่น

## การใช้ Google Drive ร่วมกัน

- โปรแกรมยังใช้ Web Client ID และ Registry / Archive จากรุ่น 5.2.0 ใน assets/registry-support.js ค่าเหล่านี้มองเห็นได้จากเว็บ ใครใช้บริการได้ขึ้นกับ OAuth และสิทธิ์โฟลเดอร์ ตั้งเป็น Restricted และเลือกบัญชีหรือกลุ่มงานที่อนุญาต
- Web client ต้องมี JavaScript origin ตรงกับต้นทาง เช่น https://usefulspace.github.io โดยไม่ใส่ path ใช้บัญชีที่มีสิทธิ์ หากเป็น Testing ให้ตรวจรายชื่อ Test users ไฟล์ local แบบ file:// ใช้เชื่อม OAuth ไม่ได้
- ใช้ drive.readonly ซึ่งครอบคลุมการอ่านไฟล์ที่บัญชีนั้นเข้าถึงได้ และ drive.file สำหรับไฟล์ที่แอปสร้างหรือได้รับอนุญาต ระบุโฟลเดอร์ที่เชื่อถือได้ ใช้บัญชีงานที่เหมาะสม ห้ามใส่ client secret หรือ token ในเว็บ
- เก็บงาน .geojson ชั้นแรกของ Registry และผล .tif หรือ .tiff ชั้นแรกของ Archive การส่งออกทะเบียนเป็นการดาวน์โหลด ให้ผู้ดูแลวางไฟล์ลง Drive เองและกด Refresh งานที่เคยจับคู่เฉพาะในเครื่องรุ่นเก่าต้องบันทึกลิงก์กลางครั้งแรก
- เมื่อ Save shared link สำเร็จ ระบบเพิ่มไฟล์ THEOS_SHARED_LINK_…json ใน Registry สำหรับคู่โฟลเดอร์และ Job ID นั้น ผู้ใช้คนอื่นกด Refresh หรือเปิด Catalog ไว้เพื่อรออัปเดตระหว่างเชื่อมต่อ เปลี่ยนไฟล์ด้วย Relink ระบบใช้เหตุการณ์ที่สร้างล่าสุด
- การอ่านซ้ำในเซสชันจะใช้ข้อมูล JSON ที่ไม่เปลี่ยนแปลงจากแคช เมื่อหมดสิทธิ์ ลิงก์ในแคชใช้ตรวจย้อนหลังเท่านั้น ต้องยืนยันบัญชีเพื่อดาวน์โหลดอีกครั้ง ใช้ Disconnect และล้างประวัติ Reports เมื่อใช้เครื่องร่วมกัน
- ไม่มีการล็อกพื้นที่ข้ามบัญชี ตรวจผู้รับผิดชอบและเวลาปรับปรุงก่อนใช้โควตา ใช้การยืนยันสองบัญชีกับโฟลเดอร์ทดสอบก่อนใช้ทะเบียนจริง

## ขอบเขตและวิธีตรวจคุณภาพ

Fast คำนวณจำนวนเซลล์และพื้นที่กริดรวมขอบดำสำหรับวางแผน การให้คะแนนยังอ่านข้อมูลจริง Single นับเต็มภาพตามแบนด์อ้างอิง ค่าเริ่มต้น Quality คือ Band 1 ส่วน Precision นับเมื่อมีข้อมูลอย่างน้อยหนึ่งแบนด์รวม NIR โดยยึดแท็ก NoData อื่นของไฟล์ก่อน ใช้ Precision เมื่อต้องการยืนยันยอดสุดท้าย ความเร็วของ Single ขึ้นกับโครงสร้าง TIFF โดยเฉพาะแบบจัดแบนด์รวมกัน

เกณฑ์เริ่มต้นคือ 3/3 ที่ NIQE ≤ 5.5, BRISQUE ≤ 45 และ PIQE ≤ 40 การเปลี่ยนเป็น 2/3 ยังต้องคำนวณครบทั้งสามค่า ไฟล์ที่คำนวณไม่ได้เป็น ERROR ค่าดังกล่าวเป็นเกณฑ์ภายในที่ต้องทวนสอบกับภาพจริง ผลวัดภาพแบบไม่มีอ้างอิงไม่ยืนยันความถูกต้องเชิงเรขาคณิตหรือรังสี

NaraSpace ใช้การส่งงานผ่านช่องทางของผู้ให้บริการแยกต่างหาก ต้องตรวจข้อจำกัดปัจจุบัน สิทธิ์ส่งภาพและโควตาก่อนทุกครั้ง การอ่าน BigTIFF ขึ้นกับการบีบอัด พิกัด และความจำเครื่อง การตัดภาพเกิน 512 MiB ต้องใช้การบันทึกตรงลงดิสก์ในเบราว์เซอร์ที่รองรับ

Research ×2 มี Bicubic และ Lanczos 3 สำหรับเทียบผล และ Residual CNN สำหรับทดลองเรียนรู้จากตัวอย่าง 3 × 3 พิกเซลผ่านคอนโวลูชัน 8 ตัวกรองและชั้นทำนายส่วนต่างสำหรับ 4 พิกเซล ผล SR จำกัดข้อมูลดิบ 256 MiB ใช้ TIFF unsigned 8 หรือ 16 บิต 1–8 แบนด์ ไม่มี alpha หรือหน้ากาก ใช้แท็ก NoData เป็น 0 หรือไม่มีแท็ก เตรียมชุด train, val, test แยกพื้นที่กัน แต่ละชุดมี LR และ HR ที่ชื่อไฟล์ตรงคู่กัน ขนาด HR สองเท่าในทั้งสองแกน ที่เก็บข้อมูล Drive สำหรับชุดฝึกควรแยกจาก Registry และ Archive

## Build and test

Use Node 24 and Python 3.11+ at the repository root. The browser runtime has no npm install step. Modify the individual source modules in assets and rebuild the bundles. The optional private worker imports the same individual processing modules.

```sh
python fetch_data.py
python build_static.py
python build_single.py
node --test tests/*.test.js
python make_site.py
```

The first command validates the supplied model by digest. The standalone output goes to dist/index.html. The site export requires a new site directory, so it will leave an existing export untouched. Browser tests and optional GDAL fixtures are described in TEST_RESULTS_V6.md.

The new research model in assets/sr.js and assets/sr-worker.js carries the MIT notice in assets/SR-LICENSE.txt. The notice applies only to that implementation. Use imagery and trained weights under their respective permissions.

## Data and acknowledgements

- [NIQE pristine parameters](https://github.com/xinntao/EDVR/tree/master/basicsr/metrics) and [OpenCV BRISQUE LIVE model and ranges](https://github.com/opencv/opencv_contrib/tree/4.x/modules/quality/samples). The source URLs and SHA-256 values are recorded in `data/trained.json`. Browser implementations of these metrics and PIQE should be validated against the team's reference scenes before operational acceptance.
- [Natural Earth](https://github.com/nvkelso/natural-earth-vector/tree/v5.1.1/geojson) overview geography and populated places, public domain. Optional street tiles © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright).
- Polygon clipping uses polygon-clipping 0.15.7. See `assets/vendor/polygon-clipping-license.md`. Inter and Noto Sans Thai license files are in `assets/fonts/`.
- Includes the portal's local TIFF reader, map data, offline metrics and Thai/English manual. Browser memory and the source TIFF's compression, tiling and coordinate system affect compatibility. Unsupported data should be converted in desktop GIS first.

