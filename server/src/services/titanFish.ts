export const TITAN_MULTIPLIER_SCALE = 100_000;
export const TITAN_UNITS_PER_STRENGTH = 5;
export const TITAN_RARITIES = new Set(['legendary', 'mythic', 'exotic', 'arcane']);

export interface TitanValueEntry {
  titanMultiplierUnits: number;
  titanMultiplier: number;
  quantity: number;
  unitSellPrice: number;
}

export interface TitanValueSummary {
  tierCount: number;
  singleValue: TitanValueEntry | null;
  maximumUnitSellPrice: number;
}

export interface RawTitanTierRow {
  titanMultiplierUnits: number;
  quantity: number;
}

/** Returns true for legendary+ rarities eligible for strength-based Titan sell multipliers. */
export function isTitanRarity(rarity: string): boolean {
  return TITAN_RARITIES.has(rarity);
}

/** Computes scaled integer Titan multiplier units (100_000 = 1.00000x) at catch time. */
export function titanMultiplierUnitsFor(rarity: string, effectiveStrength: number): number {
  if (!isTitanRarity(rarity)) return TITAN_MULTIPLIER_SCALE;
  const str = Math.floor(Math.max(0, Number.isFinite(effectiveStrength) ? effectiveStrength : 0));
  if (str <= 0) return TITAN_MULTIPLIER_SCALE;
  return TITAN_MULTIPLIER_SCALE + str * TITAN_UNITS_PER_STRENGTH;
}

/** Computes unit NPC sell price for a given base price and Titan multiplier units. */
export function titanUnitSellPrice(baseSellPrice: number, titanMultiplierUnits: number): number {
  const safeBase = Math.max(0, Math.floor(baseSellPrice));
  const safeUnits = Math.max(TITAN_MULTIPLIER_SCALE, Math.floor(titanMultiplierUnits));
  return Math.max(safeBase, Math.round((safeBase * safeUnits) / TITAN_MULTIPLIER_SCALE));
}

export function toTitanValueEntry(
  baseSellPrice: number,
  titanMultiplierUnits: number,
  quantity: number,
): TitanValueEntry {
  const safeUnits = Math.max(TITAN_MULTIPLIER_SCALE, Math.floor(titanMultiplierUnits));
  return {
    titanMultiplierUnits: safeUnits,
    titanMultiplier: safeUnits / TITAN_MULTIPLIER_SCALE,
    quantity,
    unitSellPrice: titanUnitSellPrice(baseSellPrice, safeUnits),
  };
}

/**
 * Reconciles persisted Titan multiplier tiers with the authoritative player_inventory_fish.quantity
 * so external inventory mutations (market trades, quest turn-ins, tournament submissions) stay consistent.
 */
export function reconcileTitanTiers(
  rarity: string,
  invQuantity: number,
  rawRows: RawTitanTierRow[],
  baseSellPrice: number,
): { tiers: TitanValueEntry[]; totalSellValue: number; titanValueSummary: TitanValueSummary | null } {
  const safeInvQty = Math.max(0, Math.floor(Number(invQuantity ?? 0)));
  if (!isTitanRarity(rarity) || safeInvQty <= 0) {
    return {
      tiers: [],
      totalSellValue: Math.max(0, Math.floor(baseSellPrice)) * safeInvQty,
      titanValueSummary: null,
    };
  }

  const agg = new Map<number, number>();
  for (const row of rawRows) {
    const qty = Math.floor(Number(row.quantity ?? 0));
    if (qty <= 0) continue;
    const units = Math.max(TITAN_MULTIPLIER_SCALE, Math.floor(Number(row.titanMultiplierUnits ?? TITAN_MULTIPLIER_SCALE)));
    agg.set(units, (agg.get(units) ?? 0) + qty);
  }

  let trackedQty = 0;
  for (const q of agg.values()) trackedQty += q;

  // Trim excess from lowest multiplier tiers first so player keeps higher-value catches.
  if (trackedQty > safeInvQty) {
    let excess = trackedQty - safeInvQty;
    const ascUnits = [...agg.keys()].sort((a, b) => a - b);
    for (const u of ascUnits) {
      if (excess <= 0) break;
      const cur = agg.get(u) ?? 0;
      const drop = Math.min(cur, excess);
      const next = cur - drop;
      if (next > 0) agg.set(u, next);
      else agg.delete(u);
      excess -= drop;
    }
  } else if (trackedQty < safeInvQty) {
    const missing = safeInvQty - trackedQty;
    agg.set(TITAN_MULTIPLIER_SCALE, (agg.get(TITAN_MULTIPLIER_SCALE) ?? 0) + missing);
  }

  const tiers = [...agg.entries()]
    .filter(([, q]) => q > 0)
    .sort((a, b) => b[0] - a[0])
    .map(([units, qty]) => toTitanValueEntry(baseSellPrice, units, qty));

  const totalSellValue = tiers.reduce((sum, t) => sum + t.unitSellPrice * t.quantity, 0);
  const hasBoostedTier = tiers.some((t) => t.titanMultiplierUnits > TITAN_MULTIPLIER_SCALE);
  if (!hasBoostedTier || tiers.length === 0) {
    return { tiers, totalSellValue, titanValueSummary: null };
  }

  const titanValueSummary: TitanValueSummary = {
    tierCount: tiers.length,
    singleValue: tiers.length === 1 ? tiers[0]! : null,
    maximumUnitSellPrice: Math.max(...tiers.map((t) => t.unitSellPrice)),
  };
  return { tiers, totalSellValue, titanValueSummary };
}

/** Plans an NPC fish sale, consuming highest-multiplier tiers first. */
export function planTitanSale(
  rarity: string,
  invQuantity: number,
  rawRows: RawTitanTierRow[],
  baseSellPrice: number,
  sellQty: number,
): { grossBaseGold: number; nextPersistedTiers: RawTitanTierRow[] } {
  const safeSellQty = Math.max(0, Math.floor(sellQty));
  if (!isTitanRarity(rarity)) {
    return {
      grossBaseGold: Math.max(0, Math.floor(baseSellPrice)) * safeSellQty,
      nextPersistedTiers: [],
    };
  }

  const { tiers } = reconcileTitanTiers(rarity, invQuantity, rawRows, baseSellPrice);
  let remainingToSell = safeSellQty;
  let grossBaseGold = 0;
  const nextPersistedTiers: RawTitanTierRow[] = [];

  for (const tier of tiers) {
    const take = Math.min(tier.quantity, remainingToSell);
    grossBaseGold += tier.unitSellPrice * take;
    remainingToSell -= take;
    const left = tier.quantity - take;
    if (left > 0 && tier.titanMultiplierUnits > TITAN_MULTIPLIER_SCALE) {
      nextPersistedTiers.push({
        titanMultiplierUnits: tier.titanMultiplierUnits,
        quantity: left,
      });
    }
  }

  if (remainingToSell > 0) {
    grossBaseGold += Math.max(0, Math.floor(baseSellPrice)) * remainingToSell;
  }

  return { grossBaseGold, nextPersistedTiers };
}
