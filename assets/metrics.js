// Independent browser NR-IQA implementation. No surrogate or random scores.
// NIQE: two-scale NSS/AGGD + pristine multivariate Gaussian.
// BRISQUE: two-scale NSS/AGGD + trained LIVE RBF SVR.
// PIQE: 16x16 active-block distortion analysis.
const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
const mean=a=>a.reduce((s,x)=>s+x,0)/a.length;
const lanczos=[676.5203681218851,-1259.1392167224028,771.3234287776531,-176.6150291621406,12.507343278686905,-.13857109526572012,9.984369578019572e-6,1.5056327351493116e-7];
function lg(z){z-=1;let x=.99999999999980993;for(let i=0;i<lanczos.length;i++)x+=lanczos[i]/(z+i+1);const t=z+7.5;return .5*Math.log(2*Math.PI)+(z+.5)*Math.log(t)-t+Math.log(x)}
const gammaTable=Array.from({length:9801},(_,i)=>{let a=.2+i*.001,g1=lg(1/a),g2=lg(2/a),g3=lg(3/a);return {a,r:Math.exp(2*g2-g1-g3),b:Math.exp((g1-g3)/2),eta:Math.exp(g2-(g1+g3)/2)}});
function fit(s,asym=true){
 let n=0,sum=0,sq=0,nl=0,nr=0,l=0,r=0;
 for(const v of s){if(!Number.isFinite(v))continue;n++;sum+=Math.abs(v);sq+=v*v;if(v<0){nl++;l+=v*v}else if(v>0){nr++;r+=v*v}}
 if(!n||sq/n<1e-14)throw Error('Degenerate texture: statistical fit undefined');
 let sl=Math.sqrt(l/Math.max(1,nl)),sr=Math.sqrt(r/Math.max(1,nr)),ratio=(sum/n)**2/(sq/n);
 if(asym){if(!nl||!nr)throw Error('Degenerate AGGD distribution');let g=sl/sr;ratio*=((g**3+1)*(g+1))/((g*g+1)**2)}
 let lo=0,hi=gammaTable.length-1;
 while(hi-lo>1){const mid=(lo+hi)>>1;if(gammaTable[mid].r<ratio)lo=mid;else hi=mid}
 const best=Math.abs(gammaTable[hi].r-ratio)<Math.abs(gammaTable[lo].r-ratio)?gammaTable[hi]:gammaTable[lo];
 return {alpha:best.a,sl,sr,bl:sl*best.b,br:sr*best.b,eta:(sr-sl)*best.eta,var:sq/n}
}
const g=Array.from({length:7},(_,i)=>Math.exp(-((i-3)**2)/(2*(7/6)**2)));let gs=g.reduce((a,b)=>a+b,0);for(let i=0;i<7;i++)g[i]/=gs;
function blur(a,w,h,square=false){let tmp=new Float32Array(w*h),out=new Float32Array(w*h);for(let y=0;y<h;y++)for(let x=0;x<w;x++){let v=0;for(let k=-3;k<=3;k++){let p=a[y*w+clamp(x+k,0,w-1)];v+=g[k+3]*(square?p*p:p)}tmp[y*w+x]=v}
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){let v=0;for(let k=-3;k<=3;k++)v+=g[k+3]*tmp[clamp(y+k,0,h-1)*w+x];out[y*w+x]=v}return out}
export function mscn(a,w,h){let m=blur(a,w,h),q=blur(a,w,h,true),out=new Float32Array(w*h);for(let i=0;i<out.length;i++)out[i]=(a[i]-m[i])/(1+Math.sqrt(Math.max(0,q[i]-m[i]*m[i])));return out}
function cubic(t){t=Math.abs(t);return t<=1?1.5*t**3-2.5*t*t+1:t<2?-.5*t**3+2.5*t*t-4*t+2:0}
function reflect(x,n){while(x<0||x>=n)x=x<0?-x-1:2*n-x-1;return x}
function half(a,w,h){let nw=Math.floor(w/2),nh=Math.floor(h/2),tmp=new Float32Array(nw*h),o=new Float32Array(nw*nh);
 for(let x=0;x<nw;x++){let pos=2*x+.5,st=Math.floor(pos)-3;let ws=Array.from({length:8},(_,i)=>cubic((st+i-pos)/2));let norm=ws.reduce((s,v)=>s+v,0);for(let y=0;y<h;y++){let v=0;for(let k=0;k<8;k++)v+=a[y*w+reflect(st+k,w)]*ws[k];tmp[y*nw+x]=v/norm}}
 for(let y=0;y<nh;y++){let pos=2*y+.5,st=Math.floor(pos)-3;let ws=Array.from({length:8},(_,i)=>cubic((st+i-pos)/2));let norm=ws.reduce((s,v)=>s+v,0);for(let x=0;x<nw;x++){let v=0;for(let k=0;k<8;k++)v+=tmp[reflect(st+k,h)*nw+x]*ws[k];o[y*nw+x]=v/norm}}
 return {a:o,w:nw,h:nh}}
