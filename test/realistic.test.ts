import { beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { loadCvNode } from './cvNode';
import { matchPoints } from './synthetic';
import { BACKERS, LIGHT_EVEN, renderRingTarget, scatter, toPpm, type HoleStyle, type Lighting } from './realistic';
import { detectHoles, type BlobTrace, type DetectedHole } from '../src/vision/detectHoles';
import type { CV, RGBAImage } from '../src/vision/cv';
import type { Point } from '../src/analysis/geometry';
import { getTarget, ringLineRadii, scoringDiameter, type RingTarget } from '../src/targets/definitions';

let cv: CV;
beforeAll(async () => {
  cv = await loadCvNode();
});

const pistol = getTarget('issf-pistol-precision') as RingTarget;
const rifle = getTarget('issf-rifle-50m') as RingTarget;

const torn = (backing: [number, number, number], extra: Partial<HoleStyle> = {}): HoleStyle => ({
  backing,
  core: [0.6, 0.9],
  rim: [1.0, 1.35],
  wipe: 0.25,
  edgeShadow: 0.5,
  ...extra,
});

interface Scenario {
  name: string;
  target: RingTarget;
  pxPerMm: number;
  caliberMm: number;
  style: HoleStyle;
  light: Lighting;
  /** Shot layout for a seed. */
  shots: (seed: number) => Point[];
  /** Required recall and allowed false positives per image (regression floor). */
  minRecall: number;
  maxFalsePerImage: number;
}

const spread = (t: RingTarget, cal: number) => (seed: number) =>
  // Half the shots in the black, half anywhere in the scoring rings.
  [
    ...scatter(seed, 5, t.blackDiameterMm / 2 - cal, cal * 1.6),
    ...scatter(seed + 100, 5, scoringDiameter(t) / 2 - cal, cal * 1.6, t.blackDiameterMm / 2 + cal),
  ];

const shadow: Lighting = {
  ...LIGHT_EVEN,
  gradient: 0.25,
  shadow: { angle: 0.5, offsetMm: 10, strength: 0.5, softMm: 6 },
};

const P = { target: pistol, pxPerMm: 3.6, caliberMm: 5.6 };
const R = { target: rifle, pxPerMm: 9, caliberMm: 5.6 };

const SCENARIOS: Scenario[] = [
  { name: 'pistol .22, grey backer', ...P, style: torn(BACKERS.grey), light: LIGHT_EVEN, shots: spread(pistol, 5.6), minRecall: 0.95, maxFalsePerImage: 0.5 },
  { name: 'pistol .22, dark backer', ...P, style: torn(BACKERS.dark), light: LIGHT_EVEN, shots: spread(pistol, 5.6), minRecall: 0.9, maxFalsePerImage: 0.5 },
  { name: 'pistol .22, cardboard backer', ...P, style: torn(BACKERS.cardboard), light: LIGHT_EVEN, shots: spread(pistol, 5.6), minRecall: 0.95, maxFalsePerImage: 0.5 },
  { name: 'pistol .22, white backer', ...P, style: torn(BACKERS.white), light: LIGHT_EVEN, shots: spread(pistol, 5.6), minRecall: 0.45, maxFalsePerImage: 0.5 },
  { name: 'pistol .22, dark backer, shadow', ...P, style: torn(BACKERS.dark), light: shadow, shots: spread(pistol, 5.6), minRecall: 0.9, maxFalsePerImage: 0.5 },
  { name: 'pistol .22, dark backer, blurry', ...P, style: torn(BACKERS.dark), light: { ...LIGHT_EVEN, blur: 2.2, noise: 5 }, shots: spread(pistol, 5.6), minRecall: 0.9, maxFalsePerImage: 0.5 },
  { name: 'pistol .22, dark, underexposed', ...P, style: torn(BACKERS.dark), light: { ...LIGHT_EVEN, exposure: 0.55 }, shots: spread(pistol, 5.6), minRecall: 0.9, maxFalsePerImage: 0.5 },
  { name: 'pistol .22, dark backer, low-res', ...P, pxPerMm: 2, style: torn(BACKERS.dark), light: LIGHT_EVEN, shots: spread(pistol, 5.6), minRecall: 0.85, maxFalsePerImage: 0.5 },
  { name: 'pistol 9 mm, dark backer', ...P, caliberMm: 9, style: torn(BACKERS.dark), light: LIGHT_EVEN, shots: spread(pistol, 9), minRecall: 0.9, maxFalsePerImage: 2 },
  { name: 'pistol 9 mm, cardboard backer', ...P, caliberMm: 9, style: torn(BACKERS.cardboard), light: LIGHT_EVEN, shots: spread(pistol, 9), minRecall: 0.9, maxFalsePerImage: 1.0 },
  { name: 'pistol 4.5 mm wadcutter, dark', ...P, caliberMm: 4.5, style: torn(BACKERS.dark, { core: [0.9, 1.0], rim: [1.0, 1.1] }), light: LIGHT_EVEN, shots: spread(pistol, 4.5), minRecall: 0.8, maxFalsePerImage: 0.5 },
  { name: 'rifle .22, grey backer', ...R, style: torn(BACKERS.grey), light: LIGHT_EVEN, shots: spread(rifle, 5.6), minRecall: 0.9, maxFalsePerImage: 0.5 },
  { name: 'rifle .22, dark backer', ...R, style: torn(BACKERS.dark), light: LIGHT_EVEN, shots: spread(rifle, 5.6), minRecall: 0.85, maxFalsePerImage: 0.5 },
  { name: 'rifle .22, white backer', ...R, style: torn(BACKERS.white), light: LIGHT_EVEN, shots: spread(rifle, 5.6), minRecall: 0.45, maxFalsePerImage: 0.5 },
  { name: 'rifle .22, dark backer, shadow', ...R, style: torn(BACKERS.dark), light: shadow, shots: spread(rifle, 5.6), minRecall: 0.85, maxFalsePerImage: 0.5 },
  { name: 'pistol, no holes', ...P, style: torn(BACKERS.dark), light: LIGHT_EVEN, shots: () => [], minRecall: 0, maxFalsePerImage: 0 },
  { name: 'pistol, no holes, shadow', ...P, style: torn(BACKERS.dark), light: shadow, shots: () => [], minRecall: 0, maxFalsePerImage: 0 },
  { name: 'rifle, no holes, shadow', ...R, style: torn(BACKERS.dark), light: shadow, shots: () => [], minRecall: 0, maxFalsePerImage: 0 },
];

const SEEDS = process.env.BENCH_SEEDS ? Number(process.env.BENCH_SEEDS) : 3;

function annotate(img: RGBAImage, pxPerMm: number, aim: Point, truth: Point[], holes: DetectedHole[], caliberMm: number): RGBAImage {
  const m = cv.matFromImageData(img as ImageData);
  for (const t of truth) {
    cv.circle(m, new cv.Point(aim.x + t.x * pxPerMm, aim.y + t.y * pxPerMm), Math.round(caliberMm * pxPerMm * 0.9), new cv.Scalar(0, 220, 0, 255), 1);
  }
  for (const h of holes) {
    cv.circle(m, new cv.Point(h.x, h.y), Math.round(caliberMm * pxPerMm * 0.5), h.uncertain ? new cv.Scalar(255, 160, 0, 255) : new cv.Scalar(255, 0, 0, 255), 1);
  }
  const out = { data: new Uint8ClampedArray(m.data), width: m.cols, height: m.rows };
  m.delete();
  return out;
}

function run(s: Scenario) {
  let truthN = 0;
  let matched = 0;
  let falsePos = 0;
  let errSum = 0;
  let maxErr = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const shots = s.shots(seed);
    const r = renderRingTarget(cv, s.target, { pxPerMm: s.pxPerMm, caliberMm: s.caliberMm, shots, style: s.style, light: s.light, seed });
    // Calibration is never perfect: shift the assumed black by ~0.5 mm.
    const off = 0.5 * s.pxPerMm * (seed % 2 ? 1 : -1);
    const blobs: BlobTrace[] = [];
    const holes = detectHoles(cv, r.image, {
      trace: process.env.BENCH_TRACE ? (b) => blobs.push(b) : undefined,
      pxPerMm: r.pxPerMm,
      caliberMm: s.caliberMm,
      black: { cx: r.aimPx.x + off, cy: r.aimPx.y - off, r: (s.target.blackDiameterMm / 2) * r.pxPerMm },
      ringRadii: ringLineRadii(s.target).map((mm) => mm * r.pxPerMm),
      roi: { cx: r.aimPx.x, cy: r.aimPx.y, r: (scoringDiameter(s.target) / 2 + s.caliberMm) * r.pxPerMm },
    });
    if (process.env.BENCH_TRACE) {
      for (const b of blobs) {
        const mm = { x: (b.x - r.aimPx.x) / r.pxPerMm, y: (b.y - r.aimPx.y) / r.pxPerMm };
        const near = Math.min(Infinity, ...shots.map((t) => Math.hypot(t.x - mm.x, t.y - mm.y)));
        const kept = holes.some((h) => Math.hypot(h.x - b.x, h.y - b.y) < 2);
        appendFileSync(process.env.BENCH_TRACE, JSON.stringify({ scenario: s.name, seed, isHole: near < s.caliberMm * 0.6, kept, mm, ...b }) + '\n');
      }
    }
    const found = holes.map((h) => ({ x: (h.x - r.aimPx.x) / r.pxPerMm, y: (h.y - r.aimPx.y) / r.pxPerMm }));
    const m = matchPoints(shots, found, s.caliberMm / 2);
    truthN += shots.length;
    matched += m.matched;
    falsePos += m.falsePositives;
    maxErr = Math.max(maxErr, m.maxError);
    errSum += m.sumError;
    if (process.env.DEBUG_DIR) {
      mkdirSync(process.env.DEBUG_DIR, { recursive: true });
      const file = `${process.env.DEBUG_DIR}/${s.name.replace(/[^a-z0-9]+/gi, '_')}-${seed}.ppm`;
      writeFileSync(file, toPpm(annotate(r.image, r.pxPerMm, r.aimPx, shots, holes, s.caliberMm)));
    }
  }
  return {
    recall: truthN ? matched / truthN : 1,
    falsePerImage: falsePos / SEEDS,
    meanErrMm: matched ? errSum / matched : 0,
    maxErrMm: maxErr,
  };
}

/**
 * Regression floors, a little under what the detector achieves today. Known weak spots:
 * holes over a white backer are close to invisible on the white paper (only those in the
 * black are found), and a hole that lands on a printed number can be merged with it.
 *
 * BENCH_OUT=file writes a results table, DEBUG_DIR=dir writes annotated images,
 * BENCH_SEEDS=n changes the number of images per scenario.
 */
describe('hole detection on photo-like targets', () => {
  const rows: string[] = [];
  for (const s of SCENARIOS) {
    it(s.name, () => {
      const r = run(s);
      rows.push(
        `${s.name.padEnd(34)} recall ${(r.recall * 100).toFixed(0).padStart(3)} %  false/img ${r.falsePerImage.toFixed(1).padStart(4)}  err ${r.meanErrMm.toFixed(2)} mm (max ${r.maxErrMm.toFixed(2)})`,
      );
      expect(r.recall).toBeGreaterThanOrEqual(s.minRecall);
      expect(r.falsePerImage).toBeLessThanOrEqual(s.maxFalsePerImage);
    });
  }
  it('report', () => {
    if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, rows.join('\n') + '\n');
  });
});
