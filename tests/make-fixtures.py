from osgeo import osr,gdal
import numpy as np
from pathlib import Path
import json,argparse
parser=argparse.ArgumentParser(description='Synthetic QA fixtures. With --large reserve 16 GB, outside any sync directory.')
parser.add_argument('out',type=Path)
parser.add_argument('--large',action='store_true')
options=parser.parse_args()
D=options.out.resolve()
if D.exists(): raise SystemExit('Select a new directory')
D.mkdir(parents=True)
gdal.UseExceptions()
crs=osr.SpatialReference();crs.ImportFromEPSG(32647)
def write(path,a,pix=.5,org=680000):
 a=np.asarray(a,dtype='uint16')
 ds=gdal.GetDriverByName('GTiff').Create(str(path),a.shape[1],a.shape[0],a.shape[2],gdal.GDT_UInt16,options=['PHOTOMETRIC=RGB','INTERLEAVE=PIXEL','BLOCKYSIZE=1'])
 ds.SetGeoTransform([org,pix,0,1500000,0,-pix]);ds.SetProjection(crs.ExportToWkt())
 for i in range(a.shape[2]):
  b=ds.GetRasterBand(i+1);b.SetNoDataValue(0);b.WriteArray(a[:,:,i])
  if i>=3:b.SetColorInterpretation(gdal.GCI_Undefined)
 ds=None
def sample(n,seed):
 rng=np.random.default_rng(seed)
 y,x=np.indices((n,n))
 u=(x+y*.25).astype(int)%n;v=(y-x*.25).astype(int)%n
 base=rng.integers(60,177,(n//16,n//16,4))[v//16,u//16].astype(float)
 base*=np.array([.78,1.16,1.,1.4])
 base[(x+y*1.3)%101<4]=[204,206,218,213]
 base[abs(x-n/2-0.22*n*np.cos(3*y/n))<n/20]=[35,70,99,27]
 base+=rng.normal(0,6,(n,n,1))
 return base.astype('uint16')
for split,seed in [('train',1),('val',2),('test',3)]:
 lr=sample(128,seed)
 for name,f in [('HR',2),('LR',1)]:
  path=D/'datasets'/split/name;path.mkdir(parents=True,exist_ok=True)
  b=np.repeat(np.repeat(lr,f,0),f,1)
  if f==2:
   for axis in [0,1]:
    x=np.pad(b.astype(float), [(1,1) if j==axis else (0,0) for j in range(3)],mode='edge')
    b=np.round(.5*b+.25*np.take(x,np.arange(256),axis=axis)+.25*np.take(x,np.arange(256)+2,axis=axis)).astype('uint16')
  write(path/(split+'.tif'),b,.5/f,680000+seed*1000)
a=sample(512,11);a[:4,:]=0;a[200:212,200:212]=0;a[40:48,40:48,:3]=0
write(D/'IMG_T2V_20241221084315_ORTHO_PMS_TEST.tif',a)
write(D/'zero.tif',np.zeros((256,256,4)))
print('valid',np.any(a,axis=-1).sum(),np.count_nonzero(a[:,:,0]))
def reg(n,st,shift):
 x=100.566+shift;y=13.724;dx=.029;dy=.029
 return {'type':'Feature','geometry':{'type':'Polygon','coordinates':[[[x,y],[x+dx,y],[x+dx,y+dy],[x,y+dy],[x,y]]]},'properties':dict(jobId='DEMO-'+str(n),sceneId='THEOS2-SAMPLE-'+str(n),satellite='THEOS-2',acquisitionTime=f'2026-02-0{n}T03:12:19Z',updatedAt=f'2026-02-1{n}T08:00:00Z',validAreaKm2=10.05,status=st,metadataVerified=True)}
(D/'demo.geojson').write_text(json.dumps(dict(type='FeatureCollection',features=[reg(i+1,st,d) for i,(st,d) in enumerate([('QC Passed',0),('Processing',.022),('QC Failed',-.021),('Pending QC',-.055)])])))
if options.large:
 for w,h,filename in [(25032,24812,'BigTIFF'),(31248,39990,'TenGB')]:
  ds=gdal.GetDriverByName('GTiff').Create(str(D/(filename+'.tif')),w,h,4,gdal.GDT_UInt16,options=['BIGTIFF=YES','INTERLEAVE=PIXEL','BLOCKYSIZE=1','PHOTOMETRIC=RGB'])
  ds.SetGeoTransform([680000,.5,0,1500000,0,-.5]);ds.SetProjection(crs.ExportToWkt())
  ds.GetRasterBand(4).WriteArray(np.array([[12]],dtype='uint16'),w-4,h-1)
  ds.GetRasterBand(1).WriteArray(np.array([[100,200]],dtype='uint16'),w-3,h-1)
  ds=None
  print(filename,(D/(filename+'.tif')).stat().st_size)
