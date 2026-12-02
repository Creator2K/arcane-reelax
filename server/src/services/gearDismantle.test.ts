import { describe, expect, it } from 'vitest';
import {
  DISMANTLABLE_GEAR_RARITIES,
  isDismantlableGearRarity,
  canDismantleGear,
  dismantleGearReward,
} from './gearDismantle.js';

describe('gearDismantle', () => {
  it('allows only legendary, mythic, and exotic gear to be dismantled', () => {
    expect(DISMANTLABLE_GEAR_RARITIES).toEqual(['legendary', 'mythic', 'exotic']);
    for (const r of ['common', 'uncommon', 'fine', 'rare', 'epic', 'arcane']) {
      expect(isDismantlableGearRarity(r)).toBe(false);
      expect(canDismantleGear({ slot: 'hat', rarity: r, isEquipped: false, isLocked: false, isMarketListed: false })).toBe(false);
    }
    for (const r of ['legendary', 'mythic', 'exotic']) {
      expect(isDismantlableGearRarity(r)).toBe(true);
      expect(canDismantleGear({ slot: 'hat', rarity: r, isEquipped: false, isLocked: false, isMarketListed: false })).toBe(true);
    }
  });

  it('rejects magic_stone, equipped, locked, or market-listed gear', () => {
    expect(canDismantleGear({ slot: 'magic_stone', rarity: 'mythic', isEquipped: false, isLocked: false, isMarketListed: false })).toBe(false);
    expect(canDismantleGear({ slot: 'coat', rarity: 'mythic', isEquipped: true, isLocked: false, isMarketListed: false })).toBe(false);
    expect(canDismantleGear({ slot: 'coat', rarity: 'mythic', isEquipped: false, isLocked: true, isMarketListed: false })).toBe(false);
    expect(canDismantleGear({ slot: 'coat', rarity: 'mythic', isEquipped: false, isLocked: false, isMarketListed: true })).toBe(false);
  });

  it('yields zero relics and only the corresponding gear crystal', () => {
    expect(dismantleGearReward('legendary')).toEqual({ relics: 0, crystalItemId: 'legendary_gear_crystal' });
    expect(dismantleGearReward('mythic')).toEqual({ relics: 0, crystalItemId: 'mythic_gear_crystal' });
    expect(dismantleGearReward('exotic')).toEqual({ relics: 0, crystalItemId: 'exotic_gear_crystal' });
    expect(dismantleGearReward('epic')).toEqual({ relics: 0, crystalItemId: null });
  });
});
