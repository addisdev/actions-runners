// The 3D pool. World units are roughly meters: x runs start -> wall, z runs far lane -> near lane, y is up.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z),
  clamp = (v, a, b) => Math.max(a, Math.min(b, v)),
  mix = (a, b, k) => a + (b - a) * k;
const MAX = 24,
  SPLATS = 1200,
  SWIM = 90,
  UP = new THREE.Vector3(0, 1, 0);

const COMMON = /*glsl*/ `
uniform sampler2D uH,uRib,uL;uniform vec2 uP;uniform vec4 uR;uniform vec4 uS;uniform float uT,uRibShift;
const float D=3.4;
float hash(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+1.),f.x),f.y);}
vec4 safe(vec3 c){return vec4(c.r>=0.&&c.r<1e4&&c.g>=0.&&c.g<1e4&&c.b>=0.&&c.b<1e4?min(c,vec3(7.)):vec3(0.),1.);}
vec2 dnoise(vec2 p){vec2 i=floor(p),f=fract(p),u=f*f*(3.-2.*f),du=6.*f*(1.-f);float a=hash(i),b=hash(i+vec2(1,0)),c=hash(i+vec2(0,1)),d=hash(i+1.);return du*vec2(mix(b-a,d-c,u.y),mix(c-a,d-b,u.x));}
float caus(vec2 p){p=mod(p,6.2831853)-250.;vec2 i=p;float c=1.;for(int n=0;n<4;n++){float q=uT*.55*(1.-3.5/float(n+1));i=p+vec2(cos(q-i.x)+sin(q+i.y),sin(q-i.y)+cos(q+i.x));c+=1./length(vec2(p.x/(sin(i.x+q)/.005),p.y/(cos(i.y+q)/.005)));}c=1.17-pow(abs(c)/4.,1.4);return min(pow(abs(c),8.),1.6);}
float hb(vec2 u){vec2 sz=vec2(textureSize(uH,0)),p=u*sz-.5,i=floor(p),f=p-i,f2=f*f,f3=f2*f;
  vec2 w0=(1.-f)*(1.-f)*(1.-f)/6.,w1=(4.-6.*f2+3.*f3)/6.,w3=f3/6.,w2=1.-w0-w1-w3,a=w0+w1,b=w2+w3,q=(i-.5+w1/a)/sz,k=(i+1.5+w3/b)/sz;
  return a.y*(a.x*texture2D(uH,vec2(q.x,q.y)).r+b.x*texture2D(uH,vec2(k.x,q.y)).r)+b.y*(a.x*texture2D(uH,vec2(q.x,k.y)).r+b.x*texture2D(uH,vec2(k.x,k.y)).r);}
vec3 body(vec3 c,float t){t=min(t,90.);return c*exp(-t*vec3(.20,.05,.036))+vec3(.002,.026,.066)*(1.-exp(-t*.09));}
vec3 tile(vec3 p,vec3 N){
  vec2 q=abs(N.y)>.5?p.xz:abs(N.x)>.5?p.zy:p.xy;vec2 g=abs(fract(q/.5)-.5);
  vec3 a=vec3(.20,.47,.70)*(.95+.10*hash(floor(q/.5)));a=mix(a,vec3(.10,.24,.38),smoothstep(.455,.49,max(g.x,g.y))*.45);
  vec4 la=texture2D(uL,vec2(p.z/uP.y,.5));float lit=la.z,m=(la.x+la.y)*.5,wd=la.y-la.x,w=clamp(wd*.09,.12,.28);
  float ln=(1.-smoothstep(w,w+.05,abs(p.z-m)))*step(2.,p.x)*step(p.x,uP.x-2.);
  ln=max(ln,(1.-smoothstep(.2,.25,abs(p.x-(uP.x-2.))))*step(abs(p.z-m),wd*.24));
  if(abs(N.x)>.5)ln=max(ln,(1.-smoothstep(w,w+.05,abs(p.z-m)))*step(p.y,-.9));
  if(N.y>.5||abs(N.x)>.5)a=mix(a,vec3(.02,.075,.15),ln*.62);
  vec3 L=vec3(.012,.055,.075);
  for(int s=0;s<2;s++){float d=s==0?p.x:uP.x-p.x,z=(fract(p.z/2.75)-.5)*2.75,cone=mix(exp(-z*z*2.4),.62,clamp(d/7.,0.,1.));
    L+=vec3(.36,.86,1.10)*cone*(.52*exp(-d/3.6)+.23*exp(-d/17.));}
  float k=caus(p.xz*.62+p.y*.3);vec2 sd=p.xz-uS.xy;
  vec2 u=p.xz/uP,e=vec2(.0035,.0045);float h=texture2D(uH,u).r,lap=texture2D(uH,u+vec2(e.x,0)).r+texture2D(uH,u-vec2(e.x,0)).r+texture2D(uH,u+vec2(0,e.y)).r+texture2D(uH,u-vec2(0,e.y)).r-4.*h;
  L*=mix(.42,1.12,lit);L*=mix(1.,.66,smoothstep(20.,70.,length(p-cameraPosition)));L*=.84+k*.62+clamp(-lap*1.7,-.3,1.1);L*=1.-.8*clamp(texture2D(uH,u).a,0.,1.);L+=vec3(.62,.98,1.02)*(.55+k)*uS.w*exp(-dot(sd,sd)/(uS.z*uS.z*.8));
  vec3 c=a*L;
  if(abs(N.x)>.5){vec2 z=vec2((fract(p.z/2.75)-.5)*2.75,p.y+1.25);c+=vec3(2.4,5.2,5.4)*(1.-smoothstep(.13,.2,length(z)));c+=vec3(.2,.6,.62)*exp(-dot(z,z)*1.6);}
  return c;}
vec3 hall(vec3 o,vec3 d,float lamp){                                   // what the water and the wet deck reflect
  vec3 c=mix(vec3(.004,.012,.017),vec3(.012,.03,.04),clamp(d.y,0.,1.));
  if(d.y>.02){vec3 p=o+d*((11.-o.y)/d.y);float s=abs(fract(p.z/6.5)-.5)*6.5,x=abs(fract(p.x/7.)-.5)*7.;
    c+=lamp*vec3(5.,6.2,6.9)*(1.-smoothstep(.05,.55,s))*(1.-smoothstep(2.2,2.9,x))*exp(-length(p.xz-o.xz)*.028);c+=lamp*vec3(.16,.22,.25)*exp(-s*1.4)*exp(-length(p.xz-o.xz)*.05);}
  if(d.z<-.02){vec3 p=o+d*((uR.z-o.z)/d.z);vec2 r=vec2((p.x-uR.x)/(uR.y-uR.x),(p.y-.75)/uR.w);if(r.x>0.&&r.x<1.&&r.y>0.&&r.y<1.)c+=texture2D(uRib,vec2(r.x+uRibShift,r.y)).rgb*3.6;}
  return c;}
vec3 trace(vec3 o,vec3 d,out float t){                      // a ray inside the pool box
  float a=d.y<0.?(-D-o.y)/d.y:1e5,b=d.x>0.?(uP.x-o.x)/d.x:-o.x/min(d.x,-1e-4),c=d.z>0.?(uP.y-o.z)/d.z:-o.z/min(d.z,-1e-4);
  t=min(a,min(b,c));vec3 p=o+d*t;return tile(p,t==a?vec3(0,1,0):t==b?vec3(1,0,0):vec3(0,0,1));}
`;

const SIM = /*glsl*/ `
precision highp float;varying vec2 vUv;uniform sampler2D s;uniform vec2 px;uniform float E[${MAX}],flow;uniform int ne;
void main(){vec2 u=vUv+vec2(flow*px.x,0.);vec4 c=texture2D(s,u);
  vec4 A=texture2D(s,u+vec2(px.x,0)),B=texture2D(s,u-vec2(px.x,0)),C=texture2D(s,u+vec2(0,px.y)),G=texture2D(s,u-vec2(0,px.y));
  c.g+=((A.r+B.r+C.r+G.r)*.25-c.r)*1.15;c.g*=.984;c.r=(c.r+c.g)*.9945;
  c.b=mix(c.b,(A.b+B.b+C.b+G.b)*.25,.16)*.9905;
  float y=vUv.y/px.y;for(int i=0;i<ne;i++)c.rg*=1.-.6*exp(-pow((y-E[i])*.9,2.));
  if(vUv.x<px.x*2.||vUv.x>1.-px.x*2.)c.rg*=.8;
  gl_FragColor=vec4(clamp(c.rg,-2.,2.),clamp(c.b,0.,1.4),clamp(texture2D(s,vUv).a,0.,1.)*.6);}`;
const SPLAT_V = /*glsl*/ `attribute vec4 a,b;varying vec4 v;uniform vec2 sz;void main(){v=b;gl_Position=vec4(a.xy/sz*2.-1.,0.,1.);gl_PointSize=max(3.,a.z*5.);}`;
const SPLAT_F = /*glsl*/ `varying vec4 v;void main(){vec2 d=(gl_PointCoord-.5)*5.;float e=exp(-dot(d,d));if(e<.003)discard;gl_FragColor=v*e;}`;

const WATER_V = /*glsl*/ `uniform sampler2D uH;uniform vec2 uP;varying vec3 w;void main(){vec3 p=position;vec2 e=min(p.xz,uP-p.xz);p.y=texture2D(uH,p.xz/uP).r*.3*smoothstep(0.,.5,min(e.x,e.y));w=p;gl_Position=projectionMatrix*viewMatrix*vec4(p,1.);}`;
const WATER_F =
  COMMON +
  /*glsl*/ `varying vec3 w;uniform sampler2D uSub;uniform vec2 uRes;
void main(){vec2 u=w.xz/uP,e=vec2(.0032,.0037);vec4 c=texture2D(uH,u);
  vec2 g=vec2(hb(u+vec2(e.x,0))-hb(u-vec2(e.x,0)),hb(u+vec2(0,e.y))-hb(u-vec2(0,e.y)))*.85;
  vec2 a=w.xz*1.5+vec2(uT*.55,uT*.22),b=w.xz*3.4-vec2(uT*.4,uT*.7);
  float dc=length(w-cameraPosition),fine=1./(1.+dc*.02);g+=(.020*dnoise(a)+.016*dnoise(b))*fine;
  vec3 N=normalize(vec3(-g.x,.42,-g.y)),d=normalize(w-cameraPosition),col;float t;
  if(cameraPosition.y>w.y){
    vec3 r=refract(d,N,.752);col=body(trace(w,r,t),t);vec4 sb=texture2D(uSub,gl_FragCoord.xy/uRes+N.xz*vec2(.055,-.055)*clamp(7./dc,.06,1.));col=col*(1.-sb.a)+sb.rgb;
    vec3 f=reflect(d,normalize(vec3(-g.x*.62,.42,-g.y*.62)));f.y=abs(f.y);float F=.022+.978*pow(1.-clamp(dot(-d,N),0.,1.),5.);col=mix(col,hall(w,f,.2*(1.-smoothstep(16.,46.,dc))),clamp(F,0.,.92));
    float fm=c.b,br=noise(w.xz*5.5+vec2(uT*1.1,0.))*.6+noise(w.xz*13.+vec2(uT*1.8,uT*.5))*.4;fm=smoothstep(.08,.95,fm*(.35+1.15*br));col=mix(col,vec3(.40,.62,.74),fm*mix(.62,.30,smoothstep(12.,60.,dc)));
    if(uS.w>.01&&dc>22.){float rd=abs(length(w.xz-uS.xy)-uS.z);col+=vec3(.75,1.05,1.1)*uS.w*smoothstep(.05+dc*.0011,.012,rd);}
  }else{
    vec3 M=-N,r=refract(d,M,1.33);float dist=length(w-cameraPosition);
    if(dot(r,r)<.01){vec3 f=reflect(d,M);f.y=-abs(f.y);col=body(trace(w-vec3(0,.02,0),f,t),t)*.85;}
    else col=hall(w,r,1.)*.5+vec3(.03,.16,.19);
    col+=vec3(.25,.42,.44)*smoothstep(.1,1.,c.b)*.8;col=body(col,dist);
  }
  gl_FragColor=safe(col);}`;
