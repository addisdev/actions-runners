// What the pool and the track share: the colors people wear, and the light board that
// names the latest finishers.
import * as THREE from 'three';

const colors = (a) => a.map((c) => new THREE.Color(c));
export const TONE = colors(['#eab98f', '#d99e70', '#b9794a', '#8f5a34', '#623a20', '#e8b592', '#c98c5e', '#4a2b1a']),
  KC = colors(['#ff92dc', '#a57bff', '#3fe6ee', '#5cf59b']), // tests, builds, checks, releases
  HAIR = colors(['#0d0b0a', '#1a120d', '#2a1c12', '#0a0d10', '#3a2a1e']),
  SHIRT = {
    s: colors(['#1d6f78', '#2f9298', '#52b3b4', '#8fcfcf', '#1a5563', '#3b7f8c']),
    f: colors(['#ff5a45', '#ff6f5c']).map((c) => c.multiplyScalar(1.5)),
    c: colors(['#3b484e', '#4a585e']),
  },
  shirtOf = (r, who) => (SHIRT[r] || SHIRT.c)[who % (SHIRT[r] || SHIRT.c).length];

/** A strip of light: who finished last, newest on the left. Sets each item's width, `w`. */
export function lightBoard() {
  const canvas = document.createElement('canvas'),
    k = canvas.getContext('2d'),
    texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  function write(items) {
    k.fillStyle = '#02060a';
    k.fillRect(0, 0, canvas.width, canvas.height);
    k.textBaseline = 'middle';
    let x = 26;
    const y = canvas.height * 0.53;
    for (const it of items) {
      const word = (w, c, t) => {
        k.font = `${w} ${Math.round(canvas.height * 0.66)}px "Sofia Sans Extra Condensed","Arial Narrow",sans-serif`;
        k.fillStyle = c;
        k.fillText(t, x, y);
        x += k.measureText(t).width + 14;
      };
      const s = x;
      word(700, '#ffffff', it.app);
      word(500, '#a9c0c8', it.name);
      word(
        700,
        it.r === 'f' ? '#ff6b58' : it.r === 'c' ? '#6e858d' : '#7cf0ec',
        (it.r === 'f' ? 'failed ' : it.r === 'c' ? 'canceled ' : '') + it.time,
      );
      x += 46;
      it.w = x - s;
      if (x > canvas.width) break;
    }
    k.fillStyle = '#02060a';
    k.fillRect(canvas.width - 6, 0, 6, canvas.height);
    texture.needsUpdate = true;
  }
  return { canvas, texture, write };
}

/** The bloom pass keeps one broken or very hot pixel from lighting the whole picture. */
export function calmBloom(bloom) {
  const hp = bloom.materialHighPassFilter;
  hp.fragmentShader = hp.fragmentShader.replace(
    /vec4 texel = texture2D\(\s*tDiffuse,\s*vUv\s*\);/,
    'vec4 texel=texture2D(tDiffuse,vUv);if(!(texel.r>=0.&&texel.r<1e4&&texel.g>=0.&&texel.g<1e4&&texel.b>=0.&&texel.b<1e4))texel=vec4(0.,0.,0.,1.);texel.rgb=min(texel.rgb,vec3(3.5));',
  );
  hp.needsUpdate = true;
}
