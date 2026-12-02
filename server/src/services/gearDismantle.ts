export const DISMANTLABLE_GEAR_RARITIES = ['legendary', 'mythic', 'exotic'] as const;
export type DismantlableGearRarity = (typeof DISMANTLABLE_GEAR_RARITIES)[number];

export interface DismantleGearCheckInput {
  slot: string;
  rarity: string;
  isEquipped: boolean;
  isLocked: boolean;
  isMarketListed: boolean;
}

export function isDismantlableGearRarity(rarity: string): rarity is DismantlableGearRarity {
  return (DISMANTLABLE_GEAR_RARITIES as readonly string[]).includes(rarity);
}

export function canDismantleGear(gear: DismantleGearCheckInput): boolean {
  return (
    gear.slot !== 'magic_stone'
    && !gear.isEquipped
    && !gear.isLocked
    && !gear.isMarketListed
    && isDismantlableGearRarity(gear.rarity)
  );
}

export function dismantleGearReward(rarity: string): { relics: number; crystalItemId: string | null } {
  if (!isDismantlableGearRarity(rarity)) {
    return { relics: 0, crystalItemId: null };
  }
  return {
    relics: 0,
    crystalItemId: `${rarity}_gear_crystal`,
  };
}