const W_V = /*glsl*/ `varying vec3 w;varying vec3 vN;void main(){vec4 p=modelMatrix*vec4(position,1.);w=p.xyz;vN=normal;gl_Position=projectionMatrix*viewMatrix*p;}`;
const FLOOR_F =
  COMMON +
  /*glsl*/ `varying vec3 w;varying vec3 vN;void main(){vec3 c=tile(w,abs(vN));float t=length(w-cameraPosition);gl_FragColor=safe(cameraPosition.y<0.?body(c,t):c);}`;
const DECK_F =
  COMMON +
  /*glsl*/ `varying vec3 w;varying vec3 vN;
void main(){vec2 q=w.xz/1.1,g=abs(fract(q)-.5);float n=hash(floor(q));
  vec3 c=vec3(.011,.0155,.0185)*(.8+.45*n);c*=1.-.5*smoothstep(.47,.495,max(g.x,g.y));
  vec2 o=max(max(-w.xz,w.xz-uP),0.);float d=length(o);
  c+=vec3(.012,.085,.10)*exp(-d/1.5)+vec3(.004,.024,.029)*exp(-d/6.);
  vec3 v=normalize(w-cameraPosition),N=normalize(vec3((n-.5)*.007,1.,(hash(floor(q)+7.)-.5)*.007));
  float F=.03+.97*pow(1.-clamp(-v.y,0.,1.),5.);c+=hall(w,reflect(v,N),.02)*F*1.1;
  vec2 sd=w.xz-uS.xy;float dc=length(w-cameraPosition);c+=vec3(.10,.15,.16)*uS.w*exp(-dot(sd,sd)/(uS.z*uS.z*.8));if(d>.3&&dc>22.)c+=vec3(.5,.7,.74)*uS.w*smoothstep(.05+dc*.0011,.012,abs(length(sd)-uS.z));
  float far=max(max(-w.x-24.,w.x-uP.x-14.),max(-w.z-6.,w.z-uP.y-8.));c*=1.-smoothstep(0.,16.,far)*.85;
  gl_FragColor=safe(c);}`;

/* ---------- bodies ---------- */
const ST = (v) => v * v * (3 - 2 * v),
  curve = (k, x) => {
    for (let i = 1; i < k.length; i++)
      if (x <= k[i][0]) {
        const q = ST((x - k[i - 1][0]) / (k[i][0] - k[i - 1][0]));
        return k[i - 1].map((v, j) => mix(v, k[i][j], q));
      }
    return k[k.length - 1];
  };
