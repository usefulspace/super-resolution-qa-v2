// A DN is a raw sample. Never infer the mask from preview colour, stretch or only the displayed RGB.
export function validityPolicy(r, mode = r.noDataMode || 'theos') {
  const extra = Array.from(r.fd?.ExtraSamples || []);
  const alpha = extra.findIndex((v) => v === 1 || v === 2);
  const ai = alpha < 0 ? -1 : r.n - extra.length + alpha;
  if (alpha >= 0 && (ai < 0 || r.n < 2)) throw Error('Invalid alpha band');
  const nd = r.im?.getGDALNoData?.() ?? null;
  if (r.fd?.GDAL_NODATA !== undefined && (nd === null || (Number.isNaN(nd) && !/nan/i.test(String(r.fd.GDAL_NODATA)))))
    throw Error('Unrecognized NoData');
  // A nonzero sentinel prescribed by the product takes priority.
  const ref = !r.bitmap && /^single:(\d+)$/.exec(mode);
  const refIndex = ref ? +ref[1]-1 : null;
  if(ref && (refIndex<0||refIndex>=r.n||refIndex===ai))throw Error('Invalid reference band. Choose an existing data band.');
  const zero = (mode === 'theos' || !!ref) && (nd === null || nd === 0);
  const rule = r.bitmap
    ? 'bitmap-alpha'
    : zero
      ? 'all-data-bands-zero'
      : nd === null
        ? 'metadata-only'
        : 'any-band-equals-' + nd;
  return { nd, ai, zero, rule:ref?'band-'+(1+refIndex)+'-exclude-'+(nd??0):rule, mode, refIndex };
}
export function validRule(r, mode) {
  const { nd, ai, zero, refIndex } = validityPolicy(r, mode);
  if(refIndex!==null)return (a,i)=>{const k=i*r.n,v=a[k+refIndex];return Number.isFinite(v)&&v!==(nd??0)&&(ai<0||a[k+ai]>0)};
  const n = r.n;
  if (
    zero &&
    ai === -1 &&
    r.fd?.BitsPerSample?.every((b) => b === 8 || b === 16) &&
    (!r.fd.SampleFormat || r.fd.SampleFormat.every((f) => f === 1 || f === 2))
  ) {
    // The TIFF reader provides integer arrays only. Use all bands, including undefined extras (e.g. NIR).
    if (n === 4)
      return (a, i) => {
        const k = i * 4;
        return (a[k] | a[k + 1] | a[k + 2] | a[k + 3]) !== 0;
      };
    if (n === 3)
      return (a, i) => {
        const k = i * 3;
        return (a[k] | a[k + 1] | a[k + 2]) !== 0;
      };
    if (n === 1) return (a, i) => a[i] !== 0;
  }
  return (a, i) => {
    let keep = !zero;
    for (let j = 0; j < n; j++) {
      const v = a[i * n + j];
      if (!Number.isFinite(v)) return false;
      if (j === ai) {
        if (v <= 0) return false;
        continue;
      }
      if (!zero && nd !== null && v === nd) return false;
      if (v !== 0) keep = true;
    }
    return keep;
  };
}
