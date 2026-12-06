import type { CV, RGBAImage } from '../src/vision/cv';
import type { Point } from '../src/analysis/geometry';
import { ringDiameter, scoringDiameter, type RingTarget } from '../src/targets/definitions';
import { rng } from './synthetic';

/**
 * A more photo-like renderer than synthetic.ts, for stress-testing hole detection on an
 * already rectified ring target. It models what real holes look like rather than drawing
 * grey discs:
 *  - what shows through the hole depends on the backer (dark, cardboard, white);
 *  - the punched opening is usually smaller than the bullet (paper closes up);
 *  - in the black aiming mark the torn edge exposes white paper fibres;
 *  - on white paper the bullet leaves a grey wipe ring around the opening;
 *  - white ring numbers are printed inside the black;
 *  - uneven light, cast shadows, defocus and sensor noise.
 */

type RGB = [number, number, number];

export interface HoleStyle {
  /** Colour seen through the hole. */
  backing: RGB;
  /** Opening radius as a fraction of the bullet radius: [min, max]. */
  core: [number, number];
  /** Outer radius of the torn (white fibre) edge in the black, fraction of bullet radius. */
  rim: [number, number];
  /** Darkening (0..1) of the grey bullet-wipe ring on white paper. */
  wipe: number;
  /** Shadow of the paper edge inside the hole (0..1); matters for light backers. */
  edgeShadow: number;
}

export interface Lighting {
  /** Relative brightness change left → right, e.g. 0.3 = 30 % brighter on the right. */
  gradient: number;
  /** A cast shadow covering part of the target. */
  shadow?: { angle: number; offsetMm: number; strength: number; softMm: number };
  /** Gaussian blur sigma in px (defocus / motion). */
  blur: number;
  /** Sensor noise sigma in grey levels. */
  noise: number;
  /** Overall exposure multiplier. */
  exposure: number;
}

export interface RenderOpts {
  pxPerMm: number;
  caliberMm: number;
  shots: Point[]; // mm from center, y down
  style: HoleStyle;
  light: Lighting;
  seed: number;
}

export const PAPER: RGB = [228, 222, 204]; // buff target card
export const INK: RGB = [34, 34, 38];

export const BACKERS = {
  dark: [28, 26, 26] as RGB,
  grey: [118, 114, 108] as RGB,
  cardboard: [168, 128, 88] as RGB,
  white: [236, 234, 226] as RGB,
};

export const LIGHT_EVEN: Lighting = { gradient: 0.12, blur: 0.8, noise: 3, exposure: 1 };