function features(b,w,h,niqe){let z=fit(b,niqe),f=niqe?[z.alpha,(z.bl+z.br)/2]:[z.alpha,z.var];let prod=new Float32Array(b.length);
 for(const [dx,dy] of [[1,0],[0,1],[1,1],[1,-1]]){for(let y=0;y<h;y++)for(let x=0;x<w;x++)prod[y*w+x]=b[y*w+x]*b[((y+dy+h)%h)*w+(x+dx+w)%w];let p=fit(prod);f.push(p.alpha,p.eta,niqe?p.bl:p.sl**2,niqe?p.br:p.sr**2)}return f}
function block(a,w,x,y,b){let o=new Float32Array(b*b);for(let i=0;i<b;i++)o.set(a.subarray((y+i)*w+x,(y+i)*w+x+b),i*b);return o}
function solveSym(a,b){ // Jacobi eigendecomposition pseudoinverse for 36×36 symmetric covariance
 let n=b.length,m=a.map(r=>r.slice()),v=Array.from({length:n},(_,i)=>Array.from({length:n},(_,j)=>+(i===j)));
 for(let it=0;it<100*n*n;it++){let p=0,q=1,max=0;for(let i=0;i<n;i++)for(let j=i+1;j<n;j++)if(Math.abs(m[i][j])>max){max=Math.abs(m[i][j]);p=i;q=j}if(max<1e-11)break;
 let theta=.5*Math.atan2(2*m[p][q],m[q][q]-m[p][p]),c=Math.cos(theta),s=Math.sin(theta),pp=m[p][p],qq=m[q][q],pq=m[p][q];
 for(let k=0;k<n;k++)if(k!==p&&k!==q){let u=m[k][p],t=m[k][q];m[k][p]=m[p][k]=c*u-s*t;m[k][q]=m[q][k]=s*u+c*t}
 m[p][p]=c*c*pp-2*s*c*pq+s*s*qq;m[q][q]=s*s*pp+2*s*c*pq+c*c*qq;m[p][q]=m[q][p]=0;
 for(let k=0;k<n;k++){let u=v[k][p],t=v[k][q];v[k][p]=c*u-s*t;v[k][q]=s*u+c*t}}
 let max=Math.max(...m.map((r,i)=>Math.abs(r[i]))),total=0;
 for(let i=0;i<n;i++)if(m[i][i]>max*1e-12){let t=0;for(let j=0;j<n;j++)t+=v[j][i]*b[j];total+=t*t/m[i][i]}return Math.sqrt(Math.max(0,total))}
export function niqe(a,w,h,model){if(!model)throw Error('NIQE trained pristine model missing');let bw=Math.floor(w/96),bh=Math.floor(h/96);if(bw*bh<2)throw Error('NIQE requires at least two 96×96 blocks');let W=bw*96,H=bh*96,cut=new Float32Array(W*H);for(let y=0;y<H;y++)cut.set(a.subarray(y*w,y*w+W),y*W);
 let first=mscn(cut,W,H),second=half(cut,W,H),m2=mscn(second.a,second.w,second.h),rows=[];
 for(let y=0;y<bh;y++)for(let x=0;x<bw;x++){try{rows.push([...features(block(first,W,x*96,y*96,96),96,96,true),...features(block(m2,second.w,x*48,y*48,48),48,48,true)])}catch{}}
 if(rows.length<2)throw Error('NIQE: insufficient nondegenerate blocks');let mu=Array.from({length:36},(_,i)=>mean(rows.map(r=>r[i]))),cov=Array.from({length:36},(_,i)=>Array.from({length:36},(_,j)=>rows.reduce((s,r)=>s+(r[i]-mu[i])*(r[j]-mu[j]),0)/(rows.length-1)));
 return solveSym(cov.map((r,i)=>r.map((x,j)=>(x+model.cov[i][j])/2)),mu.map((x,i)=>x-model.mu[i]))}
