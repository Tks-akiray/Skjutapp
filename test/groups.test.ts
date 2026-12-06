import { describe, expect, it } from 'vitest';
import {
  analyzeGroups,
  carryGroups,
  defaultGroup,
  ensureGroups,
  groupIdOf,
  nextGroupName,
  removeGroup,
  sessionGroupSummaries,
  shotsOfGroup,
  summarize,
} from '../src/analysis/groups';
import { getTarget } from '../src/targets/definitions';
import type { Shot, ShotGroup } from '../src/model';

const shot = (id: string, x: number, y: number, groupId?: string): Shot => ({ id, x, y, auto: true, groupId });
const g1: ShotGroup = { id: 'g1', name: 'Group 1', aim: { x: 0, y: 0 } };
const g2: ShotGroup = { id: 'g2', name: 'Group 2', aim: { x: 100, y: 50 } };
const grid = getTarget('grid');
const pistol = getTarget('issf-pistol-precision');

describe('shot groups', () => {
  it('older sessions have one implicit group that holds every shot', () => {
    const groups = ensureGroups(undefined);
    expect(groups).toEqual([defaultGroup()]);
    expect(groupIdOf(shot('a', 0, 0), groups)).toBe('g1');
    // A shot pointing at a group that no longer exists falls back to the first group.
    expect(groupIdOf(shot('b', 0, 0, 'gone'), [g1, g2])).toBe('g1');
    expect(shotsOfGroup([shot('a', 0, 0), shot('b', 1, 1, 'g2')], [g1, g2], 'g2').map((s) => s.id)).toEqual(['b']);
  });

  it('measures each group from its own point of aim', () => {
    const shots = [
      shot('a', -10, 0),
      shot('b', 10, 0),
      // Group 2 is aimed at (100, 50) and sits 5 mm right and 5 mm low of that.
      shot('c', 100, 55, 'g2'),
      shot('d', 110, 55, 'g2'),
    ];
    const [a1, a2] = analyzeGroups([g1, g2], shots, grid, 6.5);
    expect(a1.stats.count).toBe(2);
    expect(a1.stats.extremeSpread).toBeCloseTo(20);
    expect(a1.stats.center).toEqual({ x: 0, y: 0 });
    expect(a2.stats.extremeSpread).toBeCloseTo(10);
    expect(a2.stats.center.x).toBeCloseTo(5);
    expect(a2.stats.center.y).toBeCloseTo(5);
    expect(a1.score).toBeNull();
    const sum = summarize(a2);
    expect(sum).toMatchObject({ groupId: 'g2', name: 'Group 2', count: 2 });
    expect(sum.offsetXMm).toBeCloseTo(5);
  });

  it('scores each group separately on a ring target', () => {
    const shots = [shot('a', 0, 0), shot('b', 0, 60, 'g2')];
    const [a1, a2] = analyzeGroups([g1, { ...g2, aim: { x: 0, y: 0 } }], shots, pistol, 5.6);
    expect(a1.score?.total).toBe(10);
    expect(a2.score?.total).toBe(8);
  });

  it('removing a group moves its shots to the first remaining group', () => {
    const shots = [shot('a', 0, 0), shot('b', 1, 1, 'g2')];
    const r = removeGroup([g1, g2], shots, 'g2');
    expect(r.groups).toEqual([g1]);
    expect(r.shots.map((s) => groupIdOf(s, r.groups))).toEqual(['g1', 'g1']);
    // Removing the first group hands its shots to the next one; the last group stays.
    expect(removeGroup([g1, g2], shots, 'g1').shots.map((s) => s.groupId)).toEqual(['g2', 'g2']);
    expect(removeGroup([g1], shots, 'g1').groups).toEqual([g1]);
  });

  it('names new groups with the first free number', () => {
    expect(nextGroupName([g1])).toBe('Group 2');
    expect(nextGroupName([g1, { ...g2, name: 'Group 3' }])).toBe('Group 4');
  });

  it('re-detected holes keep the group of the hole they replace', () => {
    const old = [shot('a', 0, 0), shot('b', 50, 0, 'g2')];
    const found = [shot('x', 0.8, 0), shot('y', 51, 1), shot('z', 200, 200)];
    const out = carryGroups(found, old, [g1, g2], 5.6, 'g2');
    expect(out.map((s) => s.groupId)).toEqual(['g1', 'g2', 'g2']);
    expect(carryGroups(found, old, [g1, g2], 5.6, 'g1')[2].groupId).toBe('g1');
  });

  it('reads group summaries from sessions saved before groups existed', () => {
    const summary = { count: 5, extremeSpreadMm: 30, meanRadiusMm: 10, offsetXMm: 1, offsetYMm: 2 };
    expect(sessionGroupSummaries({ summary })).toEqual([{ ...summary, groupId: 'g1', name: 'Group 1' }]);
    const two = [
      { ...summary, groupId: 'g1', name: 'Group 1' },
      { ...summary, groupId: 'g2', name: 'Cold bore', count: 3 },
    ];
    expect(sessionGroupSummaries({ summary, groupSummaries: two })).toBe(two);
  });
});
