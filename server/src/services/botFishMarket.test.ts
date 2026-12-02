import { describe, it, expect } from 'vitest';
import { RARITY_ORDER } from '../constants.js';
import {
  BOT_FISH_LISTING_PRICE_MULTIPLIERS,
  getBotFishListingMultiplier,
  getBotFishListingUnitPrice,
  isBotAccountEmail,
} from './botFishMarket.js';
import { getOfficialFishBuybackPrice } from './officialFishBuyback.js';

describe('botFishMarket', () => {
  it('defines multipliers within [1, 3] for every rarity in RARITY_ORDER', () => {
    for (const rarity of RARITY_ORDER) {
      expect(rarity in BOT_FISH_LISTING_PRICE_MULTIPLIERS).toBe(true);
      const mult = getBotFishListingMultiplier(rarity);
      expect(mult).toBeGreaterThanOrEqual(1);
      expect(mult).toBeLessThanOrEqual(3);
    }
  });

  it('has non-decreasing multipliers ascending by rarity and strictly increasing through mythic', () => {
    const multipliers = RARITY_ORDER.map((r) => getBotFishListingMultiplier(r));
    for (let i = 1; i < multipliers.length; i += 1) {
      expect(multipliers[i]!).toBeGreaterThanOrEqual(multipliers[i - 1]!);
    }
    const mythicIdx = RARITY_ORDER.indexOf('mythic');
    for (let i = 1; i <= mythicIdx; i += 1) {
      expect(multipliers[i]!).toBeGreaterThan(multipliers[i - 1]!);
    }
    expect(getBotFishListingMultiplier('common')).toBe(1.0);
    expect(getBotFishListingMultiplier('exotic')).toBe(3.0);
    expect(getBotFishListingMultiplier('arcane')).toBe(3.0);
  });

  it('matches official buyback price for exotic and arcane fish', () => {
    const exotic = { rarity: 'exotic', sellPrice: 250_000 };
    const arcane = { rarity: 'arcane', sellPrice: 1_500_000 };
    expect(getBotFishListingUnitPrice(exotic)).toBe(getOfficialFishBuybackPrice(exotic));
    expect(getBotFishListingUnitPrice(arcane)).toBe(getOfficialFishBuybackPrice(arcane));
  });

  it('rounds prices cleanly and enforces minimum unit price of 1', () => {
    expect(getBotFishListingUnitPrice({ rarity: 'uncommon', sellPrice: 35 })).toBe(46);
    expect(getBotFishListingUnitPrice({ rarity: 'common', sellPrice: 0 })).toBe(1);
    expect(getBotFishListingUnitPrice({ rarity: 'unknown_rarity', sellPrice: 100 })).toBe(100);
  });

  it('detects bot emails accurately', () => {
    expect(isBotAccountEmail('bot_001@bot.reelax.local')).toBe(true);
    expect(isBotAccountEmail('BOT_999@BOT.REELAX.LOCAL')).toBe(true);
    expect(isBotAccountEmail('player@example.com')).toBe(false);
    expect(isBotAccountEmail('official-buyback@system.reelax.local')).toBe(false);
    expect(isBotAccountEmail(null)).toBe(false);
  });
});
