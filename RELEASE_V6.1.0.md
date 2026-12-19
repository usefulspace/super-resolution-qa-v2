# 6.1.0 candidate
- Crop preview uses a background worker and a single sampled raster read, with timeout and cancellation when changing files.
- QC rows automatically saved to existing IndexedDB history; dashboard shows latest results by file name, size and lastModified. Local browser only, not shared Drive. This identity is not a content hash.
- SR navigation hidden; Reports moved into Quality. Existing SR code retained.
- NoData choices annotated with suggested THEOS band names; actual band order must be verified. No automatic spectral identification.
- Node regression suite: 78 passed, 0 failed. Browser integration test blocked by environment navigation policy (both localhost and file URL). Real large SR TIFF not provided; crop performance and browser persistence require acceptance testing.
- Existing TEST_RESULTS_V6.md describes the old release, not this candidate. Old browser scripts referencing SR/Reports tabs need updating.
