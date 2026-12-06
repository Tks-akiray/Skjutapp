# Skjutapp — shot group analyzer

A web app (installable PWA) that analyzes shot groups from photos of paper targets.
Everything runs in the browser, so no photos leave the device. Sessions are stored
locally in IndexedDB.

## Features

- **Targets**: ISSF 25 m / 50 m precision pistol, ISSF 50 m rifle, square grid paper
  (you enter the square size), or any target with a manual two-point scale.
- **Automatic hole detection** (OpenCV.js in a Web Worker), plus manual correction:
  tap to add, tap to select, drag to move, Delete / Undo.
- **Perspective correction**:
  - Ring targets: the black aiming mark is found automatically and the image is
    rectified, then refined by fitting a homography to the ring lines (residual ≈ 0.1–0.5 mm).
  - Grid targets: you mark 4 corners of a rectangle of N×M squares.
- **Shot groups**: several groups on one picture. Add a group, press **Assign** and tap
  the holes that belong to it. Each group has its own colour, statistics, ring score and
  sight correction, and (except on ring targets, which have one center) its own aim point.
  In History every group is its own point in the trend chart.
- **Statistics**: group size (center-to-center and outside-to-outside), width × height,
  mean radius, group center offset, all in mm, MOA and mrad. Sight correction in clicks.
- **Ring score**: integer and decimal score, inner tens (X). A hole touching a ring
  line scores the higher value (gauging by bullet diameter).
- **History**: saved sessions, a trend chart (group size / mean radius / average score
  over time), and JSON export/import.

## Running

```sh
npm install
npm run dev        # development server
npm test           # unit + vision pipeline tests (Vitest)
npm run build      # production build → dist/
npm run preview    # serve the production build
```

To try it on a phone, run `npm run dev -- --host` and open the LAN address. Note that
installing the app as a PWA and working offline need HTTPS (or `localhost`). Serve
`dist/` over HTTPS for that.

## Project layout

```
src/
  analysis/      geometry, group stats, shot groups, scoring, MOA/MRAD + sight correction
  targets/       target definitions (ISSF ring dimensions)
  vision/        OpenCV pipeline (runs in a worker)
    rectify.ts       aim-mark detection, ellipse/quad/scale rectification
    ringRefine.ts    ring-line homography refinement (Levenberg–Marquardt)
    detectHoles.ts   hole detection (top/black-hat, half-max outlines, torn-rim filling,
                     print rejection by symmetry, shape checks, overlap split)
    worker.ts, client.ts, protocol.ts
  storage/       IndexedDB sessions, settings (localStorage)
  screens/       Import → Calibrate → Analyze, History
  components/    ZoomCanvas (pan/zoom/tap/drag), StatsPanel, TrendChart
test/            unit tests + synthetic-photo pipeline tests
```

The vision tests draw synthetic ISSF and grid targets with holes, printed numbers and
ring lines, warp them into skewed "photos" with lighting gradients and noise, and check
that every hole is found within 1.5 mm (pistol) / 0.75 mm (rifle) with no false positives.

`test/realistic.test.ts` is a harder benchmark for the hole detector alone. Its renderer
(`test/realistic.ts`) models what holes look like in real photos: dark, grey, cardboard
or white backers, openings smaller than the bullet, ragged white rims in the black, grey
bullet wipe on the paper, white ring numbers inside the black, cast shadows, blur and
low resolution. Each scenario has a floor for recall and false positives.

```sh
BENCH_OUT=bench.txt npx vitest run test/realistic.test.ts   # results table
DEBUG_DIR=out npx vitest run test/realistic.test.ts         # annotated images (PPM)
```

## How hole detection works

1. Work at a scale where a hole is about 14 px wide. Dark spots on the paper (black-hat)
   and light spots in the black (top-hat) are measured against a window larger than a hole.
2. Outlines are taken at half of the local peak, so they sit on the real edge whatever
   the contrast.
3. In the black of a ring target, a hole over a dark backer is only a ragged rim of torn
   white paper. Rims, also incomplete ones, are closed and filled. The known ring lines
   are left out of this step.
4. An opening removes thin structures (lines, text strokes).
5. Print check (ring targets): ring numbers are printed in opposite pairs, bullet holes
   are not. A blob whose surroundings repeat on the other side of the target is print; if
   only part of it repeats (a hole touching a number), the rest is kept.
6. Color check: a dark blob on the paper that is clearly colored (and not the brown of a
   cardboard or wood backer) is dark print or print in shadow, not a hole.
7. Remaining blobs must be of bullet size. Round ones are accepted as they are; ragged
   ones (torn paper, flaps casting shadows) are accepted as "to check" if the opening
   barely changed them; bigger ones are split.

On targets without a known aiming mark, large dark areas are treated as print (holes
there are light) only if their outline is clean and convex. A big ragged dark patch is a
tight group torn into one hole and is split into up to 8 holes "to check".

## Known limitations

- Detection has been tuned on synthetic photos, including photo-like ones (see above),
  but not yet on a set of real photos. The **Sensitivity** slider and manual editing
  cover the gaps.
- Thin paper in hard sunlight (holes torn into stars, flaps casting shadows) is still
  difficult: expect about half of such holes to be found.
- A group torn into one ragged hole is only estimated: the marks are spread over the
  hole, and the count is capped at 8.
- Holes over a white backer are nearly invisible on the white paper and are mostly missed
  there (they are found in the black).
- A hole that lands on a printed number can be merged with it or missed.
- The print check assumes the target is printed symmetrically about its center, as ISSF
  targets are.
- Overlapping holes are split by area and shape. They are marked orange ("to check").
- Ring-target ring dimensions follow the ISSF rules (pistol: 10-ring Ø50 mm, +50 mm per
  ring, black Ø200 mm; rifle 50 m: 10-ring Ø10.4 mm, +16 mm per ring, black Ø112.4 mm).
