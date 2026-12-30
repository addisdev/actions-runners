// The people at the track. Every movement is worked out once, corner by corner, and
// kept in a texture with one row for each moment, so the graphics card can play any
// of them for a thousand people at once and blend from one into the next.
// In a body's own space x is forward, y is up and z is its right hand; feet at y = 0.
import * as THREE from 'three';

const PI = Math.PI,
  TAU = PI * 2,
  mix = (a, b, k) => a + (b - a) * k,
  clamp = (v, a, b) => Math.max(a, Math.min(b, v)),
  add = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k],
  sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  nor = (a) => {
    const l = Math.hypot(...a) || 1;
    return [a[0] / l, a[1] / l, a[2] / l];
  },
  lerp = (a, b, k) => [mix(a[0], b[0], k), mix(a[1], b[1], k), mix(a[2], b[2], k)];

// a smooth curve through [when, value] pairs; `loop` joins the end to the beginning
function curve(keys, loop) {
  const n = keys.length,
    at = (i) => (loop ? [keys[((i % n) + n) % n][0] + Math.floor(i / n), keys[((i % n) + n) % n][1]] : keys[clamp(i, 0, n - 1)]);
  return (t) => {
    if (loop) t -= Math.floor(t);
    let i = loop ? -1 : 0;
    while (i < n - (loop ? 0 : 2) && at(i + 1)[0] <= t) i++;
    const [t0, a] = at(i),
      [t1, b] = at(i + 1),
      h = t1 - t0 || 1,
      k = clamp((t - t0) / h, 0, 1),
      [tp, p] = at(i - 1),
      [tn, q] = at(i + 2),
      m0 = ((b - p) / (t1 - tp || 1)) * h,
      m1 = ((q - a) / (tn - t0 || 1)) * h,
      k2 = k * k,
      k3 = k2 * k;
    return (2 * k3 - 3 * k2 + 1) * a + (k3 - 2 * k2 + k) * m0 + (-2 * k3 + 3 * k2) * b + (k3 - k2) * m1;
  };
}

/* ---------- movement ---------- */
const THIGH = 0.44,
  SHIN = 0.43,
  UPPER = 0.28,
  FORE = 0.25,
  SOLE = 0.075,
  HIP = 0.092,
  SHO = 0.18;
// one leg through a stride, 0 where the foot lands: hip, knee and ankle angles
const RUN = {
    h: curve([[0, 0.52], [0.13, 0.2], [0.3, -0.42], [0.42, -0.34], [0.56, 0.3], [0.7, 0.94], [0.82, 1.02], [0.92, 0.76]], true),
    k: curve([[0, 0.28], [0.13, 0.64], [0.3, 0.26], [0.42, 1.25], [0.56, 2.08], [0.7, 1.75], [0.82, 1.02], [0.92, 0.42]], true),
    q: curve([[0, -0.1], [0.13, 0.42], [0.3, -0.32], [0.42, -0.5], [0.56, -0.25], [0.7, -0.02], [0.82, 0.08], [0.92, 0.04]], true),
  },
  WALK = {
    h: curve([[0, 0.4], [0.3, 0], [0.52, -0.32], [0.64, -0.14], [0.8, 0.38], [0.9, 0.47]], true),
    k: curve([[0, 0.06], [0.12, 0.26], [0.35, 0.08], [0.5, 0.2], [0.63, 0.86], [0.75, 0.95], [0.9, 0.28]], true),
    q: curve([[0, -0.1], [0.1, 0], [0.35, 0.08], [0.5, -0.1], [0.62, -0.32], [0.75, 0.02], [0.9, 0]], true),
  };
