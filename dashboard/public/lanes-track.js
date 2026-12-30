// The 3D track, the pool's other view of the same jobs. lanes.js places everybody in lane
// space: how far along (0 is the start line, P.L the finish) and how far across from the
// inside rail. This file bends that space into an oval. Runners start by the near side's
// left end, go once around against the clock and finish on the far side, in front of the
// stand; the queue waits on the chute behind the start, and whoever has finished walks it
// off around the last bend. World units are roughly meters, y is up.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { TONE, KC, HAIR, SHIRT, lightBoard, calmBloom } from '/lanes-kit.js';
import { people, PEOPLE_V } from '/lanes-people.js';

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z),
  clamp = (v, a, b) => Math.max(a, Math.min(b, v)),
  mix = (a, b, k) => a + (b - a) * k,
  ease = (k) => k * k * (3 - 2 * k),
  PI = Math.PI;
const RUNNERS = 90,
  LN = 1024,
  VEST = KC.map((c) => new THREE.Color(...c.toArray().map((v) => Math.pow(v, 1.55)))), // deeper than the streaks: white light washes them out
  CROWD = Object.fromEntries(Object.entries(SHIRT).map(([k, a]) => [k, a.map((c) => new THREE.Color(...c.toArray().map((v) => Math.pow(v, k === 's' ? 1.3 : 1) * (k === 's' ? 1.25 : 1))))]));

const COMMON = /*glsl*/ `
uniform vec4 uG,uS;uniform vec2 uZ,uRes;uniform vec3 uM[4];uniform float uT,uFl;uniform sampler2D uL;
float hash(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+1.),f.x),f.y);}
vec4 safe(vec3 c){return vec4(c.r>=0.&&c.r<1e4&&c.g>=0.&&c.g<1e4&&c.b>=0.&&c.b<1e4?min(c,vec3(7.)):vec3(0.),1.);}
float fl(int i,vec3 w,vec3 N){vec3 l=uM[i]-w;float d=dot(l,l);return max(dot(N,l)*inversesqrt(d),0.)*1050./(500.+d);}
float hot(vec3 w){vec2 q=w.xz-uS.xy;return uS.w*exp(-dot(q,q)/(uS.z*uS.z*.8));}
vec2 way(float a,float c){float r=uG.y+c,s=uG.x,b=3.14159265*uG.z;
  if(a<2.*s)return vec2(a-s,r);if(a<2.*s+b){float t=(a-2.*s)/uG.z;return vec2(s+r*sin(t),r*cos(t));}
  if(a<uG.w)return vec2(s-(a-2.*s-b),-r);float t=(a-uG.w)/uG.z;return vec2(-s-r*sin(t),-r*cos(t));}
`;
const FLAT_V = /*glsl*/ `varying vec3 w;void main(){w=position;gl_Position=projectionMatrix*viewMatrix*vec4(position,1.);}`;
const GROUND_F =
  COMMON +
  /*glsl*/ `varying vec3 w;uniform sampler2D uSh,uRef;uniform mat4 uRM;
float bar(float d,float h,float px){return smoothstep(h+px,h-px*.4,abs(d))*min(1.,h*2./px+.25);}
void main(){vec2 p=w.xz;vec3 vd=w-cameraPosition;float dc=length(vd),px=dc*uRes.x*.62;vd/=dc;px*=1.+.6*(1.-abs(vd.y));
  float S=uG.x,R0=uG.y,Rm=uG.z,L=uG.w,Z=uZ.x,ax=abs(p.x)-S,r=ax>0.?length(vec2(ax,p.y)):abs(p.y),c=r-R0,a,dim=1.;
  bool near=p.y>0.;
  if(ax<=0.)a=near?p.x+S:L-(p.x+S);else if(p.x>0.)a=2.*S+atan(ax,p.y)*Rm;else a=L+atan(ax,-p.y)*Rm;
  float cc=p.y-R0;bool chute=p.x<-S&&cc>-.12&&cc<Z+.12&&p.x>-S-uZ.y-.4;
  if(chute){a=p.x+S;c=cc;}else if(p.x<-S&&near)dim=.42;
  else if(p.x<-S)dim=mix(1.,.6,smoothstep(.6,1.3,atan(ax,-p.y)));
  float on=smoothstep(-px,px,c)*smoothstep(-px,px,Z-c);
  vec4 la=texture2D(uL,vec2(clamp(c/Z,0.,.9995),.5));float lit=la.z,edge=min(c-la.x,la.y-c);
  /* the surface: dark rubber that runs backwards under a live race */
  float run=smoothstep(.7,1.,lit)*step(0.,a)*step(a,L);vec2 g=vec2(a+uFl*run,c);
  float fine=1./(1.+dc*.03),gr=noise(g*vec2(7.,11.))*.5+noise(g*vec2(23.,31.))*.5,sp=hash(floor(g*42.));
  vec3 tr=mix(vec3(.021,.025,.041),vec3(.032,.040,.068),lit)*(.84+.34*gr+(sp>.93?.24:0.)*fine);
  tr*=1.+run*.34*(noise(vec2(g.x*.55,c*7.))-.45);
  float edges=max(bar(edge,.035,px),max(bar(c,.05,px),bar(c-Z,.05,px)));
  float q=(a-1.9)/(L-2.9)*4.,qm=abs(q-floor(q+.5))*(L-2.9)*.25;
  float tick=q>.5&&q<3.5?bar(qm,.05,px)*.55*smoothstep(.25,.6,abs(fract((c-la.x)/max(.01,la.y-la.x))-.5)*2.):0.;
  float start=bar(a,.07,px),fin=a>L*.5?max(bar(a-L,.09,px),bar(a-L-.45,.03,px)):0.;
  float chk=a>L*.5?step(.03,a-L+.42)*step(a-L,.0)*step(.5,fract(floor((a-L)/.21)*.5+floor(c/.24)*.5)):0.;
  if(!chute)start*=step(-.01,a);
  tr+=vec3(.34,.38,.50)*(edges*mix(.34,.6,lit)+start*.9+tick*.8+fin*.9+chk*.32*step(dc,60.))*dim;
  vec3 fc=la.w>0.?vec3(.25,1.5,1.45):vec3(1.9,.24,.17);
  tr+=fc*abs(la.w)*exp(-abs(a-L)*.55)*.5;
  tr*=mix(1.,.62,1.-dim);
  /* the grass */
  float st=step(.5,fract(p.x/5.2+.25)),bl=noise(p*vec2(9.,9.))*.5+noise(p*vec2(31.,27.))*.5*fine+.25;
  vec3 gs=mix(vec3(.0065,.030,.027),vec3(.0095,.043,.036),st)*(.6+.75*bl);
  vec2 f=abs(p)-vec2(S+R0*.32,R0*.70);float pit=max(f.x,f.y);
  float ln=max(bar(pit,.04,px),max(bar(p.x,.04,px)*step(pit,0.),bar(length(p)-R0*.34,.04,px)));gs+=vec3(.07,.11,.12)*ln;
  /* everything outside */
  vec2 t=abs(fract(p/2.4)-.5);vec3 ap=vec3(.0125,.0145,.0195)*(.82+.36*noise(p*3.))*(1.-.45*smoothstep(.485,.497,max(t.x,t.y)));
  float inn=step(c,0.);if(chute)inn=0.;
  vec3 b=mix(inn>.5?gs:ap,tr,on);
  /* a rail of small lights on the inside, running at the pace of a good job */
  float rail=chute?0.:bar(c+.16,.055,px);float led=pow(fract((a-uT*7.)/(L/7.)),26.);
  b+=rail*vec3(.10,.12,.18)*dim;
  /* light, with one shadow for each tower */
  vec2 uv=gl_FragCoord.xy*uRes.y;float e=mix(2.6,1.1,smoothstep(8.,50.,dc))*uRes.y;
  vec4 sh=(texture2D(uSh,uv)*2.+texture2D(uSh,uv+vec2(e,e*.4))+texture2D(uSh,uv-vec2(e,e*.4))+texture2D(uSh,uv+vec2(-e*.5,e))+texture2D(uSh,uv-vec2(-e*.5,e)))/6.;
  vec3 l=vec3(.10,.115,.16);vec3 N=vec3(0.,1.,0.);
  l+=vec3(.92,.98,1.10)*(fl(0,w,N)*(1.-.8*sh.r)+fl(1,w,N)*(1.-.8*sh.g)+fl(2,w,N)*(1.-.8*sh.b)+fl(3,w,N)*(1.-.8*sh.a));
  float h=hot(w);vec3 col=b*(l*1.35+vec3(2.2,2.5,2.8)*h);
  col+=vec3(.5,.7,.9)*h*.035;
  col+=rail*led*vec3(.7,1.5,2.4)*dim;
  if(uS.w>.01&&dc>18.)col+=vec3(.5,.62,.8)*uS.w*smoothstep(.05+px,.012,abs(length(p-uS.xy)-uS.z));
  /* wet from an earlier shower: it mirrors the lights and the people */
  float wet=on*mix(.55,1.,smoothstep(.35,.7,noise(p*.23+3.)))+(1.-on)*(1.-inn)*.45;
  vec4 rp=uRM*vec4(w,1.);vec2 ru=rp.xy/rp.w,j=(vec2(noise(p*6.),noise(p*6.+17.))-.5)*.010*(.5+gr)*clamp(16./dc,.08,1.);
  float k=clamp(9./dc,.12,1.)*.010;vec3 rf=vec3(0.);
  for(int i=0;i<5;i++)rf+=min(texture2D(uRef,ru+j+vec2(0.,(float(i)-1.6)*k)).rgb,vec3(.55))*(i==1||i==2?.26:.16);
  float F=.045+.80*pow(1.-clamp(-vd.y,0.,1.),4.);col+=rf*F*wet*1.25;
  float far=max(length(p*vec2(.82,1.))-R0-Z-S*.75-6.,0.);col=mix(vec3(.0105,.0125,.022),col,exp(-far*.075));
  gl_FragColor=safe(col);}`;

