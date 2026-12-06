import type { CV, RGBAImage } from './cv';
import type { Point } from '../analysis/geometry';

export interface DetectOptions {
  pxPerMm: number;
  caliberMm: number;
  /** Black aiming mark in rectified pixels (ring targets). Holes there are light, not dark. */
  black?: { cx: number; cy: number; r: number };
  /**
   * Radii (rectified pixels) of the ring lines printed around the center of `black`. The
   * lines inside the aiming mark are ignored, so they can't be mistaken for torn paper.
   */
  ringRadii?: number[];
  /** Only search inside this circle (rectified pixels). */
  roi?: { cx: number; cy: number; r: number };
  /** 0..1, higher finds fainter holes (and more false positives). Default 0.5. */
  sensitivity?: number;
  /** Development hook: receives intermediate single-channel images. */
  debug?: (name: string, img: RGBAImage) => void;
  /** Development hook: receives the measurements of every candidate blob. */
  trace?: (blob: BlobTrace) => void;
}

/** Measurements of a candidate blob (position in image pixels). */
export interface BlobTrace extends Point {
  ratio: number;
  circularity: number;
  solidity: number;
  elongation: number;
  retained: number;
  ringShare: number;
  twin: number;
  inDark: boolean;
  single: boolean;
}

export interface DetectedHole extends Point {
  /** 0..1 */
  confidence: number;
  /** True if the hole was split from an overlapping blob or has an irregular shape. */
  uncertain: boolean;
}

const odd = (n: number) => (Math.round(n) | 1);

/** Hole diameter (px) the detector works at; larger images are downscaled first. */
const WORK_HOLE_PX = 14;
/** Minimum share of the raw (un-opened) mask that must survive the opening. */
const MIN_RETAINED = 0.7;
/** A pixel belongs to a blob if it reaches this share of the strongest response nearby. */
const HALF_MAX = 0.5;
/** Opening disc as a share of the bullet diameter: thinner structures are print or lines. */
const OPEN_SHARE = 0.36;
/** Saturation (0..1) above which a dark, non-brown blob on the paper is colored print, not a hole. */
const PRINT_SATURATION = 0.42;
/** Half-width (mm) of the band cut out around a printed ring line: line + calibration error. */
const RING_LINE_TOL_MM = 0.7;
/**
 * Ring numbers are printed four times around the center; holes are not. A patch that
 * correlates this well (NCC) with two of the other three positions is print.
 */
const TWIN_NCC = 0.85;

/**
 * Detect bullet holes in a rectified target image.
 *
 * Holes are dark on white paper and light on the black aiming mark. We work at a scale
 * where a hole is ~14 px wide and compute a black-hat (dark spots) and a top-hat (light
 * spots) response with a window larger than a hole.
 *
 * The response is binarized at half of the local peak, so a blob's outline sits on the
 * real edge whatever the contrast (a fixed low threshold makes high-contrast print look
 * fat enough to pass for a hole). In the black, a hole over a dark backer is only a ring of
 * torn white paper around a center as dark as the ink, so small enclosed gaps are filled.
 * Opening with a disc about half a hole wide then removes thin structures (ring lines,
 * printed numbers). Remaining blobs must be filled, roughly round and of bullet size;
 * blobs the size of several holes are split.
 *
 * Filling also closes the loops of printed digits (8, 9, 6). Those are told apart by the
 * fact that print repeats on the opposite side of the target and holes do not.
 */