function tube(rows, n, at) {
  const p = [],
    ix = [];
  rows.forEach((x, i) => {
    for (let j = 0; j <= n; j++) {
      p.push(...at(x, (j / n) * Math.PI * 2));
      if (i && j < n) {
        const a = (i - 1) * (n + 1) + j,
          b = a + n + 1;
        ix.push(a, a + 1, b, a + 1, b + 1, b);
      }
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
  g.setIndex(ix);
  g.computeVertexNormals();
  const N = g.attributes.normal;
  for (let i = 0; i < rows.length; i++) {
    const a = i * (n + 1),
      b = a + n,
      x = V(N.getX(a) + N.getX(b), N.getY(a) + N.getY(b), N.getZ(a) + N.getZ(b)).normalize();
    N.setXYZ(a, x.x, x.y, x.z);
    N.setXYZ(b, x.x, x.y, x.z);
  }
  return g;
}
// a limb from 0 to 1 along x, radius .5 at the near end: full at the muscle, narrow at the far joint
const limbGeo = () =>
  tube([0, 0.012, 0.035, 0.07, 0.16, 0.28, 0.42, 0.56, 0.7, 0.84, 0.93, 0.965, 0.988, 1], 14, (x, a) => {
    const e = Math.min(1, x / 0.07, (1 - x) / 0.07),
      r = 0.5 * mix(1, 0.66, x) * (1 + 0.16 * Math.sin(Math.PI * Math.min(1, x * 1.5))) * Math.sqrt(Math.max(0, 1 - (1 - e) * (1 - e)));
    return [x, Math.cos(a) * r, Math.sin(a) * r];
  });
// hips at 0, neck at .76: [x, half width, half depth, lift]
const TORSO = [
  [0, 0.03, 0.03, 0],
  [0.035, 0.125, 0.085, 0],
  [0.12, 0.168, 0.112, 0.008],
  [0.27, 0.14, 0.088, 0.004],
  [0.42, 0.178, 0.108, 0],
  [0.54, 0.214, 0.104, 0],
  [0.6, 0.18, 0.082, 0.004],
  [0.655, 0.082, 0.064, 0.01],
  [0.76, 0.056, 0.056, 0.012],
];
const torsoGeo = (x0 = 0, x1 = 0.76, k = 1) => {
  const n = 26,
    rows = Array.from({ length: n + 1 }, (_, i) => mix(x0, x1, i / n));
  return tube(rows, 20, (x, a) => {
    const c = curve(TORSO, x),
      q = x0 || x1 < 0.7 ? k : 1;
    return [x, Math.cos(a) * c[2] * q + c[3], Math.sign(Math.sin(a)) * Math.pow(Math.abs(Math.sin(a)), 0.86) * c[1] * q];
  });
};
const paddle = () => new THREE.SphereGeometry(0.5, 12, 8).translate(0.5, 0, 0);
const faceGeo = () => new THREE.SphereGeometry(0.118, 20, 16).scale(1.14, 1.06, 0.88);
const capGeo = () => new THREE.SphereGeometry(0.126, 22, 12, 0, Math.PI * 2, 0, Math.PI * 0.56).rotateZ(-0.72).scale(1.14, 1.06, 0.9);
const goggleGeo = () =>
  mergeGeometries([
    new THREE.TorusGeometry(0.125, 0.0085, 6, 28)
      .rotateY(Math.PI / 2)
      .scale(1, 1.06, 0.9)
      .translate(0.028, 0, 0),
    new THREE.SphereGeometry(0.034, 10, 8).scale(1, 0.62, 1.1).translate(0.032, -0.118, 0.046),
    new THREE.SphereGeometry(0.034, 10, 8).scale(1, 0.62, 1.1).translate(0.032, -0.118, -0.046),
  ]);
const BODY_V = /*glsl*/ `varying vec3 w,n,c;void main(){vec4 p=instanceMatrix*vec4(position,1.);mat3 m=mat3(instanceMatrix);n=normalize(m*(normal/vec3(dot(m[0],m[0]),dot(m[1],m[1]),dot(m[2],m[2]))));c=instanceColor;w=p.xyz;gl_Position=projectionMatrix*viewMatrix*p;}`;
const BODY_F = (sub) =>
  COMMON +
  /*glsl*/ `varying vec3 w,n,c;void main(){${sub ? 'if(w.y>.05)discard;' : ''}
  vec3 N=normalize(n),v=normalize(cameraPosition-w),l=normalize(vec3(-.42,.86,-.38));float D1=clamp((dot(N,l)+.3)/1.3,0.,1.),nv=clamp(dot(N,v),0.,1.),up=N.y*.5+.5;
  float fw=smoothstep(14.,60.,length(w-cameraPosition));vec3 a=mix(vec3(.16,.22,.28),vec3(.46,.48,.50),up)+D1*vec3(.92,.90,.86);a*=1.+.45*fw;vec2 q=w.xz-uS.xy;a+=vec3(.30,.34,.34)*uS.w*exp(-dot(q,q)/(uS.z*uS.z))*up;
  vec3 col=c*a;
  if(w.y<-.02){float k=caus(w.xz*.9+w.y*.4);col*=.86+k*.5*up;col*=exp(w.y*vec3(.34,.12,.08));${sub ? '' : 'if(cameraPosition.y<0.)col=body(col,length(w-cameraPosition)*.8)+vec3(.05,.30,.32)*pow(1.-nv,3.)*.5;'}}
  else{vec3 h=normalize(l+v);col+=vec3(.95,1.,1.)*(pow(max(dot(N,h),0.),120.)*.75+pow(max(dot(N,h),0.),16.)*.035);col+=vec3(.16,.36,.40)*pow(1.-nv,4.)*.6;}
  col+=(c*.6+vec3(.10,.15,.19))*pow(1.-nv,2.)*fw*.9;
  gl_FragColor=safe(col);}`;
const _x = V(1, 0, 0),
  _d = V(),
  _q = new THREE.Quaternion(),
  _s = V(),
  _m = new THREE.Matrix4(),
  _a = V(),
  _b = V();
function bone(a, b, r) {
  _d.subVectors(b, a);
  const l = _d.length();
  _q.setFromUnitVectors(_x, _d.divideScalar(l || 1));
  _s.set(l, r * 2, r * 2);
  return _m.compose(a, _q, _s);
}
const PT = (g, k) => {
  g.deleteAttribute('uv');
  g.setAttribute('pt', new THREE.Float32BufferAttribute(new Float32Array(g.attributes.position.count).fill(k), 1));
  return g;
};
function pose(parts) {
  const out = [];
  for (const [k, ...v] of parts) {
    if (k === 'l') out.push(PT(limbGeo().applyMatrix4(bone(V(...v[0]), V(...v[1]), v[2])), v[3] || 0));
    if (k === 't') {
      const a = V(...v[0]),
        d = V(...v[1])
          .sub(a)
          .normalize(),
        m = new THREE.Matrix4().compose(a, new THREE.Quaternion().setFromUnitVectors(_x, d), V(1, 1, 1));
      out.push(PT(torsoGeo().applyMatrix4(m), 0), PT(torsoGeo(0, 0.2, 1.07).applyMatrix4(m), 1));
    }
    if (k === 'h') {
      const m = new THREE.Matrix4().makeRotationZ(v[1]).setPosition(...v[0]);
      out.push(PT(faceGeo().applyMatrix4(m), 0), PT(capGeo().applyMatrix4(m), 2), PT(goggleGeo().applyMatrix4(m), 3));
    }
    if (k === 'p') {
      const m = bone(V(...v[0]), V(...v[1]), v[2]);
      out.push(PT(paddle().applyMatrix4(m), 0));
    }
  }
  return mergeGeometries(out);
}
const stand = () =>
  pose([
    ['l', [0, 0.9, 0.095], [0.02, 0.48, 0.11], 0.088, 1],
    ['l', [0.02, 0.48, 0.11], [0, 0.08, 0.12], 0.062],
    ['l', [0, 0.9, -0.095], [0.01, 0.48, -0.11], 0.088, 1],
    ['l', [0.01, 0.48, -0.11], [-0.04, 0.08, -0.13], 0.062],
    ['p', [-0.06, 0.04, 0.12], [0.18, 0.03, 0.14], 0.045],
    ['p', [-0.1, 0.04, -0.13], [0.14, 0.03, -0.16], 0.045],
    ['t', [0, 0.83, 0], [0, 1.6, 0]],
    ['h', [0.03, 1.69, 0], 1.5],
    ['l', [0, 1.39, 0.19], [-0.05, 1.08, 0.26], 0.055],
    ['l', [-0.05, 1.08, 0.26], [0.07, 0.82, 0.25], 0.044],
    ['l', [0, 1.39, -0.19], [-0.05, 1.08, -0.26], 0.055],
    ['l', [-0.05, 1.08, -0.26], [0.07, 0.82, -0.25], 0.044],
    ['p', [0.07, 0.82, 0.25], [0.12, 0.65, 0.24], 0.04],
    ['p', [0.07, 0.82, -0.25], [0.12, 0.65, -0.24], 0.04],
  ]);
const crouch = () =>
  pose([
    ['l', [-0.4, 0.8, 0.1], [0.02, 0.52, 0.13], 0.092, 1],
    ['l', [0.02, 0.52, 0.13], [-0.14, 0.08, 0.13], 0.066],
    ['l', [-0.4, 0.8, -0.1], [-0.3, 0.42, -0.13], 0.092, 1],
    ['l', [-0.3, 0.42, -0.13], [-0.68, 0.13, -0.13], 0.066],
    ['p', [-0.16, 0.05, 0.13], [0.12, 0.03, 0.13], 0.05],
    ['p', [-0.72, 0.12, -0.13], [-0.5, 0.02, -0.13], 0.05],
    ['t', [-0.46, 0.8, 0], [0.3, 0.66, 0]],
    ['h', [0.42, 0.6, 0], 0.12],
    ['l', [0.13, 0.66, 0.18], [0.2, 0.36, 0.24], 0.056],
    ['l', [0.2, 0.36, 0.24], [0.3, 0.09, 0.2], 0.045],
    ['l', [0.13, 0.66, -0.18], [0.2, 0.36, -0.24], 0.056],
    ['l', [0.2, 0.36, -0.24], [0.3, 0.09, -0.2], 0.045],
    ['p', [0.3, 0.1, 0.2], [0.4, 0.02, 0.2], 0.045],
    ['p', [0.3, 0.1, -0.2], [0.4, 0.02, -0.2], 0.045],
  ]);
const FOLK_V = /*glsl*/ `attribute float pt;attribute vec3 tone,kc;varying vec3 w,n,c,b;void main(){vec4 p=instanceMatrix*vec4(position,1.);mat3 m=mat3(instanceMatrix);n=normalize(m*(normal/vec3(dot(m[0],m[0]),dot(m[1],m[1]),dot(m[2],m[2]))));w=p.xyz;c=instanceColor;b=pt<.5?tone:pt<1.5?kc*.22:pt<2.5?kc:vec3(.012,.018,.03);gl_Position=projectionMatrix*viewMatrix*p;}`;
const FOLK_F = (hold) =>
  COMMON +
  /*glsl*/ `varying vec3 w,n,c,b;void main(){vec3 N=normalize(n),v=normalize(cameraPosition-w),l=normalize(vec3(-.42,.86,-.38));float D1=clamp((dot(N,l)+.3)/1.3,0.,1.),nv=clamp(dot(N,v),0.,1.),k=smoothstep(16.,46.,length(w-cameraPosition));
  vec3 a=mix(vec3(.05,.20,.23),vec3(.26,.34,.38),N.y*.5+.5)+D1*vec3(.62,.66,.70);vec2 q=w.xz-uS.xy;a+=vec3(.8,.9,.9)*uS.w*exp(-dot(q,q)/(uS.z*uS.z));
  vec3 g=vec3(dot(c,vec3(.33)));vec3 col=mix(b*mix(.55,1.,clamp(g.x,0.,1.))*${hold ? '.95' : '.8'}*min(1.,g.x*3.),c*1.25,k)*a;
  col+=${hold ? 'vec3(.42,.48,1.15)*(.20*k*g.x+pow(1.-nv,2.6)*.75*min(1.,g.x*2.))' : 'vec3(.16,.42,.46)*pow(1.-nv,3.)*.8*min(1.,g.x*3.)'};gl_FragColor=safe(col);}`;

/* ---------- the crowd ---------- */
// One low body in three poses with the same corners, so the shader can blend from
// sitting to cheering to head in hands. `k` is what a corner belongs to: 0 skin,
// 1 shirt, 2 cap, 3 trousers. `wv` is how far it sways when the arms are up.
const POSE = {
  sit: { hip: [0, 0.48], neck: [0.04, 1.02], head: [0.07, 1.19], knee: [0.42, 0.52], foot: [0.4, 0.06], el: [0.12, 0.7, 0.25], ha: [0.36, 0.58, 0.13] },
  up: { hip: [0.16, 0.88], neck: [0.18, 1.42], head: [0.2, 1.6], knee: [0.22, 0.46], foot: [0.26, 0.06], el: [0.22, 1.62, 0.33], ha: [0.25, 1.95, 0.27] },
  down: { hip: [0, 0.48], neck: [0.31, 0.9], head: [0.46, 0.95], knee: [0.42, 0.52], foot: [0.4, 0.06], el: [0.44, 0.62, 0.2], ha: [0.5, 0.92, 0.12] },
};
function sitter(q) {
  const out = [],
    v3 = ([x, y, z = 0], s = 1, dz = 0) => V(x, y, z * s + dz * s),
    add = (g, k, wv = 0) => {
      g.deleteAttribute('uv');
      const n = g.attributes.position.count,
        a = new Float32Array(n * 2);
      for (let i = 0; i < n; i++) a.set([k, wv], i * 2);
      g.setAttribute('kw', new THREE.BufferAttribute(a, 2));
      out.push(g);
    },
    stick = (a, b, r, k, wv) =>
      add(
        tube([0, 0.08, 0.92, 1], 5, (x, t) => {
          const e = x === 0 || x === 1 ? 0.25 : 0.5 * mix(1, 0.72, x);
          return [x, Math.cos(t) * e, Math.sin(t) * e];
        }).applyMatrix4(bone(a, b, r)),
        k,
        wv,
      );
  const h = v3(q.hip),
    n = v3(q.neck);
  add(
    tube([0, 0.1, 0.45, 0.82, 1], 8, (x, t) => {
      const w = [0.1, 0.155, 0.15, 0.2, 0.06][[0, 0.1, 0.45, 0.82, 1].indexOf(x)];
      return [x, Math.cos(t) * w * 0.62, Math.sin(t) * w];
    }).applyMatrix4(
      new THREE.Matrix4().compose(
        h,
        new THREE.Quaternion().setFromUnitVectors(_x, n.clone().sub(h).normalize()),
        V(n.distanceTo(h), 1, 1),
      ),
    ),
    1,
  );
  const hd = v3(q.head);
  add(new THREE.SphereGeometry(0.115, 8, 6).scale(1.08, 1.12, 0.92).translate(hd.x, hd.y, 0), 0);
  add(new THREE.SphereGeometry(0.128, 8, 3, 0, Math.PI * 2, 0, Math.PI * 0.5).rotateZ(0.3).translate(hd.x - 0.005, hd.y + 0.015, 0), 2);
  for (const s of [-1, 1]) {
    const hip = v3(q.hip, s, 0.09),
      kn = v3(q.knee, s, 0.11),
      ft = v3(q.foot, s, 0.12),
      sh = v3([mix(q.hip[0], q.neck[0], 0.84), mix(q.hip[1], q.neck[1], 0.84)], s, 0.18),
      el = v3(q.el, s),
      ha = v3(q.ha, s);
    stick(hip, kn, 0.085, 3);
    stick(kn, ft, 0.06, 3);
    stick(sh, el, 0.055, 1, 0.35);
    stick(el, ha, 0.045, 0, 1);
  }
  return mergeGeometries(out);
}
const sitterGeo = () => {
  const g = sitter(POSE.sit),
    up = sitter(POSE.up),
    dn = sitter(POSE.down);
  g.setAttribute('pU', up.attributes.position);
  g.setAttribute('nU', up.attributes.normal);
  g.setAttribute('pD', dn.attributes.position);
  return g;
};
// mood: how far up, how far down, a number of its own, how bright. `wave` runs along
// the long stand; `day` is the column the pointer is on.
const SIT_V = /*glsl*/ `attribute vec3 pU,nU,pD,shirt,tone,hat;attribute vec2 kw;attribute vec4 mood;uniform float uT;uniform vec3 wave,day;varying vec3 w,n,b;varying float lum,own,h;
void main(){vec4 o=instanceMatrix[3];float s=mood.z*6.283,up=mood.x,dn=mood.y;
  up=max(up,wave.y*exp(-pow((o.x-wave.x)/2.1,2.)));float d=day.y*(1.-smoothstep(day.z*.5,day.z*.5+.05,abs(o.x-day.x)));up=max(up,d*.9);dn*=1.-d;
  vec3 p=mix(mix(position,pU,up),pD,dn*(1.-up));
  p.z+=sin(uT*(6.+mood.z*2.)+s)*.17*up*kw.y;p.x+=cos(uT*(5.+mood.z*2.)+s)*.06*up*kw.y;p.y+=abs(sin(uT*(4.6+mood.z)+s))*.075*up;
  p.z+=sin(uT*(.5+mood.z*.5)+s)*.022*p.y;p.x+=sin(uT*(.37+mood.z*.4)+s*2.)*.026*p.y;
  mat3 m=mat3(instanceMatrix);n=normalize(m*mix(normal,nU,up));vec4 q=instanceMatrix*vec4(p,1.);w=q.xyz;h=p.y;
  b=kw.x<.5?tone:kw.x<1.5?shirt:kw.x<2.5?hat:shirt*.18+vec3(.012,.018,.024);lum=mood.w*(1.+d*1.2);own=max(0.,mood.w-1.2)+d*.5;
  gl_Position=projectionMatrix*viewMatrix*q;}`;
const SIT_F =
  COMMON +
  /*glsl*/ `varying vec3 w,n,b;varying float lum,own,h;void main(){vec3 N=normalize(n),v=normalize(cameraPosition-w),l=normalize(vec3(-.42,.86,-.38));
  float D1=clamp((dot(N,l)+.35)/1.35,0.,1.),nv=clamp(dot(N,v),0.,1.);vec2 c=clamp(w.xz,vec2(0.),uP)-w.xz;vec3 tp=normalize(vec3(c.x,-1.6,c.y));
  float pool=clamp(dot(N,tp)*.6+.4,0.,1.)*exp(-length(c)*.13);
  vec3 a=mix(vec3(.10,.19,.21),vec3(.34,.42,.46),N.y*.5+.5)+D1*vec3(.85,.90,.95)+pool*vec3(.28,.95,1.);
  a*=mix(.45,1.,smoothstep(.1,.75,h));vec3 col=b*a*lum+vec3(.10,.30,.34)*pow(1.-nv,3.)*.55*min(1.,lum)+b*own*.5;gl_FragColor=safe(col);}`;

export function createScene({ water: canvas, still, laneCount }) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x04080a);
  scene.fog = new THREE.FogExp2(0x03171d, 0);
  const cam = new THREE.PerspectiveCamera(30, 1, 0.25, 900);
  const P = { L: 43, Z: 45, dl: 13.5, dr: 10.4, nx: -18.6, re: 9, rf: 7 };
  const u = {
    uL: { value: null },
    uH: { value: null },
    uRib: { value: null },
    uP: { value: new THREE.Vector2() },
    uR: { value: new THREE.Vector4() },
    uT: { value: 0 },
    E: { value: new Float32Array(MAX) },
    Lit: { value: new Float32Array(MAX) },
    uRibShift: { value: 0 },
    ne: { value: 0 },
    uS: { value: new THREE.Vector4(0, 0, 2, 0) },
    uSub: { value: null },
    uRes: { value: new THREE.Vector2(1, 1) },
  };
  const LN = 1024,
    ld = new Float32Array(LN * 4),
    lt = new THREE.DataTexture(ld, LN, 1, THREE.RGBAFormat, THREE.FloatType);
  lt.minFilter = lt.magFilter = THREE.NearestFilter;
  u.uL.value = lt;
  const mat = (v, f, o = {}) =>
    new THREE.ShaderMaterial({
      uniforms: { ...u, ...(o.uniforms || {}) },
      vertexShader: v,
      fragmentShader: f,
      side: o.side ?? THREE.FrontSide,
      transparent: !!o.t,
      depthWrite: !o.t,
      blending: o.t ? THREE.AdditiveBlending : THREE.NormalBlending,
    });

  /* water simulation */
  const CB = {
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    depthTest: false,
    depthWrite: false,
    transparent: true,
  };
  let A,
    B,
    SX = 0,
    SY = 0,
    sn = 0,
    wake = 0;
  const simM = new THREE.ShaderMaterial({
    uniforms: {
      s: { value: null },
      px: { value: new THREE.Vector2() },
      E: { value: new Float32Array(MAX) },
      flow: { value: 0.42 },
      ne: { value: 0 },
    },
    vertexShader: 'varying vec2 vUv;void main(){vUv=uv;gl_Position=vec4(position.xy,0.,1.);}',
    fragmentShader: SIM,
    depthTest: false,
    depthWrite: false,
  });
  const quad = new FullScreenQuad(simM),
    sa = new Float32Array(SPLATS * 4),
    sb = new Float32Array(SPLATS * 4),
    sg = new THREE.BufferGeometry();
  sg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(SPLATS * 3), 3));
  sg.setAttribute('a', new THREE.BufferAttribute(sa, 4));
  sg.setAttribute('b', new THREE.BufferAttribute(sb, 4));
  const dots = new THREE.Points(
      sg,
      new THREE.ShaderMaterial({ uniforms: { sz: { value: new THREE.Vector2() } }, vertexShader: SPLAT_V, fragmentShader: SPLAT_F, ...CB }),
    ),
    dotS = new THREE.Scene(),
    dotC = new THREE.Camera();
  dots.frustumCulled = false;
  dotS.add(dots);
  const rt = () =>
    new THREE.WebGLRenderTarget(SX, SY, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
  const splat = (x, z, r, h, f = 0, sh = 0) => {
    if (sn >= SPLATS) return;
    sa.set([(x / P.L) * SX, (z / P.Z) * SY, (r / P.L) * SX, 0], sn * 4);
    sb.set([h, 0, f, sh], sn * 4);
    sn++;
  };
  function simulate(steps) {
    simM.uniforms.px.value.set(1 / SX, 1 / SY);
    simM.uniforms.ne.value = u.ne.value;
    for (let i = 0; i < MAX; i++) simM.uniforms.E.value[i] = (u.E.value[i] / P.Z) * SY;
    for (let k = 0; k < steps; k++) {
      simM.uniforms.s.value = A.texture;
      renderer.setRenderTarget(B);
      quad.render(renderer);
      if (!k && sn) {
        sg.setDrawRange(0, sn);
        sg.attributes.a.needsUpdate = sg.attributes.b.needsUpdate = true;
        dots.material.uniforms.sz.value.set(SX, SY);
        renderer.autoClear = false;
        renderer.render(dotS, dotC);
        renderer.autoClear = true;
      }
      [A, B] = [B, A];
    }
    sn = 0;
    renderer.setRenderTarget(null);
    u.uH.value = A.texture;
  }

  /* fixed things, rebuilt when the pool changes shape */
  const world = new THREE.Group();
  scene.add(world);
  const std = (c, r = 0.55, m = 0) => new THREE.MeshStandardMaterial({ color: c, roughness: r, metalness: m });
  const inst = (g, m, n) => {
    const o = new THREE.InstancedMesh(g, m, n);
    o.frustumCulled = false;
    o.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    o.setColorAt(0, new THREE.Color(1, 1, 1));
    o.count = 0;
    scene.add(o);
    return o;
  };
  const skin = mat(BODY_V, BODY_F(false)),
    wet = mat(BODY_V, BODY_F(true)),
    part = (g, n) => {
      const o = inst(g, skin, n);
      o.layers.enable(1);
      return o;
    };
  const limbs = part(limbGeo(), SWIM * 8),
    torsos = part(torsoGeo(), SWIM),
    paddles = part(paddle(), SWIM * 4),
    faces = part(faceGeo(), SWIM),
    caps = part(capGeo(), SWIM),
    goggles = part(goggleGeo(), SWIM),
    briefs = part(torsoGeo(0, 0.2, 1.06), SWIM),
    suits = part(torsoGeo(0, 0.5, 1.05), SWIM);
  const TONE = [0xeab98f, 0xd99e70, 0xb9794a, 0x8f5a34, 0x623a20, 0xe8b592, 0xc98c5e, 0x4a2b1a].map((c) => new THREE.Color(c)),
    KC = ['#ff92dc', '#a57bff', '#3fe6ee', '#5cf59b'].map((c) => new THREE.Color(c));
  const folk = (g, hold, n) => {
    const T = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3),
      K = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
    g.setAttribute('tone', T);
    g.setAttribute('kc', K);
    const o = inst(g, mat(FOLK_V, FOLK_F(hold)), n);
    o.who = (i, j) => {
      const a = TONE[(j.id % 997) % 8],
        b = KC[j.kind];
      T.setXYZ(i, a.r, a.g, a.b);
      K.setXYZ(i, b.r, b.g, b.b);
    };
    o.sent = () => {
      T.needsUpdate = K.needsUpdate = true;
    };
    return o;
  };
  const deck = folk(stand(), false, 700),
    ready = folk(crouch(), true, 160);
  // the seats: `endRow` steps up behind the finish, `farRow` behind the board
  const endRow = (k) => [P.L + 2.1 + k * 0.88, 0.35 + k * 0.4],
    farRow = (k) => [-2.75 - k * 0.92, 2.75 + k * 0.5];
  const wave = { value: V(-99, 0, 0) },
    dayOn = { value: V(0, 0, 0.62) };
  let waveAt = 9;
  const seated = (max) => {
    const g = sitterGeo(),
      at = (n) => {
        const a = new THREE.InstancedBufferAttribute(new Float32Array(max * n), n).setUsage(THREE.DynamicDrawUsage);
        return a;
      },
      A = { shirt: at(3), tone: at(3), hat: at(3), mood: at(4) };
    for (const k in A) g.setAttribute(k, A[k]);
    const o = inst(g, mat(SIT_V, SIT_F, { uniforms: { wave, day: dayOn } }), max);
    o.put = (i, x, y, z, turn, s, who, shirt, hat, up, dn, lum) => {
      const t = TONE[who % 8];
      o.setMatrixAt(i, _m.compose(_a.set(x, y, z), R.setFromEuler(Eu.set(0, turn + (((who * 13) % 11) - 5) * 0.035, 0)), S3.set(s, s, s)));
      A.shirt.setXYZ(i, shirt.r, shirt.g, shirt.b);
      A.tone.setXYZ(i, t.r, t.g, t.b);
      A.hat.setXYZ(i, hat.r, hat.g, hat.b);
      A.mood.setXYZW(i, up, dn, ((who * 7919) % 997) / 997, lum);
    };
    o.sent = (n) => {
      o.count = n;
      o.instanceMatrix.needsUpdate = true;
      for (const k in A) A[k].needsUpdate = true;
    };
    return o;
  };
  const SHIRT = {
      s: ['#1d6f78', '#2f9298', '#52b3b4', '#8fcfcf', '#1a5563', '#3b7f8c'].map((c) => new THREE.Color(c)),
      f: ['#ff5a45', '#ff6f5c'].map((c) => new THREE.Color(c).multiplyScalar(1.5)),
      c: ['#3b484e', '#4a585e'].map((c) => new THREE.Color(c)),
    },
    HAIR = ['#0d0b0a', '#1a120d', '#2a1c12', '#0a0d10', '#3a2a1e'].map((c) => new THREE.Color(c)),
    shirtOf = (r, who) => (SHIRT[r] || SHIRT.c)[who % (SHIRT[r] || SHIRT.c).length];
  const box = new THREE.BoxGeometry(1, 1, 1),
    blocks = inst(box, std(0xffffff, 0.4), MAX),
    pads = inst(box, new THREE.MeshBasicMaterial(), MAX),
    ending = seated(900),
    daily = seated(1000);
  const flat = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2).translate(0.5, 0, 0);
  const glowM = (f) =>
    new THREE.ShaderMaterial({
      vertexShader:
        'varying vec2 q;varying vec3 c;void main(){q=uv;c=instanceColor;gl_Position=projectionMatrix*viewMatrix*instanceMatrix*vec4(position,1.);}',
      fragmentShader: 'varying vec2 q;varying vec3 c;void main(){' + f + '}',
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
  const trails = inst(
      flat,
      glowM('float a=pow(clamp(q.x,0.,1.),1.5)*pow(clamp(1.-abs(q.y-.5)*2.,0.,1.),1.4);gl_FragColor=vec4(c*a,1.);'),
      SWIM,
    ),
    halos = inst(flat, glowM('float d=length(q-.5)*2.;gl_FragColor=vec4(c*pow(max(0.,1.-d),2.2),1.);'), SWIM);
  scene.add(new THREE.HemisphereLight(0xcfe6ee, 0x1d8c98, 1.15));
  const key = new THREE.DirectionalLight(0xf2fbff, 2.3);
  key.position.set(-14, 30, -22);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0xa8d8ff, 0.45);
  rim.position.set(30, 10, 30);
  scene.add(rim);

  const wall = new THREE.PlaneGeometry(1, 1).rotateY(-Math.PI / 2).translate(0, 0.5, 0),
    beams = inst(wall, glowM('float a=pow(1.-q.y,2.2)*smoothstep(0.,.08,q.x)*smoothstep(1.,.92,q.x);gl_FragColor=vec4(c*a,1.);'), MAX);
  const cone = new THREE.Mesh(
    new THREE.CylinderGeometry(0.12, 1, 1, 40, 1, true).translate(0, 0.5, 0),
    new THREE.ShaderMaterial({
      uniforms: { uS: u.uS, uT: u.uT },
      vertexShader:
        'uniform vec4 uS;varying float y;varying vec3 n,w;void main(){y=position.y;vec3 p=vec3(position.x*uS.z+uS.x,position.y*17.,position.z*uS.z+uS.y);p.xz+=vec2(-3.5,-5.)*position.y;n=normalize(vec3(position.x,0.,position.z));w=p;gl_Position=projectionMatrix*viewMatrix*vec4(p,1.);}',
      fragmentShader:
        'uniform vec4 uS;varying float y;varying vec3 n,w;void main(){vec3 v=normalize(cameraPosition-w);v.y=0.;float e=abs(dot(n,normalize(v)));gl_FragColor=vec4(vec3(.62,.86,.92)*uS.w*.17*clamp(length(cameraPosition-w)/70.,.25,1.)*pow(e,1.6)*pow(1.-y,1.25),1.);}',
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.FrontSide,
    }),
  );
  cone.frustumCulled = false;
  scene.add(cone);

  /* bubbles, only while the camera is under water */
  const BN = 420,
    bp = new Float32Array(BN * 3),
    bl = new Float32Array(BN),
    bs = new Float32Array(BN);
  let bi = 0;
  const bg = new THREE.BufferGeometry();
  bg.setAttribute('position', new THREE.BufferAttribute(bp, 3));
  bg.setAttribute('l', new THREE.BufferAttribute(bl, 1));
  bg.setAttribute('s', new THREE.BufferAttribute(bs, 1));
  const bubbles = new THREE.Points(
    bg,
    new THREE.ShaderMaterial({
      uniforms: { k: { value: 1 } },
      vertexShader:
        'attribute float l,s;varying float a;uniform float k;void main(){vec4 p=viewMatrix*vec4(position,1.);gl_Position=projectionMatrix*p;a=min(1.,l*3.)*exp(p.z*.09);gl_PointSize=l<=0.?0.:clamp(k*s/-p.z,1.,46.);}',
      fragmentShader:
        'varying float a;void main(){vec2 q=gl_PointCoord-.5;float d=length(q)*2.;if(d>1.)discard;float r=smoothstep(.55,.95,d)*smoothstep(1.,.93,d),h=smoothstep(.26,.05,length(q-vec2(-.17,-.2)));gl_FragColor=vec4(vec3(.62,.95,1.)*(r*.75+h*1.1+.06)*a,1.);}',
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  bubbles.frustumCulled = false;
  scene.add(bubbles);
  const bubble = (x, y, z, n) => {
    for (let i = 0; i < n; i++) {
      const k = bi++ % BN;
      bp.set([x + (Math.random() - 0.5) * 0.22, y + (Math.random() - 0.5) * 0.1, z + (Math.random() - 0.5) * 0.22], k * 3);
      bl[k] = 0.7 + Math.random() * 0.7;
      bs[k] = 0.012 + Math.random() * Math.random() * 0.06;
    }
  };

  /* spray */
  const DN = 900,
    dp = new Float32Array(DN * 3),
    dl = new Float32Array(DN),
    dv = new Float32Array(DN * 3);
  let di = 0;
  const dg = new THREE.BufferGeometry();
  dg.setAttribute('position', new THREE.BufferAttribute(dp, 3));
  dg.setAttribute('l', new THREE.BufferAttribute(dl, 1));
  const spray = new THREE.Points(
    dg,
    new THREE.ShaderMaterial({
      uniforms: { k: { value: 1 } },
      vertexShader:
        'attribute float l;varying float a;uniform float k;void main(){a=l;vec4 p=viewMatrix*vec4(position,1.);gl_Position=projectionMatrix*p;gl_PointSize=l<=0.?0.:clamp(k*.085*(.5+l)/-p.z,1.,14.);}',
      fragmentShader:
        'varying float a;void main(){float d=length(gl_PointCoord-.5)*2.;if(d>1.)discard;gl_FragColor=vec4(vec3(.75,.95,1.)*(1.-d*d)*min(1.,a*2.)*.8,1.);}',
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  spray.frustumCulled = false;
  scene.add(spray);
  function splash(x, z, p) {
    wake = Math.max(wake, 1.6);
    splat(x, z, 0.55 + p * 0.3, -0.55 * p, 0.55 * p);
    splat(x + 0.4, z, 0.4, 0.4 * p, 0.4 * p);
    if (still) return;
    for (let i = 0; i < 16 + 26 * p; i++) {
      const k = di++ % DN,
        a = Math.random() * 6.28,
        s = Math.random() * 1.5 * p;
      dp.set([x + Math.random() * 0.4, 0.1, z + (Math.random() - 0.5) * 0.4], k * 3);
      dv.set([Math.cos(a) * s, 1.6 + Math.random() * 3.2 * p, Math.sin(a) * s], k * 3);
      dl[k] = 0.6 + Math.random() * 0.5;
    }
  }

  /* the light ribbon along the far side: latest finishes */
  const rib = document.createElement('canvas');
  const rx = rib.getContext('2d'),
    ribT = new THREE.CanvasTexture(rib);
  ribT.colorSpace = THREE.SRGBColorSpace;
  ribT.anisotropy = 8;
  ribT.wrapS = THREE.ClampToEdgeWrapping;
  u.uRib.value = ribT;
  let ribMesh,
    ribW = 1;
  function ribbon(items) {
    rx.fillStyle = '#02060a';
    rx.fillRect(0, 0, rib.width, rib.height);
    rx.textBaseline = 'middle';
    let x = 26;
    const y = rib.height * 0.53;
    for (const it of items) {
      const f = (w, c, t) => {
        rx.font = `${w} ${Math.round(rib.height * 0.66)}px "Sofia Sans Extra Condensed","Arial Narrow",sans-serif`;
        rx.fillStyle = c;
        rx.fillText(t, x, y);
        x += rx.measureText(t).width + 14;
      };
      const s = x;
      f(700, '#ffffff', it.app);
      f(500, '#a9c0c8', it.name);
      f(
        700,
        it.r === 'f' ? '#ff6b58' : it.r === 'c' ? '#6e858d' : '#7cf0ec',
        (it.r === 'f' ? 'failed ' : it.r === 'c' ? 'canceled ' : '') + it.time,
      );
      x += 46;
      it.w = x - s;
      if (x > rib.width) break;
    }
    rx.fillStyle = '#02060a';
    rx.fillRect(rib.width - 6, 0, 6, rib.height);
    ribT.needsUpdate = true;
  }

  const paint = (text, x, z, h, align = 'left') => {
    const c = document.createElement('canvas'),
      k = c.getContext('2d'),
      f = '600 120px "Sofia Sans Extra Condensed","Arial Narrow",sans-serif';
    k.font = f;
    const w = k.measureText(text).width + 20;
    c.width = w;
    c.height = 150;
    k.font = f;
    k.fillStyle = '#fff';
    k.textBaseline = 'middle';
    k.fillText(text, 10, 80);
    const t = new THREE.CanvasTexture(c);
    t.anisotropy = 8;
    const W = (h * w) / 150,
      m = new THREE.Mesh(
        new THREE.PlaneGeometry(W, h).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({
          map: t,
          transparent: true,
          opacity: 0.62,
          depthWrite: false,
          polygonOffset: true,
          polygonOffsetFactor: -4,
          polygonOffsetUnits: -40,
          color: 0xb9d2d8,
        }),
      );
    m.position.set(align === 'right' ? x - W / 2 : x + W / 2, 0.4, z);
    world.add(m);
  };
  let ropes, shafts, waterMesh, bed, lamps, dayWas;
  function build() {
    world.traverse((o) => {
      o.geometry?.dispose();
      if (o.material) {
        o.material.map?.dispose();
        o.material.dispose();
      }
    });
    world.clear();
    const { L, Z } = P;
    u.uP.value.set(L, Z);
    SX = L < 30 ? 340 : 512;
    SY = Math.round((SX * Z) / L);
    A?.dispose();
    B?.dispose();
    A = rt();
    B = rt();
    u.uH.value = A.texture;
    waterMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(L, Z, 260, 300).rotateX(-Math.PI / 2).translate(L / 2, 0, Z / 2),
      mat(WATER_V, WATER_F, { side: THREE.DoubleSide }),
    );
    waterMesh.frustumCulled = false;
    world.add(waterMesh);
    const D = 3.4,
      g = [
        new THREE.PlaneGeometry(L, Z).rotateX(-Math.PI / 2).translate(L / 2, -D, Z / 2),
        new THREE.PlaneGeometry(Z, D).rotateY(Math.PI / 2).translate(0, -D / 2, Z / 2),
        new THREE.PlaneGeometry(Z, D).rotateY(-Math.PI / 2).translate(L, -D / 2, Z / 2),
        new THREE.PlaneGeometry(L, D).translate(L / 2, -D / 2, 0),
        new THREE.PlaneGeometry(L, D).rotateY(Math.PI).translate(L / 2, -D / 2, Z),
      ];
    bed = new THREE.Mesh(mergeGeometries(g), mat(W_V, FLOOR_F));
    world.add(bed);
    const pl = (x0, x1, z0, z1) =>
      new THREE.PlaneGeometry(x1 - x0, z1 - z0).rotateX(-Math.PI / 2).translate((x0 + x1) / 2, 0.35, (z0 + z1) / 2);
    world.add(
      new THREE.Mesh(
        mergeGeometries([
          pl(-70, L + 70, -60, -0.3),
          pl(-70, L + 70, Z + 0.3, Z + 50),
          pl(-70, -0.3, -0.3, Z + 0.3),
          pl(L + 0.3, L + 70, -0.3, Z + 0.3),
        ]),
        mat(W_V, DECK_F),
      ),
    );
    const curb = std(0x8fb4bc, 0.3);
    for (const [x, z, w, d] of [
      [L / 2, -0.16, L + 0.6, 0.3],
      [L / 2, Z + 0.16, L + 0.6, 0.3],
      [-0.16, Z / 2, 0.3, Z],
      [L + 0.16, Z / 2, 0.3, Z],
    ]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, 0.62, d), curb);
      m.position.set(x, 0.09, z);
      world.add(m);
    }
    // ropes: one float every half meter, bobbing on the simulated surface
    const gap = 0.25,
      n = Math.floor(L / gap),
      ic = n * (laneCount - 1),
      cg = tube([-0.125, -0.1, -0.098, -0.07, 0, 0.07, 0.098, 0.1, 0.125], 8, (x, a) => {
        const q = Math.abs(x),
          r = q > 0.099 ? 0.018 : q > 0.09 ? 0.062 : q > 0.05 ? 0.078 : 0.07;
        return [x, Math.cos(a) * r, Math.sin(a) * r];
      }),
      ig = new THREE.InstancedBufferGeometry();
    ig.index = cg.index;
    ig.attributes.position = cg.attributes.position;
    ig.attributes.normal = cg.attributes.normal;
    const at = new Float32Array(ic * 2);
    let i = 0;
    for (let r = 1; r < laneCount; r++) for (let k = 0; k < n; k++) at.set([(k + 0.5) * gap, r], i++ * 2);
    ig.setAttribute('a', new THREE.InstancedBufferAttribute(at, 2));
    ig.instanceCount = ic;
    ropes = new THREE.Mesh(
      ig,
      mat(
        `uniform sampler2D uH;uniform vec2 uP;uniform float E[${MAX}];attribute vec2 a;varying vec3 vN,w;varying float ax;void main(){float z=E[int(a.y+.5)];vec3 p=position+vec3(a.x,0.,z);p.y+=.03+texture2D(uH,vec2(a.x,z+.35)/uP).r*.35;vN=normal;w=p;ax=a.x;gl_Position=projectionMatrix*viewMatrix*vec4(p,1.);}`,
        COMMON +
          `varying vec3 vN,w;varying float ax;void main(){float f=(ax-1.9)/(uP.x-2.9)*4.,m=abs(f-floor(f+.5))*(uP.x-2.9)*.25;vec3 b=f>.5&&f<3.5&&m<.4?vec3(.62,.72,.90):f>3.7?vec3(.20,.24,.62):mod(ax,2.)<1.?vec3(.035,.13,.23):vec3(.05,.19,.31);vec3 l=normalize(vec3(-.35,.85,-.4));float df=max(dot(vN,l),0.);vec3 v=normalize(cameraPosition-w);float sp=pow(max(dot(vN,normalize(l+v)),0.),40.);vec3 c=b*(.16+.62*df)+b*vec3(.05,.42,.45)*max(-vN.y,0.)+vec3(.16)*sp*(1.-smoothstep(14.,40.,length(w-cameraPosition)));if(cameraPosition.y<0.)c=body(b*vec3(.12,.36,.4),length(w-cameraPosition));gl_FragColor=vec4(c,1.);}`,
      ),
    );
    ropes.frustumCulled = false;
    world.add(ropes);
    // ribbon
    const x0 = -P.dl,
      x1 = L + P.dr,
      h = 2.1;
    ribW = x1 - x0;
    rib.height = 112;
    rib.width = Math.min(4096, Math.round((112 * ribW) / h));
    ribT.dispose();
    u.uR.value.set(x0, x1, -1.6, h);
    ribMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(ribW, h).translate((x0 + x1) / 2, 0.75 + h / 2, -1.6),
      mat(
        `varying vec2 q;void main(){q=uv;gl_Position=projectionMatrix*viewMatrix*vec4(position,1.);}`,
        COMMON +
          `varying vec2 q;void main(){vec3 c=texture2D(uRib,vec2(q.x+uRibShift,q.y)).rgb;vec2 d=fract(vec2(q.x*${(ribW * 22).toFixed(1)},q.y*${(h * 22).toFixed(1)}))-.5;c*=1.25-1.1*dot(d,d);gl_FragColor=vec4(c*1.7+vec3(.002,.006,.009),1.);}`,
      ),
    );
    world.add(ribMesh);
    const back = new THREE.Mesh(new THREE.BoxGeometry(ribW + 0.5, h + 0.4, 0.3), std(0x0b1114, 0.4, 0.6));
    back.position.set((x0 + x1) / 2, 0.75 + h / 2, -1.8);
    world.add(back);
    // the hall around the pool: lamps overhead, seats on two sides
    const lg = [],
      tg = [];
    for (let x = -10.5; x < L + 16; x += 7)
      for (let z = -9.75; z < Z + 14; z += 6.5) {
        lg.push(new THREE.BoxGeometry(5, 0.12, 0.42).translate(x, 11, z));
        tg.push(new THREE.BoxGeometry(7, 0.3, 0.12).translate(x, 11.35, z));
      }
    for (let x = -14; x < L + 20; x += 7) tg.push(new THREE.BoxGeometry(0.25, 0.5, Z + 26).translate(x, 11.8, Z / 2));
    lamps = new THREE.Group();
    const lm = new THREE.Mesh(mergeGeometries(lg), new THREE.MeshBasicMaterial({ color: new THREE.Color(2.6, 3.2, 3.5) })),
      tm = new THREE.Mesh(mergeGeometries(tg), std(0x1a262b, 0.6, 0.4));
    const wg = [],
      xw = -P.dl - 9;
    for (let z = -18; z < Z + 22; z += 3.1) wg.push(new THREE.BoxGeometry(0.08, 6.4, 0.09).translate(xw + 0.2, 4.2, z));
    const wl = new THREE.Mesh(mergeGeometries(wg), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.1, 0.52, 0.6) })),
      ww = new THREE.Mesh(new THREE.BoxGeometry(0.3, 13, Z + 60), std(0x0f1a1f, 0.55, 0.2));
    ww.position.set(xw, 6.4, Z / 2);
    lamps.add(lm, tm, wl, ww);
    world.add(lamps);
    // the seats: one stand behind the finish, one behind the board
    const step = [],
      lip = [],
      stepAt = (x, y, z, w, d) => {
        step.push(new THREE.BoxGeometry(w, y + 0.1, d).translate(x, (y - 0.1) / 2, z));
      };
    for (let k = 0; k < P.re; k++) {
      const [x, y] = endRow(k);
      stepAt(x + 0.1, y, Z / 2, 0.88, Z);
      step.push(new THREE.BoxGeometry(0.34, 0.1, Z).translate(x + 0.12, y + 0.4, Z / 2));
      lip.push(new THREE.BoxGeometry(0.03, 0.03, Z).translate(x - 0.34, y + 0.01, Z / 2));
    }
    for (let k = 0; k < P.rf; k++) {
      const [z, y] = farRow(k);
      stepAt((x0 + x1) / 2, y, z - 0.1, ribW, 0.92);
      step.push(new THREE.BoxGeometry(ribW, 0.1, 0.34).translate((x0 + x1) / 2, y + 0.4, z - 0.12));
      lip.push(new THREE.BoxGeometry(ribW, 0.03, 0.03).translate((x0 + x1) / 2, y + 0.01, z + 0.36));
    }
    world.add(new THREE.Mesh(mergeGeometries(step), std(0x121b20, 0.75)));
    world.add(new THREE.Mesh(mergeGeometries(lip), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.035, 0.13, 0.15) })));
    dayOn.value.z = ribW / Math.floor(ribW / 0.62);
    dayWas = null;
    // underwater light shafts
    const sg = [];
    for (let k = 0; k < 16; k++)
      sg.push(
        new THREE.PlaneGeometry(5 + (k % 3) * 2, 3.6, 1, 1)
          .rotateY(0.5 + k * 0.37)
          .translate(((k * 0.618) % 1) * L, -1.7, ((k * 0.381) % 1) * Z),
      );
    shafts = new THREE.Mesh(
      mergeGeometries(sg),
      mat(
        'varying vec2 q;varying vec3 w;void main(){q=uv;vec3 p=position;p.x+=(q.y-.5)*1.6;w=p;gl_Position=projectionMatrix*viewMatrix*vec4(p,1.);}',
        COMMON +
          'varying vec2 q;varying vec3 w;void main(){float a=noise(vec2(q.x*7.+uT*.2+w.z,uT*.25))*noise(vec2(q.x*17.-uT*.15,3.));a*=q.y*q.y*smoothstep(0.,.25,q.x)*smoothstep(1.,.75,q.x);float d=length(w-cameraPosition);gl_FragColor=vec4(vec3(.22,.75,.8)*a*.55*exp(-d*.06)*smoothstep(1.,4.,d),1.);}',
        { t: 1, side: THREE.DoubleSide },
      ),
    );
    world.add(shafts);
    // words painted on the near deck
    const small = L < 35,
      s = small ? 2.1 : 1.65,
      z = Z + 1.55;
    paint(small ? 'Waiting' : 'Queued', -P.dl + 0.2, z, s);
    if (!small) paint('Holding', -0.5, z, s, 'right');
    paint(small ? 'Running' : 'Running: distance swum is time done', 0.6, z, s);
    paint(small ? 'Done' : 'Finished', L + 0.9, z, s);
  }

  /* camera */
  const PI0 = () => (W < 640 ? 1.08 : W / H < 1.15 ? 1.06 : 0.66);
  let shot = 'stands',
    W = 1,
    H = 1,
    head = 100,
    foot = 0,
    focus = 20,
    sweep = 0,
    yaw = 0,
    pitch = 0.66,
    hero = null,
    fitKey = '',
    fitted = null;
  const pos = V(20, 2, 30),
    tar = V(25, 0, 20),
    gp = V(),
    gt = V(),
    par = { x: 0, y: 0, sx: 0, sy: 0 };
  let fov = 30,
    gf = 30,
    last = null,
    lastX = 0;
  const probe = new THREE.PerspectiveCamera(30, 1, 0.1, 400);
  function fit(pi, ya) {
    const k = [pi.toFixed(3), ya.toFixed(3), W, H, head, foot, P.L].join();
    if (k === fitKey) return fitted;
    fitKey = k;
    const top = 1 - (2 * head) / H,
      bot = (2 * foot) / H - 0.97,
      dir = V(Math.sin(ya) * Math.cos(pi), Math.sin(pi), Math.cos(ya) * Math.cos(pi)),
      t = V(P.L / 2, 0, P.Z / 2);
    let d = 110;
    probe.fov = 22;
    probe.aspect = W / H;
    probe.updateProjectionMatrix();
    const c = [];
    for (const x of [P.nx, P.L + P.dr + 0.5])
      for (const [y, z] of [
        [2.6, -1.6],
        [0, P.Z + 2.7],
      ])
        c.push(V(x, y, z));
    for (const x of [-P.dl, P.L + P.dr]) c.push(V(x, farRow(P.rf - 1)[1] + 0.7, farRow(P.rf - 1)[0]));
    c.push(V(P.L + P.dr, endRow(P.re - 1)[1] + 1, P.Z));
    for (let i = 0; i < 50; i++) {
      probe.position.copy(t).addScaledVector(dir, d);
      probe.up.set(0, 1, 0);
      if (pi > 1.5) probe.up.set(0, 0, -1);
      probe.lookAt(t);
      probe.updateMatrixWorld();
      let a = 9,
        b = -9,
        e = 9,
        f = -9;
      for (const p of c) {
        _a.copy(p).project(probe);
        a = Math.min(a, _a.x);
        b = Math.max(b, _a.x);
        e = Math.min(e, _a.y);
        f = Math.max(f, _a.y);
      }
      const hh = d * Math.tan((11 * Math.PI) / 180),
        r = V(1, 0, 0).applyQuaternion(probe.quaternion),
        uu = V(0, 1, 0).applyQuaternion(probe.quaternion);
      uu.y = 0;
      uu.normalize();
      t.addScaledVector(r, ((a + b) / 2) * hh * probe.aspect * 0.8);
      t.addScaledVector(uu, ((((e + f) / 2 - (top + bot) / 2) * hh) / Math.max(0.3, Math.sin(pi))) * 0.8);
      d *= 1 + (Math.max((b - a) / 1.97, (f - e) / (top - bot)) - 1) * 0.7;
    }
    return (fitted = { pos: t.clone().addScaledVector(dir, d), tar: t.clone() });
  }
  function aim(t, dt) {
    par.sx = mix(par.sx, par.x, 0.05);
    par.sy = mix(par.sy, par.y, 0.05);
    if (shot === 'start') {
      gf = 46;
      gp.set(5.6 + Math.sin(t * 0.13) * 0.8 + yaw * 4, 1.75 + par.sy * -0.3, clamp(focus + 8, 3, P.Z + 1.5));
      gt.set(-1.4, 0.75, focus - 5);
    } else if (shot === 'sweep') {
      gf = 38;
      sweep = Math.min(1, sweep + Math.max(0, dt) / 11);
      const e = sweep * sweep * (3 - 2 * sweep),
        z = mix(P.Z * 0.16, P.Z * 0.8, e);
      gp.set(mix(P.L * 0.62, P.L * 0.22, e), 12.5, z + 15);
      gt.set(mix(P.L * 0.52, P.L * 0.36, e), 0, z - 1);
    } else if (shot === 'finish') {
      gf = 44;
      gp.set(P.L - 8.2 + Math.sin(t * 0.13) * 0.7 + yaw * 4, 1.7, clamp(focus + 3.6, 1, P.Z - 0.6));
      gt.set(P.L + 1.2, 0.35, focus - 2.2);
    } else if ((shot === 'swim' || shot === 'under') && hero) {
      const s = (hero.sc || 1) * clamp(1.15 / (W / H), 1, 1.55),
        x = hero.x,
        z = hero.z,
        o = still ? 0 : Math.sin(t * 0.22);
      gf = shot === 'under' ? 58 : 42;
      if (shot === 'swim') {
        const a = (z > P.Z - 3.2 * s ? -1 : 1) * (0.75 + yaw + o * 0.16);
        gp.set(x + Math.cos(a) * 5.4 * s, 1.3 + Math.max(0, pitch - 0.55) * 2.6, z + Math.sin(a) * 5.6 * s);
        gt.set(x - 0.7 * s, 0.1, z - 0.1);
      } else {
        const a = 0.95 + yaw + o * 0.22;
        gp.set(clamp(x + Math.cos(a) * 3.6 * s, 0.4, P.L - 0.4), -1.35, clamp(z + Math.sin(a) * 3.4 * s, 0.4, P.Z - 0.4));
        gt.set(x - 0.5 * s, -0.05, z);
      }
    } else {
      const f = fit(shot === 'top' ? 1.5 : pitch, shot === 'top' ? 0 : yaw);
      gp.copy(f.pos);
      gt.copy(f.tar);
      gf = 22;
      if (!still && shot !== 'top') {
        gp.x += par.sx * 2.6 + Math.sin(t * 0.16) * 0.7;
        gp.y += par.sy * -1.4;
      }
    }
    if (hero && hero === last && (shot === 'swim' || shot === 'under')) {
      const m = clamp(hero.x - lastX, -0.5, 0.5);
      pos.x += m;
      tar.x += m;
    }
    last = hero;
    lastX = hero?.x || 0;
    const k = still || dt < 0 ? 1 : 1 - Math.exp(-dt * (shot === 'swim' || shot === 'under' ? 2.6 : 1.9));
    pos.lerp(gp, k);
    tar.lerp(gt, k);
    fov = mix(fov, gf, k);
    cam.position.copy(pos);
    cam.up.set(0, 1, 0);
    cam.fov = fov;
    cam.lookAt(tar);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
  }

  /* post */
  let composer,
    bloom,
    pr = 1;
  const sub = new THREE.WebGLRenderTarget(2, 2, { type: THREE.HalfFloatType }),
    noC = new THREE.Color(0);
  function submerged() {
    const bk = scene.background;
    scene.background = null;
    scene.overrideMaterial = wet;
    cam.layers.set(1);
    renderer.setClearColor(noC, 0);
    renderer.setRenderTarget(sub);
    renderer.clear();
    renderer.render(scene, cam);
    renderer.setRenderTarget(null);
    cam.layers.set(0);
    scene.overrideMaterial = null;
    scene.background = bk;
  }
  function targets() {
    composer?.dispose();
    const r = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: pr > 1.3 ? 2 : 4 });
    composer = new EffectComposer(renderer, r);
    composer.addPass(new RenderPass(scene, cam));
    bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.3, 0.5, 1.1);
    const hp = bloom.materialHighPassFilter;
    hp.fragmentShader = hp.fragmentShader.replace(
      /vec4 texel = texture2D\(\s*tDiffuse,\s*vUv\s*\);/,
      'vec4 texel=texture2D(tDiffuse,vUv);if(!(texel.r>=0.&&texel.r<1e4&&texel.g>=0.&&texel.g<1e4&&texel.b>=0.&&texel.b<1e4))texel=vec4(0.,0.,0.,1.);texel.rgb=min(texel.rgb,vec3(3.5));',
    );
    hp.needsUpdate = true;
    composer.addPass(bloom);
    composer.addPass(new OutputPass());
    composer.setPixelRatio(pr);
    composer.setSize(W, H);
    u.uRes.value.set(Math.floor(W * pr), Math.floor(H * pr));
    sub.setSize(Math.max(2, Math.round(W * pr * 0.7)), Math.max(2, Math.round(H * pr * 0.7)));
    u.uSub.value = sub.texture;
    bloom.setSize(W * pr * 0.5, H * pr * 0.5);
  }
  function resize(w, h, headPx, footPx = 0) {
    W = w;
    H = h;
    head = headPx;
    foot = footPx;
    const small = w < 640;
    Object.assign(
      P,
      small
        ? { L: 22, Z: 61, dl: 7.6, dr: 5.6, nx: -14.6, re: 4, rf: 4 }
        : w < 1000
          ? { L: 36, Z: W / H < 1.15 ? 56 : 46, dl: 12.5, dr: 8.7, nx: -18.8, re: 7, rf: 6 }
          : { L: 43, Z: 45, dl: 13.5, dr: 10.4, nx: -18.6, re: 9, rf: 7 },
    );
    pr = Math.min(devicePixelRatio || 1, 1.6);
    renderer.setPixelRatio(pr);
    renderer.setSize(w, h, false);
    cam.aspect = w / h;
    fitKey = '';
    pitch = PI0();
    build();
    targets();
  }
  let slow = 0.016,
    wait = 90,
    was = 0,
    done = false;
  function pace(dt) {
    // drop resolution on a slow GPU; put it back if that was not the reason
    if (still || done || !dt) return;
    slow = mix(slow, dt, 0.05);
    if (--wait > 0) return;
    const set = (v) => {
      pr = v;
      renderer.setPixelRatio(pr);
      renderer.setSize(W, H, false);
      targets();
      wait = 90;
    };
    if (was && slow > was.t * 0.88) {
      set(was.pr);
      done = true;
      return;
    }
    if (slow > 0.026 && pr > 0.8) {
      was = { t: slow, pr };
      set(Math.max(0.8, pr * 0.78));
    } else was = 0;
  }

  /* one swimmer */
  const M = new THREE.Matrix4(),
    R = new THREE.Quaternion(),
    Eu = new THREE.Euler(),
    S3 = V(),
    C = new THREE.Color(),
    X = new THREE.Matrix4(),
    Hm = new THREE.Matrix4(),
    K = new THREE.Color(),
    SK = new THREE.Color(),
    SU = new THREE.Color();
  let li = 0,
    ti = 0,
    pi = 0,
    bi2 = 0,
    su = 0,
    ds = 0,
    fr = 1,
    cu = 0;
  const lput = (a, b, r, c) => {
    X.multiplyMatrices(M, bone(a, b, r));
    limbs.setMatrixAt(li, X);
    limbs.setColorAt(li++, c);
  };
  const pput = (a, dx, dy, dz, l, w, h, c) => {
    _d.set(dx, dy, dz).normalize();
    _q.setFromUnitVectors(_x, _d);
    _s.set(l, h, w);
    X.multiplyMatrices(M, _m.compose(a, _q, _s));
    paddles.setMatrixAt(pi, X);
    paddles.setColorAt(pi++, c);
  };
  const sh = V(),
    el = V(),
    ha = V(),
    hp = V(),
    kn = V(),
    ft = V(),
    tv = V(),
    mv = (o, x, y, z, k) => {
      if (k > 0) o.lerp(tv.set(x, y, z), k);
    };
  function swimmer(v, dim) {
    const cy = cam.position.y,
      far = clamp((cy - 5) / 14, 0, 1),
      s = v.sc * mix(1, 1.22, far), // a little larger than life from the stands
      id = v.j.id % 997,
      dive = v.dv < 1,
      q = v.dv;
    const vx = ds > 1e-4 && v.lx != null ? clamp((v.x - v.lx) / ds, 0, 60) : (v.vx ?? 2);
    v.lx = v.x;
    v.vx = ds > 1e-4 ? mix(v.vx ?? vx, vx, 0.06) : (v.vx ?? 2); // arms turn as fast as the swimmer moves
    const go = v.vx + cu;
    v.w = (v.w ?? id % 63) + ds * clamp((go / (2.1 * s)) * 6.283 * (cu ? 0.86 + (id % 29) / 100 : 1), 1.7, 8.5);
    v.tr = still ? (v.late ? 1 : 0) : mix(v.tr ?? (v.late ? 1 : 0), v.late ? 1 : 0, Math.min(1, ds * 1.6));
    const w = v.w,
      tr = v.tr,
      wt = v.w * 0.8;
    let y = (cy < 0 ? -0.13 : mix(0.0, 0.12, far)) * s + Math.sin(w * 2) * 0.015,
      pt = 0.02,
      x = v.x + (dive || still ? 0 : Math.sin(w * 2) * 0.05 * s);
    if (dive) {
      y = 0.05 * s + (1 - q) * 0.75 + Math.sin(q * 3.14) * 1.15 * s;
      pt = mix(0.55, -0.75, q);
    }
    pt = mix(pt, 1.22, tr);
    y = mix(y, -0.22 * s + Math.sin(wt) * 0.03, tr);
    const roll = dive ? 0 : Math.sin(w) * 0.46 * (1 - tr);
    Eu.set(roll, 0, pt, 'ZXY');
    M.compose(_a.set(x, y, v.z), R.setFromEuler(Eu), S3.set(s, s, s));
    K.copy(KC[v.j.kind]).multiplyScalar(dim);
    SK.copy(TONE[id % 8]).multiplyScalar(dim);
    SU.copy(KC[v.j.kind]).multiplyScalar(mix(0.62, 0.95, far) * dim);
    X.multiplyMatrices(M, _m.makeTranslation(-0.4, 0, 0));
    torsos.setMatrixAt(ti, X);
    torsos.setColorAt(ti, SK);
    const one = id % 5 < 2;
    if (one) {
      suits.setMatrixAt(su, X);
      suits.setColorAt(su++, SU);
    } else {
      briefs.setMatrixAt(bi2, X);
      briefs.setColorAt(bi2++, SU);
    }
    const turn = (((w / 6.283 + 0.25) % 3) + 3) % 3,
      br = turn < 0.5 ? Math.sin(turn * 6.283) * 1.0 : 0; // a breath to the side every third stroke
    Hm.makeRotationFromEuler(Eu.set(dive ? 0 : (-roll * 0.8 + br) * (1 - tr), 0, mix(dive ? -0.25 : 0.1, -0.95, tr))).setPosition(
      0.452,
      0.0,
      0,
    );
    X.multiplyMatrices(M, Hm);
    faces.setMatrixAt(ti, X);
    faces.setColorAt(ti, SK);
    caps.setMatrixAt(ti, X);
    caps.setColorAt(ti, K);
    goggles.setMatrixAt(ti, X);
    goggles.setColorAt(ti, C.setRGB(0.012 * dim, 0.018 * dim, 0.03 * dim));
    const g0 = (v.hot ? 2.1 : 1) * mix(0.3, 1, far);
    trails.setMatrixAt(ti, _m.makeScale(Math.max(0.01, x - 0.2 * s), 1, (v.hot ? 0.8 : mix(0.5, 0.62, far)) * s).setPosition(0, 0.07, v.z));
    trails.setColorAt(
      ti,
      C.copy(K)
        .multiplyScalar(0.46 * g0 * (1 - tr * 0.6))
        .lerp(SU, 0.0),
    );
    halos.setMatrixAt(ti, _m.makeScale(4.6 * s, 1, 2.6 * s).setPosition(x - 2.5 * s, 0.075, v.z));
    halos.setColorAt(
      ti,
      C.setRGB(0.01 * dim, 0.03 * dim, 0.05 * dim)
        .add(K.multiplyScalar(0.34))
        .multiplyScalar(mix(0.2, 1, far)),
    );
    ti++;
    const near = Math.abs(x - cam.position.x) + Math.abs(v.z - cam.position.z) < 16;
    const fo = dim * fr * clamp(go / (1.6 * s), 0.18, 1);
    for (const g of [-1, 1]) {
      const a = dive ? 0 : -w + (g > 0 ? Math.PI : 0),
        up = Math.sin(a) > 0;
      sh.set(0.17, 0.015, g * 0.185);
      if (dive) {
        el.set(0.5, 0.05, g * 0.12);
        ha.set(0.8, 0.04, g * 0.03);
      } else {
        const ca = Math.cos(a),
          sa = Math.sin(a);
        el.set(0.17 + ca * 0.3, 0.015 + sa * (up ? 0.34 : 0.22), g * (0.21 + (up ? 0.13 : 0.05)));
        ha.set(0.17 + ca * 0.62 + (up ? 0.05 : -0.03), 0.015 + sa * (up ? 0.2 : 0.55), g * (0.18 + (up ? 0.17 : -0.03)));
        mv(el, -0.02, -0.1, g * 0.42, tr);
        mv(ha, 0.02 + Math.cos(wt * 2) * 0.05, -0.26, g * (0.52 + Math.sin(wt * 2 + g) * 0.16), tr);
      }
      lput(sh, el, 0.058, SK);
      lput(el, ha, 0.046, SK);
      pput(ha, ha.x - el.x, ha.y - el.y, ha.z - el.z, 0.19, 0.09, 0.035, SK);
      const k = dive ? 0 : Math.sin(w * 3 + (g > 0 ? Math.PI : 0));
      hp.set(-0.32, 0, g * 0.092);
      kn.set(-0.72, k * 0.085, g * 0.095);
      ft.set(-1.16, k * 0.19 - 0.02, g * 0.075);
      mv(kn, -0.6, -0.24 + Math.sin(wt * 2 + g * 1.5) * 0.06, g * 0.24, tr);
      mv(ft, -0.98, 0.02 + Math.sin(wt * 2 + g * 1.5) * 0.14, g * (0.2 + Math.cos(wt * 2 + g * 1.5) * 0.14), tr);
      lput(hp, kn, 0.088, one ? SK : SU);
      lput(kn, ft, 0.056, SK);
      pput(ft, mix(-1, -0.6, tr), mix(k * 0.35 - 0.12, -0.7, tr), 0, 0.23, 0.085, 0.05, SK);
      if (!dive && !still) {
        const sa = Math.sin(a),
          ca = Math.cos(a);
        if (sa < 0 && ca > 0.55 && tr < 0.5) {
          splat(x + 0.8 * s, v.z + g * 0.2 * s, 0.32 * s, -0.1 * dim * fr, 0.07 * fo);
          if (cy < 0 && near && Math.random() < 0.55 * fr) bubble(x + 0.8 * s, -0.18, v.z + g * 0.2 * s, 1);
        }
      }
    }
    if (!dive) {
      splat(x + 0.22 * s, v.z, 0.36 * s, 0, 0, 0.42 * dim);
      splat(x - 0.35 * s, v.z, 0.33 * s, 0, 0, 0.36 * dim);
      splat(x - 0.9 * s, v.z, 0.26 * s, 0, 0, 0.24 * dim);
      if (!still) {
        const e = 1 - tr * 0.7;
        splat(x - 1.15 * s, v.z + Math.sin(w * 3) * 0.1 * s, 0.34 * s, 0.085 * Math.sin(w * 3) * dim * e * fr, 0.085 * fo * e);
        splat(x + 0.45 * s, v.z, 0.4 * s, 0.02 * dim * e * fr, 0);
        if (cy < 0 && near) {
          if (Math.random() < 0.35 * fr) bubble(x - 1.1 * s, -0.1, v.z, 1);
          if (turn > 0.6 && Math.random() < 0.3 * fr) bubble(x + 0.55 * s, -0.22, v.z, 1);
        } else if (cy < 7 && near && tr < 0.3 && Math.random() < 0.5 * fr) {
          const k = di++ % DN;
          dp.set([x - 1.15 * s, 0.06, v.z + (Math.random() - 0.5) * 0.2], k * 3);
          dv.set([-0.4 - Math.random() * 0.6, 0.7 + Math.random() * 1.2, (Math.random() - 0.5) * 0.8], k * 3);
          dl[k] = 0.35 + Math.random() * 0.25;
        }
      }
    }
  }

  const spot = { x: 0, z: 0, r: 2, on: 0, w: 0 };
  let sx = null,
    sz = 0;
  // `current`: how fast the water runs against the swimmers, in meters a second. In
  // real time a ten-minute job covers the pool in ten minutes, far too slow to see,
  // so live swimmers work against a current instead of floating.
  function frame(t, dt, model, anim = t, rate = 1, current = 0) {
    cu = current;
    pace(dt);
    aim(t, dt);
    ds = dt * rate;
    fr = rate;
    wake = Math.max(0, wake - dt);
    const sk = still || sx == null ? 1 : 1 - Math.exp(-dt * 5);
    sx = mix(sx ?? spot.x, spot.x, sk);
    sz = mix(sz, spot.z, sk);
    spot.w = mix(spot.w, spot.on, still ? 1 : 1 - Math.exp(-dt * 4));
    u.uS.value.set(sx, sz, spot.r, spot.w * (cam.position.y > 9 ? 1 : 0.5));
    u.uT.value = anim;
    const n = model.lanes.length;
    u.ne.value = n + 1;
    model.lanes.forEach((L, i) => {
      u.E.value[i] = L.z;
      u.Lit.value[i] = L.lit;
    });
    u.E.value[n] = P.Z;
    for (let i = 0, k = 0; i < LN; i++) {
      const z = ((i + 0.5) / LN) * P.Z;
      while (k < n - 1 && z >= u.E.value[k + 1]) k++;
      ld[i * 4] = u.E.value[k];
      ld[i * 4 + 1] = u.E.value[k + 1];
      ld[i * 4 + 2] = u.Lit.value[k];
    }
    lt.needsUpdate = true;
    li = ti = pi = bi2 = su = 0;
    let cr = 0,
      rd = 0;
    for (const v of model.views) {
      const dim = v.on ? 1 : 0.13;
      if (v.k >= 3) {
        if (ti < SWIM) swimmer(v, dim);
      } else {
        const s = v.sc * Math.min(1, v.a + 0.01),
          b = still ? 0 : Math.sin(anim * 1.3 + (v.j.id % 17)) * 0.012,
          sway = still ? 0 : Math.sin(anim * 0.7 + (v.j.id % 11)) * 0.1;
        if (v.k === 2) {
          ready.setMatrixAt(rd, _m.compose(_a.set(v.x, v.y + b * 2, v.z), R.setFromEuler(Eu.set(0, sway * 0.3, 0)), S3.set(s, s, s)));
          ready.who(rd, v.j);
          ready.setColorAt(rd++, C.setRGB(0.66 * dim, 0.7 * dim, 1.15 * dim));
        } else if (cr < 700) {
          const o = v.old;
          deck.setMatrixAt(
            cr,
            _m.compose(_a.set(v.x, v.y, v.z), R.setFromEuler(Eu.set(0, sway + ((v.j.id % 9) - 4) * 0.09, 0)), S3.set(s, s * (1 + b), s)),
          );
          deck.who(cr, v.j);
          deck.setColorAt(cr++, C.setRGB(mix(0.3, 1.05, o) * dim, mix(0.4, 1.12, o) * dim, mix(0.46, 1.16, o) * dim));
        }
      }
    }
    model.lanes.forEach((L, i) => {
      const c = L.z + L.h / 2,
        w = Math.max(0.6, L.h - 0.55);
      blocks.setMatrixAt(i, _m.compose(_a.set(-1.15, 0.62, c), R.setFromEuler(Eu.set(0, 0, -0.13)), S3.set(1.5, 0.42, w)));
      blocks.setColorAt(i, L.b.length ? C.setRGB(0.34, 0.37, 0.72) : C.setRGB(0.2, 0.27, 0.3));
      const f = L.flash,
        k = L.fr === 'f' ? [3.2, 0.5, 0.35] : L.fr === 'c' ? [0.5, 0.62, 0.66] : [0.7, 2.8, 2.8];
      pads.setMatrixAt(i, _m.compose(_a.set(P.L + 0.42, 0.55, c), R.identity(), S3.set(0.16, 0.5, w)));
      pads.setColorAt(i, C.setRGB(0.03 + k[0] * f, 0.06 + k[1] * f, 0.07 + k[2] * f));
      const bf = f * f;
      beams.setMatrixAt(i, _m.compose(_a.set(P.L + 0.5, 0.3, c), R.identity(), S3.set(1, 5.5, w)));
      beams.setColorAt(i, C.setRGB(k[0] * bf * 0.22, k[1] * bf * 0.22, k[2] * bf * 0.22));
    });
    let en = 0;
    for (const f of model.fans)
      if (en < 900 && f.a > 0.02)
        ending.put(en++, f.x, f.y, f.z, Math.PI, 0.98 * f.a * (f.big ?? 1), f.j.id % 997, shirtOf(f.j.r, f.j.id % 997), KC[f.j.kind], f.up, f.dn, f.lum);
    ending.sent(en);
    if (model.day !== dayWas) {
      dayWas = model.day;
      let i = 0;
      for (const c of dayWas)
        for (let k = 0; k < c.who.length && k < P.rf; k++)
          if (i < 1000) {
            const [z, y] = farRow(k),
              id = ((c.id * 31 + k * 101) % 997) + 1;
            daily.put(i++, c.x + (((id * 17) % 9) - 4) * 0.012, y, z, -Math.PI / 2, 0.98, id, shirtOf(c.who[k], id), HAIR[id % 5], c.up || 0, c.who[k] === 'f' ? 0.9 : 0, c.lum);
          }
      daily.sent(i);
    }
    waveAt += ds;
    wave.value.set(-P.dl - 5 + waveAt * 17, waveAt < 6 ? 1 : 0, 0);
    dayOn.value.y = mix(dayOn.value.y, model.col == null ? 0 : 1, still ? 1 : 1 - Math.exp(-dt * 12));
    if (model.col != null) dayOn.value.x = model.col;
    limbs.count = li;
    paddles.count = pi;
    briefs.count = bi2;
    suits.count = su;
    torsos.count = faces.count = caps.count = goggles.count = trails.count = halos.count = ti;
    beams.count = n;
    deck.sent();
    ready.sent();
    deck.count = cr;
    ready.count = rd;
    blocks.count = pads.count = n;
    for (const o of [
      limbs,
      torsos,
      paddles,
      faces,
      caps,
      goggles,
      briefs,
      suits,
      beams,
      trails,
      halos,
      deck,
      ready,
      blocks,
      pads,
    ]) {
      o.instanceMatrix.needsUpdate = true;
      o.instanceColor.needsUpdate = true;
    }
    for (let i = 0; i < DN; i++)
      if (dl[i] > 0) {
        const e = wake > 0 ? dt : ds;
        dl[i] -= e;
        dv[i * 3 + 1] -= 9.8 * e;
        dp[i * 3] += dv[i * 3] * e;
        dp[i * 3 + 1] += dv[i * 3 + 1] * e;
        dp[i * 3 + 2] += dv[i * 3 + 2] * e;
        if (dp[i * 3 + 1] < 0) dl[i] = 0;
      }
    dg.attributes.position.needsUpdate = dg.attributes.l.needsUpdate = true;
    spray.material.uniforms.k.value = (H * pr) / Math.tan((fov * Math.PI) / 360) / 2;
    const under = cam.position.y < 0;
    bubbles.visible = under;
    if (under) {
      for (let i = 0; i < BN; i++)
        if (bl[i] > 0) {
          bl[i] -= ds;
          bp[i * 3 + 1] += ds * (0.35 + bs[i] * 9);
          bp[i * 3] += Math.sin(anim * 7 + i) * 0.12 * ds;
          if (bp[i * 3 + 1] > -0.03) bl[i] = 0;
        }
      bg.attributes.position.needsUpdate = bg.attributes.l.needsUpdate = bg.attributes.s.needsUpdate = true;
      bubbles.material.uniforms.k.value = spray.material.uniforms.k.value;
    }
    lamps.visible = cam.position.y < 8.5;
    cone.visible = cam.position.y > 9 && shot !== 'top' && spot.w > 0.02;
    u.uRibShift.value *= Math.exp(-dt * 5);
    simulate(still || rate > 0.6 ? 2 : wake > 0 || rate > 0.2 ? 1 : 0);
    if (!under) submerged();
    scene.fog.density = under ? 0.06 : 0;
    shafts.visible = bed.visible = cam.position.y < 0.4;
    trails.visible = halos.visible = !under;
    composer.render(dt);
  }
  const project = (x, y, z) => {
    _b.set(x, y, z).project(cam);
    return [((_b.x + 1) * W) / 2, ((1 - _b.y) * H) / 2, _b.z < 1 ? cam.position.distanceTo(_a.set(x, y, z)) : -1];
  };
  const ray = new THREE.Raycaster(),
    pln = new THREE.Plane(V(0, 1, 0), 0);
  const pick = (sx, sy) => {
    ray.setFromCamera(new THREE.Vector2((sx / W) * 2 - 1, 1 - (sy / H) * 2), cam);
    return ray.ray.intersectPlane(pln, V());
  };
  return {
    P,
    resize,
    frame,
    project,
    pick,
    splash,
    splat,
    endRow,
    farRow,
    wave: () => (waveAt = still ? 9 : 0),
    settled: () => pos.distanceTo(gp) < 5,
    cols: () => Math.floor(ribW / 0.62),
    ribbon,
    ribW: () => ribW,
    ribPx: () => rib.width,
    slide: (w) => {
      u.uRibShift.value = Math.min(0.45, u.uRibShift.value + w / rib.width);
    },
    wake(v = 1) {
      wake = Math.max(wake, v);
    },
    spot(x, z, r, on) {
      if (x == null) {
        spot.on = 0;
        return;
      }
      if (sx == null || (Math.abs(x - sx) + Math.abs(z - sz) > 12 && spot.w < 0.05)) {
        sx = x;
        sz = z;
      }
      spot.x = x;
      spot.z = z;
      spot.r = r;
      spot.on = on;
    },
    focus: (z) => (focus = z),
    shot: (s) => {
      shot = s;
      sweep = 0;
      yaw = 0;
      pitch = PI0();
    },
    get name() {
      return shot;
    },
    hero: (v) => (hero = v),
    cut() {
      aim(0, -1);
    },
    look(x, y) {
      par.x = x;
      par.y = y;
    },
    turn(dx, dy) {
      yaw = clamp(yaw - dx * 0.004, -0.42, 0.42);
      pitch = clamp(pitch + dy * 0.004, 0.42, 1.45);
    },
  };
}
