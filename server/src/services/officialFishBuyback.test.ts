import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  OFFICIAL_BUYBACK_DISPLAY_QUANTITY,
  getOfficialFishBuybackPrice,
  isOfficialBuybackRarity,
  mergeOfficialBuybackIntoLevels,
  resolveFishOrderExecutionPrice,
} from './officialFishBuyback.js';

describe('official fish buyback', () => {
  it('applies 3x standard price only to exotic and arcane fish with positive sellPrice', () => {
    for (const rarity of ['common', 'uncommon', 'fine', 'rare', 'epic', 'legendary', 'mythic']) {
      expect(isOfficialBuybackRarity(rarity)).toBe(false);
      expect(getOfficialFishBuybackPrice({ rarity, sellPrice: 100_000 })).toBeNull();
    }

    expect(isOfficialBuybackRarity('exotic')).toBe(true);
    expect(isOfficialBuybackRarity('arcane')).toBe(true);
    expect(getOfficialFishBuybackPrice({ rarity: 'exotic', sellPrice: 200_000 })).toBe(600_000);
    expect(getOfficialFishBuybackPrice({ rarity: 'arcane', sellPrice: 1_000_000 })).toBe(3_000_000);
    expect(getOfficialFishBuybackPrice({ rarity: 'exotic', sellPrice: 0 })).toBeNull();
    expect(getOfficialFishBuybackPrice({ rarity: 'arcane', sellPrice: -10 })).toBeNull();
  });

  it('covers all exotic and arcane fish in content.json at 3x sellPrice', () => {
    const contentPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../seed/content.json');
    const content = JSON.parse(readFileSync(contentPath, 'utf8')) as {
      fish: Array<{ id: string; rarity: string; sellPrice: number }>;
    };
    const eligible = content.fish.filter((f) => getOfficialFishBuybackPrice(f) !== null);
    const exoticCount = eligible.filter((f) => f.rarity === 'exotic').length;
    const arcaneCount = eligible.filter((f) => f.rarity === 'arcane').length;

    expect(exoticCount).toBe(85);
    expect(arcaneCount).toBe(85);
    expect(eligible.length).toBe(170);
    for (const fish of eligible) {
      expect(getOfficialFishBuybackPrice(fish)).toBe(fish.sellPrice * 3);
    }
  });

  it('merges official buyback into order book levels without duplicate unitPrice keys', () => {
    const arcaneFish = { rarity: 'arcane', sellPrice: 1_000_000 };

    // Empty book gets official bid
    expect(mergeOfficialBuybackIntoLevels(arcaneFish, [], { includeMyOrderIds: true })).toEqual([
      {
        unitPrice: 3_000_000,
        quantity: OFFICIAL_BUYBACK_DISPLAY_QUANTITY,
        orderCount: 1,
        myOrderIds: [],
        isOfficialBuyback: true,
      },
    ]);

    // Higher player bid stays above, lower stays below, exact-price bid merges without duplicate unitPrice
    const merged = mergeOfficialBuybackIntoLevels(
      arcaneFish,
      [
        { unitPrice: 3_500_000, quantity: 2, orderCount: 1, myOrderIds: [] },
        { unitPrice: 3_000_000, quantity: 3, orderCount: 1, myOrderIds: ['order-exact'] },
        { unitPrice: 2_000_000, quantity: 5, orderCount: 2, myOrderIds: ['order-low'] },
      ],
      { includeMyOrderIds: true },
    );
    expect(merged).toEqual([
      { unitPrice: 3_500_000, quantity: 2, orderCount: 1, myOrderIds: [] },
      {
        unitPrice: 3_000_000,
        quantity: OFFICIAL_BUYBACK_DISPLAY_QUANTITY + 3,
        orderCount: 2,
        myOrderIds: ['order-exact'],
        isOfficialBuyback: true,
      },
      { unitPrice: 2_000_000, quantity: 5, orderCount: 2, myOrderIds: ['order-low'] },
    ]);

    // Respects limit
    expect(mergeOfficialBuybackIntoLevels(arcaneFish, [
      { unitPrice: 3_500_000, quantity: 2, orderCount: 1 },
      { unitPrice: 2_000_000, quantity: 5, orderCount: 1 },
    ], { limit: 2 }).map((l) => l.unitPrice)).toEqual([3_500_000, 3_000_000]);

    // Non-exotic/arcane fish remain untouched
    expect(mergeOfficialBuybackIntoLevels({ rarity: 'mythic', sellPrice: 50_000 }, [
      { unitPrice: 60_000, quantity: 4, orderCount: 1 },
    ])).toEqual([
      { unitPrice: 60_000, quantity: 4, orderCount: 1 },
    ]);
  });

  it('resolves P2P execution price by resting-order time priority', () => {
    const t1 = new Date('2026-11-28T10:00:00Z');
    const t2 = new Date('2026-11-28T10:01:00Z');

    // Resting buy order placed earlier -> executes at higher resting buy price
    expect(resolveFishOrderExecutionPrice({
      buyPrice: 3_500_000,
      sellPrice: 3_000_000,
      buyCreatedAt: t1,
      sellCreatedAt: t2,
    })).toBe(3_500_000);

    // Resting sell order placed earlier -> executes at lower resting sell price
    expect(resolveFishOrderExecutionPrice({
      buyPrice: 3_500_000,
      sellPrice: 3_000_000,
      buyCreatedAt: t2,
      sellCreatedAt: t1,
    })).toBe(3_000_000);
  });
});