export function detectHoles(cv: CV, img: RGBAImage, opts: DetectOptions): DetectedHole[] {
  const sensitivity = opts.sensitivity ?? 0.5;
  const f = Math.min(1, WORK_HOLE_PX / (opts.caliberMm * opts.pxPerMm));
  const holeD = opts.caliberMm * opts.pxPerMm * f;
  const expectedArea = Math.PI * (holeD / 2) ** 2;
  const W = Math.max(1, Math.round(img.width * f));
  const H = Math.max(1, Math.round(img.height * f));
  // Pixel-center aware mapping between the original and the working image.
  const sx = W / img.width;
  const sy = H / img.height;
  const toWork = (p: Point) => ({ x: (p.x + 0.5) * sx - 0.5, y: (p.y + 0.5) * sy - 0.5 });
  const toOrig = (p: Point) => ({ x: (p.x + 0.5) / sx - 0.5, y: (p.y + 0.5) / sy - 0.5 });

  const src = cv.matFromImageData(img as ImageData);
  const gray = new cv.Mat();
  const blackhat = new cv.Mat();
  const tophat = new cv.Mat();
  const whiteZone = cv.Mat.zeros(H, W, cv.CV_8UC1);
  const blackZone = cv.Mat.zeros(H, W, cv.CV_8UC1);
  const mask = new cv.Mat();
  const rawMask = new cv.Mat();
  const filled = cv.Mat.zeros(H, W, cv.CV_8UC1);
  const rawResponse = new cv.Mat();
  const tmp = new cv.Mat();
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  const disc = (d: number) => cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(odd(d), odd(d)));
  const box = (d: number) => cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(odd(d), odd(d)));
  // Background window: large enough that a cluster of overlapping holes isn't hollowed out.
  // A square, not a disc: OpenCV runs box-shaped morphology separably, which makes this
  // step ~50× faster at this size, and the window's exact shape doesn't matter here.
  const big = box(holeD * 4);
  const peakK = box(holeD * 1.5);
  const openK = disc(Math.max(3, holeD * OPEN_SHARE));
  const k3 = disc(3);
  const seamK = disc(5);

  try {
    // Darkness = brightest color channel (HSV value). Holes are dark in every channel,
    // while colored print (red/orange/green sight-in targets) stays bright in at least one,
    // so it doesn't look like a hole. Black ink is dark either way.
    const ch = new cv.MatVector();
    cv.split(src, ch);
    const r = ch.get(0), g = ch.get(1), b = ch.get(2), a = ch.get(3);
    cv.max(r, g, gray);
    cv.max(gray, b, gray);
    [r, g, b, a].forEach((m) => m.delete());
    ch.delete();
    if (f < 1) cv.resize(gray, gray, new cv.Size(W, H), 0, 0, cv.INTER_AREA);
    cv.GaussianBlur(gray, gray, new cv.Size(3, 3), 0);

    // Zones: dark holes on light paper, light holes on dark print. The split is exact so a
    // hole straddling the edge of a dark area forms one connected blob.
    const white = new cv.Scalar(255);
    const roiMask = cv.Mat.zeros(H, W, cv.CV_8UC1);
    if (opts.roi) {
      const c = toWork({ x: opts.roi.cx, y: opts.roi.cy });
      cv.circle(roiMask, new cv.Point(Math.round(c.x), Math.round(c.y)), Math.round(opts.roi.r * sx), white, -1);
    } else {
      roiMask.setTo(white);
    }
    // Ring targets: the known aiming mark, and with it the target center.
    const ringCenter = opts.black ? toWork({ x: opts.black.cx, y: opts.black.cy }) : null;
    if (opts.black && ringCenter) {
      cv.circle(blackZone, new cv.Point(Math.round(ringCenter.x), Math.round(ringCenter.y)), Math.round(opts.black.r * sx), white, -1);
    } else {
      findDarkAreas(cv, gray, holeD, blackZone);
    }
    cv.bitwise_not(blackZone, whiteZone);
    const hasDark = cv.countNonZero(blackZone) > 0;

    // Dark spots on the paper and light spots in the black, each against its own
    // surroundings. On a ring target the other zone is painted over first, so a hole at
    // the edge of the aiming mark is not measured against the wrong background.
    if (ringCenter) {
      // Paper side: the black takes on the brightness of the paper next to it (not plain
      // white, which would turn a shadow falling across the edge into a dark spot).
      const local = new cv.Mat();
      const near = box(holeD * 1.5);
      gray.copyTo(tmp);
      tmp.setTo(new cv.Scalar(0), blackZone);
      cv.dilate(tmp, local, near);
      gray.copyTo(tmp);
      local.copyTo(tmp, blackZone);
      cv.morphologyEx(tmp, blackhat, cv.MORPH_BLACKHAT, big);
      local.delete();
      near.delete();
      // Black side: the paper becomes black.
      gray.copyTo(tmp);
      tmp.setTo(new cv.Scalar(0), whiteZone);
      cv.morphologyEx(tmp, tophat, cv.MORPH_TOPHAT, big);
    } else {
      // Dark areas found from the image have no exact outline, so nothing is painted over.
      cv.morphologyEx(gray, blackhat, cv.MORPH_BLACKHAT, big);
      cv.morphologyEx(gray, tophat, cv.MORPH_TOPHAT, big);
    }
    cv.bitwise_and(whiteZone, roiMask, whiteZone);
    cv.bitwise_and(blackZone, roiMask, blackZone);
    roiMask.delete();

    // Combined response (zones are disjoint 0/255 masks, so min() masks and max() merges).
    cv.min(blackhat, whiteZone, blackhat);
    cv.min(tophat, blackZone, tophat);
    cv.max(blackhat, tophat, rawResponse);
    if (hasDark) {
      // Blurred pixels along the edge of a dark area respond weakly in both zones, which
      // splits a hole straddling the edge. Bridge that seam within a narrow band only.
      const band = new cv.Mat();
      const k7 = disc(7);
      cv.morphologyEx(blackZone, band, cv.MORPH_GRADIENT, k7);
      k7.delete();
      cv.morphologyEx(rawResponse, tmp, cv.MORPH_CLOSE, seamK);
      tmp.copyTo(rawResponse, band);
      band.delete();
    }

    // Binarize: above the zone's noise threshold and at least half of the local peak.
    const thrWhite = zoneThreshold(cv, rawResponse, whiteZone, sensitivity);
    const thrBlack = hasDark ? zoneThreshold(cv, rawResponse, blackZone, sensitivity) : 255;
    cv.threshold(rawResponse, rawMask, thrWhite, 255, cv.THRESH_BINARY);
    cv.bitwise_and(rawMask, whiteZone, rawMask);
    if (hasDark) {
      cv.threshold(rawResponse, tmp, thrBlack, 255, cv.THRESH_BINARY);
      cv.bitwise_and(tmp, blackZone, tmp);
      cv.bitwise_or(rawMask, tmp, rawMask);
    }
    {
      // The peak ignores 1–2 px slivers (misregistered zone edge), which would otherwise
      // suppress a faint hole next to them.
      const peak = new cv.Mat();
      cv.erode(rawResponse, peak, k3);
      cv.dilate(peak, peak, peakK);
      peak.convertTo(peak, -1, HALF_MAX, 0);
      cv.compare(rawResponse, peak, tmp, cv.CMP_GE);
      cv.bitwise_and(rawMask, tmp, rawMask);
      peak.delete();
    }

    // Holes in the aiming mark of a ring target. Over a dark backer such a hole is only a
    // ragged, often incomplete rim of torn white paper around a center as dark as the ink.
    // Closing with a disc as wide as a hole turns rims and partial rims into filled blobs,
    // and any remaining enclosed gap up to the size of a hole is filled as well. This is
    // limited to ring targets, where the print in the black is known to be a few ring
    // lines and numbers (on grid paper every square would qualify).
    // Bounding box of the aiming mark (plus a margin), clipped to the image.
    const r0 = opts.black ? Math.ceil(opts.black.r * sx + holeD) : 0;
    const x0 = ringCenter ? Math.max(0, Math.floor(ringCenter.x - r0)) : 0;
    const y0 = ringCenter ? Math.max(0, Math.floor(ringCenter.y - r0)) : 0;
    const boxW = ringCenter ? Math.min(W, Math.ceil(ringCenter.x + r0)) - x0 : 0;
    const boxH = ringCenter ? Math.min(H, Math.ceil(ringCenter.y + r0)) - y0 : 0;
    if (opts.black && ringCenter && boxW > 0 && boxH > 0) {
      const rect = new cv.Rect(x0, y0, boxW, boxH);
      // Stay a little inside the nominal edge of the black: if the calibration is slightly
      // off, a sliver of paper along the edge looks like a bright rim.
      const zone = cv.Mat.zeros(rect.height, rect.width, cv.CV_8UC1);
      const inset = opts.black.r * sx - (RING_LINE_TOL_MM + 0.5) * opts.pxPerMm * f - 1;
      cv.circle(zone, new cv.Point(Math.round(ringCenter.x - x0), Math.round(ringCenter.y - y0)), Math.max(1, Math.round(inset)), white, -1);
      const raw = rawMask.roi(rect);
      const fill = filled.roi(rect);
      const rim = new cv.Mat();
      const closed = new cv.Mat();
      const inv = new cv.Mat();
      const cs = new cv.MatVector();
      const hi = new cv.Mat();
      const closeK = disc(holeD);
      cv.bitwise_and(raw, zone, rim);

      // Holes that are already complete (a light backer shows through: a solid round spot,
      // or a compact group of them) are left exactly as they are. The closing would glue
      // them to a ring line or a number next to them, shift their center and smooth away
      // the waist between two overlapping holes.
      const done = cv.Mat.zeros(rect.height, rect.width, cv.CV_8UC1);
      {
        const sol = new cv.Mat();
        const scs = new cv.MatVector();
        const shi = new cv.Mat();
        const k5 = disc(5);
        cv.morphologyEx(rim, sol, cv.MORPH_OPEN, openK);
        cv.findContours(sol, scs, shi, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
        for (let i = 0; i < scs.size(); i++) {
          const c = scs.get(i);
          const area = cv.contourArea(c);
          const perimeter = cv.arcLength(c, true);
          const hull = new cv.Mat();
          cv.convexHull(c, hull, false, true);
          const convex = area / Math.max(1, cv.contourArea(hull));
          hull.delete();
          c.delete();
          const round = perimeter > 0 ? (4 * Math.PI * area) / (perimeter * perimeter) : 0;
          if (area >= 0.6 * expectedArea && area <= 8 * expectedArea && convex >= 0.85 && (round >= 0.75 || area > 1.2 * expectedArea)) {
            cv.drawContours(done, scs, i, white, -1);
          }
        }
        cv.dilate(done, done, k5);
        rim.setTo(new cv.Scalar(0), done);
        [sol, scs, shi, k5].forEach((m) => m.delete());
      }
      if (opts.ringRadii?.length) {
        // Printed ring lines are as bright as torn paper. Their position is known, so keep
        // them out of the filling (the closing bridges the cut where a line crosses a hole).
        const lines = cv.Mat.zeros(rect.height, rect.width, cv.CV_8UC1);
        const thickness = Math.max(3, Math.round(2 * RING_LINE_TOL_MM * opts.pxPerMm * f) + 1);
        const c = new cv.Point(Math.round(ringCenter.x - x0), Math.round(ringCenter.y - y0));
        for (const rr of opts.ringRadii) {
          if (rr < opts.black.r - RING_LINE_TOL_MM * opts.pxPerMm) cv.circle(lines, c, Math.round(rr * sx), white, thickness);
        }
        rim.setTo(new cv.Scalar(0), lines);
        lines.delete();
      }
      cv.morphologyEx(rim, closed, cv.MORPH_CLOSE, closeK);
      cv.findContours(closed, cs, hi, cv.RETR_CCOMP, cv.CHAIN_APPROX_SIMPLE);
      const hier = hi.data32S;
      for (let i = 0; i < cs.size(); i++) {
        const c = cs.get(i);
        if (hier[i * 4 + 3] !== -1) {
          // An enclosed gap.
          if (cv.contourArea(c) <= expectedArea) cv.drawContours(closed, cs, i, white, -1);
        } else {
          // An outer boundary. If the whole thing is no bigger than one torn hole, a rim in
          // a few separate pieces is completed by filling its convex hull.
          const hull = new cv.Mat();
          cv.convexHull(c, hull, false, true);
          if (cv.contourArea(hull) <= 2.2 * expectedArea) {
            const hv = new cv.MatVector();
            hv.push_back(hull);
            cv.drawContours(closed, hv, 0, white, -1);
            hv.delete();
          }
          hull.delete();
        }
        c.delete();
      }
      cv.bitwise_and(closed, zone, closed);
      closed.setTo(new cv.Scalar(0), done);
      // Remember what was added (for debugging and blob measurements).
      cv.bitwise_not(raw, inv);
      cv.bitwise_and(closed, inv, fill);
      cv.bitwise_or(raw, closed, raw);
      [zone, raw, fill, rim, closed, inv, cs, hi, closeK, done].forEach((m) => m.delete());
    }

    // Thin features (lines, text strokes) vanish; filled holes survive.
    cv.morphologyEx(rawMask, mask, cv.MORPH_OPEN, openK);
    cv.morphologyEx(mask, mask, cv.MORPH_CLOSE, k3);

    if (opts.debug) {
      for (const [name, m] of [['mask', mask], ['rawMask', rawMask], ['rawResponse', rawResponse], ['darkZone', blackZone]] as const) {
        const rgba = new cv.Mat();
        cv.cvtColor(m, rgba, cv.COLOR_GRAY2RGBA);
        opts.debug(name, { data: new Uint8ClampedArray(rgba.data), width: rgba.cols, height: rgba.rows });
        rgba.delete();
      }
    }

    cv.findContours(mask, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);

    // How far a printed number's twin can be from the exact mirror position. A blob that is
    // only part of a number (the loop of a 9) is off-center by up to half the number's
    // height, and its twin is off by twice that: numbers are well under half a ring width
    // tall, so a quarter ring width, plus 2 mm for an inexact center.
    const ringWidth = opts.ringRadii?.length
      ? Math.max(...[...opts.ringRadii].sort((p, q) => p - q).map((v, i, all) => (i ? v - all[i - 1] : 0))) * sx
      : 0;
    const twinSearch = ringWidth > 0 ? ringWidth * 0.25 + 2 * opts.pxPerMm * f : holeD * 2;

    const holes: DetectedHole[] = [];
    const paperLevel = percentile(gray, 0.9);

    /** Measure one blob and add the hole(s) it contains. `residual`: what is left of a blob after removing print. */
    const consider = (c: InstanceType<CV['Mat']>, residual: boolean) => {
      const area = cv.contourArea(c);
      const ratio = area / expectedArea;
      // The opening a bullet leaves is often well under caliber (the paper closes up).
      // The upper limit is generous: torn paper around holes in black makes each hole
      // look bigger, and a tight group merges into one blob.
      if (ratio < 0.25 || ratio > 60) return;
      // Shapes cut by the image edge are unreliable (usually print running off the photo).
      const bb = cv.boundingRect(c);
      if (bb.x <= 0 || bb.y <= 0 || bb.x + bb.width >= W || bb.y + bb.height >= H) return;

      const perimeter = cv.arcLength(c, true);
      const circularity = perimeter > 0 ? (4 * Math.PI * area) / (perimeter * perimeter) : 0;
      const hull = new cv.Mat();
      cv.convexHull(c, hull, false, true);
      const solidity = area / Math.max(1, cv.contourArea(hull));
      hull.delete();

      const m = cv.moments(c);
      const center = { x: m.m10 / m.m00, y: m.m01 / m.m00 };
      // Elongation from second moments: two overlapping holes are clearly elongated.
      const mu20 = m.mu20 / m.m00;
      const mu02 = m.mu02 / m.m00;
      const mu11 = m.mu11 / m.m00;
      const tr = (mu20 + mu02) / 2;
      const spread = Math.sqrt(((mu20 - mu02) / 2) ** 2 + mu11 ** 2);
      const elongation = Math.sqrt((tr + spread) / Math.max(1e-9, tr - spread));

      const blobR = Math.sqrt(area / Math.PI);
      const win = blobR + holeD * 0.3;
      const retained = countInDisc(mask, center, win) / Math.max(1, countInDisc(rawMask, center, win));
      const ringShare = countInDisc(filled, center, blobR) / Math.max(1, area);
      const inDark = blackZone.data[Math.round(center.y) * W + Math.round(center.x)] > 0;
      // In the black a hole includes its torn rim, so it is never much under caliber;
      // what is left of small white print is.
      if (inDark && ratio < 0.5) return;
      // A hole shows the backer or a shadow: dark, grey, or the brown of cardboard and
      // wood. A blob of any other clear color that is not very dark is colored print that
      // happens to be dark: a deep red aiming mark, red print in the shadow of a fold.
      if (!inDark && !residual) {
        const color = blobColor(cv, c, bb, src, sx);
        const brownish = color.hue >= 15 && color.hue <= 70;
        if (color.saturation > PRINT_SATURATION && color.value > 0.25 * paperLevel && !brownish) return;
      }

      // Print check on ring targets: numbers are printed in opposite pairs, holes are not.
      // Whatever part of the blob is repeated on the other side of the target is print.
      let twin = 0;
      let cut = false;
      if (ringCenter && !residual && ratio < 8) {
        // A blob that looks like a clean hole needs two copies to be called print. One is
        // enough for a ragged scrap on the paper (what the opening leaves of a number) or,
        // in the black, for a blob that only exists because gaps were filled.
        const holeLike = inDark ? ringShare <= 0.1 : retained >= 0.85 && circularity >= 0.75 && solidity >= 0.9;
        const t = twinResidual(cv, gray, c, bb, ringCenter, holeD, twinSearch, holeLike);
        if (t) {
          twin = t.ncc;
          if (t.share < 0.3) {
            opts.trace?.({ ...toOrig(center), ratio, circularity, solidity, elongation, retained, ringShare, twin, inDark, single: true });
            t.parts.forEach((part) => part.delete());
            return;
          }
          if (t.share < 0.75) {
            // Print with a hole attached: carry on with what is not print.
            for (const part of t.parts) {
              try {
                consider(part, true);
              } finally {
                part.delete();
              }
            }
            cut = true;
          } else {
            t.parts.forEach((part) => part.delete());
          }
        }
      }
      // Number of holes in the blob. In the black, torn paper inflates the area, so
      // round parts are counted. On paper the area is a fair count too (an opening is
      // usually a little under caliber), and heavily overlapping holes merge into one
      // round shape with a single peak, so the larger estimate is taken.
      const peaks = ratio >= 1.1 ? blobPeaks(cv, c, holeD) : [];
      const count = inDark
        ? Math.max(1, peaks.length)
        : ratio < 1.1
          ? 1
          : Math.min(8, Math.max(peaks.length, ratio >= 1.5 || elongation >= 1.35 ? 2 : 1, Math.round(ratio / 0.85)));
      const single = count === 1;
      opts.trace?.({ ...toOrig(center), ratio, circularity, solidity, elongation, retained, ringShare, twin, inDark, single });
      if (cut) return;

      if (ratio < 3 && !residual) {
        // Small blobs: reject printed glyph remnants. Their raw strokes extend well beyond
        // the blob left after opening; for a hole the raw and opened masks nearly agree.
        if (solidity < 0.6) return;
        if (retained < MIN_RETAINED) return;
      }

      if (inDark && !residual && ratio < 8 && (circularity < 0.6 || solidity < 0.85 || (single && elongation > 1.8))) {
        // An irregular blob in the black is often a hole with something attached (a
        // number next to it, a scrap of torn paper). A wider opening detaches such
        // appendages; if a hole-sized piece remains, carry on with that.
        const parts = trimBlob(cv, c, bb, holeD);
        if (parts.length) {
          for (const part of parts) {
            try {
              consider(part, true);
            } finally {
              part.delete();
            }
          }
          return;
        }
      }

      if (!inDark && ratio < 8 && (single ? circularity < 0.6 || elongation > 2.2 : ratio < 2.5 && solidity < 0.89)) {
        // An irregular blob on the paper. Thin paper tears into a star and the flaps cast
        // shadows, so a real hole is often far from round. What tells it from print is that
        // the opening barely changed it (print leaves a scrap of a much larger shape). The
        // hole itself is the fattest part; flaps and shadows are thinner.
        if (residual || retained < 0.85 || solidity < 0.65 || elongation > 3) return;
        const cores = peaks.length ? peaks : [blobCore(cv, c, bb)];
        for (const p of cores) holes.push({ ...toOrig(p), confidence: 0.3, uncertain: true });
        return;
      }

      if (single) {
        if (circularity < (inDark ? 0.5 : 0.6) || elongation > 2.2) return;
        const sizeScore = 1 - Math.min(1, Math.abs(Math.log(ratio)) / Math.log(4));
        const confidence = Math.max(0, Math.min(1, circularity * 0.4 + solidity * 0.3 + sizeScore * 0.3));
        holes.push({
          ...toOrig(center),
          confidence: residual ? Math.min(confidence, 0.4) : confidence,
          uncertain: residual || circularity < 0.7 || solidity < 0.85 || ratio > 2.2 || elongation > 1.5,
        });
        return;
      }

      // Several holes: overlapping pairs or a tight group.
      // A blob about two holes big must be quite convex (printed digits can mimic a pair).
      if (ratio < 2.5 && solidity < 0.89 && !(inDark && ringCenter)) return;
      const centers = inDark ? peaks : splitBlob(cv, c, count);
      for (const p of centers) {
        holes.push({ ...toOrig(p), confidence: 0.4, uncertain: true });
      }
    };

    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i);
      try {
        consider(c, false);
      } finally {
        c.delete();
      }
    }
    return holes;
  } finally {
    [src, gray, blackhat, tophat, rawResponse, whiteZone, blackZone, mask, rawMask, filled, tmp, contours, hierarchy, big, peakK, openK, k3, seamK].forEach(
      (m) => m.delete(),
    );
  }
}