const side = (yaw) => [Math.sin(yaw), 0, Math.cos(yaw)];
// two bones from `a` to `t`, the joint pushed toward `pole`
function reach(a, t, l1, l2, pole) {
  const d = sub(t, a),
    l = clamp(Math.hypot(...d), 0.08, (l1 + l2) * 0.998),
    u = nor(d),
    x = (l * l + l1 * l1 - l2 * l2) / (2 * l),
    p = nor(add(pole, u, -dot(pole, u)));
  return [add(add(a, u, x), p, Math.sqrt(Math.max(0, l1 * l1 - x * x))), add(a, u, l)];
}
function stride(G, f) {
  const legs = [-1, 1].map((s) => {
    const p = f + (s > 0 ? 0.5 : 0),
      h = G.h(p),
      k = Math.max(0.03, G.k(p)),
      kn = [Math.sin(h) * THIGH, -Math.cos(h) * THIGH, 0],
      an = add(kn, [Math.sin(h - k) * SHIN, -Math.cos(h - k) * SHIN, 0]),
      ft = h - k + G.q(p),
      low = Math.min(an[1] - 0.07 * Math.sin(ft), an[1] + 0.19 * Math.sin(ft)) - SOLE * Math.cos(ft);
    return { s, kn, an, ft, low };
  });
  return legs;
}
// how high the hips are at each moment, so that whichever foot is down is on the ground
function heights(G, lift) {
  const n = 48,
    a = Array.from({ length: n }, (_, i) => {
      const f = i / n,
        w = f % 0.5,
        need = (x) => -Math.min(...stride(G, x).map((l) => l.low));
      if (!lift || w <= 0.3) return need(f);
      const k = (w - 0.3) / 0.2,
        b = f - w;
      return mix(need(b + 0.3), need(b + 0.5), k) + lift * Math.sin(PI * k);
    });
  return (f) => {
    let v = 0;
    const x = (f - Math.floor(f)) * n;
    for (let k = -2; k <= 2; k++) {
      const i = Math.floor(x) + k,
        r = x - Math.floor(x);
      v += mix(a[(i + n) % n], a[(i + 1 + n) % n], r);
    }
    return v / 5;
  };
}
const RUN_Y = heights(RUN, 0.065),
  WALK_Y = heights(WALK, 0);

// the points a body hangs from; feet and hands are filled in by each movement
function frame(o) {
  const q = { yp: 0, yc: 0, hunch: 0, nod: 0, look: 0, ...o },
    zp = side(q.yp),
    zc = side(q.yc),
    up = nor(sub(q.N, q.H));
  q.up = up;
  q.zp = nor(add(zp, up, -dot(zp, up)));
  q.zc = nor(add(zc, up, -dot(zc, up)));
  const at = lerp(q.H, q.N, 0.84);
  q.hip = [-1, 1].map((s) => add(q.H, q.zp, s * HIP));
  q.sho = [-1, 1].map((s) => add(at, q.zc, s * SHO));
  return q;
}
const feet = (q, F, pole = [1, 0, 0]) => {
    q.leg = F.map(([x, y, z, f = 0], i) => {
      const a = [x, y + SOLE, z],
        [K, A] = reach(q.hip[i], a, THIGH, SHIN, pole[i]?.length ? pole[i] : pole);
      return { K, A, f };
    });
  },
  hands = (q, W, pole) => {
    q.arm = W.map((w, i) => {
      const [E, B] = reach(q.sho[i], w, UPPER, FORE, pole[i]);
      return { E, W: B };
    });
  },
  swing = (q, i, a, e, out = 0.13) => {
    const s = i ? 1 : -1,
      E = add(q.sho[i], nor([Math.sin(a), -Math.cos(a), s * out]), UPPER),
      f = a + e;
    return { E, W: add(E, nor([Math.sin(f), -Math.cos(f), -s * (0.12 + 0.34 * Math.max(0, Math.sin(f) * 0.5 + a * 0.5))]), FORE) };
  };
const sn = (f, k = 1, o = 0) => Math.sin((f * k + o) * TAU);

