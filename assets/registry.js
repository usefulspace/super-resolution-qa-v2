// Browser-only registry. Credentials are session-only; settings are non-secret.
(() => {
  const R = $,
    colors = {
      Reserved: '#9daec1',
      Processing: '#f4bd4d',
      'Pending QC': '#fb923c',
      'QC Passed': '#41d790',
      'QC Failed': '#f26980',
    },
    local = new Map(),
    remote = new Map();
  let archive = [],
    candidate = null,
    scan = null,
    quality = null,
    token = null,
    updated = null,
    connected = false,
    overlap = null,
    view = null,
    tiles = false,
    dragging = null,
    lastMatches = [],
    busy = false,
    authPending = false,
    authEpoch = 0,
    expiresAt = 0,
    activeSettings = null,
    sdkPromise = null,
    cropCache = null;
  const msg = (s) => {
      R('registryStatus').textContent = s;
      if (R('edit').open) R('editStatus').textContent = s;
    },
    num = (n) => (Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: 6 }) : '—'),
    safeId = (s) => /^[A-Za-z0-9_-]{10,}$/.test(s || ''),
    idFrom = (s) => {
      s = s.trim();
      return s.match(/\/folders\/([\w-]+)/)?.[1] || s.match(/\/d\/([\w-]+)/)?.[1] || s;
    },
    now = () => new Date().toISOString(),
    go = (id) => document.querySelector('.tab[data-tab="' + id + '"]').click(),
    jsonDownload = (o, name) =>
      download(new Blob([JSON.stringify(o)], { type: 'application/geo+json' }), name + '.geojson');
  const settings = () => ({
    client: R('driveClient').value.trim(),
    reg: folderId(R('driveRegistry').value),
    arc: folderId(R('driveArchive').value),
  });
  const driveState = (state, detail) => {
    const el = R('driveState');
    el.dataset.state = state;
    el.textContent = detail;
    R('catSync').textContent = state === 'idle' || state === 'ok' ? '' : detail;
    R('registryStatus').dataset.state = state;
    msg(state === 'idle' ? '' : state === 'ok' && remote.size ? '' : detail);
    sessionBar();
  };
  const problem = (detail) => driveState('error', '⚠ ' + detail);
  function fillDriveSettings(s) {
    R('driveClient').value = s.client;
    R('driveRegistry').value = s.reg;
    R('driveArchive').value = s.arc;
  }
  let savedDriveStorage;
  try {
    savedDriveStorage = localStorage;
  } catch {}
  fillDriveSettings(initialDriveSettings(savedDriveStorage));
  function validatedSettings() {
    let s = settings();
    if (!validClientId(s.client))
      throw Error(
        tr(
          'Enter the full OAuth web client ID ending in .apps.googleusercontent.com (not a client secret).',
          'กรอก OAuth web client ID ให้ครบ ลงท้าย .apps.googleusercontent.com (ไม่ใช่ Client secret)',
        ),
      );
    if (!s.reg || !s.arc)
      throw Error(
        tr(
          'Enter valid Google Drive folder URLs / IDs for both Registry and Archive.',
          'กรอก URL หรือ ID โฟลเดอร์ Google Drive ที่ถูกต้องทั้ง Registry และ Archive',
        ),
      );
    if (s.reg === s.arc) throw Error(tr('Choose two separate folders.', 'เลือกสองโฟลเดอร์แยกกัน'));
    return s;
  }
  function saveSettings(s) {
    try {
      localStorage.setItem('theos-drive-v4', JSON.stringify(s));
    } catch {
      driveState(
        'busy',
        tr(
          'Browser storage unavailable; settings will last for this session only.',
          'เบราว์เซอร์ไม่อนุญาตบันทึกค่า ใช้เฉพาะเซสชันนี้',
        ),
      );
    }
  }
  function lockDrive(on) {
    for (let k of [
      'driveClient',
      'driveRegistry',
      'driveArchive',
      'driveSave',
      'driveSaveOnly',
      'driveReset',
      'driveConnect',
      'driveRefresh',
      'catRefresh',
      'driveDisconnect',
    ])
      R(k).disabled = on;
  }
  const snapshotKey = 'theos-catalog-v511';
  let cachedAt = null, linkCache = new Map();
  function scopeKey(s) { return JSON.stringify([s.client, folderId(s.reg), folderId(s.arc)]); }
  function persistCatalog() {
    if (!activeSettings || !cachedAt) return;
    try {
      localStorage.setItem(snapshotKey, JSON.stringify({scope: scopeKey(activeSettings), at: cachedAt,
        records: [...remote.values()], assets: archive, links: [...manualLinks]}));
    } catch { R('catSync').textContent = tr('Catalog cache could not be saved (storage full or blocked).', 'บันทึก Catalog ไม่ได้ พื้นที่เต็มหรือถูกบล็อก'); }
  }
  function restoreCatalog() {
    try {
      const v = JSON.parse(localStorage.getItem(snapshotKey) || 'null');
      if (!v || v.scope !== scopeKey(settings()) || !Array.isArray(v.records) || !Array.isArray(v.assets) || !Array.isArray(v.links)) return;
      const next = tiffIndex(v.assets);
      for (const rec of v.records) if (!rec || typeof rec.job !== 'string' || !rec.props || !Array.isArray(rec.features)) return;
      activeSettings = settings(); cachedAt = v.at;
      for (const rec of v.records) remote.set(rec.job, rec);
      archive = v.assets; index = next;
      for (const pair of v.links) if (Array.isArray(pair) && remote.has(pair[0]) && index.ids.has(pair[1])) manualLinks.set(...pair);
    } catch { /* malformed or unavailable cache */ }
  }
  function expireSession() {
    resetQL();
    clearTimeout(expiryTimer); token = null; expiresAt = 0; connected = false; updated = null;
    cache.clear(); linkCache.clear(); previewCache.clear(); releasePreviews(); stopScan(); linkChoice = null;
    overlap = null; lastMatches = []; renderRegistry();
  }
  function clearOnline() {
    resetQL();
    cachedAt = null;
    try { localStorage.removeItem(snapshotKey); } catch {}
    clearTimeout(expiryTimer);
    if (remote.has(focusId)) resetSelection();
    stopScan();
    cache.clear(); linkCache.clear();
    previewCache.clear();
    index = tiffIndex([]);
    manualLinks.clear();
    releasePreviews();
    linkChoice = null;
    restrictJobs = null;
    clearTimeout(analysisAgeTimer);
    R('pickFiles').replaceChildren();
    R('pickJob').textContent = R('pickMsg').textContent = '';
    R('catalogGrid').replaceChildren();
    token = null;
    expiresAt = 0;
    connected = false;
    updated = null;
    remote.clear();
    archive = [];
    overlap = null;
    lastMatches = [];
    renderRegistry();
  }
  function folderOpen(k) {
    let id = settings()[k];
    if (!safeId(id))
      return problem(tr('Enter a valid folder URL / ID first.', 'กรอก URL หรือ ID โฟลเดอร์ที่ถูกต้องก่อน'));
    window.open('https://drive.google.com/drive/folders/' + id, '_blank', 'noopener');
  }
  R('openRegistry').onclick = () => folderOpen('reg');
  R('openArchive').onclick = R('catArchive').onclick = () => folderOpen('arc');
  function loadScript(url, check) {
    return new Promise((resolve, reject) => {
      if (check()) return resolve();
      let s = document.createElement('script');
      let timer = setTimeout(() => {
        s.remove();
        reject(Error('Script loading timed out: ' + url));
      }, 20000);
      s.src = url;
      s.async = true;
      s.onload = () => {
        clearTimeout(timer);
        check() ? resolve() : reject(Error('Library unavailable'));
      };
      s.onerror = () => {
        clearTimeout(timer);
        s.remove();
        reject(Error('Cannot load ' + url));
      };
      document.head.append(s);
    });
  }
  function preloadSDK() {
    if (location.protocol === 'file:') return Promise.resolve();
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    return (
      sdkPromise ||
      (sdkPromise = loadScript('https://accounts.google.com/gsi/client', () => window.google?.accounts?.oauth2).catch(
        (e) => {
          sdkPromise = null;
          throw e;
        },
      ))
    );
  }
  function authMessage(code) {
    const label = String(code || 'unknown');
    const help = {
      popup_failed_to_open: tr(
        'Google sign-in popup was blocked. Allow popups for this site, then click Connect again. In Brave, check Shields for this site.',
        'หน้าต่าง Google ถูกบล็อก อนุญาตป๊อปอัปของเว็บไซต์นี้แล้วกดเชื่อมต่ออีกครั้ง หากใช้ Brave ให้ตรวจ Shields',
      ),
      popup_closed: tr(
        'Sign-in window was closed before access was granted. Reconnect and approve access.',
        'ปิดหน้าต่างก่อนอนุญาตสิทธิ์ กรุณาเชื่อมต่อและอนุญาตใหม่',
      ),
      access_denied: tr(
        'Access denied. If the OAuth app is in Testing, add your Google account in Audience > Test users and check organization restrictions.',
        'ไม่ได้รับอนุญาต หาก OAuth อยู่ใน Testing ให้เพิ่มบัญชีที่ Audience > Test users และตรวจนโยบายองค์กร',
      ),
      origin_mismatch:
        tr(
          'Authorized JavaScript origins must include exactly this origin: ',
          'Authorized JavaScript origins ต้องมีค่านี้ตรงกัน: ',
        ) + location.origin,
      invalid_client: tr(
        'Check the full Web application client ID and OAuth configuration.',
        'ตรวจ Client ID แบบ Web application และการตั้งค่า OAuth',
      ),
      timeout: tr(
        'No Google response yet. Check the sign-in window, test-user access and popup settings, then try again.',
        'ยังไม่ได้รับคำตอบจาก Google ตรวจหน้าต่างเข้าสู่ระบบ สิทธิ์ผู้ทดสอบ และป๊อปอัป แล้วลองใหม่',
      ),
    };
    return (
      label +
      ' — ' +
      (help[label] ||
        tr(
          'Check OAuth consent, authorized JavaScript origin and test-user access.',
          'ตรวจ OAuth consent, JavaScript origin และสิทธิ์ผู้ทดสอบ',
        ))
    );
  }
  async function connectDrive() {
    if (busy || authPending) return;
    R('driveSetup').open = true;
    let s;
    try {
      s = validatedSettings();
      if (activeSettings && scopeKey(activeSettings) !== scopeKey(s)) clearOnline();
      activeSettings = s;
      saveSettings(s);
      if (
        location.protocol === 'file:' ||
        !(
          location.protocol === 'https:' ||
          (location.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(location.hostname))
        )
      )
        throw Error(
          tr(
            'Settings saved. Google OAuth needs the published HTTPS GitHub Pages site (or authorized localhost). Open the website, not index.html from your computer.',
            'บันทึกค่าแล้ว Google OAuth ต้องใช้เว็บไซต์ GitHub Pages แบบ HTTPS (หรือ localhost ที่อนุญาต) ไม่ใช่เปิด index.html จากเครื่อง',
          ),
        );
      if (token && Date.now() < expiresAt) {
        await refresh();
        return;
      }
      if (remote.size || index.list.length) expireSession();
      token = null;
      connected = false;
      updated = null;
      if (!window.google?.accounts?.oauth2) {
        lockDrive(true);
        authPending = true;
        driveState('busy', tr('Settings saved. Loading Google sign-in…', 'บันทึกค่าแล้ว กำลังโหลด Google Sign-in…'));
        try {
          await preloadSDK();
        } catch (e) {
          throw Error(
            tr(
              'Google sign-in could not load. Check internet, popup/Brave Shields or organization restrictions.',
              'โหลด Google Sign-in ไม่ได้ ตรวจอินเทอร์เน็ต ป๊อปอัป / Brave Shields หรือนโยบายองค์กร',
            ) +
              ' ' +
              e.message,
          );
        } finally {
          authPending = false;
          lockDrive(false);
        }
      }
      const epoch = ++authEpoch;
      authPending = true;
      lockDrive(true);
      driveState(
        'busy',
        tr(
          'Settings saved. Waiting for Google sign-in and consent…',
          'บันทึกค่าแล้ว รอเข้าสู่ระบบ Google และอนุญาตสิทธิ์…',
        ),
      );
      let timer;
      const finish = () => {
        if (epoch !== authEpoch) return false;
        clearTimeout(timer);
        authEpoch++;
        authPending = false;
        lockDrive(false);
        return true;
      };
      const fail = (code) => {
        if (finish()) {
          connected = false;
          token = null;
          updated = null;
          problem(authMessage(code));
          renderRegistry();
        }
      };
      try {
        let client = google.accounts.oauth2.initTokenClient({
          client_id: s.client,
          scope: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file',
          callback: async (resp) => {
            if (resp.error || !resp.access_token) {
              fail(resp.error || 'access_denied');
              return;
            }
            if (!finish()) return;
            token = resp.access_token;
            expiresAt = Date.now() + Math.max(0, (Number(resp.expires_in) || 3600) - 30) * 1000;
            connected = true;
            clearTimeout(expiryTimer);
            if (window.setTimeout)
              expiryTimer = setTimeout(
                () => {
                  if (busy) {
                    setTimeout(() => {
                      if (!authenticated()) {
                        expireSession();
                        problem(tr('Session expired. Reconnect Drive.', 'เซสชันหมดอายุ เชื่อมต่อ Drive อีกครั้ง'));
                      }
                    }, 31000);
                    return;
                  }
                  expireSession();
                  problem(tr('Session expired. Reconnect Drive.', 'เซสชันหมดอายุ เชื่อมต่อ Drive อีกครั้ง'));
                },
                Math.max(0, expiresAt - Date.now()),
              );
            await refresh();
          },
          error_callback: (e) => fail(e?.type),
        });
        timer = setTimeout(() => fail('timeout'), 90000);
        client.requestAccessToken({ prompt: '' });
      } catch (e) {
        fail(e?.message || 'invalid_client');
      }
    } catch (e) {
      problem(e.message);
      renderRegistry();
    }
  }
  R('driveSave').onclick = R('driveConnect').onclick = connectDrive;
  R('driveSaveOnly').onclick = () => {
    try {
      const s = validatedSettings();
      if (activeSettings && scopeKey(activeSettings) !== scopeKey(s)) clearOnline();
      activeSettings = s;
      localStorage.setItem('theos-drive-v4', JSON.stringify(s));
      driveState('idle', tr('Links saved in this browser. Connect to update.', 'บันทึกลิงก์ในเบราว์เซอร์แล้ว เชื่อมต่อเพื่ออัปเดต'));
    } catch(e) { problem(e.message); }
  };
  R('driveReset').onclick = () => {
    if (busy || authPending) return;
    clearOnline();
    activeSettings = null;
    fillDriveSettings(DEFAULT_DRIVE_SETTINGS);
    try {
      localStorage.removeItem('theos-drive-v4');
    } catch {}
    driveState(
      'idle',
      tr(
        'Default folders and client ID restored. Click Save & connect using your own Google account.',
        'คืนค่าโฟลเดอร์และ Client ID เริ่มต้นแล้ว กดบันทึกและเชื่อมต่อด้วยบัญชี Google ของคุณ',
      ),
    );
  };
  R('driveDisconnect').onclick = () => {
    if (busy || authPending) return;
    clearOnline();
    driveState(
      'idle',
      tr(
        'Disconnected. Reconnect to update online coverage.',
        'ตัดการเชื่อมต่อแล้ว เชื่อมต่อใหม่เพื่ออัปเดตข้อมูลออนไลน์',
      ),
    );
  };
  for (let k of ['driveClient', 'driveRegistry', 'driveArchive'])
    R(k).addEventListener('input', () => {
      if (activeSettings && scopeKey(activeSettings) !== scopeKey(settings())) {
        expireSession();
      }
      driveState(
        'idle',
        tr('Settings edited. Click Save & connect to apply.', 'แก้ไขค่าแล้ว กดบันทึกและเชื่อมต่อเพื่อใช้งาน'),
      );
    });
  async function driveGet(path, params = {}) {
    if (!token || Date.now() >= expiresAt) throw Error('Connect Google Drive first');
    let u = 'https://www.googleapis.com/drive/v3/' + path + '?' + new URLSearchParams(params);
    let res;
    try {
      res = await fetch(u, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      throw Error(
        tr(
          'Drive request failed or timed out. Check network access.',
          'เชื่อม Drive ไม่ได้หรือหมดเวลา ตรวจการเชื่อมต่ออินเทอร์เน็ต',
        ),
      );
    }
    if (!res.ok) {
      let b;
      try {
        b = await res.json();
      } catch {}
      let reason = b?.error?.errors?.[0]?.reason || b?.error?.status || '';
      if (res.status === 401) {
        expireSession();
        throw Error(
          tr(
            'Google session expired (401). Click Connect or Update Coverage again.',
            'เซสชัน Google หมดอายุ (401) กดเชื่อมต่อหรืออัปเดตใหม่',
          ),
        );
      }
      throw Error(
        'Drive HTTP ' +
          res.status +
          (reason ? ' (' + reason + ')' : '') +
          ' — ' +
          (res.status === 404
            ? tr(
                'folder/file not found or not shared with this account.',
                'ไม่พบโฟลเดอร์/ไฟล์หรือยังไม่ได้แชร์ให้บัญชีนี้',
              )
            : res.status === 403
              ? tr(
                  'check Drive API, folder access, organization policy and consent.',
                  'ตรวจ Drive API สิทธิ์โฟลเดอร์ นโยบายองค์กร และการอนุญาต',
                )
              : tr('check permissions or retry.', 'ตรวจสิทธิ์หรือลองใหม่')),
      );
    }
    return res;
  }
  async function listFolder(id) {
    if (!safeId(id)) throw Error('Invalid folder ID');
    let result = [],
      page;
    do {
      let body = await (
        await driveGet('files', {
          q: "'" + id + "' in parents and trashed=false",
          fields:
            'incompleteSearch,nextPageToken,files(version,id,name,mimeType,size,createdTime,modifiedTime,webViewLink,webContentLink,capabilities(canDownload))',
          pageSize: '1000',
          supportsAllDrives: 'true',
          includeItemsFromAllDrives: 'true',
          ...(page ? { pageToken: page } : {}),
        })
      ).json();
      if (body.incompleteSearch) throw Error('Drive search incomplete. Refresh before checking coverage.');
      result.push(...(body.files || []));
      page = body.nextPageToken;
    } while (page);
    return result;
  }
  function isSharedLink(f) { return /^THEOS_SHARED_LINK_[\w-]+\.json$/.test(f.name || ''); }
  async function readSharedLinks(files, s) {
    const links = new Map();
    const events = files.filter(isSharedLink).sort((a,b) =>
      String(a.createdTime || a.modifiedTime || '').localeCompare(String(b.createdTime || b.modifiedTime || '')) || a.id.localeCompare(b.id));
    // Preserve Drive ordering even when downloads finish in a different order.
    const diff = await fetchChanges(events, linkCache, async f => {
      if(Number(f.size)>65536) throw Error('Shared link exceeds 64 KiB');
      const e = await (await driveGet('files/' + f.id, {alt:'media',supportsAllDrives:'true'})).json();
      if (e.schema !== 'theos-shared-link-v1' || typeof e.job !== 'string' || !safeId(e.asset)) throw Error('Invalid shared link: ' + f.name);
      return [e];
    });
    linkCache = diff.cache;
    for (const e of diff.records) {
      if (e.registry === s.reg && e.archive === s.arc) links.set(e.job,e.asset);
    }
    return links;
  }
  async function writeSharedLink(s, job, asset) {
    if (!authenticated() || !s || !safeId(asset)) throw Error('Connect Google Drive first');
    const uid = crypto.randomUUID(), boundary = 'theos_' + uid;
    const metadata = {name:'THEOS_SHARED_LINK_' + uid + '.json',mimeType:'application/json',parents:[s.reg]};
    const event = {schema:'theos-shared-link-v1',registry:s.reg,archive:s.arc,job,asset};
    const body = '--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify(metadata)+'\r\n--'+boundary+'\r\nContent-Type: application/json\r\n\r\n'+JSON.stringify(event)+'\r\n--'+boundary+'--\r\n';
    const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id', {
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'multipart/related; boundary='+boundary},body,signal:AbortSignal.timeout(30000)});
    if (res.status === 401) expireSession();
    if (!res.ok) throw Error('Shared link not saved: Drive HTTP '+res.status+'; reconnect or check Registry write permission.');
    const result = await res.json();
    if (!result.id) throw Error('Drive did not confirm the shared link; refresh before retrying.');
    return result.id;
  }
  async function verifyFolder(id, label) {
    try {
      let f = await (
        await driveGet('files/' + id, { fields: 'id,name,mimeType,trashed', supportsAllDrives: 'true' })
      ).json();
      if (f.mimeType !== 'application/vnd.google-apps.folder' || f.trashed)
        throw Error(tr('Not an accessible active folder.', 'ไม่ใช่โฟลเดอร์ที่เข้าถึงได้'));
      return f.name;
    } catch (e) {
      throw Error(label + ': ' + e.message);
    }
  }
  function parseRecords(obj, name) {
    let features =
      obj.type === 'FeatureCollection'
        ? obj.features
        : obj.type === 'Feature'
          ? [obj]
          : [{ type: 'Feature', properties: {}, geometry: obj }];
    if (!Array.isArray(features) || features.length > 20000) throw Error('Unsupported feature count');
    let grouped = new Map();
    for (let f of features) {
      let p = f.properties || {},
        geometry = f.geometry;
      if (p.planningOnly)
        throw Error(tr('A planning AOI cannot be registered as completed work.', 'ไฟล์วางแผนไม่ใช่ทะเบียนงาน'));
      if (Array.isArray(p) || typeof p !== 'object') throw Error('Invalid properties');
      for (const k of [
        'jobId',
        'productId',
        'satellite',
        'sceneId',
        'status',
        'acquisitionTime',
        'archiveAsset',
        'updatedAt',
      ])
        if (p[k] != null && typeof p[k] !== 'string') throw Error('Invalid ' + k);
      if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type))
        throw Error('A registry must contain only Polygon or MultiPolygon features');
      let polys = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
      if (!polys?.length || polys.some((poly) => !poly.length)) throw Error('Empty geometry');
      for (let poly of polys)
        for (let ring of poly) {
          if (
            ring.length < 4 ||
            ring.some(
              (v) =>
                !Array.isArray(v) ||
                !Number.isFinite(v[0]) ||
                !Number.isFinite(v[1]) ||
                Math.abs(v[0]) > 180 ||
                Math.abs(v[1]) > 90,
            ) ||
            ring[0][0] !== ring.at(-1)[0] ||
            ring[0][1] !== ring.at(-1)[1]
          )
            throw Error('Invalid WGS84 ring');
        }
      let job = String(p.jobId || p.productId || name),
        rec = grouped.get(job) || { job, props: p, features: [], name };
      if (['sceneId', 'satellite', 'acquisitionTime', 'status', 'archiveAsset'].some((k) => rec.props[k] !== p[k]))
        throw Error('Inconsistent metadata for ' + job);
      rec.features.push({ type: 'Feature', properties: p, geometry });
      grouped.set(job, rec);
    }
    if (!grouped.size) throw Error('No polygon features');
    return [...grouped.values()];
  }
  function mergeInto(map, rec) {
    const old = map.get(rec.job),
      time = (r) => {
        let n = Date.parse(r.props.updatedAt);
        return Number.isFinite(n) ? n : -Infinity;
      };
    if (!old || time(rec) >= time(old)) map.set(rec.job, rec);
  }
  function all() {
    let m = new Map(remote);
    for (let rec of local.values()) if (!m.has(rec.job)) m.set(rec.job, rec);
    return [...m.values()];
  }
  async function refresh() {
    if (busy || authPending) return;
    if (!token || Date.now() >= expiresAt) {
      if (remote.size || index.list.length) expireSession();
      token = null;
      connected = false;
      updated = null;
      return connectDrive();
    }
    busy = true;
    R('regRemaining').disabled = true;
    lockDrive(true);
    try {
      let s = validatedSettings();
      driveState(
        'busy',
        tr(
          'Connected to Google. Checking registry and archive folders…',
          'เชื่อมต่อ Google แล้ว กำลังตรวจสิทธิ์ทั้งสองโฟลเดอร์…',
        ),
      );
      let [regName, arcName] = await Promise.all([verifyFolder(s.reg, 'Registry'), verifyFolder(s.arc, 'Archive')]);
      driveState('busy', tr('Folders verified. Reading registry and archive…', 'ตรวจโฟลเดอร์แล้ว กำลังอ่านข้อมูล…'));
      let [files, assets] = await Promise.all([listFolder(s.reg), listFolder(s.arc)]),
        fresh = new Map(),
        errs = [],
        geoFiles = files.filter((x) => /\.(geojson|json)$/i.test(x.name) && !isSharedLink(x));
      const [shared,diff] = await Promise.all([readSharedLinks(files,s),fetchChanges(
        geoFiles,
        cache,
        async (f) =>
          parseRecords(
            await (await driveGet('files/' + f.id, { alt: 'media', supportsAllDrives: 'true' })).json(),
            f.name,
          ),
        (i, n) => driveState('busy', tr('Reading registry ', 'กำลังอ่านทะเบียน ') + i + ' / ' + n),
      )]);
      for (const rec of diff.records) {
        const old = fresh.get(rec.job);
        if (
          old &&
          (!Number.isFinite(acqInstant(rec.props.updatedAt)) ||
            !Number.isFinite(acqInstant(old.props.updatedAt)) ||
            acqInstant(old.props.updatedAt) === acqInstant(rec.props.updatedAt))
        )
          throw Error(tr('Conflicting job IDs in Registry: ', 'พบรหัสงานซ้ำใน Registry ') + rec.job);
        mergeInto(fresh, rec);
      }
      cache = diff.cache;
      const selectedRemote = remote.has(focusId);
      stopScan();
      remote.clear();
      for (let [k, v] of fresh) remote.set(k, v);
      archive = assets;
      index = tiffIndex(assets);
      // Only confirmed records may be labelled as shared after a successful refresh.
      manualLinks.clear();
      for (const [job, id] of shared) {
        if (remote.has(job) && index.ids.has(id)) manualLinks.set(job, id);
      }
      updated = now(); cachedAt = updated;
      connected = true;
      overlap = null;
      lastMatches = [];
      view = null;
      if (selectedRemote) {
        if (remote.has(focusId)) selectRec(remote.get(focusId));
        else resetSelection();
      }
      clearTimeout(analysisAgeTimer);
      if (window.setTimeout)
        analysisAgeTimer = setTimeout(
          () => {
            sessionBar();
            renderAnalysis();
          },
          15 * 60000 + 50,
        );
      renderRegistry();
      let tiff = assets.filter((x) => /\.tiff?$/i.test(x.name)).length;
      driveState(
        'ok',
        '● ' +
          tr('Connected · Update successful', 'เชื่อมต่อแล้ว · อัปเดตสำเร็จ') +
          ' · ' +
          new Date(updated).toLocaleString() +
          '\nRegistry: ' +
          regName +
          ' · ' +
          geoFiles.length +
          ' GeoJSON · ' +
          remote.size +
          ' ' +
          tr('online jobs', 'งานออนไลน์') +
          '\nArchive: ' +
          arcName +
          ' · ' +
          tiff +
          ' GeoTIFF' +
          (!geoFiles.length
            ? '\n' +
              tr(
                'Registry is accessible but contains no GeoJSON files. Upload exported records directly into that folder, then click Update Coverage.',
                'เข้าถึง Registry ได้ แต่ยังไม่มี GeoJSON ให้นำไฟล์ที่ส่งออกไปวางในโฟลเดอร์โดยตรง แล้วกดอัปเดตพื้นที่',
              )
            : ''),
      );
      persistCatalog();
    } catch (e) {
      updated = null;
      previewCache.clear();
      stopScan();
      problem(
        e.message +
          ' · ' +
          tr(
            'Coverage is not confirmed current. Earlier records, if any, are stale.',
            'ข้อมูลพื้นที่ยังไม่ยืนยันว่าล่าสุด รายการเดิมอาจไม่เป็นปัจจุบัน',
          ),
      );
      renderRegistry();
    } finally {
      busy = false;
      lockDrive(false);
      renderAnalysis();
    }
  }
  R('driveRefresh').onclick = R('catRefresh').onclick = refresh;
  if (typeof window.setInterval === 'function') window.setInterval(() => {
    if (authenticated() && !busy && !authPending && !R('chooser').open && !R('edit').open && document.querySelector('.tab[data-tab="catalog"]')?.classList.contains('active')) refresh();
  }, 60000);

  R('regFiles').onchange = async () => {
    const errors = [],
      loaded = [];
    for (let file of R('regFiles').files) {
      try {
        if (file.size > 50 * 1024 ** 2) throw Error('GeoJSON > 50 MiB');
        const parsed = parseRecords(JSON.parse(await file.text()), file.name);
        for (let rec of parsed) {
          if (remote.has(rec.job)) {
            errors.push(rec.job + tr(' · online record takes priority', ' · ใช้รายการออนไลน์เป็นหลัก'));
            continue;
          }
          mergeInto(local, rec);
          loaded.push(rec);
        }
      } catch (e) {
        errors.push(file.name + ' · ' + e.message);
      }
    }
    R('regFiles').value = '';
    stopScan();
    view = null;
    if (errors.length) localErrors = true;
    if (!candidate && loaded.length === 1) selectRec(loaded[0]);
    else renderRegistry();
    msg(
      tr('Local records: ', 'งานในเครื่อง ') +
        local.size +
        (errors.length
          ? ' · ' + errors.join(' · ')
          : ' · ' +
            tr(
              'Session only. Verify the shared Registry before submitting.',
              'ใช้ในหน้านี้เท่านั้น ควรตรวจทะเบียนกลางก่อนใช้โควตา',
            )),
    );
  };
  function props(validate = true) {
    let job = R('regJob').value.trim(),
      scene = R('regScene').value.trim(),
      d = R('regDate').value;
    if (!job || !scene || !d) throw Error('Job ID, original scene ID and acquisition UTC required');
    let date = new Date(d + 'Z');
    if (!Number.isFinite(+date)) throw Error('Invalid UTC date');
    let status = R('regStatus').value;
    if (validate && status === 'QC Passed' && !(quality?.status === 'PASS'))
      throw Error('QC Passed requires assessed output with PASS');
    if (validate && status === 'QC Failed' && quality?.status === 'PASS')
      throw Error('QC status contradicts the assessed result.');
    return {
      jobId: job,
      productId: job,
      sceneId: scene,
      acquisitionTime: date.toISOString(),
      satellite: R('regSatellite').value,
      srModel: R('regModel').value.trim(),
      status,
      archiveAsset: R('regAsset').value.trim(),
      metadataVerified: sourceConfirmed,
      updatedAt: now(),
      ...(quality ? { qc: quality } : {}),
    };
  }
  function newJob() {
    stopScan();
    focusId = '';
    sourceConfirmed = false;
    snapshot = null;
    showRaster = true;
    R('regQuicklook').disabled = true;
    R('regJob').value = 'SR-' + (globalThis.crypto?.randomUUID?.() || Date.now().toString(36));
    R('regScene').value = '';
    R('regDate').value = '';
    R('regAsset').value = '';
    R('regStatus').value = 'Reserved';
    R('regSatellite').value = 'Other';
    R('regModel').value = '';
    quality = null;
    overlap = null;
    lastMatches = [];
  }
  function applyMetadata(p) {
    R('regJob').value = p.jobId;
    R('regScene').value = p.sceneId;
    R('regDate').value = Number.isFinite(acqInstant(p.acquisitionTime))
      ? new Date(acqInstant(p.acquisitionTime)).toISOString().slice(0, 23)
      : '';
    R('regSatellite').value = p.satellite;
    R('regStatus').value = 'Reserved';
  }
  function inferName(name) {
    applyMetadata(cropMetadata(name, R('regJob').value, now()));
  }
  R('footprintDialog').addEventListener('show-footprint', ({ detail }) => {
    pendingQuery++;
    newJob();
    scan = detail.stats;
    candidate = detail.footprint;
    const p = detail.props;
    applyMetadata(p);
    R('regStatus').value = p.status;
    R('regAsset').value = p.archiveAsset;
    view = null;
    go('registry');
    renderRegistry();
    msg(
      detail.planning
        ? tr(
            'Estimated footprint may include NoData. Choose Exact to register.',
            'ขอบเขตประมาณอาจรวม NoData ใช้ Exact ก่อนลงทะเบียน',
          )
        : tr(
            'Valid footprint ready. Verify scene, acquisition UTC and job ID in Details.',
            'ขอบเขตพร้อมแล้ว ตรวจรหัสฉาก เวลาถ่าย UTC และรหัสงานในรายละเอียด',
          ),
    );
  });
  async function loadCandidate(src, box, mask, q = null) {
    const stage = ++pendingQuery;
    candidate = null;
    scan = null;
    newJob();
    inferName(src.file.name);
    renderRegistry();
    const result = await generateArea(src, box, mask, { sourceFilename: src.file.name }, (v) => {
      if (stage === pendingQuery)
        msg(tr('Scanning valid pixels ', 'ตรวจพิกเซลที่มีข้อมูล ') + Math.round(v * 100) + '%');
    });
    if (stage !== pendingQuery) return false;
    scan = result.stats;
    candidate = result.footprint;
    quality = q;
    if (q) {
      R('regStatus').value = q.status === 'PASS' ? 'QC Passed' : q.status === 'FAIL' ? 'QC Failed' : 'Pending QC';
      R('regAsset').value = src.file.name;
    }
    view = null;
    renderRegistry();
    msg(
      tr(
        'Valid footprint ready. Verify original Scene ID and UTC before export.',
        'สร้างขอบเขตแล้ว ตรวจสอบรหัสฉากและ UTC ก่อนส่งออก',
      ),
    );
  }
  async function cropAction(toMap) {
    if (exporting || !r || !baseCanvas || !r.im) return;
    if (R('cropGeo').disabled) return;
    const src = r,
      box = coords(),
      kind = R('cropShape').value,
      mask = kind !== 'rect' && R('maskMode').value === 'mask' ? JSON.parse(JSON.stringify(shape)) : null,
      key = JSON.stringify([box, mask, src.noDataMode]);
    const say = (s) => (R('cropMsg').textContent = s);
    const controller = typeof managedCropTask === 'function' ? managedCropTask() : null;
    R('cropNoDataRule').disabled = true;
    try {
      exporting = true;
      R('cropGeo').disabled = R('cropMap').disabled = R('exportCrop').disabled = R('cropFile').disabled = true;
      R('cropProgress').hidden = false;
      R('cropProgress').value = 0;
      const method=typeof cropChoice==='function'?cropChoice():'valid';
      if(method!=='valid'){
        const props=cropMetadata(src.file.name,'SR-'+Date.now(),now());
        say(method==='adaptive'?'Adaptive…':'4 corners…');
        const answer=await scanFile({file:src.file,box,mode:src.noDataMode,props,planning:true,adaptive:method==='adaptive'},controller?.signal,v=>R('cropProgress').value=v);
        if(toMap)R('footprintDialog').dispatchEvent(new CustomEvent('show-footprint',{detail:{...answer,planning:true,props}}));
        else jsonDownload(answer.footprint,src.file.name.replace(/\.[^.]+$/,'')+'_'+method);
        const a=answer.info.estimate.areaKm2;
        say(method+' · '+(a==null?'':'≈ '+a.toFixed(6)+' km² · ')+tr('Planning only. Use Exact for registration.','วางแผนเท่านั้น ใช้ Exact เพื่อลงทะเบียน'));
        return;
      }
      let cached = cropCache;
      if (!cached || cached.src !== src || cached.key !== key) {
        say(tr('Scanning original pixels…', 'กำลังนับพิกเซลที่มีข้อมูล (ไม่รวม NoData)…'));
        const job =
          'SR-' +
          (globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));
        const metadata = {
          ...cropMetadata(src.file.name, job, now()),
          cropMode: mask ? 'mask' : 'bounds',
          cropPixelWindow: box,
        };
        const update = (v) => {
          R('cropProgress').value = v;
          say(tr('Scanning valid pixels ', 'ตรวจพิกเซลที่มีข้อมูล ') + Math.round(v * 100) + '%');
        };
        if (typeof generateArea === 'function') {
          const { stats, footprint } = await generateArea(src, box, mask, metadata, update, controller?.signal);
          cached = cropCache = { src, key, metadata, stats, footprint };
        } else {
          const stats = await scanValid(src, box, mask, true, update);
          cached = cropCache = { src, key, metadata, stats, footprint: makeFootprint(src, stats, metadata) };
        }
      }
      if (typeof recordInventory === 'function') recordInventory(src, box, mask, cached.stats.pixels);
      const info = num(cached.stats.pixels) + ' px · ' + num(cached.stats.areaKm2) + ' km²';
      if (toMap) {
        pendingQuery++;
        newJob();
        applyMetadata(cached.metadata);
        scan = cached.stats;
        candidate = cached.footprint;
        snapshot = getPreview(src);
        if (snapshot) snapshot.file = src.file;
        view = null;
        go('registry');
        renderRegistry();
        msg(
          tr(
            'Crop ready. Verify scene ID and acquisition UTC before registration.',
            'ขอบเขตพร้อมแล้ว ตรวจรหัสฉากและเวลาถ่าย UTC ก่อนลงทะเบียน',
          ),
        );
      } else {
        const stem = src.file.name.replace(/\.[^.]+$/, '');
        jsonDownload(cached.footprint, stem + '_valid_' + cached.metadata.jobId.slice(-12));
        say(
          tr('GeoJSON downloaded · ', 'ดาวน์โหลด GeoJSON แล้ว · ') +
            info +
            '\n' +
            tr(
              'Metadata inferred from filename; verify before shared registration. NoData excluded.',
              'Metadata อ้างอิงจากชื่อไฟล์ ตรวจสอบก่อนลงทะเบียนส่วนกลาง ไม่รวม NoData',
            ),
        );
      }
    } catch (e) {
      say(e.name === 'AbortError' ? tr('Scan cancelled.', 'ยกเลิกแล้ว') : '⚠ ' + e.message);
    } finally {
      if (controller) endCropTask();
      R('cropNoDataRule').disabled = false;
      exporting = false;
      R('cropFile').disabled = false;
      R('cropProgress').hidden = true;
      draw();
    }
  }
  R('cropFile').addEventListener('change', () => {
    cropCache = null;
    renderAnalysis();
  });
  R('cropMap').onclick = () => cropAction(true);
  R('cropGeo').onclick = () => cropAction(false);
  R('qcPublish').onclick = async () => {
    try {
      let row = rows[current],
        file = row && reportFiles.get(row);
      if (!file) throw Error('Select assessed image row first');
      go('registry');
      let src = await openRaster(file);
      src.noDataMode = row.settings.noDataMode==='fast'?'theos':row.settings.noDataMode || 'theos';
      if (!src.im)
        throw Error(
          tr('Registration requires the georeferenced SR GeoTIFF.', 'ลงทะเบียนด้วย GeoTIFF ผลลัพธ์ SR ที่มีพิกัด'),
        );
      try {
        let q = {
          status: row.status,
          passed: row.passed,
          values: row.values,
          thresholds: row.settings.thresholds,
          required: row.settings.required,
          method: row.method,
          noDataRule: row.noDataRule,
          processedAt: now(),
        };
        if ((await loadCandidate(src, [0, 0, src.w, src.h], null, q)) === false) return;
        const check = pendingQuery;
        try {
          let image = await createQuicklook(file, row);
          if (check !== pendingQuery) return;
          R('regQuicklook').onclick = async () =>
            download(await (await fetch(image)).blob(), R('regJob').value.replace(/[^\w.-]/g, '_') + '.jpg');
          R('regQuicklook').disabled = false;
        } catch {}
      } finally {
        src.bitmap?.close();
      }
    } catch (e) {
      msg(e.message);
    }
  };
  function registryExport(register) {
    try {
      if (!candidate || !scan) throw Error('Select crop or assessed output first');
      let p = props();
      if (
        !sourceConfirmed &&
        !confirm(
          tr(
            'I have verified the original scene, satellite and acquisition UTC. Export this registration?',
            'ตรวจสอบรหัสฉาก ดาวเทียม และเวลา UTC แล้ว ยืนยันส่งออกทะเบียนนี้หรือไม่',
          ),
        )
      )
        return;
      if (tagTake(p, p) !== 'match')
        throw Error(tr('Verify scene, acquisition UTC and satellite.', 'ตรวจสอบฉาก เวลา และดาวเทียม'));
      sourceConfirmed = true;
      p.metadataVerified = true;
      let obj = {
        type: 'FeatureCollection',
        features: candidate.features.map((f) => ({
          ...f,
          properties: { ...f.properties, ...p, metadataNote: 'Acquisition fields confirmed by operator.' },
        })),
      };
      jsonDownload(obj, p.jobId.replace(/[^\w.-]/g, '_'));
      if (register && !remote.has(p.jobId)) {
        for (let rec of parseRecords(obj, p.jobId)) mergeInto(local, rec);
        focusId = p.jobId;
        stopScan();
        renderRegistry();
      }
      renderAnalysis();
      msg(
        tr(
          'GeoJSON exported. Place it in the shared registry Drive; refresh after upload.',
          'ส่งออก GeoJSON แล้ว นำไปวางใน Drive ส่วนกลางแล้วกดอัปเดต',
        ),
      );
    } catch (e) {
      msg(e.message);
    }
  }
  R('regExport').onclick = () => registryExport(false);
  R('regLocal').onclick = () => registryExport(true);
  function selectRec(rec) {
    pendingQuery++;
    stopScan();
    focusId = rec.job;
    sourceConfirmed = rec.props.metadataVerified === true;
    view = null;
    snapshot = null;
    R('regQuicklook').disabled = true;
    R('regJob').value = rec.job;
    let p = rec.props;
    R('regScene').value = p.sceneId || '';
    R('regDate').value = Number.isFinite(acqInstant(p.acquisitionTime))
      ? new Date(acqInstant(p.acquisitionTime)).toISOString().slice(0, 23)
      : '';
    R('regSatellite').value = p.satellite || 'Other';
    R('regModel').value = p.srModel || '';
    R('regStatus').value = Object.hasOwn(colors, p.status) ? p.status : 'Reserved';
    R('regAsset').value = manualLinks.get(rec.job) || p.archiveAsset || '';
    quality = p.qc || null;
    candidate = { type: 'FeatureCollection', features: rec.features.map((f) => ({ ...f })) };
    scan = { pixels: p.validPixels, areaKm2: p.validAreaKm2 };
    overlap = null;
    lastMatches = [];
    renderRegistry();
  }
  function filterRecs(prefix) {
    let search = R(prefix + 'Search').value.toLowerCase(),
      from = R(prefix + 'From').value,
      to = R(prefix + 'To').value;
    return all().filter((rec) => {
      let p = rec.props,
        date = Number.isFinite(acqInstant(p.acquisitionTime))
          ? new Date(acqInstant(p.acquisitionTime)).toISOString().slice(0, 10)
          : '';
      return (
        (!search ||
          [rec.job, p.sceneId, p.satellite, p.archiveAsset, p.srModel, p.productId]
            .join(' ')
            .toLowerCase()
            .includes(search)) &&
        (!from || date >= from) &&
        (!to || (date && date <= to)) &&
        (prefix !== 'reg' || !R('regFilter').value || p.status === R('regFilter').value)
      );
    });
  }
  function geoArea(rec) {
    return Number.isFinite(rec.props.validAreaKm2) && rec.props.validAreaKm2 >= 0 ? rec.props.validAreaKm2 : null;
  }

  // Cached metadata is offline only until folders are verified again; explicit disconnect purges it.
  let expiryTimer,
    cache = new Map(),
    index = tiffIndex([]),
    focusId = '',
    snapshot = null,
    showRaster = true,
    othersOn = true;
  let jobLimit = 60,
    catLimit = 24,
    catMode = 'jobs',
    restrictJobs = null,
    linkChoice = null;
  let calcTimer,
    calcSeq = 0,
    calcWorker,
    calcError = '',
    inFlight = false,
    sourceConfirmed = false,
    analysisAgeTimer;
  let pendingQuery = 0,
    needsFit = false,
    localErrors = false;
  const manualLinks = new Map();
  const el = (tag, cls = '', label = '') => {
    let o = document.createElement(tag);
    o.className = cls;
    o.textContent = label;
    return o;
  };
  const button = (label, action, c = 'secondary', icon = '') => {
    const b = el('button', c);
    if (icon) b.innerHTML = ico(icon, 16);
    b.append(el('span', '', label));
    b.onclick = action;
    return b;
  };
  const pct = (f) =>
    f > 0 && f < 0.001
      ? '<0.1%'
      : f < 1 && f > 0.999
        ? '>99.9%'
        : (f * 100).toLocaleString('en-US', { maximumFractionDigits: 1 }) + '%';
  const km = (n) => (n == null ? '—' : (n > 0 && n < 0.000001 ? '<0.000001' : num(n)) + ' km²');
  const safeName = (s) =>
    String(s)
      .replace(/[^\w.-]/g, '_')
      .slice(0, 160);
  const formattedUTC = (s) =>
    Number.isFinite(acqInstant(s))
      ? new Date(acqInstant(s)).toISOString().replace('T', ' ').replace('.000Z', 'Z')
      : '—';
  const isRecent = () =>
    !!updated && !!token && Date.now() < expiresAt && Date.now() - Date.parse(updated) < 15 * 60000;
  const authenticated = () => !!token && Date.now() < expiresAt;
  const statusLabels = () => [
    tr('Processed', 'ทำ SR แล้ว'),
    tr('Reserved / running', 'จอง / กำลังทำ'),
    tr('Remaining', 'พื้นที่คงเหลือ'),
  ];
  function sessionBar() {
    let mode = R('driveState').dataset.state || 'idle';
    R('settingsOpen').dataset.state = mode === 'ok' && !isRecent() ? 'stale' : mode;
    let brief =
      mode === 'busy'
        ? tr('Syncing', 'กำลังเชื่อมต่อ')
        : mode === 'error'
          ? tr('Drive issue', 'ตรวจ Drive')
          : isRecent()
            ? 'Drive · ' + new Date(updated).toISOString().slice(11, 16) + ' UTC'
            : updated
              ? tr('Refresh Drive', 'อัปเดต Drive')
              : 'Drive';
    R('syncBrief').textContent = brief;
    R('driveConnect').hidden = authenticated();
    R('driveRefresh').hidden = !authenticated();
    R('driveDisconnect').hidden = !token && !remote.size && !index.list.length;
    R('regSub').textContent =
      num(remote.size) +
      tr(' online', ' งานออนไลน์') +
      '  ·  ' +
      local.size +
      tr(' local', ' ในเครื่อง') +
      '  ·  ' +
      (isRecent()
        ? tr('Updated ', 'อัปเดต ') + formattedUTC(updated).slice(0, 19) + ' UTC'
        : tr('Online coverage unverified', 'ยังไม่ยืนยันข้อมูลออนไลน์'));
    R('catSub').textContent =
      num(all().length) +
      tr(' jobs', ' งาน') +
      '  ·  ' +
      index.list.length +
      ' GeoTIFF  ·  ' +
      (isRecent()
        ? tr('Updated ', 'อัปเดต ') + formattedUTC(updated).slice(0, 19) + ' UTC'
        : cachedAt ? tr('Cached · reconnect to verify · ', 'ข้อมูลที่บันทึก · เชื่อมต่อเพื่อยืนยัน · ') + formattedUTC(cachedAt) : tr('Refresh to verify files', 'อัปเดตเพื่อตรวจสอบไฟล์'));
  }
  function stopScan() {
    clearTimeout(calcTimer);
    calcWorker?.terminate();
    calcWorker = null;
    calcSeq++;
    inFlight = false;
    calcError = '';
    overlap = null;
  }
  function resetSelection() {
    stopScan();
    pendingQuery++;
    focusId = '';
    sourceConfirmed = false;
    candidate = null;
    scan = null;
    snapshot = null;
    view = null;
    newJob();
  }
  function refreshUI() {
    sessionBar();
    renderAnalysis();
    renderStats();
    renderJobs();
    drawMap();
    if (!R('catalog').hidden) renderCatalog();
  }
  function renderRegistry() {
    refreshUI();window.studioUpdate?.();
    if (candidate && !overlap && !inFlight && !calcError) queueScan();
  }
  function queueScan() {
    stopScan();
    if (!candidate) return renderAnalysis();
    const seq = calcSeq;
    let p;
    try {
      p = props(false);
      if (tagTake(p, p) !== 'match')
        throw Error(tr('Choose the satellite in Details.', 'เลือกดาวเทียมในหน้ารายละเอียด'));
    } catch {
      calcError = tr(
        'Check the source scene ID, satellite and acquisition UTC in Details.',
        'ตรวจรหัสฉาก ดาวเทียม และเวลาถ่าย UTC ในหน้ารายละเอียด',
      );
      renderAnalysis();
      return;
    }
    if (!window.Worker || !window.AREA_SOURCE) {
      calcError = tr('Analysis worker unavailable. Reload this page.', 'โหลดส่วนคำนวณไม่ได้ กรุณาเปิดหน้านี้ใหม่');
      renderAnalysis();
      return;
    }
    inFlight = true;
    renderAnalysis();
    calcTimer = setTimeout(() => {
      const done = (value, error) => {
        if (seq !== calcSeq) return;
        calcWorker?.terminate();
        calcWorker = null;
        inFlight = false;
        overlap = value;
        calcError = error || '';
        renderAnalysis();
        drawMap();
      };
      try {
        let fs = candidate.features,
          box = scanBounds(fs),
          compact = (fs) => fs.map((f) => ({ geometry: f.geometry }));
        const records = [];
        for (let row of all()) {
          row.box ??= scanBounds(row.features);
          if (bboxHit(box, row.box))
            records.push({ job: row.job, props: row.props, features: compact(row.features), box: row.box });
        }
        const url = URL.createObjectURL(new Blob([window.AREA_SOURCE], { type: 'text/javascript' }));
        try {
          calcWorker = new Worker(url);
        } finally {
          URL.revokeObjectURL(url);
        }
        calcWorker.onmessage = ({ data }) => done(data.value, data.error);
        calcWorker.onerror = (e) => done(null, e.message || 'Geometry worker failed');
        calcWorker.postMessage({
          features: compact(fs),
          props: { ...p, validAreaKm2: scan?.areaKm2 },
          records,
          exclude: focusId,
        });
      } catch (err) {
        done(null, String(err.message || err));
      }
    }, 120);
  }
  function renderStats() {
    let recs = all(),
      processed = recs.filter((x) => ['QC Passed', 'Pending QC', 'QC Failed'].includes(x.props.status)),
      held = recs.filter((x) => ['Reserved', 'Processing'].includes(x.props.status)),
      sum = (rs) => rs.reduce((n, x) => n + (geoArea(x) || 0), 0);
    R('registryStats').innerHTML =
      stat(tr('Total jobs', 'งานทั้งหมด'), recs.length) +
      stat(tr('Processed', 'ทำ SR แล้ว'), km(sum(processed))) +
      stat(tr('QC passed', 'ผ่าน QC'), km(sum(processed.filter((x) => x.props.status === 'QC Passed')))) +
      stat(tr('Reserved / running', 'จอง / กำลังทำ'), km(sum(held)));
    let budget = Number(R('budget').value),
      used = sum(processed),
      missing = processed.filter((x) => geoArea(x) == null).length;
    R('budgetStatus').textContent =
      (missing ? tr('Unknown area for ', 'ไม่ทราบพื้นที่ ') + missing + tr(' jobs. ', ' งาน ') : '') +
      (budget > 0
        ? tr('Known usage ', 'พื้นที่ที่ทราบ ') +
          pct(used / budget) +
          ' · ' +
          (used > budget ? tr('Over by ', 'เกิน ') : tr('Balance ', 'เหลือ ')) +
          km(Math.abs(budget - used))
        : '');
  }
  function renderJobs() {
    window.studioUpdate?.();
    let a = filterRecs('reg');
    R('regRows').replaceChildren();
    R('recordCount').textContent =
      a.length +
      ' / ' +
      all().length +
      tr(' jobs · Filters only affect the list and map.', ' งาน · ตัวกรองมีผลกับรายการและแผนที่เท่านั้น');
    for (let rec of a.slice(0, jobLimit)) {
      const row = el('tr'),
        cell = el('td');
      cell.append(
        button(
          rec.job,
          () => {
            R('jobs').close();
            selectRec(rec);
          },
          'tertiary',
        ),
      );
      row.append(
        cell,
        ...[
          rec.props.sceneId || '—',
          formattedUTC(rec.props.acquisitionTime),
          num(geoArea(rec)),
          rec.props.status || '—',
        ].map((t) => el('td', '', t)),
      );
      R('regRows').append(row);
    }
    R('moreJobs').hidden = a.length <= jobLimit;
    R('clearLocal').disabled = !local.size && !localErrors;
  }
  function viewProducts(ids) {
    catMode = 'jobs';
    resetCatalog();
    restrictJobs = ids ? new Set(ids) : null;
    go('catalog');
    renderCatalog();
  }
  function renderAnalysis() {
    const title = R('currentScene'),
      box = R('analysis'),
      hits = R('hitList');
    box.replaceChildren();
    hits.replaceChildren();
    title.replaceChildren();
    const active = !!candidate,
      key = R('registryLegend');
    key.replaceChildren();
    for (const [i, n] of (active
      ? [tr('AOI', 'พื้นที่เลือก'), ...statusLabels().slice(0, 2), tr('Other scene', 'ฉากอื่น')]
      : Object.keys(colors)
    ).entries()) {
      if (active && i === 3 && !othersOn) continue;
      let e = el('span', 'legendItem', n);
      e.style.setProperty?.('--swatch', active ? ['#4ce2df', '#bb90ff', '#ffc865', '#9cacc1'][i] : colors[n]);
      key.append(e);
    }
    R('mapHint').textContent =
      snapshot && showRaster && !tiles
        ? tr('Source preview · approximate placement', 'ภาพต้นฉบับ · แสดงตำแหน่งโดยประมาณ')
        : tiles
          ? 'OpenStreetMap · EPSG:3857'
          : tr('Natural Earth · overview only', 'Natural Earth · ใช้ดูตำแหน่งโดยสังเขป');
    R('clearAOI').hidden = R('editJob').hidden = !active;
    R('regRemaining').hidden = !active;
    R('regRemaining').disabled = !canExport();
    R('useRemaining').hidden = !(canExport() && snapshot && snapshot.file === r?.file && overlap?.ratios[2] < 0.999999);
    R('printMap').hidden = !overlap || !active;
    R('regExisting').hidden = active && !focusId && !overlap?.hits.length;
    R('regExisting').disabled = !!(active && inFlight);
    R('regExisting').innerHTML =
      ico('archive', 17) +
      ' ' +
      (active
        ? focusId
          ? tr('View products', 'ดูผลิตภัณฑ์')
          : tr('View matching products', 'ดูผลิตภัณฑ์ที่ตรงกัน')
        : tr('View catalog', 'เปิดคลังภาพ'));
    R('regSelected').textContent =
      active && !scan
        ? tr('Planning boundary · image registration disabled', 'ขอบเขตวางแผน · โปรดเลือกภาพจริงเพื่อลงทะเบียน')
        : active
          ? 'Valid pixels: ' + num(scan?.pixels) + ' · ' + km(scan?.areaKm2)
          : '';
    R('showRaster').hidden = !snapshot;
    R('showRaster').setAttribute('aria-pressed', String(showRaster));
    R('otherDates').setAttribute('aria-pressed', String(othersOn));
    R('regExport').disabled = !candidate || !scan;
    R('regLocal').disabled = R('regExport').disabled || remote.has(R('regJob').value.trim());
    if (!active) {
      let b = el('div', 'blank');
      b.innerHTML = ico('focus', 38);
      b.append(
        el('h3', '', tr('Check before using quota', 'เช็กพื้นที่ก่อนใช้โควตา')),
        el(
          'p',
          '',
          tr(
            'Select a crop in Prepare or choose a registered job.',
            'เลือกขอบเขตจากหน้าเตรียมภาพ หรือเลือกงานที่มีอยู่ในทะเบียน',
          ),
        ),
        button(tr('Prepare an image', 'ไปเตรียมภาพ'), () => go('prep'), 'primary', 'draw'),
      );
      if (all().length) b.append(button(tr('Choose a job', 'เลือกงานในทะเบียน'), () => R('jobs').showModal()));
      box.append(b);
      if (all().length) {
        hits.append(el('strong', '', tr('Latest jobs', 'งานล่าสุด')));
        for (let rec of all()
          .sort((a, b) => String(b.props.updatedAt || '').localeCompare(String(a.props.updatedAt || '')))
          .slice(0, 4))
          hits.append(button(rec.job, () => selectRec(rec), 'hit', 'pin'));
      }
      return;
    }
    title.append(
      el('strong', 'sceneid', R('regScene').value || tr('Missing scene ID', 'ยังไม่มีรหัสฉาก')),
      el('small', '', R('regSatellite').value + ' · ' + (R('regDate').value.replace('T', ' ') || '—') + ' UTC'),
    );
    if (focusId)
      title.append(
        el(
          'small',
          '',
          tr('Inspecting ', 'กำลังดูงาน ') + focusId + tr(' · excluded from comparison', ' · เทียบกับงานอื่นเท่านั้น'),
        ),
      );
    let size = el('div', 'areatotal');
    size.append(
      el('strong', '', km(scan?.areaKm2 ?? overlap?.base)),
      el('span', '', scan?.pixels != null ? num(scan.pixels) + ' px' : tr('Approximate', 'โดยประมาณ')),
    );
    title.append(size);
    if (!sourceConfirmed)
      box.append(
        button(tr('Confirm scene & time', 'ตรวจสอบและยืนยันข้อมูลฉาก'), () => R('editJob').click(), 'verify', 'info'),
      );
    if (inFlight || calcError || !overlap) {
      box.append(
        el('p', calcError ? 'warning' : 'muted', calcError || tr('Calculating overlap…', 'กำลังคำนวณพื้นที่ซ้ำ…')),
      );
      return;
    }
    const { hits: matches, ratios, others, unknown, base } = overlap;
    if (!all().length || all().every((rec) => rec.job === focusId)) {
      box.append(
        el(
          'div',
          'caution',
          tr(
            'No other jobs loaded. Connect Drive or import registry records first.',
            'ยังไม่มีงานอื่นให้เทียบ กรุณาเชื่อมต่อ Drive หรือนำเข้าทะเบียน GeoJSON',
          ),
        ),
      );
      return;
    }
    let bar = el('div', 'segmented');
    for (let i = 0; i < 3; i++) {
      let piece = el('div', 'seg' + i);
      piece.style.width = ratios[i] * 100 + '%';
      bar.append(piece);
    }
    box.append(bar);
    for (let [i, name] of statusLabels().entries()) {
      let row = el('div', 'slice');
      row.append(
        el('b', 'dot seg' + i),
        el('span', '', name),
        el('strong', '', pct(ratios[i])),
        el('small', '', km(base * ratios[i])),
      );
      box.append(row);
    }
    let unknowns = unknown.length > 0 || localErrors;
    if (!isRecent() && remote.size)
      box.append(
        el('p', 'warning', tr('Stale data. Refresh to enable export.', 'ข้อมูลเดิมอาจล้าสมัย กรุณาอัปเดตก่อนส่งออก')),
      );
    if (unknown.length || localErrors)
      box.append(
        el(
          'p',
          'warning',
          tr('Unclassified records are excluded. Export paused.', 'ไม่รวมงานที่ตรวจไม่ได้ และปิดการส่งออกชั่วคราว'),
        ),
      );

    let recommendation = unknowns
      ? tr('Some jobs cannot be classified. Verify the inputs.', 'มีงานที่ตรวจไม่ได้ กรุณาตรวจข้อมูลก่อนส่งออก')
      : ratios[0] > 0.99999
        ? tr(
            'Existing SR covers this area. Review quality and model before reuse.',
            'มีงาน SR ครอบคลุมพื้นที่ ตรวจ QC และรุ่นโมเดลก่อนนำไปใช้',
          )
        : ratios[1] > 0
          ? tr('Check with the team before submitting reserved areas.', 'ตรวจสอบงานที่จองไว้กับทีมก่อนสั่งทำซ้ำ')
          : ratios[0] > 0
            ? tr('Review prior SR and export only the remainder.', 'ตรวจภาพเดิมและส่งออกเฉพาะส่วนคงเหลือ')
            : tr('No match in loaded records.', 'ไม่พบงานซ้ำในข้อมูลที่โหลด');
    box.append(el('p', unknowns ? 'warning' : 'decision', recommendation));
    if (!isRecent() || !remote.size || local.size || !sourceConfirmed)
      box.append(
        el(
          'p',
          'caution',
          (!isRecent()
            ? tr('Online data unverified. ', 'ยังไม่ยืนยันทะเบียนออนไลน์ ')
            : !remote.size
              ? tr('Online registry empty. ', 'ทะเบียนออนไลน์ว่าง ')
              : '') +
            (local.size ? tr('Includes local records. ', 'รวมงานในเครื่อง ') : '') +
            tr('Estimates only. Verify before processing.', 'เป็นค่าประมาณ ตรวจสอบก่อนใช้โควตา'),
        ),
      );
    const list = all(),
      byId = new Map(list.map((rec) => [rec.job, rec]));
    if (matches.some((m) => byId.get(m.job)?.props?.metadataVerified !== true))
      box.append(
        el(
          'p',
          'caution',
          tr(
            'Some matched scenes have unverified metadata. Check the originals.',
            'บางงานยังไม่ได้ยืนยันข้อมูลฉาก โปรดตรวจต้นฉบับ',
          ),
        ),
      );
    if (matches.some((m) => ['QC Failed', 'Pending QC'].includes(byId.get(m.job)?.props?.status)))
      box.append(
        el(
          'p',
          'caution',
          tr(
            'Processed includes pending and failed QC. Check quality before reuse.',
            'ทำ SR แล้วรวมงานที่รอตรวจหรือไม่ผ่าน QC ตรวจคุณภาพก่อนใช้ซ้ำ',
          ),
        ),
      );

    const group = (label, items, cls) => {
      if (!items.length) return;
      const g = el('details', cls);
      g.open = cls === 'same' || cls === 'unsure';
      g.append(el('summary', '', label + ' · ' + items.length));
      for (let hit of items.slice(0, 40)) {
        let rec = byId.get(hit.job);
        if (!rec) continue;
        let b = button(hit.job, () => viewProducts([hit.job]), 'hit');
        b.append(el('small', '', (rec.props.status || '—') + ' · ' + pct(hit.ratio)));
        g.append(b);
      }
      if (items.length > 40)
        g.append(button(tr('View all', 'ดูทั้งหมด'), () => viewProducts(items.map((x) => x.job)), 'tertiary'));
      hits.append(g);
    };
    group(tr('Same acquisition', 'ฉากและเวลาตรงกัน'), matches, 'same');
    group(tr('Review metadata', 'ต้องตรวจข้อมูล'), unknown, 'unsure');
    group(tr('Other acquisitions · excluded', 'ฉากหรือเวลาอื่น · ไม่นับซ้ำ'), others, 'other');
  }
  function canExport() {
    return !!(
      !scanBusy &&
      overlap?.remaining &&
      sourceConfirmed &&
      !overlap.unknown.length &&
      !localErrors &&
      !busy &&
      !inFlight &&
      (isRecent() || (!updated && !remote.size && local.size)) &&
      all().some((rec) => rec.job !== focusId)
    );
  }
  R('printMap').onclick = () => {
    if (overlap) window.print();
  };
  R('useRemaining').onclick = () => {
    if (!canExport() || !snapshot || snapshot.file !== r?.file || !r?.im || exporting) return;
    try {
      let data = parseGeoJSON(JSON.stringify(overlap.remaining)),
        next = aoiToRaster(data.polygons, data.epsg, r);
      if (!aoiHasPixels(next)) throw Error(tr('No remaining pixel centres', 'ไม่เหลือจุดกึ่งกลางพิกเซลในขอบเขต'));
      R('cropShape').value = 'aoi';
      R('maskMode').value = 'mask';
      resetShape();
      shape = next;
      setcoords(shapeBounds(shape));
      setMode('pan');
      fit();
      R('aoiFiles').value = '';
      R('aoiStatus').textContent = tr(
        'Remaining AOI from Coverage. Mask mode excludes prior work.',
        'ขอบเขตคงเหลือจากการตรวจพื้นที่ เลือกแบบ Mask เพื่อเว้นส่วนซ้ำ',
      );
      R('cropMsg').textContent = tr(
        'Review the boundary and NoData value. Confirm that your SR provider accepts masks.',
        'ตรวจขอบเขตและค่า NoData ก่อนส่งออก และตรวจว่าระบบ SR รองรับ Mask',
      );
      go('prep');
    } catch (e) {
      msg(e.message);
    }
  };
  R('regRemaining').onclick = () => {
    if (!canExport()) return renderAnalysis();
    let p = props(false);
    const info = {
      kind: 'remaining-aoi',
      sceneId: p.sceneId,
      satellite: p.satellite,
      acquisitionTime: p.acquisitionTime,
      srModel: p.srModel,
      sourceJob: p.jobId,
      estimatedAreaKm2: overlap.ratios[2] * overlap.base,
      registryUpdatedUTC: updated,
      localRecords: local.size,
      planningOnly: true,
      createdAt: now(),
    };
    jsonDownload({ ...overlap.remaining, properties: info }, safeName(p.jobId) + '_remaining');
    msg(
      tr(
        'Planning boundary saved. Reimport it as a shape mask to exclude prior work. A bounding rectangle can include it again.',
        'บันทึกขอบเขตแล้ว นำกลับเข้าแบบ Shape mask เพื่อเว้นส่วนที่ซ้ำ หากเลือกกรอบสี่เหลี่ยมอาจรวมส่วนที่ซ้ำอีกครั้ง',
      ),
    );
  };
  R('regExisting').onclick = () =>
    viewProducts(candidate ? [...(focusId ? [focusId] : []), ...(overlap?.hits || []).map((h) => h.job)] : null);
  R('regOverlap').onclick = () => {
    try {
      let p = props(false);
      if (tagTake(p, p) !== 'match') throw Error(tr('Choose a supported satellite.', 'เลือกดาวเทียมที่รองรับ'));
      sourceConfirmed = true;
      R('edit').close();
      queueScan();
      drawMap();
    } catch (e) {
      R('editStatus').textContent = e.message;
    }
  };
  for (const key of ['regScene', 'regDate', 'regSatellite', 'regJob'])
    R(key).addEventListener('input', () => {
      sourceConfirmed = false;
      queueScan();
      drawMap();
    });
  R('settingsOpen').onclick = () => R('config').showModal();
  R('editJob').onclick = () => {
    R('editStatus').textContent = '';
    R('edit').showModal();
  };
  R('openJobs').onclick = () => {
    renderJobs();
    R('jobs').showModal();
  };
  R('clearAOI').onclick = () => {
    resetSelection();
    renderRegistry();
  };
  R('openUsage').onclick = () => {
    renderStats();
    R('usage').showModal();
  };
  R('budget').oninput = renderStats;
  R('moreJobs').onclick = () => {
    jobLimit += 60;
    renderJobs();
  };
  R('clearLocal').onclick = () => {
    if (
      !confirm(
        tr(
          'Remove local records from this tab? Files on disk and Drive stay intact.',
          'ล้างงานในหน้านี้หรือไม่ ไฟล์ในเครื่องและบน Drive จะยังคงเดิม',
        ),
      )
    )
      return;
    if (local.has(focusId)) resetSelection();
    local.clear();
    localErrors = false;
    stopScan();
    renderRegistry();
  };
  R('clearFilters').onclick = () => {
    for (let k of ['regSearch', 'regFrom', 'regTo', 'regFilter']) R(k).value = '';
    jobLimit = 60;
    renderJobs();
    drawMap();
  };
  let waitSearch;
  for (let k of ['regSearch', 'regFrom', 'regTo', 'regFilter', 'catSearch', 'catFrom', 'catTo', 'catQC']) {
    R(k).oninput = () => {
      clearTimeout(waitSearch);
      waitSearch = setTimeout(() => {
        if (k.startsWith('cat')) {
          catLimit = 24;
          renderCatalog();
        } else {
          jobLimit = 60;
          renderJobs();
          drawMap();
        }
      }, 120);
    };
  }
  R('otherDates').onclick = () => {
    othersOn = !othersOn;
    renderAnalysis();
    drawMap();
  };
  R('showRaster').onclick = () => {
    showRaster = !showRaster;
    renderAnalysis();
    drawMap();
  };
  function getPreview(src) {
    try {
      if (src !== r || !baseCanvas?.width) return null;
      const c = document.createElement('canvas'),
        s = Math.min(1, 1500 / baseCanvas.width, 1500 / baseCanvas.height);
      c.width = Math.max(1, Math.round(baseCanvas.width * s));
      c.height = Math.max(1, Math.round(baseCanvas.height * s));
      c.getContext('2d').drawImage(baseCanvas, 0, 0, c.width, c.height);
      return {
        url: c.toDataURL('image/jpeg', 0.9),
        points: [
          [0, 0],
          [src.w, 0],
          [0, src.h],
        ].map((p) => pixelToLonLat(src, ...p)),
      };
    } catch {
      return null;
    }
  }

  // Cache only the small rendered image in this tab. Discard it when the account changes.
  let observer,
    renderId = 0,
    urls = [],
    previewLoads = 0,
    previewQueue = [],
    lightbox;
  const previewCache = new Map(),
    runs = new Set();
  function releasePreviews() {
    renderId++;
    observer?.disconnect();
    observer = null;
    previewQueue = [];
    for (const active of runs) active.abort();
    runs.clear();
    if (lightbox?.open) lightbox.close();
    for (const url of urls) URL.revokeObjectURL(url);
    urls = [];
  }
  function loadNext() {
    while (previewLoads < 2 && previewQueue.length) {
      const task = previewQueue.shift();
      previewLoads++;
      task().finally(() => {
        previewLoads--;
        loadNext();
      });
    }
  }
  function remember(key, value) {
    previewCache.delete(key);
    previewCache.set(key, value);
    let bytes = 0;
    for (const obj of previewCache.values()) bytes += obj.blob.size;
    while (previewCache.size > 40 || bytes > 12 * 1024 ** 2) {
      const first = previewCache.keys().next().value;
      bytes -= previewCache.get(first).blob.size;
      previewCache.delete(first);
    }
  }
  const mib = (bytes) => (Math.ceil(bytes / 104857.6) / 10).toLocaleString('en-US') + ' MiB';
  function previewKey(file, sidecar) {
    return JSON.stringify([file, sidecar].map((f) => f && [f.id, f.name, f.version, f.modifiedTime, f.size]));
  }
  async function mediaForPreview(file, signal, range = null, long = false) {
    if (!updated || !authenticated() || file.capabilities?.canDownload !== true || !/^[\w-]+$/.test(file.id))
      throw Error('HTTP_403');
    const opts = { Authorization: 'Bearer ' + token };
    if (range) opts.Range = 'bytes=' + range[0] + '-' + (range[1] - 1);
    const url = 'https://www.googleapis.com/drive/v3/files/' + file.id + '?alt=media&supportsAllDrives=true';
    const timeout = AbortSignal.timeout(long ? 240000 : 30000);
    const response = await fetch(url, {
      headers: opts,
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.any([signal, timeout]),
    });
    if (!response.ok) {
      response.body?.cancel().catch(() => {});
      throw Error('HTTP_' + response.status);
    }
    return response;
  }
  function encodePreview(draw, width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    draw(canvas.getContext('2d'));
    return new Promise((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(Error('DECODE'))), 'image/jpeg', 0.9),
    );
  }
  async function jpegForPreview(file, signal) {
    const res = await mediaForPreview(file, signal);
    const total = Number(res.headers.get('content-length')) || Number(file.size);
    if (!Number.isSafeInteger(total) || total <= 0 || total > 5000000) {
      res.body?.cancel().catch(() => {});
      throw Error('SIZE');
    }
    const blob = await readPreviewBytes(res, 0, total, total, 5000000);
    const header = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
    const type =
      header[0] === 255 && header[1] === 216 && header[2] === 255
        ? 'image/jpeg'
        : header[0] === 137 && header[1] === 80 && header[2] === 78 && header[3] === 71
          ? 'image/png'
          : '';
    if (!type) throw Error('DECODE');
    const bitmap = await createImageBitmap(blob.slice(0, blob.size, type));
    try {
      const [w, h] = quicklookDimensions(bitmap.width, bitmap.height, 700);
      const small = await encodePreview((ctx) => ctx.drawImage(bitmap, 0, 0, w, h), w, h);
      return { kind: 'quicklook', blob: small };
    } finally {
      bitmap.close();
    }
  }
  async function renderTiff(file, signal, explicit, progress) {
    if (!window.CATALOG_WORKER_SOURCE) throw Error('BUILD');
    const size = Number(file.size);
    const linked=explicit==='link';
    let remaining = linked ? 48*1024**2 : explicit ? 1024 ** 3 : 6 * 1024 ** 2,
      reads = 0;
    if (!Number.isSafeInteger(size) || size < 16) throw Error('SIZE');
    const url = URL.createObjectURL(new Blob([window.CATALOG_WORKER_SOURCE], { type: 'text/javascript' }));
    let worker, cancel, timer;
    try {
      worker = new Worker(url);
      const frame = await new Promise((resolve, reject) => {
        cancel = () => reject(Error('ABORT'));
        if (signal.aborted) return cancel();
        signal.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(() => reject(Error('TIME')), explicit ? 270000 : 50000);
        worker.onerror = () => reject(Error('WORKER'));
        worker.onmessage = async ({ data }) => {
          try {
            if (signal.aborted) return cancel();
            if (data.type === 'ready') return resolve(data);
            if (data.type !== 'read') throw Error(data.message || 'DECODE');
            const { start, end } = data;
            if (
              ![start, end].every(Number.isSafeInteger) ||
              start < 0 ||
              end <= start ||
              end > size ||
              end - start > remaining ||
              ++reads > (linked?180:12)
            )
              throw Error('BUDGET');
            if(linked){remaining-=end-start;progress(reads)}
            const isRange = start !== 0 || end !== size;
            const res = await mediaForPreview(file, signal, isRange ? [start, end] : null, explicit);
            const blob = await readPreviewBytes(res, start, end, size, linked?end-start:remaining, explicit&&!linked ? progress : undefined);
            if(!linked)remaining -= blob.size;
            if (!signal.aborted) worker.postMessage({ type: 'bytes', id:data.id, blob });
          } catch (err) {
            reject(err);
          }
        };
        worker.postMessage({ type: 'start', size, explicit });
      });
      signal.throwIfAborted();
      const blob = await encodePreview(
        (ctx) => ctx.putImageData(new ImageData(frame.rgba, frame.width, frame.height), 0, 0),
        frame.width,
        frame.height,
      );
      return { kind: frame.kind, blob };
    } finally {
      clearTimeout(timer);
      if (cancel) signal.removeEventListener('abort', cancel);
      worker?.terminate();
      URL.revokeObjectURL(url);
    }
  }
  function seeImage(src, caption, name, value, saveName) {
    if (!authenticated() || !updated) return;
    const dlg = el('dialog', 'catalogLightbox');
    lightbox = dlg;
    const head = el('div', 'sheethead'),
      close = button('×', () => dlg.close(), 'iconbtn');
    close.setAttribute('aria-label', tr('Close', 'ปิด'));
    head.append(el('strong', '', caption), close);
    const pic = new Image();
    pic.alt = name;
    pic.src = src;
    const foot = el('div', 'imageFoot');
    foot.append(el('span', '', name));
    if (value.kind !== 'detail' && saveName)
      foot.append(
        button(
          tr('Save preview JPG', 'บันทึกภาพย่อ JPG'),
          () => {
            if (authenticated() && updated) download(value.blob, saveName + '.jpg');
          },
          'secondary',
          'download',
        ),
      );
    dlg.append(head, pic, foot);
    if (value.kind === 'detail')
      dlg.append(
        el(
          'p',
          'muted',
          tr(
            'Center detail only. Create a shared JPG for a scene preview.',
            'ตัวอย่างเฉพาะส่วนกลาง สร้าง JPG ใน Archive เพื่อดูภาพรวม',
          ),
        ),
      );
    dlg.addEventListener(
      'close',
      () => {
        dlg.remove();
        if (lightbox === dlg) lightbox = null;
      },
      { once: true },
    );
    document.body.append(dlg);
    dlg.showModal();
  }

  function footprintGraphic(features) {
    const [x, y, X, Y] = scanBounds(features),
      w = X - x,
      h = Y - y;
    const proj = Math.max(0.1, Math.cos((Math.PI * (Y + y)) / 360)),
      scale = Math.min(210 / Math.max(w * proj, 1e-8), 95 / Math.max(h, 1e-8));
    const svg = svgEl('svg', { viewBox: '0 0 310 136', role: 'img', 'aria-label': 'Job footprint' });
    const d = features
      .map((f) =>
        rings(f)
          .map((poly) =>
            poly
              .map(
                (ring) =>
                  ring
                    .map(
                      ([u, v], i) =>
                        (i ? 'L' : 'M') +
                        (155 + (u - (X + x) / 2) * proj * scale).toFixed(2) +
                        ' ' +
                        (68 - (v - (y + Y) / 2) * scale).toFixed(2),
                    )
                    .join('') + 'Z',
              )
              .join(''),
          )
          .join(''),
      )
      .join('');
    svg.append(
      svgEl('path', {
        d,
        stroke: '#69ded9',
        'stroke-width': 1.4,
        fill: '#269b9d',
        'fill-opacity': 0.4,
        'fill-rule': 'evenodd',
      }),
    );
    return svg;
  }
  function previewFor(rec, a) {
    const file = a.file,
      id = renderId,
      stage = el('div', 'thumb'),
      badge = el('small', 'previewBadge');
    const name = file?.name || rec?.job || '';
    const placeholder = rec ? footprintGraphic(rec.features) : el('span', 'tiffPlaceholder');
    if (!rec) placeholder.innerHTML = ico('file', 36);
    badge.setAttribute('role', 'status');
    stage.append(placeholder, badge);
    badge.textContent = rec ? 'AOI' : 'GeoTIFF';
    if (!authenticated() || !updated || ['restricted', 'unknown', 'ambiguous'].includes(a.state)) {
      badge.textContent +=
        a.state === 'restricted'
          ? tr(' · Restricted', ' · จำกัดสิทธิ์')
          : a.state === 'ambiguous'
            ? tr(' · Select file', ' · เลือกไฟล์')
            : '';
      return stage;
    }
    const thumb = archivePreview(
      rec,
      index,
      file,
      rec && manualLinks.has(rec.job) && !!(rec.props.archiveAsset || rec.props.archiveFileId),
    );
    if (!thumb && (!file || a.state !== 'ready')) {
      badge.textContent += tr(' · No linked preview', ' · ยังไม่มีภาพย่อ');
      return stage;
    }
    const stamp = previewKey(file, thumb),
      size = Number(file?.size),
      large = size > 6 * 1024 ** 2;
    const mayLoad = large && size <= 16 * 1024 ** 2;
    const alive = () => id === renderId && stage.isConnected && authenticated() && updated;
    const saveName =
      file && index.stems.get(file.name.replace(/\.tiff?$/i, ''))?.length === 1
        ? file.name.replace(/\.tiff?$/i, '')
        : rec?.job;
    let run, last;
    const caption = (k) =>
      ({
        quicklook: tr('Quicklook', 'ภาพย่อ'),
        tiff: tr('Full scene', 'เต็มฉาก'),
        overview: tr('Full scene', 'เต็มฉาก'),
        detail: tr('Center detail', 'เฉพาะกลางภาพ'),
      })[k];
    function setBadge(message, state) {
      badge.textContent = message;
      stage.dataset.preview = state;
      badge.title = message;
    }
    function addFullButton() {
      if (!mayLoad) return;
      const label = tr('Full scene', 'ดูเต็มฉาก') + ' · ' + mib(size);
      const action = button(label, () => start(true), 'previewAction');
      action.title =
        tr('Read the full TIFF to build a preview', 'อ่านไฟล์ TIFF ทั้งหมดเพื่อสร้างภาพย่อ') + ' · ' + mib(size);
      stage.append(action);
    }
    async function show(value) {
      if (!alive()) return;
      const url = URL.createObjectURL(value.blob),
        img = new Image();
      urls.push(url);
      img.alt = name;
      img.src = url;
      await img.decode();
      if (!alive()) return;
      const view = el('button', 'previewOpen');
      view.setAttribute('aria-label', tr('Enlarge preview of ', 'ขยายภาพตัวอย่าง ') + name);
      view.title = tr('Enlarge preview', 'ขยายภาพตัวอย่าง');
      view.append(img);
      view.onclick = () => seeImage(url, caption(value.kind), name, value, saveName);
      stage.replaceChildren(view, badge);
      setBadge(caption(value.kind), value.kind);
      if (value.kind === 'detail') addFullButton();
      last = value;
    }
    function failed(err, explicit) {
      if (!alive()) return;
      const code = err.message || '';
      const denied = ['HTTP_401', 'HTTP_403', 'HTTP_404'].includes(code);
      const message =
        code === 'HTTP_401'
          ? tr('Reconnect Drive', 'เชื่อมต่อ Drive ใหม่')
          : code === 'HTTP_403'
            ? tr('Access denied', 'ไม่มีสิทธิ์อ่านไฟล์')
            : code === 'HTTP_404'
              ? tr('File not found', 'ไม่พบไฟล์')
              : code === 'HTTP_429'
                ? tr('Drive busy · try later', 'Drive ไม่ว่าง ลองใหม่ภายหลัง')
                : code === 'NODATA'
                  ? tr('No data in sample', 'ตัวอย่างไม่มีข้อมูล')
                  : ['RANGE', 'BUDGET'].includes(code)
                    ? mayLoad
                      ? tr('Full read needed', 'ต้องอ่านทั้งไฟล์')
                      : tr('Add a quicklook', 'เพิ่มภาพย่อ JPG')
                    : code === 'BUILD'
                      ? tr('Refresh the page', 'โหลดหน้าเว็บใหม่')
                      : ['LAYOUT', 'BLOCK', 'LIMIT'].includes(code) || code.includes('Unsupported')
                        ? tr('TIFF format needs a JPG', 'TIFF รูปแบบนี้ต้องใช้ JPG')
                        : tr('Preview unavailable', 'เปิดภาพย่อไม่ได้');
      if (!last) stage.replaceChildren(placeholder, badge);
      else {
        stage.querySelector('.previewAction')?.remove();
      }
      setBadge(last ? caption(last.kind) + ' · ' + tr('Load failed', 'โหลดไม่สำเร็จ') : message, 'error');
      if (file && !denied) {
        if (mayLoad && !explicit && !['LAYOUT', 'BLOCK', 'HTTP_429', 'BUILD'].includes(code)) addFullButton();
        else {
          const retry = button(tr('Retry', 'ลองใหม่'), () => start(false), 'previewAction');
          stage.append(retry);
        }
        const note = el(
          'div',
          'previewHint',
          tr('For a quicklook, add ', 'เพิ่มภาพย่อชื่อ ') +
            (saveName || rec?.job || 'preview') +
            '.jpg' +
            tr(' to Archive and refresh.', ' ใน Archive แล้วอัปเดต'),
        );
        if (!last && stage.isConnected && !stage.parentElement.querySelector('.previewHint')) stage.after(note);
      }
    }
    function start(explicit = false) {
      if (id !== renderId || run) return;
      const ctrl = new AbortController();
      runs.add(ctrl);
      run = ctrl;
      const current = () => alive() && !ctrl.signal.aborted;
      stage.parentElement?.querySelector('.previewHint')?.remove();
      stage.querySelector('.previewAction')?.remove();
      setBadge(explicit ? tr('Reading TIFF…', 'กำลังอ่าน TIFF…') : tr('Loading preview…', 'กำลังโหลดภาพ…'), 'loading');
      if (explicit) {
        stage.append(
          button(
            tr('Cancel', 'ยกเลิก'),
            () => {
              ctrl.abort();
              runs.delete(ctrl);
              run = null;
              if (last) show(last).catch(() => {});
              else failed(Error('RANGE'), false);
            },
            'previewAction',
          ),
        );
      }
      const task = async () => {
        try {
          if (!current()) return;
          let value = explicit ? null : previewCache.get(stamp);
          if (!value && !explicit && thumb) {
            try {
              value = await jpegForPreview(thumb, ctrl.signal);
            } catch (e) {
              throw e;
            }
          }
          if (!current()) return;
          if (!value && file && a.state === 'ready') {
            value = await renderTiff(file, ctrl.signal, explicit, (ratio) => {
              if (current())
                setBadge(
                  ratio === 1
                    ? tr('Decoding…', 'กำลังสร้างภาพ…')
                    : tr('Reading ', 'กำลังอ่าน ') + Math.round(ratio * 100) + '%',
                  'loading',
                );
            });
          }
          if (!current()) return;
          if (!value) throw Error('EMPTY');
          remember(stamp, value);
          await show(value);
        } catch (error) {
          if (current()) failed(error, explicit);
        } finally {
          if (run === ctrl) run = null;
          runs.delete(ctrl);
          ctrl.abort();
        }
      };
      if (explicit) previewQueue.unshift(task);
      else previewQueue.push(task);
      loadNext();
    }
    if(!thumb&&!previewCache.has(stamp)){
      stage.append(button(tr('Preview','ดูภาพตัวอย่าง'),()=>start(),'previewAction'));
      return stage;
    }
    stage.loadThumb = () => start();
    if (observer) observer.observe(stage);
    else
      Promise.resolve().then(() => {
        if (alive()) start();
      });
    return stage;
  }

  function resetCatalog() {
    restrictJobs = null;
    catLimit = 24;
    for (let k of ['catSearch', 'catFrom', 'catTo']) R(k).value = '';
    R('catQC').value = 'all';
  }
  function getAsset(rec) {
    let result = resolveAsset(rec, index, manualLinks.get(rec.job));
    if (!authenticated()) return { ...result, state: 'offline' };
    if (!updated) return { ...result, state: 'stale' };
    return result;
  }
  function assetMessage(a) {
    return (
      {
        offline: tr('Connect Drive to locate files', 'เชื่อมต่อ Drive เพื่อค้นหาไฟล์'),
        stale: tr('Refresh failed. Try again.', 'อัปเดตไม่สำเร็จ กรุณาลองอีกครั้ง'),
        missing: tr('Reference not found in Archive', 'ไม่พบไฟล์อ้างอิงใน Archive'),
        waiting: tr('Awaiting SR output', 'รอไฟล์ผลลัพธ์ SR'),
        ambiguous: tr('More than one file matches', 'มีไฟล์ชื่อตรงกันหลายรายการ'),
        unlinked: tr('Select the correct GeoTIFF', 'ยังไม่ได้ระบุ GeoTIFF'),
        restricted: tr('Download restricted by Drive', 'Drive จำกัดสิทธิ์ดาวน์โหลด'),
        unknown: tr('Check permissions in Drive', 'ตรวจสอบสิทธิ์ใน Drive'),
        ready: tr('Available', 'พร้อมดาวน์โหลด'),
      }[a.state] || '—'
    );
  }
  function downloadControls(row, a) {
    if (!a.file || !authenticated() || !updated) return;
    const web = archivePortalUrl(a.file),
      direct = archivePortalUrl(a.file, true);
    function anchor(text, url, cls, ic) {
      const link = el('a', cls);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.innerHTML = ico(ic, 16);
      link.append(el('span', '', text));
      link.onclick = (e) => {
        if (!authenticated() || !updated) {
          e.preventDefault();
          renderCatalog();
          R('config').showModal();
        }
      };
      row.append(link);
    }
    if (a.state === 'ready' && direct !== web) anchor(tr('Download', 'ดาวน์โหลด'), direct, 'primary', 'download');
    anchor(
      a.state === 'ready' && direct === web
        ? tr('Download via Drive', 'ดาวน์โหลดผ่าน Drive')
        : tr('Open in Drive', 'เปิดใน Drive'),
      web,
      'secondary',
      'link',
    );
  }
  function catalogCard(rec, a) {
    let card = el('article', 'product'),
      p = rec?.props || {},
      data = el('div', 'prodData'),
      actions = el('div', 'prodActions'),
      head = el('div', 'between');
    card.append(previewFor(rec, a), data, actions);
    if (rec) {
      let status = el(
        'span',
        'pill',
        String(p.status || '—') + (p.qc?.passed != null ? ' · ' + p.qc.passed + '/3' : ''),
      );
      status.dataset.quality = p.status === 'QC Passed' ? 'pass' : p.status === 'QC Failed' ? 'fail' : '';
      head.append(status, el('small', '', km(geoArea(rec))));
      data.append(
        head,
        el('h3', '', rec.job),
        el('p', 'sceneid', p.sceneId || '—'),
        el('p', '', [p.satellite, formattedUTC(p.acquisitionTime), p.srModel].filter(Boolean).join(' · ')),
      );
      actions.append(
        button(
          tr('Map', 'แผนที่'),
          () => {
            selectRec(rec);
            go('registry');
          },
          'secondary',
          'map',
        ),
      );
    } else
      data.append(
        el('h3', '', a.file.name),
        el('p', '', formattedUTC(a.file.modifiedTime)),
        el('p', '', a.file.size ? num(Math.round(Number(a.file.size) / 104857.6) / 10) + ' MiB' : '—'),
      );
    const info = el('div', 'assetInfo', assetMessage(a));
    info.dataset.state = a.state;
    data.append(info);
    if (rec && a.file) data.append(el('small', 'filename', a.file.name));
    if (rec && manualLinks.has(rec.job))
      data.append(
        el(
          'small',
          'manual',
          authenticated() && updated ? tr('Shared via Registry', 'แชร์ผ่าน Registry แล้ว') : tr('Cached link · reconnect to verify', 'ลิงก์เก่า · เชื่อมต่อเพื่อตรวจสอบ'),
        ),
      );
    downloadControls(actions, a);
    if(a.file&&a.state==='ready'&&authenticated()&&updated&&!archivePreview(null,index,a.file,true))
      actions.append(button(tr('Create shared JPG','สร้าง JPG ใน Archive'),()=>queueQL(a.file),'secondary'));
    if (rec && authenticated() && updated) {
      actions.append(
        button(
          a.file ? tr('Relink', 'เปลี่ยนไฟล์') : tr('Link file', 'จับคู่ไฟล์'),
          () => openPicker(rec, a),
          'tertiary',
          'link',
        ),
      );
    } else if (a.state === 'offline' || a.state === 'stale')
      actions.append(button(tr('Connect', 'เชื่อมต่อ'), () => R('config').showModal(), 'secondary'));
    return card;
  }
  function renderCatalog() {
    releasePreviews();
    sessionBar();
    if (window.IntersectionObserver)
      observer = new IntersectionObserver(
        (entries, watcher) => {
          if (watcher !== observer) return;
          for (let v of entries)
            if (v.isIntersecting) {
              observer.unobserve(v.target);
              v.target.loadThumb();
            }
        },
        { rootMargin: '180px' },
      );
    const raw = catMode === 'raw',
      filter = R('catQC').value;
    for (let k of ['catFrom', 'catTo', 'catQC']) R(k).closest('label').hidden = raw;
    R('catRaw').setAttribute('aria-pressed', String(raw));
    R('catJobs').setAttribute('aria-pressed', String(!raw));
    R('catSearch').placeholder = raw
      ? tr('Filename / ID', 'ชื่อไฟล์ / ID')
      : tr('Job, scene, satellite…', 'รหัสงาน ฉาก ดาวเทียม…');
    let grid = R('catalogGrid'),
      q = R('catSearch').value.trim().toLowerCase();
    grid.replaceChildren();
    let entries = raw
      ? cachedAt
        ? index.list
            .filter((f) => [f.name, f.id].join(' ').toLowerCase().includes(q))
            .map((file) => [
              null,
              {
                file,
                state:
                  !authenticated() || !updated ? 'offline' : file.capabilities?.canDownload === true
                    ? 'ready'
                    : file.capabilities?.canDownload === false
                      ? 'restricted'
                      : 'unknown',
              },
            ])
        : []
      : filterRecs('cat')
          .filter((rec) => !restrictJobs || restrictJobs.has(rec.job))
          .map((rec) => [rec, getAsset(rec)])
          .filter(([rec, a]) => {
            if (filter === 'strict')
              return rec.props.status === 'QC Passed' && rec.props.qc?.passed === 3 && rec.props.qc?.status === 'PASS';
            if (filter === 'unlinked') return ['missing', 'ambiguous', 'unlinked', 'waiting'].includes(a.state);
            if (filter === 'ready') return a.state === 'ready';
            return filter === 'all' || filter === rec.props.status;
          });
    R('catStatus').textContent =
      (restrictJobs ? tr('Matching AOI · ', 'ตรงกับพื้นที่ที่เลือก · ') : '') +
      num(entries.length) +
      (raw ? tr(' files', ' ไฟล์') : tr(' jobs', ' งาน')) +
      '  ·  ' +
      num(entries.filter(([, a]) => a.state === 'ready').length) +
      tr(' downloadable', ' พร้อมดาวน์โหลด');
    R('catMore').hidden = entries.length <= catLimit;
    if (!entries.length) {
      const empty = el('div', 'blank');
      const none = !(raw ? index.list.length : all().length);
      empty.innerHTML = ico(raw ? 'archive' : 'grid', 32);
      empty.append(
        el(
          'h3',
          '',
          !none
            ? tr('No results', 'ไม่พบผลลัพธ์')
            : raw
              ? tr('No GeoTIFFs to display', 'ยังไม่มีไฟล์ GeoTIFF')
              : tr('No registered jobs', 'ยังไม่มีงานในทะเบียน'),
        ),
      );
      if (!none) empty.append(button(tr('Reset filters', 'ล้างตัวกรอง'), () => R('catReset').click()));
      else if (!authenticated())
        empty.append(
          el(
            'p',
            '',
            tr(
              'Use your own Google account to access the shared folders.',
              'ใช้บัญชี Google ที่มีสิทธิ์เข้าถึงโฟลเดอร์กลาง',
            ),
          ),
          button(tr('Connect Drive', 'เชื่อมต่อ Drive'), connectDrive, 'primary', 'link'),
        );
      else if (!raw && index.list.length)
        empty.append(
          button(tr('Browse Archive files', 'ดูไฟล์ใน Archive'), () => R('catRaw').click(), 'primary', 'archive'),
        );
      else
        empty.append(
          el(
            'p',
            '',
            tr(
              'Place files directly in the configured folder and refresh.',
              'ตรวจสอบว่าไฟล์อยู่ในโฟลเดอร์ที่ตั้งค่าโดยตรง แล้วกดอัปเดต',
            ),
          ),
        );
      grid.append(empty);
    }
    for (let [rec, a] of entries.slice(0, catLimit)) grid.append(catalogCard(rec, a));
  }
  const qlActive=new Map();
  let qlTail=Promise.resolve();
  function resetQL(){
    for(const c of qlActive.values())c.abort();
    qlActive.clear();R('qlTasks').replaceChildren();
  }
  async function uploadQL(folder,name,blob,signal){
    if(blob.type!=='image/jpeg'||blob.size>5000000||!safeId(folder))throw Error('Invalid JPEG or Archive');
    const boundary='ql_'+crypto.randomUUID();
    const body=new Blob(['--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n',
      JSON.stringify({name,mimeType:'image/jpeg',parents:[folder]}),'\r\n--'+boundary+'\r\nContent-Type: image/jpeg\r\n\r\n',blob,'\r\n--'+boundary+'--\r\n']);
    const response=await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,size,version,modifiedTime,mimeType,capabilities(canDownload)',{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'multipart/related; boundary='+boundary},body,signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])});
    if(!response.ok)throw Error('Archive HTTP '+response.status);
    const out=await response.json();
    if(!out.id||out.name!==name)throw Error('Refresh Archive');
    return out;
  }
  function queueQL(file){
    if(!file||qlActive.has(file.id))return;
    const ctrl=new AbortController(),s=activeSettings,session=token;
    const row=el('div','row note'),label=el('span','');
    const show=text=>label.textContent=file.name+' · '+text;
    show(tr('Quicklook queued','รอสร้างภาพย่อ'));
    row.append(label,button(tr('Cancel','ยกเลิก'),()=>ctrl.abort(),'tertiary'));
    R('qlTasks').append(row);
    qlActive.set(file.id,ctrl);
    const check=()=>{
      ctrl.signal.throwIfAborted();
      if(!authenticated()||session!==token||!updated||scopeKey(activeSettings)!==scopeKey(s)||
        previewKey(file,null)!==previewKey(index.ids.get(file.id),null))throw Error('Refresh Catalog');
    };
    const run=async()=>{
      let value;
      try{
        check();
        if(archivePreview(null,index,file,true)){show(tr('Existing Quicklook reused','ใช้ภาพย่อเดิมแล้ว'));return}
        if(file.capabilities?.canDownload!==true)throw Error('Drive access denied');
        show(tr('Creating Quicklook…','กำลังสร้างภาพย่อ…'));
        value=await renderTiff(file,ctrl.signal,'link',n=>show(tr('Reading samples · ','อ่านข้อมูลตัวอย่าง · ')+n));
        check();
        if(!['sampled','overview','tiff'].includes(value.kind))throw Error('Incomplete view');
        const name='THEOS_QL_'+file.id+'_'+(file.version||file.modifiedTime||file.size)+'.jpg';
        const query="'"+s.arc+"' in parents and trashed=false and name='"+name.replace(/'/g,"\\'")+"'";
        const match=await (await driveGet('files',{q:query,fields:'files(id,name,size,version,modifiedTime,mimeType,capabilities(canDownload)),incompleteSearch,nextPageToken',supportsAllDrives:'true',includeItemsFromAllDrives:'true',pageSize:'2'})).json();
        check();
        if(match.incompleteSearch||match.nextPageToken||match.files?.length>1)throw Error('Check duplicate JPGs');
        show(tr('Saving JPEG…','กำลังบันทึก JPEG…'));
        const out=match.files?.[0]||await uploadQL(s.arc,name,value.blob,ctrl.signal);
        check();
        if(out.name!==name||!out.id||out.capabilities?.canDownload!==true)throw Error('Check Archive access');
        if(!archive.some(a=>a.id===out.id))archive.push(out);
        index=tiffIndex(archive);
        remember(previewKey(file,out),{kind:'quicklook',blob:value.blob});
        persistCatalog();
        show(tr('Quicklook ready · ','ภาพย่อพร้อม · ')+Math.ceil(value.blob.size/1024)+' KB');
        if(!R('catalog').hidden)renderCatalog();
      }catch(e){
        show(ctrl.signal.aborted?tr('Quicklook cancelled','ยกเลิกการสร้างภาพย่อ'):tr('Quicklook failed. Link retained. ','สร้างภาพย่อไม่สำเร็จ ลิงก์ยังอยู่ ')+e.message+
          tr(' · Add a matching JPG to Archive or retry.',' · เพิ่ม JPG ชื่อเดียวกับ TIFF ใน Archive หรือลองใหม่'));
        if(!ctrl.signal.aborted){
          row.append(button(tr('Retry','ลองใหม่'),()=>{row.remove();queueQL(index.ids.get(file.id))}));
          if(value)row.append(button(tr('Save JPG','บันทึก JPG'),()=>{if(authenticated()&&session===token)download(value.blob,file.name.replace(/\.tiff?$/i,'')+'.jpg')}));
        }
      }finally{
        if(qlActive.get(file.id)===ctrl)qlActive.delete(file.id);
        row.children[1]?.remove();
        row.append(button('×',()=>row.remove(),'tertiary'));
      }
    };
    qlTail=qlTail.then(run,run);
  }
  function openPicker(rec, a) {
    linkChoice = { rec, id: '', preferred: new Set((a.choices || []).map((f) => f.id)) };
    R('pickJob').textContent =
      rec.job + ' · ' + (rec.props.sceneId || '—') + ' · ' + formattedUTC(rec.props.acquisitionTime);
    R('pickFilter').value = '';
    R('saveLink').disabled = true;
    R('pickMsg').textContent = index.list.length
      ? tr('Select a file after checking the name, size and file ID.', 'ตรวจชื่อ ขนาด และ ID ก่อนเลือกไฟล์')
      : tr('No GeoTIFFs in this folder.', 'ไม่พบ GeoTIFF ในโฟลเดอร์นี้');
    renderPick();
    R('chooser').showModal();
  }
  function renderPick() {
    const list = R('pickFiles'),
      q = R('pickFilter').value.toLowerCase().trim();
    list.replaceChildren();
    const matches = index.list
      .filter((f) => [f.name, f.id].join(' ').toLowerCase().includes(q))
      .sort((a, b) => Number(linkChoice.preferred.has(b.id)) - Number(linkChoice.preferred.has(a.id)));
    for (let f of matches.slice(0, 80)) {
      let b = button(
        f.name,
        () => {
          linkChoice.id = f.id;
          R('saveLink').disabled = false;
          R('pickMsg').textContent = tr('Selected ', 'เลือก ') + f.name + ' · ' + f.id;
          renderPick();
        },
        'pick',
      );
      b.setAttribute('aria-pressed', String(f.id === linkChoice.id));
      b.append(
        el(
          'small',
          '',
          (f.size ? num(Math.round(f.size / 104857.6) / 10) + ' MiB · ' : '') +
            formattedUTC(f.modifiedTime) +
            ' · ' +
            f.id,
        ),
      );
      list.append(b);
    }
    if (matches.length > 80)
      list.append(el('p', '', tr('Showing 80. Narrow your search.', 'แสดง 80 รายการแรก ระบุชื่อเพิ่มเติมเพื่อค้นหา')));
    if (!matches.length) list.append(el('p', '', tr('No matching file.', 'ไม่พบไฟล์ที่ตรงกัน')));
  }
  R('pickFilter').oninput = () => {
    linkChoice.id = '';
    R('saveLink').disabled = true;
    R('pickMsg').textContent = '';
    renderPick();
  };
  R('pickFolder').onclick = () => folderOpen('arc');
  R('saveLink').onclick = async () => {
    if (!linkChoice || busy) return;
    const { rec, id } = linkChoice;
    const makeQL=R('linkQL').checked;
    if (!authenticated() || !updated || !index.ids.has(id) || !remote.has(rec.job))
      return (R('pickMsg').textContent = tr('Reconnect, refresh and select a registered job first.', 'เชื่อมต่อ อัปเดต และเลือกงานใน Registry ก่อน'));
    busy = true; lockDrive(true); R('saveLink').disabled = true;
    try {
      await writeSharedLink(activeSettings, rec.job, id);
      manualLinks.set(rec.job, id);
      persistCatalog();
      if (focusId === rec.job) R('regAsset').value = id;
      R('chooser').close(); linkChoice = null; renderCatalog();
      if(makeQL)queueQL(index.ids.get(id));
      R('catSync').textContent = tr('Shared link saved to Registry. Other users can refresh Catalog.', 'บันทึก Link กลางแล้ว ผู้ใช้อื่นกดอัปเดต Catalog ได้');
    } catch (e) {
      R('pickMsg').textContent = e.message;
    } finally { busy = false; lockDrive(false); R('saveLink').disabled = !linkChoice?.id; }
  };
  R('catJobs').onclick = () => {
    catMode = 'jobs';
    resetCatalog();
    renderCatalog();
  };
  R('catRaw').onclick = () => {
    catMode = 'raw';
    resetCatalog();
    renderCatalog();
  };
  R('catReset').onclick = () => {
    resetCatalog();
    renderCatalog();
  };
  R('catMore').onclick = () => {
    catLimit += 24;
    renderCatalog();
  };

  // Offline Natural Earth country boundaries + locator. Optional OSM tiles only on explicit opt-in.
  const countryNodes = new Map(),
    locatorNodes = new Map();
  function country(map, d, opts) {
    if (!map.has(d)) map.set(d, svgEl('path', { d, ...opts }));
    return map.get(d);
  }
  const M = R('registryMap'),
    ns = 'http://www.w3.org/2000/svg',
    svgEl = (tag, atts) => {
      let el = document.createElementNS(ns, tag);
      for (let [k, v] of Object.entries(atts)) el.setAttribute(k, v);
      return el;
    },
    world = (p) => [
      (p[0] + 180) / 360,
      (1 - Math.asinh(Math.tan((Math.max(-85.05112878, Math.min(85.05112878, p[1])) * Math.PI) / 180)) / Math.PI) / 2,
    ];
  const mapH = () => Math.max(250, (1000 * (M.clientHeight || 620)) / (M.clientWidth || 805)),
    ratio = () => mapH() / 1000,
    lonLat = ([x, y]) => [x * 360 - 180, (180 / Math.PI) * Math.atan(Math.sinh(Math.PI * (1 - 2 * y)))];
  function rings(f) {
    return f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
  }
  function bounds(features) {
    let x = Infinity,
      y = Infinity,
      X = -Infinity,
      Y = -Infinity;
    for (let f of features)
      for (let poly of rings(f))
        for (let ring of poly)
          for (let p of ring) {
            let [u, v] = world(p);
            x = Math.min(x, u);
            y = Math.min(y, v);
            X = Math.max(X, u);
            Y = Math.max(Y, v);
          }
    return Number.isFinite(x) ? [x, y, X, Y] : null;
  }
  function fitBounds(b, min = 0.000002) {
    if (!b) return worldView();
    let [x, y, X, Y] = b,
      hRatio = ratio(),
      w = Math.max(min, (X - x) * 1.25, ((Y - y) * 1.25) / hRatio),
      h = w * hRatio;
    return { x: (x + X - w) / 2, y: (y + Y - h) / 2, w, h };
  }
  function worldView() {
    let w = Math.max(1.04, 1.04 / ratio()),
      h = w * ratio();
    return { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
  }
  function fitMap(a) {
    return fitBounds(bounds([...a.flatMap((z) => z.features), ...(candidate?.features || [])]));
  }
  function drawMap(records = filterRecs('reg')) {
    if (!view) view = candidate ? fitBounds(bounds(candidate.features), 1e-7) : fitMap(records);
    const H = mapH(),
      h2 = (view.w * H) / 1000;
    if (Math.abs(h2 - view.h) > 1e-10) {
      view = { ...view, y: view.y + (view.h - h2) / 2, h: h2 };
    }
    const { x, y, w, h } = view,
      svg = svgEl('svg', {
        viewBox: '0 0 1000 ' + H,
        preserveAspectRatio: 'xMidYMid meet',
        role: 'img',
        'aria-label': tr('SR coverage world map', 'แผนที่โลกแสดงพื้นที่ SR'),
      });
    const P = (u, v) => [((u - x) / w) * 1000, ((v - y) / h) * H],
      project = (p) => P(...world(p)),
      visible = (u, v, pad = 0) => u >= x - pad && u <= x + w + pad && v >= y - pad && v <= y + h + pad;
    M.replaceChildren(svg);
    svg.append(svgEl('rect', { width: 1000, height: H, fill: '#112d40' }));
    const land = svgEl('g', {
      transform:
        'translate(' +
        (-x / w) * 1000 +
        ' ' +
        (-y / h) * H +
        ') scale(' +
        1000 / (w * 100000) +
        ' ' +
        H / (h * 100000) +
        ')',
    });
    for (let [name, b, d] of WORLD_BASEMAP)
      if (b[2] >= x && b[0] <= x + w && b[3] >= y && b[1] <= y + h)
        land.append(
          country(countryNodes, d, {
            fill: '#294b53',
            stroke: '#6e929d',
            'stroke-width': '.8',
            'vector-effect': 'non-scaling-stroke',
            'fill-rule': 'evenodd',
          }),
        );
    svg.append(land);
    // Geographic grid: real latitude/longitude intervals, not a decorative grid.
    const step = [0.0001, 0.001, 0.01, 0.1, 0.5, 1, 2, 5, 10, 20, 30, 60].find((s) => s >= (w * 360) / 7) || 60;
    let [lon0, lat1] = lonLat([x, y]),
      [lon1, lat0] = lonLat([x + w, y + h]);
    const grid = svgEl('g', { stroke: '#597d8d', 'stroke-opacity': 0.26, 'stroke-width': 0.7 });
    for (let l = Math.max(-180, Math.ceil(lon0 / step) * step); l <= Math.min(lon1, 180) + 1e-8; l += step) {
      let [px] = project([l, 0]);
      grid.append(svgEl('path', { d: 'M ' + px + ' 0 V' + H }));
    }
    for (let l = Math.max(-85, Math.ceil(lat0 / step) * step); l <= Math.min(lat1, 85) + 1e-8; l += step) {
      let [, py] = project([0, l]);
      grid.append(svgEl('path', { d: 'M0 ' + py + ' H1000' }));
    }
    svg.append(grid);
    if (tiles) {
      let z = Math.max(0, Math.min(19, Math.ceil(Math.log2(1000 / (256 * w))))),
        n = 2 ** z;
      for (let i = Math.max(0, Math.floor(x * n)); i <= Math.min(n - 1, Math.floor((x + w) * n)); i++)
        for (let j = Math.max(0, Math.floor(y * n)); j <= Math.min(n - 1, Math.floor((y + h) * n)); j++) {
          let im = svgEl('image', {
            x: ((i / n - x) / w) * 1000,
            y: ((j / n - y) / h) * H,
            width: 1000 / (n * w) + 0.15,
            height: H / (n * h) + 0.15,
            href: 'https://tile.openstreetmap.org/' + z + '/' + i + '/' + j + '.png',
          });
          svg.append(im);
        }
    } else {
      let used = [];
      function label(name, u, v, city = false) {
        if (!visible(u, v)) return;
        let [px, py] = P(u, v),
          len = name.length * (city ? 6 : 7);
        if (
          used.some(([a, b, c]) => Math.abs(a - px) < (c + len) / 2 + 8 && Math.abs(b - py) < 19) ||
          px < 30 ||
          px > 970 ||
          py < 16 ||
          py > H - 30
        )
          return;
        used.push([px, py, len]);
        if (city) svg.append(svgEl('circle', { cx: px, cy: py, r: 2.1, fill: '#c5d5db' }));
        let t = svgEl('text', {
          x: px,
          y: py + (city ? -6 : 0),
          fill: city ? '#d1dfe5' : '#e5eeeb',
          'font-size': city ? 12 : 14,
          'text-anchor': 'middle',
          'paint-order': 'stroke',
          stroke: '#152e3c',
          'stroke-width': 3,
          'stroke-linejoin': 'round',
          'pointer-events': 'none',
        });
        t.textContent = name;
        svg.append(t);
      }
      for (let [name, b, d, pos, rank] of [...WORLD_BASEMAP].sort((a, b) => a[4] - b[4]))
        if (w < 0.4 || rank <= 2) label(name, ...pos);
      if (w < 0.22)
        for (let [name, u, v, rank, pop] of WORLD_PLACES)
          if (w < 0.08 || rank <= 3 || pop >= 1000000) label(name, u, v, true);
    }
    if (snapshot && showRaster && candidate && !tiles) {
      let [[ax, ay], [bx, by], [cx, cy]] = snapshot.points.map(project);
      svg.append(
        svgEl('image', {
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          href: snapshot.url,
          opacity: 0.88,
          preserveAspectRatio: 'none',
          transform: 'matrix(' + [bx - ax, by - ay, cx - ax, cy - ay, ax, ay].join(' ') + ')',
          'pointer-events': 'none',
        }),
      );
    }
    const defs = svgEl('defs', {});
    for (const [id, col] of [
      ['done', '#b083ff'],
      ['held', '#ffc460'],
    ]) {
      const pattern = svgEl('pattern', {
        id: 'area-' + id,
        patternUnits: 'userSpaceOnUse',
        width: 11,
        height: 11,
        patternTransform: 'rotate(34)',
      });
      pattern.append(svgEl('rect', { width: 11, height: 11, fill: col, 'fill-opacity': id === 'done' ? 0.47 : 0.28 }));
      pattern.append(
        id === 'done'
          ? svgEl('path', { d: 'M4 0V11', stroke: '#e1c2ff', 'stroke-width': 2 })
          : svgEl('circle', { cx: 5, cy: 5, r: 2.3, fill: col }),
      );
      defs.append(pattern);
    }
    svg.append(defs);
    function add(features, color, click, selected = false, pattern = '') {
      if (!features.length) return;
      let b = bounds(features);
      if (!b || b[2] < x || b[0] > x + w || b[3] < y || b[1] > y + h) return;
      let d = features
        .map((f) =>
          rings(f)
            .map((poly) =>
              poly
                .map(
                  (ring) =>
                    ring
                      .map(
                        (p, i) =>
                          (i ? 'L' : 'M') +
                          project(p)
                            .map((a) => a.toFixed(3))
                            .join(' '),
                      )
                      .join(' ') + ' Z',
                )
                .join(' '),
            )
            .join(' '),
        )
        .join(' ');
      let path = svgEl('path', {
        d,
        fill: pattern ? 'url(#area-' + pattern + ')' : color,
        'fill-opacity': pattern ? 1 : selected ? 0.14 : 0.24,
        stroke: color,
        'stroke-width': selected ? 2.5 : 1,
        'stroke-dasharray': pattern === 'held' ? '7 5' : 'none',
        'pointer-events': click ? 'auto' : 'none',
        'fill-rule': 'evenodd',
      });
      function attach(el) {
        if (click) {
          el.style.cursor = 'pointer';
          el.addEventListener('click', (e) => {
            e.stopPropagation();
            if (!dragging?.moved) click();
          });
        } else el.style.pointerEvents = 'none';
      }
      attach(path);
      svg.append(path);
      if (Math.max(((b[2] - b[0]) / w) * 1000, ((b[3] - b[1]) / h) * H) < 14) {
        let [cx, cy] = P((b[0] + b[2]) / 2, (b[1] + b[3]) / 2);
        let marker = svgEl('g', {});
        marker.append(
          svgEl('circle', { cx, cy, r: selected ? 8 : 5, fill: color, stroke: '#0b2030', 'stroke-width': 2 }),
        );
        if (selected)
          marker.append(
            svgEl('circle', {
              cx,
              cy,
              r: 14,
              fill: 'none',
              stroke: color,
              'stroke-width': 1.5,
              'stroke-dasharray': '3 3',
            }),
          );
        let title = svgEl('title', {});
        title.textContent = tr('Location marker (not area scale)', 'หมุดตำแหน่ง (ไม่ใช่ขนาดพื้นที่)');
        marker.append(title);
        attach(marker);
        svg.append(marker);
      }
    }
    const currentProps = (() => {
      try {
        return props(false);
      } catch {
        return null;
      }
    })();
    for (let rec of records) {
      if (rec.job === focusId) continue;
      if (candidate && currentProps) {
        let take = tagTake(currentProps, rec.props);
        if (take === 'other' && !othersOn) continue;
        let col = take === 'match' ? '#8398a8' : '#91a1b7';
        add(rec.features, col, () => selectRec(rec));
      } else
        add(rec.features, Object.hasOwn(colors, rec.props.status) ? colors[rec.props.status] : '#92a1b2', () =>
          selectRec(rec),
        );
    }
    if (candidate) add(overlap?.target ? [overlap.target] : candidate.features, '#4be0d8', null, true);
    if (overlap?.pending) add([overlap.pending], '#ffc760', null, true, 'held');
    if (overlap?.feature) add([overlap.feature], '#d0a2ff', null, true, 'done');

    // World locator remains meaningful at native-pixel zoom.
    if (w < 0.75) {
      let iw = 156,
        ih = 156,
        ix = 1000 - iw - 12,
        iy = 12,
        g = svgEl('g', { 'pointer-events': 'none' });
      g.append(
        svgEl('rect', {
          x: ix,
          y: iy,
          width: iw,
          height: ih,
          rx: 5,
          fill: '#0d2636',
          stroke: '#86a4ae',
          'stroke-width': '1',
        }),
      );
      let clip = svgEl('clipPath', { id: 'locatorClip' });
      clip.append(svgEl('rect', { x: ix, y: iy, width: iw, height: ih, rx: 5 }));
      svg.append(clip);
      let countries = svgEl('g', { transform: 'translate(' + ix + ' ' + iy + ') scale(' + iw / 100000 + ')' });
      for (let [, b, d] of WORLD_BASEMAP)
        countries.append(
          country(locatorNodes, d, {
            fill: '#41656a',
            stroke: '#65898f',
            'stroke-width': '.35',
            'vector-effect': 'non-scaling-stroke',
            'fill-rule': 'evenodd',
          }),
        );
      g.append(countries);
      let b = bounds(candidate?.features || []) || [x, y, x + w, y + h],
        cx = ix + iw * Math.max(0, Math.min(1, (b[0] + b[2]) / 2)),
        cy = iy + ih * Math.max(0, Math.min(1, (b[1] + b[3]) / 2));
      g.append(svgEl('circle', { cx, cy, r: 5, fill: '#43aaff', stroke: 'white', 'stroke-width': 1.4 }));
      g.setAttribute('clip-path', 'url(#locatorClip)');
      svg.append(g);
    }
    let [lon, lat] = lonLat([x + w / 2, y + h / 2]),
      caption = svgEl('text', {
        x: 12,
        y: H - 12,
        fill: '#e4eff5',
        'font-size': 13,
        'paint-order': 'stroke',
        stroke: '#0b2030',
        'stroke-width': 4,
        'pointer-events': 'none',
      });
    caption.textContent =
      (tiles ? '© OpenStreetMap contributors' : 'Natural Earth · 1:110m · WGS84') +
      ' | ' +
      Math.abs(lat).toFixed(4) +
      '°' +
      (lat < 0 ? 'S' : 'N') +
      ' ' +
      Math.abs(lon).toFixed(4) +
      '°' +
      (lon < 0 ? 'W' : 'E');
    svg.append(caption);
    if (tiles) {
      let a = document.createElement('a');
      a.href = 'https://www.openstreetmap.org/copyright';
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = '© OpenStreetMap contributors';
      a.style.cssText = 'position:absolute;bottom:4px;right:5px;background:#fff;color:#123;padding:3px;font-size:11px';
      M.append(a);
    }
    R('mapAOI').disabled = !candidate;
  }
  function zoom(f) {
    if (!view) return;
    let w = Math.min(Math.max(1.04, 1.04 / ratio()), Math.max(1e-7, view.w * f)),
      h = w * ratio();
    view = { x: view.x + (view.w - w) / 2, y: view.y + (view.h - h) / 2, w, h };
    drawMap();
  }
  R('mapPlus').onclick = () => zoom(0.7);
  R('mapMinus').onclick = () => zoom(1.4);
  R('fitRegistry').onclick = () => {
    view = fitMap(filterRecs('reg'));
    drawMap();
  };
  R('mapWorld').onclick = () => {
    view = worldView();
    drawMap();
  };
  R('mapAOI').onclick = () => {
    if (candidate) {
      view = fitBounds(bounds(candidate.features), 1e-7);
      drawMap();
    }
  };
  R('mapFull').onclick = () => {
    let p = M.parentElement;
    if (document.fullscreenElement) document.exitFullscreen();
    else p.requestFullscreen?.();
  };
  R('mapTiles').onclick = () => {
    if (
      !tiles &&
      !confirm(
        tr(
          'Share map tile locations with OpenStreetMap? Keep offline for sensitive locations.',
          'เปิดแผนที่ถนนและส่งตำแหน่งแผ่นแผนที่ให้ OpenStreetMap หรือไม่ โปรดปิดสำหรับพื้นที่อ่อนไหว',
        ),
      )
    )
      return;
    tiles = !tiles;
    R('mapTiles').dataset.en = tiles ? 'Disable online street map' : 'Enable online street map';
    R('mapTiles').dataset.th = tiles ? 'ปิดแผนที่ถนนออนไลน์' : 'เปิดแผนที่ถนนออนไลน์';
    R('mapTiles').textContent = tr(R('mapTiles').dataset.en, R('mapTiles').dataset.th);
    renderAnalysis();
    drawMap();
  };
  M.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      if (sketch) return;
      zoom(e.deltaY > 0 ? 1.15 : 0.87);
    },
    { passive: false },
  );
  let frame = 0;

  // A map rectangle is a planning request. Only georeferenced pixels can create an image registration.
  let drawing = false,
    sketch = null,
    scanBusy = false;
  function toggleSketch(value) {
    drawing = value;
    R('drawAOI').setAttribute('aria-pressed', String(value));
    M.dataset.drawing = value ? 'yes' : 'no';
    R('drawTip').hidden = !value;
    if (!drawing) {
      sketch = null;
      R('selectionBox').hidden = true;
    }
  }
  function sketchPoint(event) {
    let rect = M.getBoundingClientRect();
    return [
      Math.min(rect.width, Math.max(0, event.clientX - rect.left)),
      Math.min(rect.height, Math.max(0, event.clientY - rect.top)),
    ];
  }
  function sketchMove(e) {
    const [u, v] = sketch.start,
      [x, y] = sketchPoint(e),
      outline = R('selectionBox');
    Object.assign(outline.style, {
      left: Math.min(x, u) + 'px',
      top: Math.min(y, v) + 'px',
      width: Math.abs(u - x) + 'px',
      height: Math.abs(v - y) + 'px',
    });
    outline.hidden = false;
    return [u, v, x, y];
  }
  function mapRectangle([u, v, x, y]) {
    const at = (a, b) => lonLat([view.x + (a / M.clientWidth) * view.w, view.y + (b / M.clientHeight) * view.h]);
    const left = Math.min(x, u),
      right = Math.max(x, u),
      top = Math.min(y, v),
      bottom = Math.max(y, v);
    const ring = [at(left, top), at(left, bottom), at(right, bottom), at(right, top), at(left, top)];
    if (
      right - left < 5 ||
      bottom - top < 5 ||
      ring.some((p) => Math.abs(p[0]) > 180 || Math.abs(p[1]) > 85.05113) ||
      ring[2][0] - ring[0][0] > 180
    )
      throw Error(tr('Zoom closer and draw within the map.', 'ซูมเข้าแล้ววาดกรอบภายในแผนที่'));
    return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } };
  }
  async function planArea(feature, metadata, fromMap) {
    if (scanBusy) return;
    const activePreview = fromMap && snapshot?.file && snapshot.file === r?.file;
    const prior =
      fromMap && candidate
        ? {
            sceneId: R('regScene').value,
            satellite: R('regSatellite').value,
            acquisitionTime: R('regDate').value + 'Z',
            srModel: R('regModel').value,
          }
        : metadata || {};
    const stamp = ++pendingQuery;
    let stats = null,
      foot = { type: 'FeatureCollection', features: [feature] };
    if (activePreview) {
      const image = r,
        shape = aoiToRaster([feature.geometry.coordinates], 4326, image),
        box = shapeBounds(shape);
      if (!aoiHasPixels(shape)) throw Error(tr('This box falls outside the source image.', 'กรอบอยู่นอกภาพต้นฉบับ'));
      scanBusy = true;
      R('drawAOI').disabled = true;
      try {
        const result = await generateArea(
          image,
          box,
          shape,
          { sourceFilename: image.file.name, cropPixelWindow: box, cropMode: 'map-draft' },
          (v) => {
            if (stamp === pendingQuery)
              msg(tr('Checking valid pixels ', 'กำลังตรวจพิกเซล ') + Math.round(100 * v) + '%');
          },
        );
        if (stamp !== pendingQuery || image !== r) return;
        stats = result.stats;
        foot = result.footprint;
      } finally {
        scanBusy = false;
        R('drawAOI').disabled = false;
      }
    }
    if (stamp !== pendingQuery) return;
    const keepVerified = fromMap && sourceConfirmed;
    newJob();
    candidate = foot;
    scan = stats;
    if (!activePreview) snapshot = null;
    sourceConfirmed = keepVerified;
    applyMetadata({
      jobId: R('regJob').value,
      sceneId: prior.sceneId || '',
      satellite: prior.satellite || 'Other',
      acquisitionTime: prior.acquisitionTime,
    });
    R('regModel').value = prior.srModel || '';
    view = null;
    renderRegistry();
    msg(
      stats
        ? tr('Selected source pixels inside the box.', 'เลือกเฉพาะพิกเซลที่มีข้อมูลภายในกรอบแล้ว')
        : tr(
            'Planning area only. No raster mask or valid pixel count.',
            'ใช้วางแผนเท่านั้น ยังไม่ได้ตัด NoData หรือนับพิกเซลจากภาพ',
          ),
    );
    if (!sourceConfirmed && !document.fullscreenElement && !R('edit').open) R('editJob').click();
  }
  R('drawAOI').onclick = () => toggleSketch(!drawing);
  R('planFile').onchange = async () => {
    const f = R('planFile').files[0];
    R('planFile').value = '';
    if (!f) return;
    try {
      if (f.size > 30 * 1024 ** 2) throw Error('GeoJSON > 30 MiB');
      const text = await f.text(),
        obj = JSON.parse(text),
        p = obj.type === 'FeatureCollection' ? obj.features?.[0]?.properties : obj.properties;
      if (
        obj.features?.some((f) =>
          ['sceneId', 'satellite', 'acquisitionTime', 'jobId'].some((k) => f.properties?.[k] !== p?.[k]),
        )
      )
        throw Error(tr('Use a single scene and job for the AOI.', 'เลือกไฟล์ AOI ของฉากและงานเดียว'));
      const polygons = parseGeoJSON(text).polygons;
      await planArea(
        { type: 'Feature', properties: {}, geometry: { type: 'MultiPolygon', coordinates: polygons } },
        p,
        false,
      );
    } catch (e) {
      msg(e.message);
    }
  };
  M.onpointerdown = (e) => {
    if (e.button !== 0) return;
    if (drawing) {
      e.preventDefault();
      M.setPointerCapture(e.pointerId);
      sketch = { start: sketchPoint(e) };
      dragging = null;
      return;
    }
    dragging = { x: e.clientX, y: e.clientY, view: { ...view }, moved: false };
  };
  M.onpointermove = (e) => {
    if (sketch) {
      sketchMove(e);
      return;
    }
    if (!dragging || !e.buttons) return;
    const dx = e.clientX - dragging.x,
      dy = e.clientY - dragging.y;
    if (Math.abs(dx) + Math.abs(dy) < 5 && !dragging.moved) return;
    dragging.moved = true;
    view = {
      ...dragging.view,
      x: dragging.view.x - (dx / M.clientWidth) * dragging.view.w,
      y: dragging.view.y - (dy / M.clientHeight) * dragging.view.h,
    };
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        drawMap();
      });
  };
  M.onpointerup = async (e) => {
    if (sketch) {
      const coords = sketchMove(e);
      toggleSketch(false);
      dragging = { moved: true };
      setTimeout(() => (dragging = null), 0);
      try {
        await planArea(mapRectangle(coords), null, true);
      } catch (err) {
        msg(err.message);
      }
    } else setTimeout(() => (dragging = null), 0);
  };
  M.onpointerleave = () => (dragging = null);
  M.onpointercancel = () => {
    dragging = null;
    toggleSketch(false);
  };
  document.addEventListener?.('keydown', (e) => {
    if (e.key === 'Escape' && drawing) toggleSketch(false);
  });

  if (window.ResizeObserver)
    new ResizeObserver(() => {
      if (M.clientWidth && M.clientHeight) drawMap();
    }).observe(M);
  for (let icon of document.querySelectorAll?.('[data-icon]') || []) icon.innerHTML = ico(icon.dataset.icon, 18);
  R('lang').addEventListener('change', () => {
    renderRegistry();
    if (R('driveState').dataset.state === 'idle') msg('');
  });
  document.querySelector('.tab[data-tab=registry]').addEventListener('click', () => {
    if (!candidate && !all().length) view = null;
    renderRegistry();
  });
  document.querySelector('.tab[data-tab=catalog]').addEventListener('click', renderCatalog);
  for (let tab of document.querySelectorAll?.('.tab') || [])
    if (tab.dataset.tab !== 'catalog') tab.addEventListener('click', releasePreviews);
  window.studioRegistry={
    snapshot:()=>({list:all(),shown:filterRecs('reg'),assets:index.list,updated,live:isRecent(),productKey:r=>getAsset(r).file?.id||r.props.archiveFileId||r.props.productId||r.job,canDownload:r=>getAsset(r).state==='ready'}),
    select:id=>{let rec=all().find(r=>r.job===id);if(rec){go('registry');selectRec(rec);renderRegistry()}},
    ready:()=>authenticated()&&!!updated,list:listFolder,media:driveGet
  };
  newJob();
  restoreCatalog();
  renderRegistry();
  R('driveSetup').open = true;
  driveState(
    'idle',
    tr(
      'Not connected. Shared folders and client ID are prefilled for new users. Click Save & connect with your own authorized Google account, or import GeoJSON locally.',
      'ยังไม่เชื่อมต่อ ผู้ใช้ใหม่มีค่าที่ตั้งไว้แล้ว กดบันทึกและเชื่อมต่อด้วยบัญชี Google ของตนเองที่ได้รับสิทธิ์ หรือนำเข้า GeoJSON ในเครื่อง',
    ),
  );
})();