/** Rasterize a contour into a w×h mask whose origin is at (ox, oy). */
function rasterize(cv: CV, contour: InstanceType<CV['Mat']>, ox: number, oy: number, w: number, h: number) {
  const out = cv.Mat.zeros(h, w, cv.CV_8UC1);
  const vec = new cv.MatVector();
  const pts = contour.data32S;
  const arr: number[] = [];
  for (let i = 0; i < pts.length; i += 2) arr.push(pts[i] - ox, pts[i + 1] - oy);
  const local = cv.matFromArray(pts.length / 2, 1, cv.CV_32SC2, arr);
  vec.push_back(local);
  local.delete();
  cv.drawContours(out, vec, 0, new cv.Scalar(255), -1);
  vec.delete();
  return out;
}

/**
 * Mean color of the pixels inside a contour (given in working-image pixels; `scale` maps
 * them to the source image): brightness as max channel (0..255), saturation (0..1) and
 * hue (degrees).
 */
function blobColor(
  cv: CV,
  contour: InstanceType<CV['Mat']>,
  bb: { x: number; y: number; width: number; height: number },
  src: InstanceType<CV['Mat']>,
  scale: number,
): { value: number; saturation: number; hue: number } {
  const blob = rasterize(cv, contour, bb.x, bb.y, bb.width, bb.height);
  const d = src.data;
  let n = 0;
  let r = 0;
  let g = 0;
  let b = 0;
  for (let y = 0; y < bb.height; y++) {
    for (let x = 0; x < bb.width; x++) {
      if (!blob.data[y * bb.width + x]) continue;
      const sx = Math.min(src.cols - 1, Math.max(0, Math.round((x + bb.x + 0.5) / scale - 0.5)));
      const sy = Math.min(src.rows - 1, Math.max(0, Math.round((y + bb.y + 0.5) / scale - 0.5)));
      const i = (sy * src.cols + sx) * 4;
      r += d[i];
      g += d[i + 1];
      b += d[i + 2];
      n++;
    }
  }
  blob.delete();
  if (!n) return { value: 0, saturation: 0, hue: 0 };
  r /= n;
  g /= n;
  b /= n;
  const hi = Math.max(r, g, b);
  const lo = Math.min(r, g, b);
  const span = hi - lo;
  let hue = 0;
  if (span > 0) {
    if (hi === r) hue = ((g - b) / span) % 6;
    else if (hi === g) hue = (b - r) / span + 2;
    else hue = (r - g) / span + 4;
    hue = (hue * 60 + 360) % 360;
  }
  return { value: hi, saturation: hi > 0 ? span / hi : 0, hue };
}