const MOVES = {
  run: [
    24,
    (f) => {
      const c = Math.cos((f + 0.5 - 0.76) * TAU),
        y = RUN_Y(f),
        q = frame({ H: [0, y, 0], N: [0.115, y + 0.565, 0], yp: 0.15 * c, yc: -0.3 * c, nod: -0.02 });
      q.leg = stride(RUN, f).map((l, i) => ({ K: add(q.hip[i], add(l.kn, [0, 0, -l.s * 0.02])), A: add(q.hip[i], add(l.an, [0, 0, -l.s * 0.045])), f: l.ft }));
      q.arm = [0, 1].map((i) => {
        const a = -0.17 - 0.82 * Math.cos((f + (i ? 0.5 : 0) - 0.76) * TAU);
        return swing(q, i, a, 1.68 + 0.36 * (a + 0.17));
      });
      return q;
    },
  ],
  walk: [
    24,
    (f) => {
      const c = Math.cos((f + 0.5 - 0.88) * TAU),
        y = WALK_Y(f),
        q = frame({ H: [0, y, sn(f, 1, 0.1) * 0.015], N: [0.03, y + 0.575, 0], yp: 0.1 * c, yc: -0.08 * c });
      q.leg = stride(WALK, f).map((l, i) => ({ K: add(q.hip[i], l.kn), A: add(q.hip[i], add(l.an, [0, 0, -l.s * 0.02])), f: l.ft }));
      q.arm = [0, 1].map((i) => swing(q, i, -0.05 - 0.42 * Math.cos((f + (i ? 0.5 : 0) - 0.88) * TAU), 0.35));
      return q;
    },
  ],
  jog: [
    16,
    (f) => {
      const y = 0.885 + Math.abs(sn(f)) * 0.035,
        q = frame({ H: [0, y, 0], N: [0.05, y + 0.572, 0], yc: sn(f) * 0.1 });
      feet(q, [-1, 1].map((s) => {
        const u = Math.max(0, sn(f, 1, s > 0 ? 0.5 : 0));
        return [-0.02 - u * 0.16, u * 0.17, s * 0.1, -u * 0.8];
      }));
      q.arm = [0, 1].map((i) => swing(q, i, -0.2 + sn(f, 1, i ? 0.5 : 0) * 0.3, 1.6, 0.2));
      return q;
    },
  ],
  shake: [
    24,
    (f) => {
      const w = sn(f) * 0.05,
        q = frame({ H: [0, 0.9, w], N: [0.02, 1.475, w * 0.3 + sn(f, 2) * 0.01], yp: sn(f) * 0.07, yc: -sn(f) * 0.05, nod: 0.06, look: sn(f, 1, 0.3) * 0.5 });
      feet(q, [-1, 1].map((s) => [0.02 * s, 0, s * 0.13]));
      hands(q, [-1, 1].map((s) => [0.05 + sn(f, 4, s > 0 ? 0.2 : 0) * 0.035, 0.93 + sn(f, 4) * 0.02, s * (0.31 + sn(f, 4, 0.25) * 0.02)]), [[-1, 0, -0.4], [-1, 0, 0.4]]);
      return q;
    },
  ],
  stretch: [
    24,
    (f) => {
      const b = sn(f) * 0.2,
        q = frame({ H: [0, 0.89, -b * 0.35], N: [0.01, 1.455, b * 0.75], look: 0 });
      feet(q, [-1, 1].map((s) => [0, 0, s * 0.17]));
      hands(q, [-1, 1].map((s) => [0.02, 1.915 - Math.abs(b) * 0.2, b * 2.1 + s * 0.035]), [[-0.3, 0, -1], [-0.3, 0, 1]]);
      return q;
    },
  ],
  quad: [
    16,
    (f) => {
      const w = sn(f) * 0.015,
        q = frame({ H: [0, 0.915, -0.04 + w], N: [0.04, 1.49, -0.03 - w], look: 0.1 });
      q.leg = [];
      feet(q, [[0, 0, -0.07], [-0.27, 0.56 + sn(f) * 0.012, 0.1, -1.9]], [[1, 0, 0], [0.4, -1, 0]]);
      hands(q, [[0.42, 1.31 + w * 2, -0.3], [-0.25, 0.75 + sn(f) * 0.012, 0.13]], [[0, -1, -0.4], [-0.6, 0, 0.7]]);
      return q;
    },
  ],
  set: [
    16,
    (f) => {
      const r = sn(f) * 0.5 + 0.5,
        x = r * 0.035,
        q = frame({ H: [-0.34 + x, 0.735 + r * 0.07, 0], N: [0.2 + x, 0.7 + r * 0.02, 0], hunch: 0.035, nod: 0.05 });
      feet(q, [[-0.36, 0.09, -0.1, -0.85], [-0.78, 0.14, 0.1, -1.05]], [[1, -0.25, 0], [1, -0.5, 0]]);
      hands(q, [-1, 1].map((s) => [0.17, 0.05, s * 0.24]), [[-0.5, 0, -0.6], [-0.5, 0, 0.6]]);
      return q;
    },
  ],
  rest: [
    24,
    (f) => {
      const b = sn(f, 2) * 0.008,
        w = sn(f) * 0.03,
        q = frame({ H: [0, 0.9, w], N: [0.015, 1.475 + b, w * 0.2], yp: 0.08, yc: sn(f) * 0.08, nod: -0.08 + sn(f, 2) * 0.02, look: sn(f, 1, 0.4) * 0.35 });
      feet(q, [[0.05, 0, -0.12], [-0.05, 0, 0.13]]);
      hands(q, [-1, 1].map((s) => [0.03, 1.0, w + s * 0.18]), [[-0.45, 0, -1], [-0.45, 0, 1]]);
      return q;
    },
  ],
  spent: [
    16,
    (f) => {
      const b = sn(f) * 0.022,
        q = frame({ H: [-0.2, 0.83, 0], N: [0.24, 1.17 + b, 0], hunch: 0.05, nod: 0.6 });
      feet(q, [-1, 1].map((s) => [0, 0, s * 0.16]));
      hands(q, q.leg.map((l, i) => add(l.K, [0.03, 0.07, i ? 0.02 : -0.02])), [[0, 0, -1], [0, 0, 1]]);
      return q;
    },
  ],
  cheer: [
    20,
    (f) => {
      const u = Math.abs(sn(f)) * 0.09,
        q = frame({ H: [0.12, 0.89 + u, 0], N: [0.13, 1.47 + u, sn(f) * 0.03], nod: -0.2 });
      feet(q, [-1, 1].map((s) => [0.12, u * 0.7, s * 0.12, -u * 3]));
      hands(q, [-1, 1].map((s) => [0.2 + sn(f, 1, 0.2) * 0.06, 1.9 + u + sn(f, 2, s > 0 ? 0.3 : 0) * 0.05, s * (0.27 + sn(f, 1, 0.1) * 0.08)]), [[-0.2, 0, -1], [-0.2, 0, 1]]);
      return q;
    },
  ],
  sit: [
    24,
    (f) => {
      const w = sn(f) * 0.02,
        q = frame({ H: [0, 0.52, 0], N: [0.05 + sn(f, 1, 0.3) * 0.02, 1.08, w], hunch: 0.02, look: sn(f, 1, 0.15) * 0.4 });
      feet(q, [-1, 1].map((s) => [0.43, 0, s * 0.13]), [0.6, 1, 0]);
      hands(q, [-1, 1].map((s) => [0.36, 0.64, s * 0.12]), [[-0.4, -0.6, -0.8], [-0.4, -0.6, 0.8]]);
      return q;
    },
  ],
  slump: [
    16,
    (f) => {
      const b = sn(f) * 0.015,
        q = frame({ H: [0, 0.52, 0], N: [0.34, 0.95 + b, 0], hunch: 0.06, nod: 0.75 });
      feet(q, [-1, 1].map((s) => [0.42, 0, s * 0.15]), [0.6, 1, 0]);
      hands(q, [-1, 1].map((s) => [0.53, 1.0 + b, s * 0.085]), [[0.6, -1, -0.5], [0.6, -1, 0.5]]);
      return q;
    },
  ],
};