const BODY_V = COMMON + PEOPLE_V + /*glsl*/ `varying vec3 w,n,cv,ct,ch;varying vec2 q;varying vec4 k;varying float tr;void main(){w=body(n);tr=iG.y<-.5?w.y-iP.y:9.;cv=iC;ct=iT;ch=iH;q=uv;k=vec4(vp.y,iS.z,iS.w,iB.w);gl_Position=projectionMatrix*viewMatrix*vec4(w,1.);}`;
const BODY_F =
  COMMON +
  /*glsl*/ `varying vec3 w,n,cv,ct,ch;varying vec2 q;varying vec4 k;varying float tr;uniform sampler2D uBib;
void main(){vec3 N=normalize(n),v=cameraPosition-w;float dc=length(v),p=k.x;v/=dc;float nv=clamp(dot(N,v),0.,1.),up=N.y*.5+.5,far=smoothstep(12.,52.,dc);
  vec3 b=ct;float gl=.16,ro=22.;if(p<.5&&tr<.565)b=cv*.16+vec3(.010,.012,.020);if(tr<9.&&p>8.5)p=1.;
  if(p>.5)b=cv;if(p>1.5)b=cv*.26+vec3(.006,.007,.012);if(p>2.5)b=mix(cv,vec3(.9),.12)*1.05;if(p>3.5)b=vec3(.42,.45,.52);if(p>4.5){b=ch;gl=.3;ro=30.;}
  if(p>6.5){b=vec3(.008,.010,.016);gl=1.6;ro=70.;}
  if(p>8.5){b=mix(vec3(.62,.64,.68),cv,.35)*mix(1.,.7,far);if(k.w>=0.){vec2 u=vec2(clamp(q.x,.02,.98),q.y);float i=floor(k.w+.5);b=mix(b,vec3(.012,.014,.03),texture2D(uBib,vec2((mod(i,8.)+u.x)/8.,1.-(floor(i/8.)+1.-u.y)/32.)).r);}gl=.05;}
  if(p>9.5)b=cv*1.1;
  vec3 a=mix(vec3(.045,.05,.085),vec3(.14,.16,.25),up);float sp=0.;
  for(int i=0;i<4;i++){float f=fl(i,w,N);vec3 l=normalize(uM[i]-w);a+=vec3(1.02,1.05,1.12)*(f*.74+.05*fl(i,w,l)*max(0.,dot(N,l)*.5+.5));sp+=pow(max(dot(N,normalize(l+v)),0.),ro)*f;}
  a*=1.+.30*far;a+=vec3(1.1,1.2,1.35)*hot(w)*up;
  a*=mix(.62,1.,smoothstep(0.,.5,w.y));
  vec3 col=b*a*k.y+vec3(.8,.9,1.)*sp*gl*min(1.,k.y);
  col+=(mix(vec3(.30,.36,.52),cv,.62)*pow(1.-nv,2.4)*(.55+.4*far)+cv*.22*far)*k.z;
  gl_FragColor=safe(col);}`;
const SHADE_V = COMMON + PEOPLE_V + /*glsl*/ `uniform float uI;varying float h;void main(){vec3 n,p=body(n),l=uM[int(uI+.5)];h=p.y;p.xz+=(p.xz-l.xz)*(p.y/(l.y-p.y));p.y=.0;gl_Position=projectionMatrix*viewMatrix*vec4(p,1.);}`;
const SHADE_F = /*glsl*/ `uniform float uI;varying float h;void main(){float a=1.-.3*clamp(h*.5,0.,1.);gl_FragColor=vec4(uI<.5?a:0.,uI>.5&&uI<1.5?a:0.,uI>1.5&&uI<2.5?a:0.,uI>2.5?a:0.);}`;
const SOLID_V = /*glsl*/ `attribute vec4 tint;varying vec3 w,n;varying vec4 c;void main(){w=position;n=normal;c=tint;gl_Position=projectionMatrix*viewMatrix*vec4(position,1.);}`;
const SOLID_F =
  COMMON +
  /*glsl*/ `varying vec3 w,n;varying vec4 c;void main(){vec3 N=normalize(n),a=vec3(.10,.115,.16)*(N.y*.4+.8);for(int i=0;i<4;i++)a+=vec3(.92,.98,1.1)*fl(i,w,N);gl_FragColor=safe(c.rgb*(a+c.a));}`;