/** The point of a blob farthest from its outline (center of its fattest part). */
function blobCore(
  cv: CV,
  contour: InstanceType<CV['Mat']>,
  bb: { x: number; y: number; width: number; height: number },
): Point {
  const pad = 2;
  const blob = rasterize(cv, contour, bb.x - pad, bb.y - pad, bb.width + 2 * pad, bb.height + 2 * pad);
  const dist = new cv.Mat();
  const noMask = new cv.Mat();
  try {
    cv.distanceTransform(blob, dist, cv.DIST_L2, 5);
    const best = cv.minMaxLoc(dist, noMask).maxLoc;
    return { x: best.x + bb.x - pad, y: best.y + bb.y - pad };
  } finally {
    [blob, dist, noMask].forEach((m) => m.delete());
  }
}

/** Open a blob with a disc 0.7 holes wide and return the outlines of what remains. */
function trimBlob(
  cv: CV,
  contour: InstanceType<CV['Mat']>,
  bb: { x: number; y: number; width: number; height: number },
  holeD: number,
): InstanceType<CV['Mat']>[] {
  const pad = 2;
  const blob = rasterize(cv, contour, bb.x - pad, bb.y - pad, bb.width + 2 * pad, bb.height + 2 * pad);
  const k = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(odd(holeD * 0.7), odd(holeD * 0.7)));
  const cs = new cv.MatVector();
  const hi = new cv.Mat();
  try {
    cv.morphologyEx(blob, blob, cv.MORPH_OPEN, k);
    cv.findContours(blob, cs, hi, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
    const parts: InstanceType<CV['Mat']>[] = [];
    for (let i = 0; i < cs.size(); i++) {
      const c = cs.get(i);
      const pts = c.data32S;
      const arr: number[] = [];
      for (let j = 0; j < pts.length; j += 2) arr.push(pts[j] + bb.x - pad, pts[j + 1] + bb.y - pad);
      parts.push(cv.matFromArray(pts.length / 2, 1, cv.CV_32SC2, arr));
      c.delete();
    }
    return parts;
  } finally {
    [blob, k, cs, hi].forEach((m) => m.delete());
  }
}

