# THEOS SR 6.0.0 • Release checks

18 December 2026 • Base archive THEOS_Update_v5.2.0_Shared_Catalog.zip

**สถานะ** ผ่านการตรวจในสภาพแวดล้อมทดสอบ พร้อมให้ทีมทดลองกับชุดข้อมูลจำลอง ควรตรวจเทียบกับภาพจริง บัญชี Google ของหน่วยงาน และเงื่อนไขการส่งงานที่ได้รับอนุมัติก่อนใช้งานผลิตจริง

## Results

| Scope | Observed |
|---|---|
| Node.js 24.24.0 | 78 tests passed, 0 failed, 0 skipped. Includes existing portal cases and tests for reference planes, alpha, missing data, model validation, SR grids, interpolation, reporting, strict QC and Drive link caching. |
| Chromium 131, Linux | 9 views checked at 1440, 1180 and 390 px viewport widths without page overflow. English default, Thai switch and both manuals checked on HTTP and standalone file. |
| Standalone | Tested with browser networking disabled. Local registry, GeoJSON, footprint generation, training, CNN output, compare, QC, reports, history and reopening succeeded. |
| Image inventory | GDAL + NumPy cross-check. 512 × 512, 4-band UInt16 EPSG 32647. Fast 262,144 grid cells includes NoData. Single Band 1 259,888 valid. Precision 259,952 valid. |
| Crop and overlap | X 10, Y 12, W 384, H 384 gave 147,312 valid cells and 0.036828 km². DEMO-WEST intersected about 50.7%, remaining about 49.3%. Four separate demo jobs returned about 27.516282 km² of union. |
| Large raster I/O | Sparse synthetic BigTIFFs of 4,969,050,134 and 9,997,340,558 bytes. Read previews and found 2 Band 1 and 3 all-band valid pixels near the file ends in Node. Chromium read Fast bounds and traced Precision data geometry for both. |
| Local research | Six files, three synthetic pairs, 18 epochs. Test RMSE 0.436 DN and nearest baseline 8.421 DN. A saved model was reloaded for inference. Output 1,024 × 1,024 with 4 bands at 0.25 m and unchanged upper-left coordinates and EPSG. GDAL counted 1,039,808 valid cells. |
| Quality | Input fixture NIQE 15.9798, BRISQUE 55.5762, PIQE 37.0465. Default thresholds yield 1/3 and FAIL as intended. A zero-only image returned ERROR. The SR output passed through Send to Quality and completed with a FAIL decision. |
| Exports | Saved a PNG comparison and JPG preview, checked dimensions, parsed an XLSX with openpyxl, verified 259,952 valid px, exported CSV and JSON, generated HTML and a print PDF, reopened an IndexedDB result after reload and confirmed inline quicklook. |
| Local CPU service | Actual Node server on loopback. Tested health access 401, 403 and 200. Declining upload generated zero POST requests. Confirming sent a TIFF. The two-file QC batch matched local scores within rounding. Footprint and Bicubic ×2 completed. |
| Shared Catalog | Simulated Google Identity and Drive HTTP responses with independent browser profiles. A created a shared link. B saw a download URL and a 512 × 512 preview after refresh. Denied writes returned 403. After 401, four jobs stayed visible and downloads were disabled until reconnect. The link survived reload. Six training files loaded via the mock. |
| Documentation | English and Thai web guides have 18 sections each. The Thai PDF has 20 pages with 18 tested links from its contents page. |

## Limits of verification

- No real OAuth sign-in, Google account permissions, Drive writes or downloads, production website deployment, production TLS proxy, paid service call or NaraSpace submission. No test with actual Microsoft Edge enterprise policy or long-duration sessions.
- Sparse BigTIFF tests exercise file offsets and full scans. These files contain mostly zeros. They do not benchmark a dense or compressed 10 GB scene, a 10 GB network transfer, or a full-size direct-to-disk crop. The single-band path can save I/O for planar TIFFs. Interleaved TIFFs may still read all samples. No fixed speedup is claimed.
- The HR test pairs were created by processing synthetic LR patterns. The reported RMSE is a workflow check only. Compare trained models with independent real pairs before applying to operational imagery. No validation against NaraSpace or an official acceptance test set has been performed.
- The optional CPU service needs deployment, access control, resource caps, retention checks and load testing inside a trusted network. The current service is for a single concurrent operation. GitHub Pages hosts only the static interface.

## Reproduce

Run from the repository root. Python 3.11+ and Node.js 24. The base tests do not require npm downloads.

```sh
python fetch_data.py
python build_static.py
python build_single.py
node --test tests/*.test.js
```

The optional browser suite uses Python Playwright with Chromium, Pillow and openpyxl. Set QA_INPUT to an extracted Test Kit directory or the new directory created by the GDAL fixture maker. QA_OUTPUT must be a separate disposable directory outside the site. Set CHROMIUM_PATH if the browser is installed separately. Port 18790 must be free for the loopback worker. The shared test intercepts Google API requests with test responses.

```sh
export QA_INPUT="$PWD/../test-input"
export QA_OUTPUT="$PWD/../test-output"
python tests/browser/screen.py
python tests/browser/manual-check.py
python tests/browser/flow.py
python tests/browser/more.py
python tests/browser/shared.py
python tests/browser/flow.py offline
```

Optional large test using GDAL with NumPy and a fresh destination on a suitable local disk. Allow at least 16 GB outside synced folders. Use a filesystem supporting files larger than 4 GB. Omit --large to make only the small examples.

```sh
export QA_INPUT="$PWD/../big-synthetic"
python tests/make-fixtures.py "$QA_INPUT" --large
node tests/large-regression.mjs "$QA_INPUT/BigTIFF.tif" "$QA_INPUT/TenGB.tif"
python tests/browser/large-ui.py
```

## ตรวจรับก่อนใช้งานจริง

- [ ] เปลี่ยนและยกเลิก Client secret ที่เคยเปิดเผย กำหนดสิทธิ์ Registry และ Archive แบบ Restricted
- [ ] เปิดเว็บทดสอบด้วย Edge และ Chrome ที่ใช้จริง ลองสองบัญชีในโฟลเดอร์ฝึก ตรวจชื่อภาพและสิทธิ์ดาวน์โหลด หลังรีเฟรช หลังหมดอายุ และหลังสลับบัญชี
- [ ] ทดสอบภาพจริงทั้งขอบดำ รูปหมุน แบนด์ NIR และขนาดใหญ่ ตรวจพิกเซลกับ GIS และเทียบคะแนนกับชุดอ้างอิงของหน่วยงาน
- [ ] ตรวจการส่ง NaraSpace ตามช่องทางที่อนุมัติ รวมการคิดโควตาและสิทธิ์ในภาพ ทวนผลที่รับกลับก่อนจัดเก็บ
- [ ] ตรวจการสำรองข้อมูล ขั้นตอนย้อนรุ่น และผู้รับผิดชอบ Registry ก่อนเปิดให้ทีมใช้งาน