/* ---------- the body ---------- */
// what a corner belongs to, for the shader
export const PART = { skin: 0, vest: 1, shorts: 2, shoe: 3, sole: 4, hair: 5, tail: 6, visor: 7, eye: 8, bib: 9, band: 10 };
const table = (rows) => (x) => {
  let i = 1;
  while (i < rows.length - 1 && x > rows[i][0]) i++;
  const a = rows[i - 1],
    b = rows[i],
    k = clamp((x - a[0]) / (b[0] - a[0] || 1), 0, 1),
    e = k * k * (3 - 2 * k);
  return a.slice(1).map((v, j) => mix(v, b[j + 1], e));
};
// up the trunk: half width, half depth, how far it sits forward
const TRUNK = table([
    [-0.1, 0.02, 0.02, 0],
    [-0.04, 0.11, 0.085, -0.004],
    [0.06, 0.158, 0.112, -0.01],
    [0.2, 0.148, 0.1, -0.004],
    [0.36, 0.128, 0.09, 0.004],
    [0.56, 0.152, 0.106, 0.01],
    [0.72, 0.184, 0.108, 0.008],
    [0.84, 0.192, 0.09, 0],
    [0.92, 0.112, 0.07, -0.004],
    [1, 0.054, 0.055, 0],
    [1.1, 0.05, 0.052, 0.008],
  ]),
  LEG = table([[0, 0.02], [0.015, 0.078], [0.12, 0.09], [0.3, 0.076], [0.46, 0.056], [0.53, 0.052], [0.64, 0.058], [0.78, 0.045], [0.93, 0.032], [0.98, 0.034], [1, 0.012]]),
  ARM = table([[0, 0.012], [0.02, 0.05], [0.1, 0.061], [0.22, 0.054], [0.36, 0.044], [0.5, 0.036], [0.62, 0.041], [0.9, 0.026], [0.98, 0.026], [1, 0.01]]);