/**
 * Compare a blob with the point-mirrored side of a ring target. Ring numbers are printed
 * in opposite pairs, so print finds its twin there (normalized cross-correlation close to
 * 1) and a bullet hole does not.
 *
 * Returns null if nothing similar is found (two copies are required if `holeLike`). Otherwise `share` is the fraction of the blob
 * that is *not* repeated on the other side, and `parts` are the outlines of those leftovers
 * (a hole touching a number leaves the hole).
 */
function twinResidual(
  cv: CV,
  gray: InstanceType<CV['Mat']>,
  contour: InstanceType<CV['Mat']>,
  bb: { x: number; y: number; width: number; height: number },
  center: Point,
  holeD: number,
  searchR: number,
  holeLike: boolean,
): { ncc: number; share: number; parts: InstanceType<CV['Mat']>[] } | null {
  const min = 2 * Math.round(holeD) + 1;
  const tw = Math.max(bb.width + 6, min);
  const th = Math.max(bb.height + 6, min);
  const tx = Math.round(bb.x + bb.width / 2 - tw / 2);
  const ty = Math.round(bb.y + bb.height / 2 - th / 2);
  if (tx < 0 || ty < 0 || tx + tw > gray.cols || ty + th > gray.rows) return null;
  const search = Math.round(searchR);
  // Where the same number is printed again: straight across the center, and (ISSF targets
  // number both axes) a quarter turn to either side.
  const px = tx + tw / 2 - center.x;
  const py = ty + th / 2 - center.y;
  let best: { ncc: number; x: number; y: number } | null = null;
  let matches = 0;
  const tpl = gray.roi(new cv.Rect(tx, ty, tw, th));
  const res = new cv.Mat();
  const noMask = new cv.Mat();
  try {
    // A quarter turn away the twin is closer to the turned position than straight across.
    const spots = [
      [-px, -py, 1],
      [-py, px, 0.75],
      [py, -px, 0.75],
    ];
    for (let k = 0; k < spots.length; k++) {
      const [qx, qy, scale] = spots[k];
      const reach = Math.round(search * scale);
      const mx = Math.round(center.x + qx - tw / 2);
      const my = Math.round(center.y + qy - th / 2);
      const x0 = Math.max(0, mx - reach);
      const y0 = Math.max(0, my - reach);
      const x1 = Math.min(gray.cols, mx + tw + reach);
      const y1 = Math.min(gray.rows, my + th + reach);
      if (x1 - x0 < tw || y1 - y0 < th) continue;
      // Near the center the search area would contain the patch itself.
      if (tx < x1 && tx + tw > x0 && ty < y1 && ty + th > y0) continue;
      const area = gray.roi(new cv.Rect(x0, y0, x1 - x0, y1 - y0));
      cv.matchTemplate(area, tpl, res, cv.TM_CCOEFF_NORMED);
      const mm = cv.minMaxLoc(res, noMask);
      area.delete();
      if (mm.maxVal >= TWIN_NCC) {
        matches++;
        if (!best || mm.maxVal > best.ncc) best = { ncc: mm.maxVal, x: x0 + mm.maxLoc.x, y: y0 + mm.maxLoc.y };
      }
    }
  } finally {
    [tpl, res, noMask].forEach((m) => m.delete());
  }
  // One look-alike could be another bullet hole that happens to sit there; two can't.
  if (!best || matches < (holeLike ? 2 : 1)) return null;

  // What part of the blob is not repeated there? Compare grey levels after matching
  // brightness and contrast (one side may be in shadow), and ignore thin leftovers along
  // edges from a slightly inexact alignment.
  const blob = rasterize(cv, contour, tx, ty, tw, th);
  const rest = cv.Mat.zeros(th, tw, cv.CV_8UC1);
  const openK = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(odd(holeD * 0.3), odd(holeD * 0.3)));
  const cs = new cv.MatVector();
  const hi = new cv.Mat();
  try {
    const g = gray.data;
    const W = gray.cols;
    const n = tw * th;
    let sa = 0, sb = 0, saa = 0, sab = 0;
    const hist = new Uint32Array(256);
    for (let y = 0; y < th; y++) {
      for (let x = 0; x < tw; x++) {
        const a = g[(best.y + y) * W + best.x + x];
        const b = g[(ty + y) * W + tx + x];
        sa += a;
        sb += b;
        saa += a * a;
        sab += a * b;
        hist[b]++;
      }
    }
    const varA = saa - (sa * sa) / n;
    const gain = varA > 0 ? (sab - (sa * sb) / n) / varA : 1;
    const offset = (sb - gain * sa) / n;
    // Contrast of the patch: 5th to 95th percentile.
    let acc = 0;
    let lo = 0;
    let hiV = 255;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc < 0.05 * n) lo = v;
      if (acc < 0.95 * n) hiV = v;
    }
    const limit = 0.3 * Math.max(10, hiV - lo);
    for (let y = 0; y < th; y++) {
      for (let x = 0; x < tw; x++) {
        if (!blob.data[y * tw + x]) continue;
        const a = g[(best.y + y) * W + best.x + x];
        const b = g[(ty + y) * W + tx + x];
        if (Math.abs(b - (gain * a + offset)) > limit) rest.data[y * tw + x] = 255;
      }
    }
    cv.morphologyEx(rest, rest, cv.MORPH_OPEN, openK);
    const share = cv.countNonZero(rest) / Math.max(1, cv.countNonZero(blob));
    cv.findContours(rest, cs, hi, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
    const parts: InstanceType<CV['Mat']>[] = [];
    for (let i = 0; i < cs.size(); i++) {
      const c = cs.get(i);
      const pts = c.data32S;
      const arr: number[] = [];
      for (let j = 0; j < pts.length; j += 2) arr.push(pts[j] + tx, pts[j + 1] + ty);
      parts.push(cv.matFromArray(pts.length / 2, 1, cv.CV_32SC2, arr));
      c.delete();
    }
    return { ncc: best.ncc, share, parts };
  } finally {
    [blob, rest, openK, cs, hi].forEach((m) => m.delete());
  }
}

