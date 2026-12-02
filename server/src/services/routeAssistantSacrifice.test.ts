import { describe, expect, it } from 'vitest';
import {
  contributionCapacity,
  planFishContribution,
  targetContributionForSetting,
} from './routeAssistantSacrifice.js';

describe('route assistant sacrifice planning', () => {
  it('converts the saved setting values to 0.5% and 1% of the round target', () => {
    expect(targetContributionForSetting(185_403_000, 0)).toBe(0);
    expect(targetContributionForSetting(185_403_000, 50)).toBe(927_015);
    expect(targetContributionForSetting(185_403_000, 100)).toBe(1_854_030);
    expect(targetContributionForSetting(101, 50)).toBe(0);
  });

  it('does not exceed the per-player share or the remaining round progress', () => {
    expect(contributionCapacity({
      roundTarget: 1_000,
      roundProgress: 980,
      currentPlayerContribution: 0,
      playerLimitPercentage: 0.5,
    })).toBe(5);
    expect(contributionCapacity({
      roundTarget: 1_000,
      roundProgress: 980,
      currentPlayerContribution: 5,
      playerLimitPercentage: 0.5,
    })).toBe(0);
  });

  it('chooses a minimum-excess multi-rarity combination', () => {
    expect(planFishContribution({
      needed: 17,
      maximumContribution: 17,
      allowedRarities: ['common', 'uncommon', 'fine', 'rare'],
      inventoryByRarity: { common: 2, uncommon: 1, fine: 1, rare: 1 },
    })).toEqual({
      steps: [
        { rarity: 'common', quantity: 2 },
        { rarity: 'rare', quantity: 1 },
      ],
      contributionValue: 17,
    });
  });

  it('prefers lower-point fish when combinations have equal score', () => {
    expect(planFishContribution({
      needed: 6,
      maximumContribution: 6,
      allowedRarities: ['uncommon', 'common'],
      inventoryByRarity: { common: 3, uncommon: 2 },
    })).toEqual({
      steps: [
        { rarity: 'common', quantity: 3 },
        { rarity: 'uncommon', quantity: 1 },
      ],
      contributionValue: 6,
    });
  });

  it('does not donate when no rarity is selected or inventory cannot reach the target', () => {
    expect(planFishContribution({
      needed: 1,
      maximumContribution: 30,
      allowedRarities: [],
      inventoryByRarity: { common: 10 },
    })).toBeNull();
    expect(planFishContribution({
      needed: 10,
      maximumContribution: 20,
      allowedRarities: ['uncommon'],
      inventoryByRarity: { uncommon: 2 },
    })).toBeNull();
  });

  it('respects the maximum even when the nearest fish combination would overshoot it', () => {
    expect(planFishContribution({
      needed: 14,
      maximumContribution: 14,
      allowedRarities: ['rare'],
      inventoryByRarity: { rare: 1 },
    })).toBeNull();
  });

  it('uses the closest lower fish score instead of exceeding the configured target', () => {
    expect(planFishContribution({
      needed: 17,
      maximumContribution: 17,
      allowedRarities: ['rare'],
      inventoryByRarity: { rare: 2 },
    })).toEqual({ steps: [{ rarity: 'rare', quantity: 1 }], contributionValue: 15 });
  });
});
