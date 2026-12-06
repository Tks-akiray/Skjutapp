import type { Point } from './analysis/geometry';
import type { AngularUnit } from './analysis/units';

/** A shot in target space: mm from the aim point, y pointing down. */
export interface Shot extends Point {
  id: string;
  /** Found by auto-detection (vs. added by hand). */
  auto: boolean;
  /** Auto-detected but doubtful (overlap split / odd shape) — worth checking. */
  uncertain?: boolean;
  /** The shot group this shot belongs to. Missing = the first group. */
  groupId?: string;
}

/** A shot group: a set of shots fired at one point of aim. A picture can hold several. */
export interface ShotGroup {
  id: string;
  name: string;
  /**
   * Point of aim in target space (mm from the calibration's aim point, y down). Group
   * center offset and sight correction are measured from here. Always 0,0 on ring targets,
   * where every group is shot at the same center.
   */
  aim: Point;
}

/** A rectified image with scale and aim point. */
export interface Calibration {
  image: ImageData;
  pxPerMm: number;
  aimPx: Point;
  /** Ring-line refinement result (ring targets only). */
  refined?: boolean;
  residualMm?: number;
}

export interface SessionSummary {
  count: number;
  extremeSpreadMm: number;
  meanRadiusMm: number;
  offsetXMm: number;
  offsetYMm: number;
  score?: number;
  decimalScore?: number;
  xCount?: number;
}

/** Summary of one shot group of a saved session. */
export interface GroupSummary extends SessionSummary {
  groupId: string;
  name: string;
}

/** A session as stored in IndexedDB. */
export interface StoredSession {
  id: string;
  createdAt: number;
  updatedAt: number;
  targetId: string;
  distanceM: number;
  caliberMm: number;
  notes: string;
  shots: Shot[];
  pxPerMm: number;
  aimPx: Point;
  /** Rectified image (JPEG). */
  image: Blob;
  /** Small preview (JPEG). */
  thumb: Blob;
  /** Summary of the first shot group (the only one in sessions saved before groups existed). */
  summary: SessionSummary;
  /** Shot groups. Missing in older sessions: all shots form one group aimed at the aim point. */
  groups?: ShotGroup[];
  /** One summary per shot group, in the order of `groups`. */
  groupSummaries?: GroupSummary[];
}

export interface Settings {
  clickUnit: AngularUnit;
  clickValue: number;
  sensitivity: number;
  lastTargetId: string;
  /** Per target: last used distance (m) and caliber (mm). */
  perTarget: Record<string, { distanceM: number; caliberMm: number }>;
  /** Remembered grid square size (mm). Square counts are entered per photo. */
  grid: { squareMm: number };
}

export const newId = (): string =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** An open analysis (new, or loaded from history). */
export interface Work {
  /** Set once saved. */
  sessionId?: string;
  createdAt: number;
  targetId: string;
  distanceM: number;
  caliberMm: number;
  notes: string;
  calib: Calibration;
  shots: Shot[];
  /** At least one. */
  groups: ShotGroup[];
}
