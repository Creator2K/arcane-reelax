import { describe, expect, it } from 'vitest';
import {
  MASTERY_RARITIES,
  computeMasteryRequiredQuantity,
  computeCurrentStageMasteryFishIds,
  type MasteryLockTargetInput,
} from './mastery.js';

describe('computeMasteryRequiredQuantity', () => {
  it('aligns arcane mastery quantities with official Math.round(1.2^lv) capped at 7', () => {
    const actual = Array.from({ length: 15 }, (_, lv) => computeMasteryRequiredQuantity('arcane', lv));
    expect(actual).toEqual([
      1, 1, 1, // Lv1-3
      2, 2, 2, // Lv4-6
      3,       // Lv7
      4, 4,    // Lv8-9
      5,       // Lv10
      6,       // Lv11
      7, 7, 7, 7, // Lv12+
    ]);
  });

  it('keeps non-arcane 1.2x ceiling progression intact', () => {
    expect(computeMasteryRequiredQuantity('common', 0)).toBe(2500);
    expect(computeMasteryRequiredQuantity('common', 1)).toBe(3000);
    expect(computeMasteryRequiredQuantity('exotic', 0)).toBe(2);
    expect(computeMasteryRequiredQuantity('exotic', 1)).toBe(3);
  });
});

describe('computeCurrentStageMasteryFishIds', () => {
  function makeBiomeTargets(biomeId: string, levels = 3): MasteryLockTargetInput[] {
    const out: MasteryLockTargetInput[] = [];
    for (let lv = 0; lv < levels; lv++) {
      for (const rarity of MASTERY_RARITIES) {
        out.push({
          id: `${biomeId}_${rarity}_lv${lv}`,
          biomeId,
          rarity,
          levelIndex: lv,
          fishId: `${biomeId}_${rarity}_fish_${lv % 2}`,
        });
      }
    }
    return out;
  }

  it('locks only unlocked biomes and only rarities strictly at current biomeLevel', () => {
    const targets = [
      ...makeBiomeTargets('b_001', 3),
      ...makeBiomeTargets('b_002', 3), // locked biome
    ];
    // In b_001: common and arcane finished lv0, others still at lv0 -> biomeLevel = 0
    const completedTargetIds = new Set([
      'b_001_common_lv0',
      'b_001_arcane_lv0',
    ]);
    const locked = computeCurrentStageMasteryFishIds({
      unlockedBiomeIds: new Set(['b_001']),
      targets,
      completedTargetIds,
    });

    // Leading rarities (common, arcane) must NOT lock their lv1 targets
    expect(locked.has('b_001_common_fish_1')).toBe(false);
    expect(locked.has('b_001_arcane_fish_1')).toBe(false);
    // Rarities at biomeLevel (uncommon..exotic at lv0) ARE locked
    expect(locked.has('b_001_uncommon_fish_0')).toBe(true);
    expect(locked.has('b_001_exotic_fish_0')).toBe(true);
    // Locked biome b_002 must NOT be locked
    expect(locked.has('b_002_common_fish_0')).toBe(false);
    expect(locked.has('b_002_arcane_fish_0')).toBe(false);
  });

  it('advances lock to next stage once all 9 rarities finish current stage', () => {
    const targets = makeBiomeTargets('b_001', 3);
    const completedTargetIds = new Set(MASTERY_RARITIES.map((r) => `b_001_${r}_lv0`));
    const locked = computeCurrentStageMasteryFishIds({
      unlockedBiomeIds: new Set(['b_001']),
      targets,
      completedTargetIds,
    });
    expect(locked.size).toBe(MASTERY_RARITIES.length);
    for (const r of MASTERY_RARITIES) {
      expect(locked.has(`b_001_${r}_fish_1`)).toBe(true);
    }
  });
});