/**
 * Find large dark printed areas (aiming blacks) without knowing the target: regions much
 * darker than the paper and wider than a few holes. Holes, text and lines are too small to
 * count, so they stay in the light zone where they are found as dark spots.
 */
function findDarkAreas(cv: CV, v: InstanceType<CV['Mat']>, holeD: number, out: InstanceType<CV['Mat']>) {
  const paper = percentile(v, 0.9);
  const blurred = new cv.Mat();
  const k = odd(holeD) | 1;
  cv.GaussianBlur(v, blurred, new cv.Size(k, k), 0);
  cv.threshold(blurred, out, paper * 0.5, 255, cv.THRESH_BINARY_INV);
  blurred.delete();
  // A big dark patch can also be a tight group torn into one ragged hole. Print has a clean,
  // convex outline (disc, square, diamond); a ragged patch is left on the paper side, where
  // it is found as a cluster of holes. The outline is judged on the sharp image, with thin
  // light lines closed and thin dark lines removed first.
  {
    const fine = new cv.Mat();
    const cs = new cv.MatVector();
    const hi = new cv.Mat();
    const gapK = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(odd(holeD * 0.5), odd(holeD * 0.5)));
    const lineK = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(odd(holeD * 0.4), odd(holeD * 0.4)));
    cv.threshold(v, fine, paper * 0.5, 255, cv.THRESH_BINARY_INV);
    cv.morphologyEx(fine, fine, cv.MORPH_CLOSE, gapK);
    cv.morphologyEx(fine, fine, cv.MORPH_OPEN, lineK);
    cv.findContours(fine, cs, hi, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
    for (let i = 0; i < cs.size(); i++) {
      const c = cs.get(i);
      const hull = new cv.Mat();
      cv.convexHull(c, hull, false, true);
      const solidity = cv.contourArea(c) / Math.max(1, cv.contourArea(hull));
      hull.delete();
      c.delete();
      if (solidity < 0.85) {
        cv.drawContours(out, cs, i, new cv.Scalar(0), -1);
        cv.drawContours(out, cs, i, new cv.Scalar(0), odd(holeD * 1.5));
      }
    }
    [fine, cs, hi, gapK, lineK].forEach((m) => m.delete());
  }
  // 1) Fill light ring lines, numbers and holes inside dark areas (they would otherwise cut
  //    the black into thin annuli). 2) Keep only regions that can contain a disc ~3 holes
  //    wide, which drops text, lines and holes in the light paper.
  // Squares rather than discs: box morphology is separable and far faster at these sizes.
  const fill = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(odd(holeD * 1.8), odd(holeD * 1.8)));
  const kern = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(odd(holeD * 2.6), odd(holeD * 2.6)));
  cv.morphologyEx(out, out, cv.MORPH_CLOSE, fill);
  cv.morphologyEx(out, out, cv.MORPH_OPEN, kern);
  fill.delete();
  kern.delete();
}