function body(q, D, first) {
  const P = [],
    I = [],
    A = [],
    UV = [];
  // rows of rings; `f(i, t)` is the corner at row i and turn t
  const loft = (part, rows, n, f, t0 = 0, t1 = TAU) => {
    const wrap = t1 - t0 >= TAU - 1e-6,
      m = wrap ? n : n + 1,
      b0 = P.length / 3;
    for (let i = 0; i < rows.length; i++)
      for (let j = 0; j < m; j++) {
        P.push(...f(rows[i], t0 + ((t1 - t0) * j) / n));
        if (first) {
          A.push(part);
          UV.push(j / n, i / (rows.length - 1));
          if (i && (wrap || j < n)) {
            const a = b0 + (i - 1) * m + j,
              b = b0 + (i - 1) * m + ((j + 1) % m);
            I.push(a, b, a + m, b, b + m, a + m);
          }
        }
      }
  };
  const rows = (a, b, n) => Array.from({ length: n + 1 }, (_, i) => mix(a, b, i / n));
  // a tube along a path, its ring starting at the front
  const tube = (part, list, n, path, r, ref) =>
    loft(part, list, n, ((last) => (s, t) => {
      if (last?.s !== s) {
        const c = path(s),
          T = nor(sub(path(s + 0.01), path(s - 0.01))),
          B = nor(add(ref, T, -dot(ref, T)));
        last = { s, c, B, N: cross(B, T), r: r(s) };
      }
      return add(add(last.c, last.N, Math.cos(t) * last.r), last.B, Math.sin(t) * last.r);
    })());
  const bend = (a, b, c) => (s) => {
    const u = s * 2;
    if (u < 0.82) return add(a, sub(b, a), u);
    if (u > 1.18) return add(b, sub(c, b), u - 1);
    const p = lerp(a, b, 0.82),
      r = lerp(b, c, 0.18),
      k = (u - 0.82) / 0.36;
    return lerp(lerp(p, b, k), lerp(b, r, k), k);
  };
  /* trunk, vest, shorts, number */
  const back = nor(cross(q.zc, q.up)),
    trunk = (g) => (u, t) => {
      const [w, d, o] = TRUNK(u),
        z = nor(lerp(q.zp, q.zc, clamp(u, 0, 1))),
        b = nor(cross(z, q.up)),
        c = add(add(lerp(q.H, q.N, u), back, q.hunch * Math.sin(PI * clamp(u, 0, 1))), b, -o),
        x = Math.cos(t),
        y = Math.sin(t);
      return add(add(c, b, x * d * g + (g > 1 ? x * 0.004 : 0)), z, Math.sign(y) * Math.pow(Math.abs(y), 0.86) * (w * g + (g > 1 ? 0.004 : 0)));
    };
  loft(0, [...rows(0.7, 1, D.neck), 1.1], D.round, trunk(1));
  loft(1, rows(0.1, 0.875, D.trunk), D.round, trunk(1.05));
  loft(2, rows(-0.1, 0.17, D.shorts), D.round, trunk(1.1));
  for (const o of [PI, 0]) loft(9, rows(0.44, 0.7, 2), 6, trunk(1.13), o - 0.62, o + 0.62);
  /* legs and shoes */
  q.leg.forEach(({ K, A: an, f }, i) => {
    const H = add(q.hip[i], q.up, 0.01),
      ref = nor(add([0, 0, 1], q.zp)),
      path = bend(H, K, an);
    tube(0, [0, 0.015, ...rows(0.06, 0.97, D.leg), 1], D.limb, path, (s) => LEG(s)[0], ref);
    tube(2, rows(-0.045, 0.2, D.shorts + 1), D.limb, path, (s) => Math.max(0.088, LEG(clamp(s, 0, 1))[0]) * 1.08 + 0.004 + Math.max(0, s) * 0.09, ref);
    const u = [Math.cos(f), Math.sin(f), 0],
      n = [-Math.sin(f), Math.cos(f), 0],
      z = [0, 0, 1],
      shoe = (top, bot, w) => (s, t) => {
        // from heel to toe, narrow at the heel and low at the toe
        const e = Math.sqrt(Math.max(0, 1 - Math.pow(Math.abs(s * 2 - 1), 3.2))),
          x = -0.075 + s * 0.272,
          h = Math.sin(t) > 0 ? top * mix(1, 0.42, clamp(s * 1.5 - 0.35, 0, 1)) : bot;
        return add(add(add(an, u, x), n, -0.052 + (Math.sin(t) * h * e || 0)), z, Math.cos(t) * w * e * mix(0.8, 1.08, Math.sin(PI * clamp(s * 0.85, 0, 1))));
      };
    loft(3, [0.001, ...rows(0.03, 0.97, D.shoe), 0.999], D.limb, shoe(0.062, 0.008, 0.042));
    loft(4, [0.001, ...rows(0.03, 0.97, D.shoe), 0.999], D.limb, (s, t) => add(shoe(0.0, 0.022, 0.046)(s, t), n, Math.sin(t) > 0 ? 0.004 : 0));
  });
  /* arms and hands */
  q.arm.forEach(({ E, W }, i) => {
    tube(0, [0, 0.02, ...rows(0.06, 0.96, D.arm), 1], D.limb, bend(q.sho[i], E, W), (s) => ARM(s)[0], nor(add([0, 0, 1], q.zc)));
    const d = nor(sub(W, E)),
      B = nor(add([0, 0, 1], d, -d[2])),
      N = cross(B, d);
    loft(0, [0.001, ...rows(0.12, 0.88, D.hand), 0.999], D.limb, (s, t) => {
      const e = Math.sqrt(Math.max(0, 1 - (s * 2 - 1) ** 2));
      return add(add(add(W, d, -0.012 + s * 0.115), N, Math.cos(t) * e * 0.042), B, Math.sin(t) * e * 0.027);
    });
  });
  /* head */
  const up0 = nor(lerp(q.up, [0, 1, 0], 0.62)),
    cy = Math.cos(q.look),
    sy = Math.sin(q.look),
    fw0 = nor(add([1, 0, 0], up0, -up0[0])),
    fw = nor(add(fw0, up0, -Math.tan(q.nod))),
    hu = nor(cross(cross(fw, up0), fw)),
    zr = cross(fw, hu),
    F = add([fw[0] * cy, fw[1] * cy, fw[2] * cy], zr, sy),
    Z = cross(F, hu),
    c = add(add(q.N, hu, 0.132), F, 0.028);
  // s runs from chin to crown, t from the back around the right
  const head = (g) => (s, t) => {
    const y = s * 2 - 1,
      e = Math.sqrt(Math.max(0, 1 - y * y)),
      x = -Math.cos(t),
      jaw = mix(0.74, 1, clamp(s * 2.1, 0, 1)),
      r = x > 0 ? 0.095 * mix(0.9, 1, clamp(s * 2.4, 0, 1)) : 0.1 * mix(0.55, 1, clamp(s * 2, 0, 1));
    return add(add(add(c, hu, y * 0.128 * (g > 1 ? 1 + (g - 1) * 0.7 : 1)), F, x * e * r * g), Z, Math.sin(t) * e * 0.079 * jaw * g);
  };
  loft(0, [0.001, 0.04, ...rows(0.12, 0.88, D.head), 0.96, 0.999], D.round, head(1));
  loft(5, rows(0, 1, D.head), D.round, (r, t) => {
    const k = (1 - Math.cos(t)) / 2; // 0 at the back, 1 over the face
    return head(1.11)(mix(mix(0.3, 0.8, Math.pow(k, 0.75)), 0.999, r), t);
  });
  loft(10, rows(0.71, 0.79, 1), D.round, head(1.15));
  loft(7, rows(0.5, 0.655, 2), D.round, head(1.1), PI - 1.25, PI + 1.25);
  const ball = (part, at, r, n) => {
    loft(part, [0.001, ...rows(0.2, 0.8, n - 1), 0.999], Math.max(5, n * 2), (s, t) => {
      const y = s * 2 - 1,
        e = Math.sqrt(1 - y * y);
      return add(add(add(at, hu, y * r[1]), Z, -Math.cos(t) * e * r[2]), F, Math.sin(t) * e * r[0]);
    });
  };
  if (D.face) {
    for (const s of [-1, 1]) ball(8, head(0.97)(0.58, PI + s * 0.4), [0.012, 0.0135, 0.02], 4);
    ball(0, head(1.0)(0.46, PI), [0.018, 0.024, 0.013], 3);
    for (const s of [-1, 1]) ball(0, head(1.0)(0.52, PI + s * 1.62), [0.018, 0.03, 0.008], 3);
  }
  // tied-back hair: a knot and a tail that hangs behind it
  const kn = add(add(c, F, -0.105), hu, 0.045);
  tube(6, [0, 0.03, ...rows(0.15, 0.9, D.face ? 6 : 3), 1], D.face ? 8 : 5, (s) => add(add(kn, F, -0.09 * Math.sin(s * 2.2)), [0, -0.21 * s * s, 0]), (s) => 0.034 * Math.sqrt(Math.max(0.001, 1 - (s * 2 - 1) ** 4)) * mix(1, 0.6, s), Z);
  return { P, I, A, UV };
}
const FINE = { round: 24, limb: 12, neck: 6, trunk: 14, shorts: 5, leg: 18, arm: 14, hand: 4, head: 9, shoe: 7, face: 1 },
  PLAIN = { round: 9, limb: 6, neck: 2, trunk: 5, shorts: 1, leg: 7, arm: 5, hand: 1, head: 3, shoe: 2, face: 0 };

