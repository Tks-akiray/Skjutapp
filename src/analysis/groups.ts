import { dist, sub, type Point } from './geometry';
import { groupStats, type GroupStats } from './stats';
import { scoreShots, type ScoreSummary } from './scoring';
import type { RingTarget, TargetDef } from '../targets/definitions';
import type { GroupSummary, SessionSummary, Shot, ShotGroup, StoredSession } from '../model';

export const DEFAULT_GROUP_ID = 'g1';

/** Marker colors per group (by position), readable on both paper and the black. */
export const GROUP_COLORS = ['#20c4f4', '#ffd23f', '#3ddc97', '#c084fc', '#ff8a5b', '#f2f2f2'];

export const groupColor = (index: number): string => GROUP_COLORS[index % GROUP_COLORS.length];

export const defaultGroup = (): ShotGroup => ({ id: DEFAULT_GROUP_ID, name: 'Group 1', aim: { x: 0, y: 0 } });

/** The groups of a session, with the single implicit group of sessions saved before groups existed. */
export const ensureGroups = (groups: ShotGroup[] | undefined): ShotGroup[] =>
  groups && groups.length ? groups : [defaultGroup()];

/** Id of the group a shot belongs to. Shots without a (known) group belong to the first one. */
export function groupIdOf(shot: Pick<Shot, 'groupId'>, groups: ShotGroup[]): string {
  return shot.groupId && groups.some((g) => g.id === shot.groupId) ? shot.groupId : groups[0].id;
}

export const shotsOfGroup = <T extends Pick<Shot, 'groupId'>>(shots: T[], groups: ShotGroup[], groupId: string): T[] =>
  shots.filter((s) => groupIdOf(s, groups) === groupId);

/** First unused "Group N" name. */
export function nextGroupName(groups: ShotGroup[]): string {
  for (let n = groups.length + 1; ; n++) {
    const name = `Group ${n}`;
    if (!groups.some((g) => g.name === name)) return name;
  }
}

/** Remove a group. Its shots move to the first remaining group. The last group cannot be removed. */
export function removeGroup(groups: ShotGroup[], shots: Shot[], id: string): { groups: ShotGroup[]; shots: Shot[] } {
  if (groups.length < 2 || !groups.some((g) => g.id === id)) return { groups, shots };
  const rest = groups.filter((g) => g.id !== id);
  const moved = shots.map((s) => (groupIdOf(s, groups) === id ? { ...s, groupId: rest[0].id } : s));
  return { groups: rest, shots: moved };
}

/**
 * Give newly detected shots the group of the shot they replace: the nearest old shot
 * within a bullet diameter. Holes that are new go to `fallbackId`.
 */
export function carryGroups(found: Shot[], old: Shot[], groups: ShotGroup[], caliberMm: number, fallbackId: string): Shot[] {
  return found.map((f) => {
    let best: Shot | null = null;
    let bestD = caliberMm;
    for (const o of old) {
      const d = dist(f, o);
      if (d <= bestD) {
        bestD = d;
        best = o;
      }
    }
    return { ...f, groupId: best ? groupIdOf(best, groups) : fallbackId };
  });
}

export interface GroupAnalysis {
  group: ShotGroup;
  /** Position of the group in the list (for its color). */
  index: number;
  /** The group's shots, in shot order. */
  shots: Shot[];
  /** Statistics relative to the group's own point of aim. */
  stats: GroupStats;
  /** Ring score (ring targets only; scored from the target center). */
  score: ScoreSummary | null;
}

/** Statistics and score of every group. */
export function analyzeGroups(groups: ShotGroup[], shots: Shot[], target: TargetDef, caliberMm: number): GroupAnalysis[] {
  return groups.map((group, index) => {
    const own = shotsOfGroup(shots, groups, group.id);
    return {
      group,
      index,
      shots: own,
      stats: groupStats(own.map((s) => sub(s, group.aim)), caliberMm),
      score: target.kind === 'ring' ? scoreShots(target as RingTarget, own, caliberMm) : null,
    };
  });
}

export function summarize(a: GroupAnalysis): GroupSummary {
  return {
    groupId: a.group.id,
    name: a.group.name,
    count: a.stats.count,
    extremeSpreadMm: a.stats.extremeSpread,
    meanRadiusMm: a.stats.meanRadius,
    offsetXMm: a.stats.center.x,
    offsetYMm: a.stats.center.y,
    score: a.score?.total,
    decimalScore: a.score?.decimalTotal,
    xCount: a.score?.xCount,
  };
}

/** Per-group summaries of a stored session (one implicit group for older sessions). */
export function sessionGroupSummaries(s: Pick<StoredSession, 'summary' | 'groupSummaries'>): GroupSummary[] {
  if (s.groupSummaries?.length) return s.groupSummaries;
  const only: SessionSummary = s.summary;
  return [{ ...only, groupId: DEFAULT_GROUP_ID, name: 'Group 1' }];
}

/** A point of aim given in image pixels, as a group aim (mm from the calibration's aim point). */
export const aimFromPx = (p: Point, aimPx: Point, pxPerMm: number): Point => ({
  x: (p.x - aimPx.x) / pxPerMm,
  y: (p.y - aimPx.y) / pxPerMm,
});
