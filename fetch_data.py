"""Keep the existing Pages workflow working with v5's bundled model."""
import sys

def use_bundled_model():
    import hashlib
    import json
    from pathlib import Path
    folder = Path('data')
    source = (folder / 'trained.js').read_bytes().replace(b'\r\n', b'\n')
    expected = 'e1d6b153e51ae16d836d178c0a4126fb76d64f586f8a52835babb815dd0174db'
    if hashlib.sha256(source).hexdigest() != expected:
        raise SystemExit("Model bundle differs from v5.0.0. Restore data/trained.js from the update ZIP.")
    raw = source.decode('utf-8').strip().removeprefix('window.QC_MODELS=').removesuffix(';')
    model = json.loads(raw)
    if not all(key in model for key in ('niqe', 'brisque', 'sources')):
        raise SystemExit("Model bundle is incomplete.")
    (folder / 'trained.json').write_bytes(raw.encode('utf-8'))
    print('Verified bundled v5 model parameters for the existing Pages workflow.')

if '--refresh' not in sys.argv:
    use_bundled_model()
    raise SystemExit(0)

# Maintainer-only online refresh. Review the results and update the version pin before shipping.
import urllib.request, pathlib, re, json, hashlib, io
import numpy as np
P=pathlib.Path('data');P.mkdir(parents=True,exist_ok=True)
urls={
 'niqe':'https://raw.githubusercontent.com/xinntao/EDVR/master/basicsr/metrics/niqe_pris_params.npz',
 'svm':'https://raw.githubusercontent.com/opencv/opencv_contrib/4.x/modules/quality/samples/brisque_model_live.yml',
 'range':'https://raw.githubusercontent.com/opencv/opencv_contrib/4.x/modules/quality/samples/brisque_range_live.yml'}
def fetch(k):
    with urllib.request.urlopen(urls[k],timeout=60) as r: return r.read()
def nums(t):return [float(x) for x in re.findall(r'[-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?',t)]
raw={k:fetch(k) for k in urls}
with np.load(io.BytesIO(raw['niqe']),allow_pickle=False) as a:
    mu=a['mu_pris_param'].reshape(-1);cov=a['cov_pris_param']
    assert mu.shape==(36,) and cov.shape==(36,36) and np.isfinite(mu).all() and np.isfinite(cov).all()
    niqe={'mu':mu.tolist(),'cov':cov.tolist()}
s=raw['svm'].decode();r=raw['range'].decode()
sv_section=s.split('support_vectors:',1)[1].split('decision_functions:',1)[0]
sv=[nums(v) for v in re.findall(r'\[([^\]]+)\]',sv_section,re.S)]
assert sv and all(len(x)==36 for x in sv)
d=s.split('decision_functions:',1)[1]
alpha=nums(re.search(r'alpha:\s*\[([^\]]+)\]',d,re.S).group(1))
idx=[int(x) for x in nums(re.search(r'index:\s*\[([^\]]+)\]',d,re.S).group(1))] if re.search(r'index:\s*\[',d) else list(range(len(alpha)))
rho=nums(re.search(r'rho:\s*([^\n]+)',d).group(1))[0];gamma=nums(re.search(r'gamma:\s*([^\n]+)',s).group(1))[0]
ranges=nums(re.search(r'data:\s*\[([^\]]+)\]',r,re.S).group(1))
assert len(ranges)==72 and len(alpha)==len(idx) and max(idx)<len(sv)
lo=ranges[:36];hi=ranges[36:]
assert all(y>x for x,y in zip(lo,hi))
model={'niqe':niqe,'brisque':{'sv':[sv[i] for i in idx],'coef':alpha,'rho':rho,'gamma':gamma,'lo':lo,'hi':hi},
       'sources':{k:{'url':urls[k],'sha256':hashlib.sha256(v).hexdigest()} for k,v in raw.items()}}
(P/'trained.json').write_text(json.dumps(model,allow_nan=False,separators=(',',':')),encoding='utf-8')
print('Exported real NIQE pristine parameters and BRISQUE LIVE SVM:',len(alpha),'support vectors')

(P/'trained.js').write_text('window.QC_MODELS='+json.dumps(model,allow_nan=False,separators=(',',':'))+';\n',encoding='utf-8')
