// Shared helpers for crop metadata and Google Drive setup.
// Deployment defaults are public identifiers, not secrets or access tokens.
export const DEFAULT_DRIVE_SETTINGS = Object.freeze({
  client: '966742918231-l6oe0s4tn2c7osiehj0pkrmakov2hvn1.apps.googleusercontent.com',
  reg: 'https://drive.google.com/drive/folders/1oUuHf8wVm6OZflsQZDdXts_39WPOKWol?usp=drive_link',
  arc: 'https://drive.google.com/drive/folders/1CSt2F7kcy3DM64d12SSJNLi8p1CCRZtS?usp=drive_link',
});
export function initialDriveSettings(storage) {
  try {
    const s = JSON.parse(storage?.getItem('theos-drive-v4') || 'null');
    if (s && validClientId(s.client) && folderId(s.reg) && folderId(s.arc) && folderId(s.reg) !== folderId(s.arc))
      return { client: String(s.client).trim(), reg: String(s.reg).trim(), arc: String(s.arc).trim() };
  } catch {}
  return { ...DEFAULT_DRIVE_SETTINGS };
}
export function folderId(value) {
  const s = String(value || '').trim();
  if (/^[\w-]{10,}$/.test(s)) return s;
  try {
    const url = new URL(s);
    if (url.protocol !== 'https:' || url.hostname !== 'drive.google.com') return '';
    return (
      url.pathname.match(/\/folders\/([\w-]{10,})(?:\/|$)/)?.[1] ||
      (/^\/open\/?$/.test(url.pathname) && /^[\w-]{10,}$/.test(url.searchParams.get('id') || '')
        ? url.searchParams.get('id')
        : '')
    );
  } catch {
    return '';
  }
}
export function validClientId(s) {
  return /^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(String(s).trim());
}
export function cropMetadata(filename, jobId, updatedAt) {
  const stem = filename.replace(/\.[^.]+$/, ''),
    sceneId = stem.replace(/_sr$/i, '').split(/_(?:rect_|circle_|polygon_|aoi_)?(?:crop|mask)(?:_|$)/i)[0];
  const m = stem.match(/(?:^|_)(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:_|$)/);
  let acquisitionTime = null;
  if (m) {
    const iso = m.slice(1, 4).join('-') + 'T' + m.slice(4, 7).join(':') + '.000Z',
      d = new Date(iso);
    if (Number.isFinite(+d) && d.toISOString() === iso) acquisitionTime = iso;
  }
  return {
    jobId,
    productId: jobId,
    sceneId,
    acquisitionTime,
    satellite: /^IMG_T2/i.test(stem) ? 'THEOS-2' : /^IMG_T1/i.test(stem) ? 'THEOS-1' : 'Other',
    srModel: '',
    status: 'Reserved',
    archiveAsset: '',
    updatedAt,
    sourceFilename: filename,
    metadataVerified: false,
    metadataNote:
      'Filename inference only; verify original scene ID, acquisition UTC and satellite before checking overlap or submitting SR.',
  };
}
