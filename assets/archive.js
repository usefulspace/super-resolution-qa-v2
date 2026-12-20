// Only identifiers returned by the chosen Archive folder may become downloadable.
export function tiffIndex(files) {
  const ids = new Map(),
    names = new Map(),
    stems = new Map(),
    thumbs = new Map(),
    list = [];
  function add(map, key, f) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(f);
  }
  for (const file of files) {
    if (
      !/^[A-Za-z0-9_-]+$/.test(file.id) ||
      file.trashed ||
      /^application\/vnd\.google-apps\./.test(file.mimeType || '')
    )
      continue;
    const n = file.name;
    if (/\.tiff?$/i.test(n)) {
      list.push(file);
      ids.set(file.id, file);
      add(names, n, file);
      add(stems, n.replace(/\.tiff?$/i, ''), file);
    }
    if (/\.(jpe?g|png)$/i.test(n)) add(thumbs, n.replace(/\.(jpe?g|png)$/i, ''), file);
  }
  return { list, ids, names, stems, thumbs };
}
export function driveAssetId(raw) {
  const s = String(raw || '').trim();
  if (/^[\w-]+$/.test(s)) return s;
  try {
    let u = new URL(s);
    if (u.protocol !== 'https:' || u.hostname !== 'drive.google.com') return '';
    return (
      u.pathname.match(/^\/file\/d\/([\w-]+)(?:\/|$)/)?.[1] ||
      (['\/open', '\/uc'].includes(u.pathname) ? u.searchParams.get('id') || '' : '')
    );
  } catch {
    return '';
  }
}
export function resolveAsset(rec, index, manual = '') {
  const p = rec.props,
    ref = String(manual || p.archiveAsset || p.archiveFileId || '').trim();
  let kind = 'id',
    choices = [];
  if (ref) {
    const id = driveAssetId(ref);
    if (id && index.ids.has(id)) choices = [index.ids.get(id)];
    else {
      kind = 'name';
      choices = index.names.get(ref) || [];
    }
  } else {
    // Only a job-specific basename is safe for automatic matching. Never use scene alone.
    kind = 'product';
    const unique = new Map();
    for (const key of [p.productId, p.jobId].filter((v) => v && v !== p.sceneId)) {
      for (const file of index.stems.get(String(key)) || []) unique.set(file.id, file);
    }
    choices = [...unique.values()];
  }
  if (choices.length > 1) return { state: 'ambiguous', choices };
  if (!choices.length)
    return {
      state: ref ? 'missing' : ['Reserved', 'Processing'].includes(p.status) ? 'waiting' : 'unlinked',
      choices: [],
    };
  const file = choices[0];
  return {
    state:
      file.capabilities?.canDownload === true
        ? 'ready'
        : file.capabilities?.canDownload === false
          ? 'restricted'
          : 'unknown',
    file,
    kind,
    choices,
  };
}
export function archivePreview(rec, index, file, relink = false) {
  if (file && file.capabilities?.canDownload !== true) return null;
  const stem = file?.name.replace(/\.tiff?$/i, '');
  const unique = stem && index.stems.get(stem)?.length === 1;
  const keys = [];
  if(file)keys.push('THEOS_QL_'+file.id+'_'+(file.version||file.modifiedTime||file.size));
  if (unique) keys.push(stem, file.name);
  // Never reuse an unrelated job thumbnail after the operator changed the file.
  if (rec && !relink)
    for (const k of [rec.props.jobId, rec.props.productId]) {
      if (k && k !== rec.props.sceneId && (!file || !index.stems.has(k) || (k === stem && unique))) keys.push(k);
    }
  for (const k of new Set(keys)) {
    for (const suffix of ['', '_quicklook', '_preview', '_thumb', '.quicklook']) {
      const a = index.thumbs.get(k + suffix);
      if (!a?.length) continue;
      if (
        a.length === 1 &&
        a[0].capabilities?.canDownload === true &&
        Number(a[0].size) > 0 &&
        Number(a[0].size) <= 5000000
      )
        return a[0];
      // A duplicate filename never decides which scene to display.
      break;
    }
  }
  return null;
}
// Do not consume a full-size file if the host ignores a bounded Range request.
// Drive's CORS configuration may hide Content-Range, so verify the response length too.
export async function readPreviewBytes(res, start, end, total, limit, progress = () => {}) {
  const cancel = () => {
    try {
      res.body?.cancel()?.catch(() => {});
    } catch {}
  };
  const fail = (code) => {
    cancel();
    throw Error(code);
  };
  if (!res.ok) fail('HTTP_' + res.status);
  const partial = start !== 0 || end !== total;
  if (partial && res.status !== 206) fail('RANGE');
  const expected = end - start;
  if (!Number.isSafeInteger(expected) || expected < 1 || expected > limit || start < 0 || end > total)
    fail('BOUNDS');
  const contentRange = res.headers.get('content-range');
  if (contentRange && contentRange.toLowerCase() !== 'bytes ' + start + '-' + (end - 1) + '/' + total)
    fail('RANGE');
  const size = res.headers.get('content-length');
  if (size !== null && Number(size) !== expected) fail('TRUNCATED');
  if (!res.body) fail('TRUNCATED');
  const reader = res.body.getReader();
  let used = 0,
    parts = [],
    pending = [],
    chunkLength = 0,
    lastUpdate = 0;
  // Form intermediate Blobs instead of concatenating a huge TIFF in the JS heap.
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      used += value.length;
      if (used > expected) {
        await reader.cancel();
        throw Error('BOUNDS');
      }
      pending.push(value);
      chunkLength += value.length;
      if (chunkLength >= 2 * 1024 ** 2) {
        parts.push(new Blob(pending));
        pending = [];
        chunkLength = 0;
      }
      if (Date.now() - lastUpdate > 150) {
        progress(used / expected);
        lastUpdate = Date.now();
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (used !== expected) throw Error('TRUNCATED');
  if (pending.length) parts.push(new Blob(pending));
  progress(1);
  return new Blob(parts);
}

export function archivePortalUrl(file, download = false) {
  if (!file || !/^[a-zA-Z0-9_-]+$/.test(file.id)) return '';
  const raw = download ? file.webContentLink : file.webViewLink;
  try {
    const u = new URL(raw);
    if (
      u.protocol === 'https:' &&
      ['drive.google.com', 'drive.usercontent.google.com'].includes(u.hostname) &&
      !u.username &&
      !u.password &&
      (!u.port || u.port === '443') &&
      (u.searchParams.get('id') === file.id || driveAssetId(u.href) === file.id)
    )
      return u.href;
  } catch {}
  return 'https://drive.google.com/file/d/' + file.id + '/view';
}
export async function fetchChanges(files, previous, readFile, progress = () => {}) {
  const cache = new Map(),
    errors = [];
  let pos = 0,
    total = 0;
  const next = async () => {
    while (pos < files.length) {
      const f = files[pos++],
        old = previous.get(f.id);
      try {
        if (Number(f.size) > 50 * 1024 ** 2) throw Error('GeoJSON > 50 MiB');
        const stamp = JSON.stringify([f.name, f.modifiedTime, f.size, f.version]);
        const records = old && f.modifiedTime && old.stamp === stamp ? old.records : await readFile(f);
        cache.set(f.id, { stamp, records });
      } catch (e) {
        errors.push(f.name + ' · ' + e.message);
      }
      progress(++total, files.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, files.length) }, next));
  if (errors.length) throw Error(errors.slice(0, 4).join(' · '));
  return { cache, records: files.flatMap((f) => cache.get(f.id).records) };
}