/** Value below which a fraction q of an 8-bit image's pixels lie. */
function percentile(img: InstanceType<CV['Mat']>, q: number): number {
  const hist = new Uint32Array(256);
  const d = img.data;
  for (let i = 0; i < d.length; i++) hist[d[i]]++;
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= q * d.length) return v;
  }
  return 255;
}

/** Number of set pixels of a binary mask inside a disc. */
function countInDisc(mask: InstanceType<CV['Mat']>, c: Point, r: number): number {
  const d = mask.data;
  const w = mask.cols;
  const h = mask.rows;
  let set = 0;
  const r2 = r * r;
  for (let y = Math.max(0, Math.floor(c.y - r)); y <= Math.min(h - 1, Math.ceil(c.y + r)); y++) {
    for (let x = Math.max(0, Math.floor(c.x - r)); x <= Math.min(w - 1, Math.ceil(c.x + r)); x++) {
      if ((x - c.x) ** 2 + (y - c.y) ** 2 <= r2 && d[y * w + x]) set++;
    }
  }
  return set;
}

/**
 * Threshold for a response image inside a zone, from robust statistics (median + MAD) so
 * a few strong structures (holes, line residue) don't inflate it, with an absolute floor.
 */
function zoneThreshold(
  cv: CV,
  response: InstanceType<CV['Mat']>,
  zone: InstanceType<CV['Mat']>,
  sensitivity: number,
): number {
  if (cv.countNonZero(zone) === 0) return 255;
  const hist = new Uint32Array(256);
  const r = response.data;
  const z = zone.data;
  let n = 0;
  for (let i = 0; i < r.length; i++) {
    if (z[i]) {
      hist[r[i]]++;
      n++;
    }
  }
  const percentile = (q: number) => {
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= q * n) return v;
    }
    return 255;
  };
  const median = percentile(0.5);
  // MAD from the histogram of |v - median|.
  const dev = new Uint32Array(256);
  for (let v = 0; v < 256; v++) dev[Math.abs(v - median)] += hist[v];
  let acc = 0;
  let mad = 0;
  for (let d = 0; d < 256; d++) {
    acc += dev[d];
    if (acc >= 0.5 * n) {
      mad = d;
      break;
    }
  }
  const sigma = Math.max(1, 1.4826 * mad);
  const k = 10 - 6 * sensitivity; // 0 → 10σ, 1 → 4σ
  const floor = 45 - 30 * sensitivity; // 0 → 45, 1 → 15 grey levels
  return Math.max(floor, median + k * sigma);
}

