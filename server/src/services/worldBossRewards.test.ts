import { describe, expect, it } from 'vitest';
import { computeTrimmedMean, createWorldBossRewardPlan } from './worldBossRewards.js';

describe('world boss reward floor', () => {
  it('restores participation minimum, normal award and maximum', () => {
    const plan = createWorldBossRewardPlan({ low: { damage: 1 }, mid: { damage: 1000 }, high: { damage: 100000 } });
    expect(plan.basisDamage).toBe(1000);
    expect(plan.rewards.low).toEqual({ goldReward: 125000, fragmentReward: 8 });
    expect(plan.rewards.mid).toEqual({ goldReward: 250000, fragmentReward: 15 });
    expect(plan.rewards.high).toEqual({ goldReward: 500000, fragmentReward: 30 });
  });
  it('keeps the existing trimmed mean and handles small groups', () => {
    expect(computeTrimmedMean([])).toBe(0);
    expect(computeTrimmedMean([4])).toBe(4);
    expect(computeTrimmedMean([2, 6])).toBe(4);
    expect(computeTrimmedMean([1, 1000, 100000])).toBe(1000);
    expect(computeTrimmedMean(Array.from({ length: 20 }, (_, i) => i + 1))).toBe(10.5);
  });
  it('does not award zero damage', () => {
    expect(createWorldBossRewardPlan({ zero: { damage: 0 } }).rewards).toEqual({});
    expect(createWorldBossRewardPlan({}).rewards).toEqual({});
  });
  it('uses every attacker when some players already received rewards', () => {
    const participants = {
      paid: { damage: 1, rewarded: true },
      mid: { damage: 1000, rewarded: false },
      high: { damage: 100000, rewarded: false },
    };
    expect(createWorldBossRewardPlan(participants).basisDamage).toBe(1000);
  });
  it('rejects corrupted damage instead of crediting invalid currency', () => {
    for (const damage of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => createWorldBossRewardPlan({ player: { damage } })).toThrow(/Invalid/);
    }
  });
});