export function brisque(a,w,h,model){if(!model)throw Error('BRISQUE trained SVM missing');let z=half(a,w,h);let f=[...features(mscn(a,w,h),w,h,false),...features(mscn(z.a,z.w,z.h),z.w,z.h,false)];let x=f.map((v,i)=>2*(v-model.lo[i])/(model.hi[i]-model.lo[i])-1);
 let score=-model.rho;for(let k=0;k<model.coef.length;k++){let d=0;for(let i=0;i<36;i++)d+=(model.sv[k][i]-x[i])**2;score+=model.coef[k]*Math.exp(-model.gamma*d)}return clamp(score,0,100)}
function variance(a){let m=mean(a);return a.reduce((s,v)=>s+(v-m)**2,0)/Math.max(1,a.length-1)}
export function piqe(a,w,h){let W=Math.ceil(w/16)*16,H=Math.ceil(h/16)*16,p=new Float32Array(W*H),max=0;for(const v of a)max=Math.max(max,v);for(let y=0;y<H;y++)for(let x=0;x<W;x++)p[y*W+x]=max?Math.round(a[reflect(y,h)*w+reflect(x,w)]*255/max):0;let m=mscn(p,W,H),active=0,sum=0;
 for(let y=0;y<H;y+=16)for(let x=0;x<W;x+=16){let b=block(m,W,x,y,16),v=variance(b);if(v<=.1)continue;active++;let impaired=false;let edges=[Array.from({length:16},(_,i)=>b[i]),Array.from({length:16},(_,i)=>b[240+i]),Array.from({length:16},(_,i)=>b[i*16]),Array.from({length:16},(_,i)=>b[i*16+15])];for(let edge of edges)for(let i=0;i<=10;i++)if(Math.sqrt(variance(edge.slice(i,i+6)))<.1)impaired=true;
 let center=[],outer=[];for(let j=0;j<256;j++)(j%16===7||j%16===8?center:outer).push(b[j]);let sig=Math.sqrt(v),os=Math.sqrt(variance(outer)),ratio=os?Math.sqrt(variance(center))/os:0,beta=Math.abs(sig-ratio)/Math.max(sig,ratio,1e-10);sum+=(impaired?1-v:0)+(sig>2*beta?v:0)}
 return active?clamp(100*(sum+1)/(active+1),0,100):100}
export function scores(raw,w,h,channels,model){let max=0;for(const v of raw){if(!Number.isFinite(v))throw Error('Nonfinite DN');max=Math.max(max,v)}let scale=raw instanceof Uint8Array||raw instanceof Uint8ClampedArray?255:max<=1?1:max<=255?255:max<=4095?4095:max<=16383?16383:max<=65535?65535:max;
 let lum=new Float32Array(w*h),gray=new Float32Array(w*h),gray8=new Float32Array(w*h);for(let i=0;i<lum.length;i++){let r=raw[i*channels],g=channels===1?r:raw[i*channels+1],b=channels===1?r:raw[i*channels+2];let R=Math.round(clamp(r/scale*255,0,255)),G=Math.round(clamp(g/scale*255,0,255)),B=Math.round(clamp(b/scale*255,0,255));lum[i]=Math.round(16+(65.481*R+128.553*G+24.966*B)/255);gray8[i]=Math.round(.299*R+.587*G+.114*B);gray[i]=.299*r+.587*g+.114*b}
 let values=[],errors=[];for(const [name,fn] of [['NIQE',()=>niqe(lum,w,h,model?.niqe)],['BRISQUE',()=>brisque(gray8,w,h,model?.brisque)],['PIQE',()=>piqe(gray,w,h)]]){try{let v=fn();if(!Number.isFinite(v))throw Error('Nonfinite score');values.push(v)}catch(e){values.push(null);errors.push(name+': '+e.message)}}return {values,errors}}
