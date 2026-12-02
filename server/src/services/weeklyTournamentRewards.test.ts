import { describe, expect, it } from 'vitest';
import {
  buildWeeklyRewardPlan, weeklyRewardForRank, weeklyRewardTotals,
  WEEKLY_MEDAL_DEFINITIONS, WEEKLY_MEDAL_STAT_CAP, type WeeklyScoreRow,
} from './weeklyTournamentRewards.js';

const score = (playerId: string, points: number, overrides: Partial<WeeklyScoreRow> = {}): WeeklyScoreRow => ({
  cycleSequence: 2968, groupPublicId: 1, playerId, score: points,
  reachedScoreAt: '2026-11-29T12:00:00.000Z', ...overrides,
});

describe('weekly tournament rewards', () => {
  it('matches all ten displayed prize positions without legacy relic credits', () => {
    expect(Array.from({ length: 10 }, (_, i) => {
      const r = weeklyRewardForRank(i + 1, 100)!;
      return [r.arcaneChestQuantity, r.mythicChestQuantity, r.fragments, r.medalStatBonus];
    })).toEqual([
      [5, 0, 75, 20], [3, 2, 60, 18], [2, 1, 50, 16], [0, 3, 40, 14], [0, 2, 30, 12],
      [0, 1, 20, 10], [0, 1, 20, 10], [0, 1, 20, 10], [0, 1, 20, 10], [0, 1, 20, 10],
    ]);
    expect(weeklyRewardForRank(1)).not.toHaveProperty('relics');
  });
  it('does not award nonparticipants or ranks outside the top ten', () => {
    for (const rank of [0, -1, 1.5, 11, NaN, Infinity]) expect(weeklyRewardForRank(rank)).toBeNull();
    for (const points of [0, -1, NaN, Infinity]) expect(weeklyRewardForRank(1, points)).toBeNull();
  });
  it('keeps fourth and fifth prizes and medal definitions distinct', () => {
    expect(weeklyRewardForRank(4)!.medalId).not.toBe(weeklyRewardForRank(5)!.medalId);
    expect(WEEKLY_MEDAL_DEFINITIONS).toHaveLength(6);
    expect(new Set(WEEKLY_MEDAL_DEFINITIONS.map((m) => m.id)).size).toBe(6);
    expect(WEEKLY_MEDAL_STAT_CAP).toBe(1000);
  });
  it('ranks by score then time reached then stable player ID', () => {
    const plan = buildWeeklyRewardPlan([
      score('b', 100), score('a', 100),
      score('earlier', 100, { reachedScoreAt: '2026-11-28T12:00:00.000Z' }),
      score('winner', 200),
    ]);
    expect(plan.map((p) => p.playerId)).toEqual(['winner', 'earlier', 'a', 'b']);
    expect(plan.map((p) => p.rank)).toEqual([1, 2, 3, 4]);
  });
  it('restarts ranks per group and per week', () => {
    const plan = buildWeeklyRewardPlan([
      score('a', 5), score('b', 2, { groupPublicId: 2 }),
      score('a', 1, { cycleSequence: 2967 }),
    ]);
    expect(plan).toHaveLength(3);
    expect(plan.every((p) => p.rank === 1)).toBe(true);
  });
  it('excludes eleventh place and zero scores', () => {
    const plan = buildWeeklyRewardPlan([
      ...Array.from({ length: 11 }, (_, i) => score(String(i), 100 - i)),
      score('zero', 0, { groupPublicId: 2 }),
    ]);
    expect(plan).toHaveLength(10);
    expect(plan.some((p) => p.playerId === '10' || p.playerId === 'zero')).toBe(false);
  });
  it('rejects a player appearing in multiple groups in the same week', () => {
    expect(() => buildWeeklyRewardPlan([score('a', 5), score('a', 3, { groupPublicId: 2 })])).toThrow(/Duplicate/);
  });
  it('rejects unsafe aggregate values and invalid times', () => {
    expect(() => buildWeeklyRewardPlan([score('a', Number.MAX_SAFE_INTEGER + 1)])).toThrow(/Invalid/);
    expect(() => buildWeeklyRewardPlan([score('a', 1, { reachedScoreAt: 'invalid' })])).toThrow(/Invalid/);
  });
  it('calculates auditable totals for a full ten-player group', () => {
    const plan = buildWeeklyRewardPlan(Array.from({ length: 10 }, (_, i) => score(String(i), 10 - i)));
    expect(weeklyRewardTotals(plan)).toEqual({ players: 10, fragments: 355, arcaneChestQuantity: 10, mythicChestQuantity: 13 });
    expect(weeklyRewardTotals([])).toEqual({ players: 0, fragments: 0, arcaneChestQuantity: 0, mythicChestQuantity: 0 });
  });
});