function bake(D) {
  const clips = {};
  let R = 0;
  for (const k in MOVES) {
    clips[k] = [R, MOVES[k][0]];
    R += MOVES[k][0];
  }
  let g, n, pos, nrm;
  for (const k in MOVES)
    for (let i = 0; i < MOVES[k][0]; i++) {
      const b = body(MOVES[k][1](i / MOVES[k][0]), D, !g);
      if (!g) {
        g = b;
        n = b.P.length / 3;
        pos = new Float32Array(n * R * 4);
        nrm = new Float32Array(n * R * 4);
      }
      const P = b.P,
        o = (clips[k][0] + i) * n * 4;
      for (let v = 0; v < n; v++) {
        pos[o + v * 4] = P[v * 3];
        pos[o + v * 4 + 1] = P[v * 3 + 1];
        pos[o + v * 4 + 2] = P[v * 3 + 2];
      }
      for (let t = 0; t < g.I.length; t += 3) {
        const a = g.I[t],
          c = g.I[t + 1],
          d = g.I[t + 2],
          ux = P[c * 3] - P[a * 3],
          uy = P[c * 3 + 1] - P[a * 3 + 1],
          uz = P[c * 3 + 2] - P[a * 3 + 2],
          vx = P[d * 3] - P[a * 3],
          vy = P[d * 3 + 1] - P[a * 3 + 1],
          vz = P[d * 3 + 2] - P[a * 3 + 2],
          x = uy * vz - uz * vy,
          y = uz * vx - ux * vz,
          z = ux * vy - uy * vx;
        for (const e of [a, c, d]) {
          nrm[o + e * 4] += x;
          nrm[o + e * 4 + 1] += y;
          nrm[o + e * 4 + 2] += z;
        }
      }
      for (let v = o; v < o + n * 4; v += 4) {
        const l = Math.hypot(nrm[v], nrm[v + 1], nrm[v + 2]) || 1;
        nrm[v] /= l;
        nrm[v + 1] /= l;
        nrm[v + 2] /= l;
      }
    }
  const tex = (d) => {
    const t = new THREE.DataTexture(d, n, R, THREE.RGBAFormat, THREE.FloatType);
    t.needsUpdate = true;
    return t;
  };
  const vp = new Float32Array(n * 2);
  for (let v = 0; v < n; v++) vp.set([v, g.A[v]], v * 2);
  return { n, clips, pos: tex(pos), nrm: tex(nrm), index: g.I, vp, uv: g.UV };
}
export const PEOPLE_V = /*glsl*/ `
attribute vec2 vp;attribute vec4 iP,iS,iA,iB;attribute vec3 iC,iT,iH;attribute vec2 iG;
uniform sampler2D uPos,uNrm;
vec3 at(sampler2D t,vec4 r){int v=int(vp.x+.5);return mix(texelFetch(t,ivec2(v,int(r.x+.5)),0).xyz,texelFetch(t,ivec2(v,int(r.y+.5)),0).xyz,r.z);}
vec3 body(out vec3 n){float k=iA.w;vec3 p=at(uPos,iA);n=at(uNrm,iA);if(k>.001){p=mix(p,at(uPos,iB),k);n=mix(n,at(uNrm,iB),k);}
  if((vp.y>5.5&&vp.y<6.5&&iG.x<.5)||(vp.y>6.5&&vp.y<7.5&&iG.y<.5)||(vp.y>9.5&&(iG.y<1.5)))p=vec3(0.,1.,0.);
  float c=cos(iS.y),s=sin(iS.y);p.yz=vec2(p.y*c-p.z*s,p.y*s+p.z*c);n.yz=vec2(n.y*c-n.z*s,n.y*s+n.z*c);
  float a=cos(iP.w),b=sin(iP.w);n=normalize(vec3(n.x*a-n.z*b,n.y,n.x*b+n.z*a));p*=iS.x;return vec3(p.x*a-p.z*b,p.y,p.x*b+p.z*a)+iP.xyz;}
`;