function gaussian(rand: () => number) {
  const u = Math.max(1e-9, rand());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

/** A ragged closed outline: radius multiplier as a function of angle. */
function ragged(rand: () => number, amount: number) {
  const terms = [2, 3, 4, 5, 7].map((k) => ({ k, a: (amount * (0.4 + rand())) / Math.sqrt(k), p: rand() * Math.PI * 2 }));
  return (theta: number) => 1 + terms.reduce((s, t) => s + t.a * Math.cos(t.k * theta + t.p), 0);
}

/** Render a rectified ring target (target center = image center). */
export function renderRingTarget(cv: CV, t: RingTarget, o: RenderOpts) {
  const rand = rng(o.seed);
  const ppm = o.pxPerMm;
  const sizeMm = scoringDiameter(t) * 1.1;
  const S = Math.round(sizeMm * ppm);
  const c = S / 2;
  const paper = new cv.Scalar(PAPER[0], PAPER[1], PAPER[2], 255);
  const ink = new cv.Scalar(INK[0], INK[1], INK[2], 255);
  const m = new cv.Mat(S, S, cv.CV_8UC4, new cv.Scalar(150, 140, 125, 255)); // backer board
  const P = (x: number, y: number) => new cv.Point(Math.round(c + x * ppm), Math.round(c + y * ppm));

  // Card: the scoring area plus a margin.
  const half = (scoringDiameter(t) / 2) * 1.06;
  cv.rectangle(m, P(-half, -half), P(half, half), paper, -1);
  const blackR = (t.blackDiameterMm / 2) * ppm;
  cv.circle(m, P(0, 0), Math.round(blackR), ink, -1, cv.LINE_AA);

  const lineMm = t.ringStepMm > 30 ? 0.4 : 0.25;
  const lineT = Math.max(1, Math.round(lineMm * ppm));
  for (let ring = t.lowestRing; ring <= 10; ring++) {
    const r = (ringDiameter(t, ring) / 2) * ppm;
    cv.circle(m, P(0, 0), Math.round(r), r < blackR - 1 ? paper : ink, lineT, cv.LINE_AA);
  }
  const inner = (t.innerTenDiameterMm / 2) * ppm;
  cv.circle(m, P(0, 0), Math.round(inner), paper, lineT, cv.LINE_AA);

  // Ring numbers on all four axes: dark on the paper, white inside the black.
  const textH = (t.ringStepMm / 2) * 0.42;
  const scale = (textH * ppm) / 22;
  const th = Math.max(1, Math.round(0.14 * textH * ppm));
  const lastNumber = t.ringStepMm > 30 ? 9 : 8;
  for (let ring = t.lowestRing; ring <= lastNumber; ring++) {
    let rMid = (ringDiameter(t, ring) + ringDiameter(t, ring + 1)) / 4;
    // Where the black ends inside a ring (50 m rifle: ring 3), the number sits on the paper.
    const edge = t.blackDiameterMm / 2;
    if (Math.abs(rMid - edge) < textH * 0.8) rMid = edge + textH * 0.8;
    const color = rMid < edge ? paper : ink;
    for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
      cv.putText(m, String(ring), P(dx * rMid - textH * 0.35, dy * rMid + textH * 0.5), cv.FONT_HERSHEY_SIMPLEX, scale, color, th, cv.LINE_AA);
    }
  }

  const d = new Uint8ClampedArray(m.data);
  m.delete();

  // Holes.
  const br = (o.caliberMm / 2) * ppm;
  const lightDir = { x: -0.7, y: -0.7 };
  for (const s of o.shots) {
    const hx = c + s.x * ppm;
    const hy = c + s.y * ppm;
    const st = o.style;
    const coreR = br * (st.core[0] + (st.core[1] - st.core[0]) * rand());
    const rimR = br * (st.rim[0] + (st.rim[1] - st.rim[0]) * rand());
    const coreShape = ragged(rand, 0.12);
    const rimShape = ragged(rand, 0.22);
    const wipeR = br * 1.12;
    const shade = 1 + (rand() - 0.5) * 0.25;
    const back = st.backing.map((v) => v * shade);
    const reach = Math.ceil(Math.max(rimR * 1.5, wipeR) + 2);
    for (let y = Math.max(0, Math.floor(hy - reach)); y <= Math.min(S - 1, Math.ceil(hy + reach)); y++) {
      for (let x = Math.max(0, Math.floor(hx - reach)); x <= Math.min(S - 1, Math.ceil(hx + reach)); x++) {
        const dx = x - hx;
        const dy = y - hy;
        const dist = Math.hypot(dx, dy);
        const theta = Math.atan2(dy, dx);
        const i = (y * S + x) * 4;
        const isInk = d[i] < 100;
        const rc = coreR * coreShape(theta);
        if (dist <= rc) {
          // Through the hole: backer, darkened under the lit edge of the paper.
          const side = dist > 0 ? (dx * lightDir.x + dy * lightDir.y) / dist : 0;
          const depth = (rc - dist) / Math.max(1, br * 0.35);
          const sh = side > 0 && depth < 1 ? 1 - st.edgeShadow * side * (1 - depth) : 1;
          for (let k = 0; k < 3; k++) d[i + k] = back[k] * sh;
        } else if (dist <= rimR * rimShape(theta)) {
          // Torn edge: only visible where the surface was printed.
          if (isInk) for (let k = 0; k < 3; k++) d[i + k] = PAPER[k] * (0.86 + 0.12 * rand());
        } else if (dist <= wipeR && !isInk) {
          const fall = 1 - (dist - rc) / Math.max(1, wipeR - rc);
          for (let k = 0; k < 3; k++) d[i + k] *= 1 - st.wipe * (0.5 + 0.5 * fall);
        }
      }
    }
  }

  // Light, shadow, noise.
  const L = o.light;
  const sh = L.shadow;
  const nx = sh ? Math.cos(sh.angle) : 0;
  const ny = sh ? Math.sin(sh.angle) : 0;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let g = L.exposure * (1 + L.gradient * (x / S - 0.5));
      if (sh) {
        const dist = ((x - c) * nx + (y - c) * ny) / ppm - sh.offsetMm;
        const w = 1 / (1 + Math.exp(-dist / Math.max(0.1, sh.softMm)));
        g *= 1 - sh.strength * w;
      }
      const n = gaussian(rand) * L.noise;
      const i = (y * S + x) * 4;
      d[i] = d[i] * g + n;
      d[i + 1] = d[i + 1] * g + n;
      d[i + 2] = d[i + 2] * g + n;
    }
  }

  let image: RGBAImage = { data: d, width: S, height: S };
  if (L.blur > 0) {
    const src = cv.matFromImageData(image as ImageData);
    cv.GaussianBlur(src, src, new cv.Size(0, 0), L.blur);
    image = { data: new Uint8ClampedArray(src.data), width: S, height: S };
    src.delete();
  }
  return { image, aimPx: { x: c, y: c }, pxPerMm: ppm };
}

/** Random shots within maxR (mm), at least minSep apart. */
export function scatter(seed: number, n: number, maxR: number, minSep: number, minR = 0): Point[] {
  const rand = rng(seed * 7919 + 13);
  const out: Point[] = [];
  let guard = 0;
  while (out.length < n && guard++ < 10000) {
    const a = rand() * Math.PI * 2;
    const r = minR + Math.sqrt(rand()) * (maxR - minR);
    const p = { x: r * Math.cos(a), y: r * Math.sin(a) };
    if (out.every((q) => Math.hypot(q.x - p.x, q.y - p.y) > minSep)) out.push(p);
  }
  return out;
}

/** Save an RGBA image as a binary PPM (for eyeballing). */
export function toPpm(img: RGBAImage): Buffer {
  const buf = Buffer.alloc(img.width * img.height * 3);
  for (let i = 0; i < img.width * img.height; i++) {
    buf[i * 3] = img.data[i * 4];
    buf[i * 3 + 1] = img.data[i * 4 + 1];
    buf[i * 3 + 2] = img.data[i * 4 + 2];
  }
  return Buffer.concat([Buffer.from(`P6\n${img.width} ${img.height}\n255\n`), buf]);
}