/**
 * Hole centers inside a blob of overlapping holes: peaks of the distance transform (the
 * centers of the round parts), with greedy non-maximum suppression. Thin parts merged into
 * the blob (ring lines, text) are too narrow to produce peaks.
 */
export function blobPeaks(cv: CV, contour: InstanceType<CV['Mat']>, holeD: number): Point[] {
  const r = cv.boundingRect(contour);
  const pad = 2;
  const w = r.width + 2 * pad;
  const h = r.height + 2 * pad;
  const blob = cv.Mat.zeros(h, w, cv.CV_8UC1);
  const vec = new cv.MatVector();
  const dist = new cv.Mat();
  try {
    const pts = contour.data32S;
    const arr: number[] = [];
    for (let i = 0; i < pts.length; i += 2) arr.push(pts[i] - r.x + pad, pts[i + 1] - r.y + pad);
    const local = cv.matFromArray(pts.length / 2, 1, cv.CV_32SC2, arr);
    vec.push_back(local);
    local.delete();
    cv.drawContours(blob, vec, 0, new cv.Scalar(255), -1);
    cv.distanceTransform(blob, dist, cv.DIST_L2, 5);

    const minR = 0.36 * holeD;
    const d = dist.data32F;
    const cand: { x: number; y: number; v: number }[] = [];
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const v = d[y * w + x];
        if (v < minR) continue;
        // Local maximum in the 3×3 neighborhood.
        let isMax = true;
        for (let dy = -1; dy <= 1 && isMax; dy++)
          for (let dx = -1; dx <= 1; dx++) if (d[(y + dy) * w + x + dx] > v) { isMax = false; break; }
        if (isMax) cand.push({ x, y, v });
      }
    }
    cand.sort((a, b) => b.v - a.v);
    const peaks: { x: number; y: number; v: number }[] = [];
    for (const c of cand) {
      if (peaks.every((p) => Math.hypot(p.x - c.x, p.y - c.y) >= Math.max(0.55 * holeD, 0.9 * p.v))) peaks.push(c);
    }
    return peaks.map((p) => ({ x: p.x + r.x - pad, y: p.y + r.y - pad }));
  } finally {
    blob.delete();
    vec.delete();
    dist.delete();
  }
}

/** Split a blob of k overlapping holes into k centers with k-means on its pixels. */
function splitBlob(cv: CV, contour: InstanceType<CV['Mat']>, k: number): Point[] {
  const r = cv.boundingRect(contour);
  const blob = cv.Mat.zeros(r.height, r.width, cv.CV_8UC1);
  const vec = new cv.MatVector();
  try {
    // Shift the contour into the bounding box and rasterize it.
    const pts = contour.data32S;
    const arr: number[] = [];
    for (let i = 0; i < pts.length; i += 2) arr.push(pts[i] - r.x, pts[i + 1] - r.y);
    const local = cv.matFromArray(pts.length / 2, 1, cv.CV_32SC2, arr);
    vec.push_back(local);
    local.delete();
    cv.drawContours(blob, vec, 0, new cv.Scalar(255), -1);

    const px: Point[] = [];
    const d = blob.data;
    for (let y = 0; y < r.height; y++) {
      for (let x = 0; x < r.width; x++) if (d[y * r.width + x]) px.push({ x: x + r.x, y: y + r.y });
    }
    return kmeans(px, k);
  } finally {
    blob.delete();
    vec.delete();
  }
}

/** Deterministic k-means with farthest-point initialization. */
export function kmeans(points: Point[], k: number, iterations = 20): Point[] {
  if (points.length === 0) return [];
  const mean = points.reduce((s, p) => ({ x: s.x + p.x, y: s.y + p.y }), { x: 0, y: 0 });
  const centers: Point[] = [{ x: mean.x / points.length, y: mean.y / points.length }];
  // Farthest-point seeding (first center replaced by the point farthest from the mean).
  const far = (from: Point[]) => {
    let best = points[0];
    let bestD = -1;
    for (const p of points) {
      const d = Math.min(...from.map((c) => (p.x - c.x) ** 2 + (p.y - c.y) ** 2));
      if (d > bestD) {
        bestD = d;
        best = p;
      }
    }
    return best;
  };
  centers[0] = far(centers);
  while (centers.length < k) centers.push(far(centers));

  const assign = new Int32Array(points.length);
  for (let it = 0; it < iterations; it++) {
    for (let i = 0; i < points.length; i++) {
      let bi = 0;
      let bd = Infinity;
      for (let j = 0; j < k; j++) {
        const d = (points[i].x - centers[j].x) ** 2 + (points[i].y - centers[j].y) ** 2;
        if (d < bd) {
          bd = d;
          bi = j;
        }
      }
      assign[i] = bi;
    }
    const sums = centers.map(() => ({ x: 0, y: 0, n: 0 }));
    points.forEach((p, i) => {
      const s = sums[assign[i]];
      s.x += p.x;
      s.y += p.y;
      s.n += 1;
    });
    sums.forEach((s, j) => {
      if (s.n) centers[j] = { x: s.x / s.n, y: s.y / s.n };
    });
  }
  return centers;
}