/** A crowd of up to `max`: `put` says who stands where and what they are doing. */
export function people(max, fine) {
  const kinds = [bake(PLAIN), ...(fine ? [bake(FINE)] : [])],
    size = { iP: 4, iS: 4, iA: 4, iB: 4, iC: 3, iT: 3, iH: 3, iG: 2 },
    at = {};
  for (const k in size) at[k] = new THREE.InstancedBufferAttribute(new Float32Array(max * size[k]), size[k]).setUsage(THREE.DynamicDrawUsage);
  const geo = kinds.map((b) => {
      const g = new THREE.InstancedBufferGeometry();
      g.setIndex(b.index);
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(b.n * 3), 3));
      g.setAttribute('vp', new THREE.BufferAttribute(b.vp, 2));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(b.uv, 2));
      for (const k in at) g.setAttribute(k, at[k]);
      g.instanceCount = 0;
      return g;
    }),
    clips = kinds[0].clips,
    row = (a, i, c, f, w) => {
      const [s, n] = clips[c],
        x = (f - Math.floor(f)) * n,
        k = Math.floor(x) % n;
      a.setXYZW(i, s + k, s + ((k + 1) % n), x - Math.floor(x), w);
    };
  let n = 0;
  return {
    geo,
    tex: kinds.map((b) => ({ uPos: { value: b.pos }, uNrm: { value: b.nrm } })),
    begin: () => (n = 0),
    /** `a`/`b`: [movement, how far through it]; `k`: how much of b. */
    put(x, y, z, yaw, s, lean, a, b, k, lum, glow, shirt, tone, hair, tail, face, bib) {
      if (n >= max) return;
      at.iP.setXYZW(n, x, y, z, yaw);
      at.iS.setXYZW(n, s, lean, lum, glow);
      row(at.iA, n, a[0], a[1], b ? k : 0);
      if (b) row(at.iB, n, b[0], b[1], bib);
      else at.iB.setW(n, bib);
      at.iC.setXYZ(n, shirt.r, shirt.g, shirt.b);
      at.iT.setXYZ(n, tone.r, tone.g, tone.b);
      at.iH.setXYZ(n, hair.r, hair.g, hair.b);
      at.iG.setXY(n, tail, face);
      n++;
    },
    end() {
      for (const g of geo) g.instanceCount = n;
      for (const k in at) {
        at[k].clearUpdateRanges();
        at[k].addUpdateRange(0, n * size[k]);
        at[k].needsUpdate = true;
      }
    },
  };
}