export function createScene({ water: canvas, still, laneCount }) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.16;
  const scene = new THREE.Scene(),
    shade = new THREE.Scene();
  scene.background = new THREE.Color(0x03050a);
  const cam = new THREE.PerspectiveCamera(30, 1, 0.2, 900),
    mir = new THREE.PerspectiveCamera(30, 1, 0.2, 900);
  mir.layers.set(1);
  const P = { S: 15, R0: 5.2, Z: 15.6, L: 100, dl: 14.5, dr: 0, nx: -20.5, re: 7, rf: 8, arc: 0.92 }; // arc: how far the stand follows each bend, in radians
  const target = () => new THREE.WebGLRenderTarget(2, 2, { type: THREE.HalfFloatType });
  const shRT = new THREE.WebGLRenderTarget(2, 2, { depthBuffer: false }),
    rfRT = target();
  const u = {
    uG: { value: new THREE.Vector4() },
    uZ: { value: new THREE.Vector2() },
    uS: { value: new THREE.Vector4(0, 0, 1, 0) },
    uM: { value: [V(), V(), V(), V()] },
    uT: { value: 0 },
    uFl: { value: 0 },
    uL: { value: null },
    uRes: { value: new THREE.Vector2(0.001, 1) },
    uSh: { value: shRT.texture },
    uRef: { value: rfRT.texture },
    uRM: { value: new THREE.Matrix4() },
    uBib: { value: null },
  };
  const ld = new Float32Array(LN * 4),
    lt = new THREE.DataTexture(ld, LN, 1, THREE.RGBAFormat, THREE.FloatType);
  u.uL.value = lt;
  const mat = (v, f, o = {}) =>
    new THREE.ShaderMaterial({
      uniforms: { ...u, ...(o.uniforms || {}) },
      vertexShader: v,
      fragmentShader: f,
      side: o.side ?? THREE.FrontSide,
      transparent: !!o.t,
      depthWrite: !o.t,
      blending: o.t || THREE.NormalBlending,
    });

  /* the oval: lane space to the world, and which way a runner there is facing */
  const Rm = () => P.R0 + P.Z / 2;
  function way(a, c, o = {}) {
    const { S, R0, L } = P,
      r = R0 + c,
      B = PI * Rm();
    let x, z, hx, hz;
    if (a < 2 * S) [x, z, hx, hz] = [a - S, r, 1, 0];
    else if (a < 2 * S + B) {
      const t = (a - 2 * S) / Rm();
      [x, z, hx, hz] = [S + r * Math.sin(t), r * Math.cos(t), Math.cos(t), -Math.sin(t)];
    } else if (a < L) [x, z, hx, hz] = [S - (a - 2 * S - B), -r, -1, 0];
    else {
      const t = (a - L) / Rm();
      [x, z, hx, hz] = [-S - r * Math.sin(t), -r * Math.cos(t), -Math.cos(t), Math.sin(t)];
    }
    o.x = x;
    o.z = z;
    o.hx = hx;
    o.hz = hz;
    o.yaw = Math.atan2(hz, hx);
    return o;
  }
  /* the stand: a horseshoe behind the far side, `f` from its left end to its right */
  const farRow = (k) => [P.R0 + P.Z + 3 + k * 0.86, 1.8 + k * 0.5],
    span = () => 2 * P.arc * farRow(0)[0] + 2 * P.S;
  function seat(f, R) {
    const { S } = P,
      b = farRow(0)[0],
      s = f * span(),
      e = P.arc * b;
    if (s < e) {
      const t = P.arc - s / b;
      return { x: -S - R * Math.sin(t), z: -R * Math.cos(t), ix: Math.sin(t), iz: Math.cos(t) };
    }
    if (s <= e + 2 * S) return { x: s - e - S, z: -R, ix: 0, iz: 1 };
    const t = (s - e) / b - (2 * S) / b;
    return { x: S + R * Math.sin(t), z: -R * Math.cos(t), ix: -Math.sin(t), iz: Math.cos(t) };
  }

  /* people */
  const crew = people(900, true),
    fansOf = people(1100, false),
    bodies = (geo, tex, layers) => {
      const m = new THREE.Mesh(geo, mat(BODY_V, BODY_F, { uniforms: tex }));
      m.frustumCulled = false;
      m.layers.mask = layers;
      scene.add(m);
      return m;
    },
    plain = bodies(crew.geo[0], crew.tex[0], 3),
    fine = bodies(crew.geo[1], crew.tex[1], 1);
  bodies(fansOf.geo[0], fansOf.tex[0], 3);
  for (let i = 0; i < 4; i++) {
    const m = new THREE.Mesh(crew.geo[0], mat(SHADE_V, SHADE_F, { uniforms: { ...crew.tex[0], uI: { value: i } }, side: THREE.DoubleSide }));
    Object.assign(m.material, { transparent: true, blending: THREE.CustomBlending, blendEquation: THREE.MaxEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, depthTest: false, depthWrite: false });
    m.frustumCulled = false;
    shade.add(m);
  }
  /* the numbers on their chests */
  const bibs = document.createElement('canvas'),
    bk = bibs.getContext('2d'),
    bibT = new THREE.CanvasTexture(bibs),
    worn = new Map(),
    free = Array.from({ length: 256 }, (_, i) => i);
  bibs.width = 1024;
  bibs.height = 2048;
  bibT.anisotropy = 4;
  u.uBib.value = bibT;
  let beat = 0;
  function number(j) {
    let b = worn.get(j);
    if (!b) {
      if (!free.length || cam.position.y > 12) return -1; // nobody can read one from up there
      b = { i: free.pop() };
      worn.set(j, b);
      const x = (b.i % 8) * 128,
        y = Math.floor(b.i / 8) * 64;
      bk.fillStyle = '#000';
      bk.fillRect(x, y, 128, 64);
      bk.fillStyle = '#fff';
      bk.font = '700 60px "Sofia Sans Extra Condensed","Arial Narrow",sans-serif';
      bk.textAlign = 'center';
      bk.textBaseline = 'middle';
      bk.fillText(String(j.pr || j.id % 1000), x + 64, y + 35, 112);
      bibT.needsUpdate = true;
    }
    b.at = beat;
    return b.i;
  }

  /* light on the ground: the streak behind a runner, and a glow under each */
  const strip = new THREE.InstancedBufferGeometry(),
    tA = new THREE.InstancedBufferAttribute(new Float32Array(RUNNERS * 4), 4).setUsage(THREE.DynamicDrawUsage),
    tC = new THREE.InstancedBufferAttribute(new Float32Array(RUNNERS * 3), 3).setUsage(THREE.DynamicDrawUsage);
  {
    const g = new THREE.PlaneGeometry(1, 1, 150, 1).translate(0.5, 0, 0);
    strip.index = g.index;
    strip.attributes.position = g.attributes.position;
    strip.setAttribute('tA', tA);
    strip.setAttribute('tC', tC);
  }
  const trails = new THREE.Mesh(
      strip,
      mat(
        COMMON +
          'attribute vec4 tA;attribute vec3 tC;varying vec3 c;varying vec2 q;varying float a,e;void main(){a=mix(tA.x,tA.y,position.x);e=tA.y-a;q=vec2(position.x,position.y*2.);c=tC;vec2 p=way(a,tA.z+position.y*tA.w);gl_Position=projectionMatrix*viewMatrix*vec4(p.x,.03,p.y,1.);}',
        COMMON +
          'varying vec3 c;varying vec2 q;varying float a,e;void main(){float s=smoothstep(0.,1.1,e)*(.62+.75*noise(vec2((a+uFl)*.8,q.y*2.5+c.r*9.)));gl_FragColor=vec4(c*s*pow(clamp(q.x,0.,1.),1.35)*pow(max(0.,1.-abs(q.y)),1.3),1.);}',
        { t: THREE.AdditiveBlending, side: THREE.DoubleSide },
      ),
    ),
    disc = (f, geo, blend) => {
      const g = new THREE.InstancedBufferGeometry(),
        s = new THREE.PlaneGeometry(1, 1).rotateX(-PI / 2);
      g.index = s.index;
      g.setAttribute('position', s.attributes.position);
      for (const k of ['iP', 'iS', 'iC']) g.setAttribute(k, geo.attributes[k]);
      const m = new THREE.Mesh(
        g,
        mat(
          'attribute vec4 iP,iS;attribute vec3 iC;varying vec2 q;varying vec3 c;varying float g,l;void main(){q=position.xz*2.;c=iC;g=iS.w;l=min(1.,iS.z);vec3 p=vec3(iP.x,.02,iP.z)+position*iS.x*' +
            (blend ? '(g>.9?3.6:0.)' : '1.15') +
            ';gl_Position=projectionMatrix*viewMatrix*vec4(p,1.);}',
          'varying vec2 q;varying vec3 c;varying float g,l;void main(){float d=max(0.,1.-length(q));' + f + '}',
          { t: blend || THREE.NormalBlending },
        ),
      );
      m.frustumCulled = false;
      scene.add(m);
      return g;
    };
  trails.frustumCulled = false;
  scene.add(trails);
  const under = disc('gl_FragColor=vec4(0.,0.,0.,d*d*.75*l);', crew.geo[0]),
    glow = disc('gl_FragColor=vec4(c*d*d*.30*max(0.,g-.9)*10.,1.);', crew.geo[0], THREE.AdditiveBlending);
  trails.renderOrder = 1;

  const inst = (g, m, n) => {
    const o = new THREE.InstancedMesh(g, m, n);
    o.frustumCulled = false;
    o.setColorAt(0, new THREE.Color());
    o.count = 0;
    scene.add(o);
    return o;
  };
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
  const beams = inst(
      new THREE.PlaneGeometry(1, 1).rotateY(-PI / 2).translate(0, 0.5, 0),
      glowM('float a=pow(1.-q.y,2.2)*smoothstep(0.,.08,q.x)*smoothstep(1.,.92,q.x);gl_FragColor=vec4(c*a,1.);'),
      24,
    ),
    blocks = inst(
      mergeGeometries([
        new THREE.BoxGeometry(0.75, 0.035, 0.07).translate(0.02, 0.03, 0),
        new THREE.BoxGeometry(0.04, 0.17, 0.13).rotateZ(0.7).translate(0.13, 0.1, -0.1),
        new THREE.BoxGeometry(0.04, 0.17, 0.13).rotateZ(0.7).translate(-0.27, 0.1, 0.1),
      ]),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(0.11, 0.13, 0.3) }),
      160,
    );

  /* sparks, drops and paper */
  const DN = 1400,
    dp = new Float32Array(DN * 3),
    dq = new Float32Array(DN * 4),
    dv = new Float32Array(DN * 4);
  let di = 0;
  const dg = new THREE.BufferGeometry();
  dg.setAttribute('position', new THREE.BufferAttribute(dp, 3));
  dg.setAttribute('l', new THREE.BufferAttribute(dq, 4));
  const spray = new THREE.Points(
    dg,
    new THREE.ShaderMaterial({
      uniforms: { k: { value: 1 } },
      vertexShader:
        'attribute vec4 l;varying vec4 a;uniform float k;void main(){a=l;vec4 p=viewMatrix*vec4(position,1.);gl_Position=projectionMatrix*p;gl_PointSize=l.w<=0.?0.:clamp(k*(l.w>.6?.055:.026)*(.5+min(l.w,1.))/-p.z,1.,16.);}',
      fragmentShader: 'varying vec4 a;void main(){float d=length(gl_PointCoord-.5)*2.;if(d>1.)discard;gl_FragColor=vec4(a.rgb*(1.-d*d)*min(1.,a.w*2.),1.);}',
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  spray.frustumCulled = false;
  scene.add(spray);
  const drop = (x, y, z, vx, vy, vz, c, life, fall = 9.8) => {
    const k = di++ % DN;
    dp.set([x, y, z], k * 3);
    dv.set([vx, vy, vz, fall], k * 4);
    dq.set([c.r, c.g, c.b, life], k * 4);
  };
  const rnd = (k = 1) => (Math.random() - 0.5) * 2 * k,
    WET = new THREE.Color(0.5, 0.62, 0.8);
  function splash(a, c, p) {
    // out of the blocks, or over the line
    if (still) return;
    const o = way(a, c),
      n = a > P.L * 0.5 ? 30 : 12;
    for (let i = 0; i < n * (0.6 + p); i++) drop(o.x, 0.1, o.z, rnd(1.6) + o.hx * 1.2, 0.8 + Math.random() * 2.6 * p, rnd(1.6) + o.hz * 1.2, WET, 0.35 + Math.random() * 0.4);
  }
  function paper() {
    if (still) return;
    for (let i = 0; i < 260; i++) {
      const s = i % 2 ? -(P.R0 - 0.4) : -(P.R0 + P.Z + 0.5);
      drop(-P.S + rnd(0.3), 4.4, s, rnd(3.2), 2 + Math.random() * 5, (i % 2 ? -1 : 1) * Math.random() * 7, KC[i % 4], 1.6 + Math.random() * 1.8, 2.6);
    }
  }

  /* everything that stays put */
  const world = new THREE.Group();
  scene.add(world);
  const { canvas: rib, texture: ribT, write: ribbon } = lightBoard();
  const ribShift = { value: 0 };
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
        new THREE.PlaneGeometry(W, h).rotateX(-PI / 2),
        new THREE.MeshBasicMaterial({ map: t, transparent: true, opacity: 0.6, depthWrite: false, color: 0xb4c4e0 }),
      );
    m.position.set(align === 'right' ? x - W / 2 : x + W / 2, 0.015, z);
    m.renderOrder = 1;
    world.add(m);
  };
  let sky, towers;
  function build() {
    world.traverse((o) => {
      o.geometry?.dispose();
      if (o.material) {
        o.material.map?.dispose();
        o.material.dispose();
      }
    });
    world.clear();
    const { S, R0, Z } = P,
      OUT = R0 + Z;
    P.L = 4 * S + PI * Rm();
    u.uG.value.set(S, R0, Rm(), P.L);
    u.uZ.value.set(Z, P.dl);
    const tall = 23;
    [
      [-S - OUT * 0.95, -OUT - 13],
      [S + OUT * 0.95, -OUT - 13],
      [S + OUT * 1.15, OUT + 12],
      [-S - OUT * 1.15, OUT + 12],
    ].forEach(([x, z], i) => u.uM.value[i].set(x, tall, z));
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(420, 420).rotateX(-PI / 2), mat(FLAT_V, GROUND_F));
    world.add(ground);

    const G = [],
      solid = (g, r, gg, b, e = 0) => {
        g.deleteAttribute('uv');
        const n = g.attributes.position.count,
          a = new Float32Array(n * 4);
        for (let i = 0; i < n; i++) a.set([r, gg, b, e], i * 4);
        g.setAttribute('tint', new THREE.BufferAttribute(a, 4));
        G.push(g.index ? g.toNonIndexed() : g);
      },
      box = (x, y, z, w, h, d) => new THREE.BoxGeometry(w, h, d).translate(x, y, z),
      // a band along the stand between two [distance, height] pairs
      N = 120,
      band = (A, B, f0 = 0, f1 = 1) => {
        const p = [],
          uv = [],
          ix = [];
        for (let i = 0; i <= N; i++) {
          const f = mix(f0, f1, i / N),
            a = seat(f, A[0]),
            b = seat(f, B[0]);
          p.push(a.x, A[1], a.z, b.x, B[1], b.z);
          uv.push(f, 0, f, 1);
          if (i) {
            const k = i * 2;
            ix.push(k - 2, k, k - 1, k, k + 1, k - 1);
          }
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
        g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
        g.setIndex(ix);
        g.computeVertexNormals();
        return g;
      };
    // the stand, step by step, each with a thin lit edge
    let [R, y] = [farRow(0)[0] - 0.62, 0];
    for (let k = 0; k < P.rf; k++) {
      const [r1, y1] = farRow(k),
        f = r1 - 0.62;
      solid(band([f, y], [f, y1]), 0.05, 0.056, 0.085);
      solid(band([f, y1], [f + 0.86, y1]), 0.075, 0.084, 0.125);
      solid(band([f - 0.012, y1 - 0.05], [f - 0.012, y1]), 0.05, 0.075, 0.2, 1.1);
      solid(band([r1 + 0.02, y1 + 0.44], [r1 + 0.3, y1 + 0.44]), 0.09, 0.1, 0.15);
      solid(band([r1 - 0.02, y1 + 0.34], [r1 - 0.02, y1 + 0.44]), 0.05, 0.056, 0.08);
      [R, y] = [f + 0.86, y1];
    }
    solid(band([R, y], [R, y + 1.5]), 0.045, 0.05, 0.08);
    solid(band([R, y + 1.44], [R + 0.05, y + 1.52]), 0.16, 0.24, 0.6, 2.2);
    for (const f of [0, 1]) {
      // the two ends
      const a = seat(f, farRow(0)[0] - 0.62),
        b = seat(f, R),
        g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute([a.x, 0, a.z, b.x, 0, b.z, b.x, y + 1.5, b.z, a.x, 0, a.z, b.x, y + 1.5, b.z, a.x, 1.8, a.z], 3));
      g.computeVertexNormals();
      solid(g, 0.04, 0.045, 0.07);
    }
    // the finish: two posts and a beam of light over the line
    const zi = -(R0 - 0.55),
      zo = -(OUT + 0.55);
    for (const z of [zi, zo]) solid(box(-S, 2.3, z, 0.11, 4.6, 0.11), 0.2, 0.22, 0.3);
    solid(box(-S, 4.6, (zi + zo) / 2, 0.24, 0.26, zi - zo + 0.16), 0.14, 0.155, 0.22);
    solid(box(-S, 4.4, (zi + zo) / 2, 0.2, 0.05, zi - zo), 0.5, 1.0, 1.15, 1.6);
    // on the grass: a landing pit and its runway, a mat, some hurdles waiting their turn
    solid(box(S * 0.52, 0.03, -R0 * 0.42, S * 0.4, 0.06, 1.5), 0.16, 0.15, 0.13);
    solid(box(-S * 0.32, 0.02, -R0 * 0.42, S * 1.3, 0.04, 0.9), 0.045, 0.052, 0.1);
    if (S > 6) {
      solid(box(-S * 0.62, 0.3, R0 * 0.36, 2.6, 0.6, 1.7), 0.06, 0.075, 0.2);
      for (const x of [-1.6, 1.6]) solid(box(-S * 0.62 + x, 1.1, R0 * 0.36 + 1.05, 0.06, 2.2, 0.06), 0.3, 0.33, 0.42);
      solid(box(-S * 0.62, 1.75, R0 * 0.36 + 1.05, 3.2, 0.035, 0.035), 0.55, 0.62, 0.8, 0.3);
      for (let i = 0; i < 6; i++) {
        const x = S * 0.34 + i * 0.75,
          z = R0 * 0.42;
        solid(box(x, 0.92, z, 0.05, 0.1, 1.1), 0.34, 0.38, 0.5);
        for (const d of [-0.5, 0.5]) solid(box(x, 0.45, z + d, 0.04, 0.9, 0.04), 0.16, 0.18, 0.25), solid(box(x - 0.24, 0.03, z + d, 0.5, 0.05, 0.05), 0.16, 0.18, 0.25);
      }
    }
    // the four light towers, looking at the middle; not drawn from up in the stand, where they are in the way
    towers = new THREE.Group();
    const lamps = [];
    u.uM.value.forEach((m, i) => {
      const at = new THREE.Matrix4().lookAt(m, V(0, 0, 0), V(0, 1, 0)).setPosition(m),
        T = [];
      const put = (g, c) => T.push([g, c]);
      put(box(m.x, tall / 2 - 0.6, m.z, 0.5, tall, 0.5), [0.12, 0.13, 0.18, 0]);
      put(box(0, 0, 0.3, 7, 4.2, 0.3).applyMatrix4(at), [0.08, 0.09, 0.13, 0]);
      for (let x = -2; x <= 2; x++) for (let v = -1; v <= 1; v++) put(new THREE.CylinderGeometry(0.46, 0.46, 0.12, 12).rotateX(PI / 2).translate(x * 1.3, v * 1.25, 0.05).applyMatrix4(at), [3.6, 4.1, 4.9, 1.2]);
      const keep = G.length;
      for (const [g, c] of T) solid(g, ...c);
      const mesh = new THREE.Mesh(mergeGeometries(G.splice(keep)), mat(SOLID_V, SOLID_F, { side: THREE.DoubleSide }));
      mesh.layers.enable(1);
      towers.add(mesh);
      // the beam it throws, seen in the damp air
      const d = V(0, 0, 0).sub(m),
        len = d.length() * 0.72,
        c = new THREE.CylinderGeometry(1, 0.22, 1, 36, 1, true).translate(0, 0.5, 0).scale(len * 0.3, len, len * 0.3);
      c.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(V(0, 1, 0), d.normalize())).translate(m.x, m.y, m.z);
      lamps.push(c);
    });
    const rays = new THREE.Mesh(
      mergeGeometries(lamps),
      mat(
        'varying vec2 q;varying vec3 n,w;void main(){q=uv;n=normal;w=position;gl_Position=projectionMatrix*viewMatrix*vec4(position,1.);}',
        COMMON +
          'varying vec2 q;varying vec3 n,w;void main(){vec3 v=normalize(cameraPosition-w);float e=pow(abs(dot(normalize(n),v)),2.2);gl_FragColor=vec4(vec3(.30,.37,.52)*e*pow(1.-q.y,2.4)*.34*(.7+.5*noise(w.xz*.12+uT*.12)),1.);}',
        { t: THREE.AdditiveBlending },
      ),
    );
    towers.add(rays);
    world.add(towers);
    const mesh = new THREE.Mesh(mergeGeometries(G), mat(SOLID_V, SOLID_F, { side: THREE.DoubleSide }));
    mesh.layers.enable(1);
    world.add(mesh);
    // the light board along the front of the stand
    const Rb = farRow(0)[0] - 1.15,
      wide = (span() * Rb) / farRow(0)[0];
    rib.height = 112;
    rib.width = Math.min(7168, Math.round((112 * wide) / 1.45));
    ribT.dispose();
    const board = new THREE.Mesh(
      band([Rb, 0.2], [Rb, 1.65]),
      mat(
        'varying vec2 q;void main(){q=uv;gl_Position=projectionMatrix*viewMatrix*vec4(position,1.);}',
        `uniform sampler2D uRib;uniform float uShift;varying vec2 q;void main(){vec3 c=texture2D(uRib,vec2(q.x+uShift,q.y)).rgb;vec2 d=fract(vec2(q.x*${(wide * 22).toFixed(1)},q.y*32.))-.5;c*=1.25-1.1*dot(d,d);gl_FragColor=vec4(c*1.7+vec3(.003,.005,.011),1.);}`,
        { uniforms: { uRib: { value: ribT }, uShift: ribShift }, side: THREE.DoubleSide },
      ),
    );
    board.layers.enable(1);
    world.add(board);
    // night over it
    sky = new THREE.Mesh(
      new THREE.SphereGeometry(420, 32, 20),
      mat(
        'varying vec3 d;void main(){d=position;gl_Position=projectionMatrix*viewMatrix*vec4(position+cameraPosition,1.);}',
        COMMON +
          `varying vec3 d;void main(){vec3 v=normalize(d);float h=max(v.y,0.);float az=atan(v.z,v.x);vec3 c=mix(vec3(.016,.020,.036),vec3(.0018,.003,.008),pow(h,.45));c+=vec3(.030,.036,.062)*exp(-h*16.)*(.6+.5*noise(vec2(az*5.,1.)));
          float bx=az*34.,bi=floor(bx),bh=.012+.052*pow(hash(vec2(bi,3.)),2.6)*(.35+.65*noise(vec2(az*2.3+4.,2.)));bh=max(bh,.010+.016*noise(vec2(az*24.,7.)));
          if(v.y<bh){c=vec3(.0062,.0078,.0145);vec2 q=vec2(bx*7.,v.y*330.),g=fract(q)-.5;float o=hash(floor(q)+bi);c+=step(.80,o)*step(abs(g.x),.27)*step(abs(g.y),.24)*mix(vec3(.10,.13,.20),vec3(.20,.17,.13),step(.93,o))*.8*step(.004,v.y);}
          vec2 s=vec2(az*70.,v.y*90.);vec2 i=floor(s);float r=hash(i);vec2 o=fract(s)-.5-(vec2(hash(i+3.),hash(i+9.))-.5)*.6;c+=vec3(.7,.8,1.)*step(.93,r)*smoothstep(.09,.0,length(o))*smoothstep(.10,.34,h)*(.2+.5*hash(i+5.));gl_FragColor=vec4(c,1.);}`,
        { side: THREE.BackSide },
      ),
    );
    sky.layers.enable(1);
    world.add(sky);
    // words painted beside the track
    const small = S < 8,
      s = small ? 1.55 : 1.5,
      z = OUT + (small ? 1.35 : 1.3);
    paint(small ? 'Waiting' : 'Queued', -S - P.dl + 0.2, z, s);
    if (!small) paint('Holding', -S - 0.6, z, s, 'right');
    paint(small ? 'Running' : 'Running: distance run is time done', -S + 0.5, z, s);
    paint('Finish', -S + 0.6, -R0 + 1.0, small ? 1.2 : 1.35);
  }

  /* camera */
  const PI0 = () => (W < 640 ? 1.12 : W / H < 1.15 ? 0.92 : 0.62);
  let shot = 'stands',
    W = 1,
    H = 1,
    head = 100,
    foot = 0,
    focus = 8,
    sweep = 0,
    yaw = 0,
    pitch = 0.62,
    hero = null,
    fitKey = '',
    fitted = null,
    fov = 30,
    gf = 30,
    last = null;
  const pos = V(0, 3, 30),
    tar = V(),
    gp = V(),
    gt = V(),
    was3 = V(),
    par = { x: 0, y: 0, sx: 0, sy: 0 },
    probe = new THREE.PerspectiveCamera(30, 1, 0.1, 400),
    _a = V(),
    _b = V();
  function fit(pi, ya) {
    const k = [pi.toFixed(3), ya.toFixed(3), W, H, head, foot, P.L].join();
    if (k === fitKey) return fitted;
    fitKey = k;
    const top = 1 - (2 * head) / H,
      bot = (2 * foot) / H - 0.97,
      dir = V(Math.sin(ya) * Math.cos(pi), Math.sin(pi), Math.cos(ya) * Math.cos(pi)),
      t = V(0, 0, 0),
      { S, R0, Z } = P,
      O = R0 + Z,
      c = [V(P.nx - S, 0, R0), V(P.nx - S, 0, O), V(-S - P.dl, 0, O + 2.1), V(S + 2, 0, O + 2.1), V(S + O * 0.72, 0, O * 0.72), V(S + O + 0.6, 0, 0), V(-S - O - 0.6, 0, 0)],
      [rt, yt] = farRow(P.rf - 1);
    for (let i = 0; i <= 8; i++) {
      const a = seat(i / 8, rt + 0.6);
      c.push(V(a.x, yt + 1.5, a.z));
    }
    let d = 90;
    probe.fov = 22;
    probe.aspect = W / H;
    probe.updateProjectionMatrix();
    for (let i = 0; i < 50; i++) {
      probe.position.copy(t).addScaledVector(dir, d);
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
      const hh = d * Math.tan((11 * PI) / 180),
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
  const hw = {};
  function aim(t, dt) {
    const { S, R0, Z } = P,
      O = R0 + Z,
      sway = still ? 0 : Math.sin(t * 0.13);
    par.sx = mix(par.sx, par.x, 0.05);
    par.sy = mix(par.sy, par.y, 0.05);
    const rides = (shot === 'swim' || shot === 'under') && hero;
    if (shot === 'start') {
      gf = 44;
      gp.set(-S + 4.0 + sway * 0.6 + yaw * 4, 1.45 - par.sy * 0.3, R0 + focus + 3.5);
      gt.set(-S - 1.9, 0.72, R0 + focus - 1.6);
    } else if (shot === 'finish') {
      gf = 42;
      gp.set(-S + Math.min(7.4, S + 2.4) + sway * 0.6 + yaw * 4, 1.85 - par.sy * 0.3, -R0 + 3.6);
      gt.set(-S - 0.9, 1.15, -R0 - 1.2 - focus * 0.45);
    } else if (shot === 'sweep') {
      gf = 40;
      sweep = Math.min(1, sweep + Math.max(0, dt) / 11);
      const e = ease(sweep);
      gp.set(mix(-S - 5, S * 0.95, e), mix(6.5, 12.5, e), mix(O + 10, R0 + 9, e));
      gt.set(mix(-S + 5, S * 0.05, e), 0, mix(R0 + Z * 0.45, -R0 - Z * 0.5, e));
    } else if (rides) {
      const s = (hero.sc || 1) * clamp(1.15 / (W / H), 1, 1.5),
        o = still ? 0 : Math.sin(t * 0.22);
      way(Math.min(hero.x, P.L - 0.6), hero.z, hw);
      if (shot === 'swim') {
        // alongside and a little ahead, always from the side the stand is behind
        gf = 40;
        const a = yaw + o * 0.12,
          f = 2.1 + a * 3;
        gp.set(hw.x + hw.hx * f * s, 1.25 + Math.max(0, pitch - 0.5) * 2.4, hw.z + (5.0 - Math.abs(a)) * s + hw.hz * f * s);
        gt.set(hw.x - hw.hx * 0.35 * s, 0.98 * s, hw.z - hw.hz * 0.35 * s);
      } else {
        // low and head on
        gf = 36;
        const a = 0.3 + yaw + o * 0.14,
          c = Math.cos(a),
          n = Math.sin(a);
        gp.set(hw.x + (hw.hx * c - hw.hz * n) * 5.2 * s, 0.72 + Math.max(0, pitch - 0.62) * 2, hw.z + (hw.hz * c + hw.hx * n) * 5.2 * s);
        gt.set(hw.x, 1.12 * s, hw.z);
      }
      if (hero.j === last?.j) {
        const dx = clamp(hw.x - was3.x, -9, 9),
          dz = clamp(hw.z - was3.z, -9, 9);
        for (const v of [pos, tar]) {
          v.x += dx;
          v.z += dz;
        }
      }
      if (hero.x > P.L - 0.6) {
        // over the line: the camera stays and turns its head
        const e = way(hero.x, hero.z);
        gt.x += (e.x - hw.x) * 0.8;
        gt.z += (e.z - hw.z) * 0.8;
      }
      was3.set(hw.x, 0, hw.z);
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
    last = rides ? hero : null;
    const k = still || dt < 0 ? 1 : 1 - Math.exp(-dt * (rides ? 2.6 : 1.9));
    pos.lerp(gp, k);
    tar.lerp(gt, k);
    fov = mix(fov, gf, k);
    cam.position.copy(pos);
    cam.fov = fov;
    cam.lookAt(tar);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
  }

  /* pictures the big one is made from: the shadows, and the world upside down */
  const BIAS = new THREE.Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1),
    none = new THREE.Color(0);
  function mirrored() {
    mir.position.set(cam.position.x, -cam.position.y, cam.position.z);
    _a.set(0, 1, 0).applyQuaternion(cam.quaternion);
    mir.up.set(-_a.x, _a.y, -_a.z);
    mir.lookAt(tar.x, -tar.y, tar.z);
    mir.projectionMatrix.copy(cam.projectionMatrix);
    mir.projectionMatrixInverse.copy(cam.projectionMatrixInverse);
    mir.updateMatrixWorld();
    u.uRM.value.copy(BIAS).multiply(mir.projectionMatrix).multiply(mir.matrixWorldInverse);
    renderer.setRenderTarget(rfRT);
    renderer.render(scene, mir);
    renderer.setRenderTarget(shRT);
    renderer.setClearColor(none, 0);
    renderer.clear();
    renderer.render(shade, cam);
    renderer.setRenderTarget(null);
  }
  let composer,
    bloom,
    pr = 1;
  function targets() {
    composer?.dispose();
    composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: pr > 1.3 ? 2 : 4 }));
    composer.addPass(new RenderPass(scene, cam));
    bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.34, 0.55, 1.05);
    calmBloom(bloom);
    composer.addPass(bloom);
    composer.addPass(new OutputPass());
    composer.setPixelRatio(pr);
    composer.setSize(W, H);
    bloom.setSize(W * pr * 0.5, H * pr * 0.5);
    const w = Math.max(2, Math.round(W * pr)),
      h = Math.max(2, Math.round(H * pr));
    shRT.setSize(w, h);
    rfRT.setSize(Math.max(2, w >> 1), Math.max(2, h >> 1));
  }
  function resize(w, h, headPx, footPx = 0) {
    W = w;
    H = h;
    head = headPx;
    foot = footPx;
    Object.assign(
      P,
      w < 640
        ? { S: 3.6, R0: 3.4, Z: 14.6, dl: 7.4, nx: -15, re: 5, rf: 8, arc: 0.62 }
        : W / H < 1.15
          ? { S: 8, R0: 5, Z: 17, dl: 12, nx: -18.6, re: 6, rf: 9, arc: 0.8 }
          : { S: 15, R0: 5.2, Z: 15.6, dl: 14.5, nx: -20.5, re: 7, rf: 8, arc: 0.92 },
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

  /* everybody, once a frame */
  const M = new THREE.Matrix4(),
    R = new THREE.Quaternion(),
    S3 = V(),
    C = new THREE.Color(),
    o = {},
    looks = (id) => [TONE[id % 8], HAIR[(id * 7) % 5], id % 5 < 2 ? 1 : 0, id % 7 < 2 ? 2 : id % 7 < 4 ? 1 : 0],
    WARM = ['jog', 'shake', 'shake', 'stretch', 'jog', 'quad', 'shake', 'stretch', 'rest'],
    PACE = { jog: 1.35, shake: 0.42, stretch: 0.24, quad: 0.3, rest: 0.22, spent: 0.42, set: 0.3 };
  // how fast somebody who is not racing is moving across the ground
  const drift = (v, ds) => {
    if (ds > 1e-4 && v.lx != null) v.ms = mix(v.ms || 0, Math.min(3, Math.hypot(v.x - v.lx, v.z - v.lz) / ds), Math.min(1, ds * 6));
    v.lx = v.x;
    v.lz = v.z;
    const m = clamp((v.ms || 0) / 0.7, 0, 1);
    v.w = (v.w ?? v.j.id % 7) + ds * mix(0.5, 1.15, clamp((v.ms || 0) / 1.6, 0, 1));
    return m;
  };
  // nobody stands right in front of a camera that follows a runner
  const tight = (p, v) => last && v.j !== last.j && Math.hypot(p.x - cam.position.x, p.z - cam.position.z) < 3.2;
  let tn = 0,
    waveAt = 9,
    dayUp = 0,
    dayAt = -1,
    sx = null,
    sz = 0;
  const spot = { x: 0, z: 0, r: 1, on: 0, w: 0 };
  function runner(v, dim, ds, cu, far, anim) {
    const id = v.j.id % 997,
      s = v.sc * mix(1, 1.5, far),
      go0 = v.dv < 1;
    const vx = ds > 1e-4 && v.rx != null ? clamp((v.x - v.rx) / ds, 0, 60) : (v.vx ?? 2);
    v.rx = v.x;
    v.vx = ds > 1e-4 ? mix(v.vx ?? vx, vx, 0.06) : (v.vx ?? 2);
    const go = v.vx + cu * 2.8;
    v.w = (v.w ?? (id % 63) / 63) + ds * clamp((go / (2.7 * s)) * (0.9 + (id % 23) / 110), 1.12, 2.3); // strides a second
    v.tr = still ? (v.late ? 1 : 0) : mix(v.tr ?? (v.late ? 1 : 0), v.late ? 1 : 0, Math.min(1, ds * 1.6));
    way(v.x, v.z, o);
    const bend = v.x > 2 * P.S && v.x < 2 * P.S + PI * Rm() ? 1 : 0;
    v.ln = mix(v.ln ?? bend, bend, still ? 1 : Math.min(1, ds * 3));
    const [tone, hair, tail, face] = looks(id),
      col = VEST[v.j.kind],
      hue = KC[v.j.kind],
      lum = dim * (v.hot ? 1.4 : 1.15);
    if (go0) crew.put(o.x, 0, o.z, o.yaw, s, 0, ['set', 0.9], ['run', v.w], ease(clamp(v.dv * 1.4, 0, 1)), lum, dim, col, tone, hair, tail, face, number(v.j));
    // one that is running long has tired: a shorter, heavier stride
    else crew.put(o.x, 0, o.z, o.yaw, s, v.ln * -0.1, ['run', v.w], ['walk', v.w], v.tr * 0.62, lum, dim, col, tone, hair, tail, face, number(v.j));
    // streaks add up, so those of a busy lane are each a little fainter
    const g = (v.hot ? 1.9 : 1) * mix(0.34, 1, far) * dim * (1 - v.tr * 0.55) * Math.pow(Math.max(1, v.j.lane.n), -0.68);
    tA.setXYZW(tn, 0, Math.max(0.05, v.x + 0.45 * s), v.z, (v.hot ? 0.85 : mix(0.5, 0.7, far)) * s);
    tC.setXYZ(tn, hue.r * 0.62 * g, hue.g * 0.62 * g, hue.b * 0.62 * g);
    tn++;
    // water off the shoes
    const st = Math.floor(v.w * 2);
    if (st !== v.st && !still && !go0) {
      if (v.st != null && dim > 0.5 && Math.hypot(o.x - cam.position.x, o.z - cam.position.z) < 14)
        for (let i = 0; i < 7; i++) drop(o.x + rnd(0.1), 0.03, o.z + rnd(0.1), rnd(0.7) - o.hx * 1.5, 0.5 + Math.random() * 1.1, rnd(0.7) - o.hz * 1.5, WET, 0.22 + Math.random() * 0.2);
      v.st = st;
    }
  }
  function frame(t, dt, model, anim = t, rate = 1, current = 0) {
    pace(dt);
    aim(t, dt);
    const ds = dt * rate,
      far = clamp((cam.position.y - 5) / 14, 0, 1);
    beat++;
    const sk = still || sx == null ? 1 : 1 - Math.exp(-dt * 5);
    sx = mix(sx ?? spot.x, spot.x, sk);
    sz = mix(sz, spot.z, sk);
    spot.w = mix(spot.w, spot.on, still ? 1 : 1 - Math.exp(-dt * 4));
    u.uS.value.set(sx, sz, spot.r, spot.w * mix(0.4, 1, far));
    u.uT.value = anim;
    u.uFl.value = (u.uFl.value + ds * current * 2.8) % 4096;

    const n = model.lanes.length;
    for (let i = 0, k = 0; i < LN; i++) {
      const c = ((i + 0.5) / LN) * P.Z;
      while (k < n - 1 && c >= model.lanes[k + 1].z) k++;
      const L = model.lanes[k];
      ld[i * 4] = L.z;
      ld[i * 4 + 1] = k < n - 1 ? model.lanes[k + 1].z : P.Z;
      ld[i * 4 + 2] = L.lit;
      ld[i * 4 + 3] = L.flash * L.flash * (L.fr === 'f' ? -1 : L.fr === 'c' ? 0.25 : 1);
    }
    lt.needsUpdate = true;

    crew.begin();
    tn = 0;
    let bn = 0;
    for (const v of model.views) {
      const dim = v.on ? 1 : 0.16,
        id = v.j.id % 997;
      if (v.k >= 3) {
        if (tn < RUNNERS) runner(v, dim, ds, current, far, anim);
        continue;
      }
      const s = v.sc * mix(1.08, 1.28, far) * Math.min(1, v.a + 0.01),
        mv = drift(v, ds),
        [tone, hair, tail, face] = looks(id);
      way(v.x + (v.k === 2 ? 0 : ((id % 9) - 4) * 0.045), v.z, o);
      if (tight(o, v)) continue;
      if (v.k === 2) {
        const first = v.x > -1.5;
        crew.put(o.x, 0, o.z, 0, s, 0, ['set', anim * PACE.set + id / 9], ['walk', v.w], mv, dim * 0.86, 0.72 * dim, VEST[v.j.kind], tone, hair, tail, face, number(v.j));
        if (first && bn < 160) blocks.setMatrixAt(bn++, M.compose(_a.set(o.x - 0.62 * s, 0, o.z), R.identity(), S3.set(s, s, s)));
      } else {
        // the longer somebody has waited, the more they stand out
        const m = WARM[id % 9],
          w = mix(0.34, 0.74, v.old);
        crew.put(o.x, 0, o.z, ((id % 13) - 6) * 0.09 * (1 - mv), s, 0, [m, anim * PACE[m] + id / 13], ['walk', v.w], mv, w * dim, 0.3 * dim, C.copy(VEST[v.j.kind]).multiplyScalar(0.85), tone, hair, tail, face, number(v.j));
      }
    }
    // whoever has finished walks it off around the last bend; the failed are bent double
    for (const f of model.fans) {
      if (f.a < 0.02) continue;
      const id = f.j.id % 997,
        mv = drift(f, ds),
        [tone, hair, tail, face] = looks(id),
        bad = f.j.r === 'f',
        off = clamp((f.x - P.L + 1) / 3.5, 0, 1), // 0 at the line, 1 once they are clear of it
        s = mix((f.sc ?? 1) * mix(1, 1.5, far), 0.92 * mix(1.08, 1.28, far), off) * f.a * (f.big ?? 1);
      way(f.x + ((id % 9) - 4) * 0.11, f.z + ((id % 5) - 2) * 0.05, o);
      if (tight(o, f)) continue;
      const up = f.up > 0.04,
        idle = f.dn > 0.4 ? 'spent' : id % 3 ? 'rest' : 'shake';
      crew.put(
        o.x, 0, o.z,
        o.yaw + ((id % 11) - 5) * 0.12 * (1 - mv),
        s, 0,
        up ? ['cheer', anim * 1.1 + id / 7] : [idle, anim * PACE[idle] + id / 13],
        up && mv < 0.5 ? [idle, anim * PACE[idle] + id / 13] : ['walk', f.w],
        up && mv < 0.5 ? 1 - f.up : mv,
        mix(1.1, Math.min(1.5, f.lum) * (bad ? 0.8 : 0.5) * clamp(1.25 - (f.x - P.L) / 16, 0.45, 1), off), (bad ? 0.5 : 0.2) * Math.min(1, f.lum), bad ? SHIRT.f[id % 2] : f.j.r === 'c' ? SHIRT.c[id % 2] : C.copy(VEST[f.j.kind]).multiplyScalar(mix(1, 0.7, off)), tone, hair, tail, face, number(f.j),
      );
    }
    crew.end();
    for (const g of [under, glow]) g.instanceCount = crew.geo[0].instanceCount;
    strip.instanceCount = tn;
    tA.needsUpdate = tC.needsUpdate = true;
    if (beat % 60 === 0) for (const [j, b] of worn) if (b.at < beat - 30) worn.delete(j), free.push(b.i);

    /* the stand: half a day of finishes, a column is a few minutes */
    waveAt += ds;
    dayUp = mix(dayUp, model.col == null ? 0 : 1, still ? 1 : 1 - Math.exp(-dt * 12));
    if (model.col != null) dayAt = model.col;
    fansOf.begin();
    const dw = 0.5 / Math.max(1, model.day.length) + 1e-4,
      wx = waveAt * 0.24 - 0.08;
    for (const c of model.day) {
      const d = Math.abs(c.at - dayAt) < dw ? dayUp : 0,
        wv = waveAt < 6 ? Math.exp(-(((c.at - wx) / 0.03) ** 2)) : 0;
      for (let k = 0; k < c.who.length && k < P.rf; k++) {
        const [r, y] = farRow(k),
          a = seat(c.at, r),
          id = ((c.id * 31 + k * 101) % 997) + 1,
          bad = c.who[k] === 'f',
          up = Math.max(d, wv),
          [tone, hair, tail] = looks(id),
          m = bad ? 'slump' : 'sit';
        fansOf.put(
          a.x, y, a.z, Math.atan2(a.iz, a.ix) + ((id % 11) - 5) * 0.04, 0.96, 0,
          [m, anim * (bad ? 0.3 : 0.16) + id / 17], ['cheer', anim * 1.2 + id / 9], up,
          (bad ? 0.95 : 0.7) + up * 0.7, (bad ? 0.9 : 0.35) + d * 0.5, CROWD[c.who[k]][id % CROWD[c.who[k]].length], tone, hair, tail, -1, -1, // -1: long trousers
        );
      }
    }
    fansOf.end();

    model.lanes.forEach((L, i) => {
      const f = L.flash * L.flash,
        k = L.fr === 'f' ? [3.2, 0.5, 0.35] : L.fr === 'c' ? [0.5, 0.55, 0.7] : [0.6, 2.5, 2.8];
      beams.setMatrixAt(i, M.compose(_a.set(-P.S, 0.02, -(P.R0 + L.z + L.h / 2)), R.identity(), S3.set(1, 4.4, Math.max(0.5, L.h - 0.2))));
      const b = 0.2 * f * clamp((cam.position.distanceTo(_a) - 5) / 16, 0.06, 1); // a wall of light up close
      beams.setColorAt(i, C.setRGB(k[0] * b, k[1] * b, k[2] * b));
    });
    beams.count = n;
    beams.instanceMatrix.needsUpdate = beams.instanceColor.needsUpdate = true;
    blocks.count = bn;
    blocks.instanceMatrix.needsUpdate = true;

    for (let i = 0; i < DN; i++)
      if (dq[i * 4 + 3] > 0) {
        dq[i * 4 + 3] -= dt;
        const g = dv[i * 4 + 3];
        dv[i * 4 + 1] -= g * dt;
        if (g < 5) for (const k of [0, 1, 2]) dv[i * 4 + k] *= Math.exp(-dt * 1.4);
        for (const k of [0, 1, 2]) dp[i * 3 + k] += dv[i * 4 + k] * dt;
        if (dp[i * 3 + 1] < 0) dq[i * 4 + 3] = g < 5 ? Math.min(dq[i * 4 + 3], 0.3) : 0;
      }
    dg.attributes.position.needsUpdate = dg.attributes.l.needsUpdate = true;
    spray.material.uniforms.k.value = (H * pr) / Math.tan((fov * PI) / 360) / 2;

    const close = cam.position.y < 9;
    fine.visible = close;
    plain.layers.mask = close ? 2 : 3;
    towers.visible = close;
    ribShift.value *= Math.exp(-dt * 5);
    u.uRes.value.set((2 * Math.tan((fov * PI) / 360)) / (H * pr), 1 / (H * pr));
    mirrored();
    composer.render(dt);
  }
  const project = (a, y, c) => {
    way(a, c, o);
    return flat(o.x, y, o.z);
  };
  const flat = (x, y, z) => {
    _b.set(x, y, z).project(cam);
    return [((_b.x + 1) * W) / 2, ((1 - _b.y) * H) / 2, _b.z < 1 ? cam.position.distanceTo(_a.set(x, y, z)) : -1];
  };
  return {
    P,
    resize,
    frame,
    project,
    splash,
    pick: () => null,
    splat() {},
    // where the last finishers stand: rows around the bend, as far as the lane is long there
    endRow: (k, L) => {
      const r = P.R0 + L.z + L.h / 2,
        a = 2.2 + (k * 1.55 * Rm()) / r;
      return k < P.re && a < Rm() * 1.1 ? [P.L + a, 0] : null;
    },
    onDay: (f, k, up = 0) => {
      const [r, y] = farRow(k),
        a = seat(f, r);
      return flat(a.x, y + up, a.z);
    },
    cols: () => Math.floor(span() / 0.6),
    wave: () => {
      waveAt = still ? 9 : 0;
      paper();
    },
    settled: () => pos.distanceTo(gp) < 5,
    ribbon,
    slide: (w) => {
      ribShift.value = Math.min(0.45, ribShift.value + w / rib.width);
    },
    wake() {},
    spot(a, c, r, on) {
      if (a == null) {
        spot.on = 0;
        return;
      }
      way(a, c, o);
      if (sx == null || (Math.abs(o.x - sx) + Math.abs(o.z - sz) > 9 && spot.w < 0.05)) {
        sx = o.x;
        sz = o.z;
      }
      Object.assign(spot, { x: o.x, z: o.z, r: r * 0.7, on });
    },
    focus: (c) => (focus = c),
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
      yaw = clamp(yaw - dx * 0.004, -0.55, 0.55);
      pitch = clamp(pitch + dy * 0.004, 0.36, 1.45);
    },
  };
}
