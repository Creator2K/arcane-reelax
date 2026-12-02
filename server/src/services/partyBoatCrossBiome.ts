export type CrossBiomeXpTierId = '1d' | '7d';
export type CrossBiomeXpCurrency = 'relic' | 'fragment';
export type CrossBiomeXpPaymentSource = 'treasury' | 'personal';

export interface CrossBiomeXpTier {
  id: CrossBiomeXpTierId;
  label: string;
  durationHours: number;
  durationMs: number;
  relicCost: number;
  fragmentCost: number;
}

export const CROSS_BIOME_XP_TIERS: CrossBiomeXpTier[] = [
  { id: '1d', label: '1 天', durationHours: 24, durationMs: 24 * 3600_000, relicCost: 700, fragmentCost: 70 },
  { id: '7d', label: '7 天', durationHours: 168, durationMs: 7 * 24 * 3600_000, relicCost: 4200, fragmentCost: 420 },
];

export function getCrossBiomeXpTier(tierId: string): CrossBiomeXpTier | null {
  return CROSS_BIOME_XP_TIERS.find((t) => t.id === tierId) ?? null;
}

export function getCrossBiomeXpCost(tier: CrossBiomeXpTier, currency: CrossBiomeXpCurrency): number {
  return currency === 'fragment' ? tier.fragmentCost : tier.relicCost;
}

/**
 * Extend or start the "四海同行" cross-biome XP window.
 * Stacks on top of existing expiration when still active.
 */
export function computeExtendedCrossBiomeEndsAt(
  currentEndsAt: Date | null | undefined,
  durationMs: number,
  now: Date = new Date(),
): Date {
  const baseMs = currentEndsAt && currentEndsAt.getTime() > now.getTime()
    ? currentEndsAt.getTime()
    : now.getTime();
  return new Date(baseMs + durationMs);
}

/**
 * Scale party XP bonus basis points linearly by (effectiveCrewCount - 1) / (capacity - 1).
 */
export function computePartyBoatBonusBasisPoints(
  effectiveCrewCount: number,
  capacity: number,
  maxBonusBp: number,
): number {
  if (effectiveCrewCount <= 1) return 0;
  const denom = Math.max(1, capacity - 1);
  return Math.round((maxBonusBp * Math.min(denom, effectiveCrewCount - 1)) / denom);
}

export interface CastPartyBoatContext {
  eligible: boolean;
  expiresAtMs: number | null;
  effectiveCrewCount: number;
  partyBonusBasisPoints: number;
  crossBiomeExpiresAtMs: number | null;
  crossBiomeCrewCount: number;
  crossBiomeBonusBasisPoints: number;
}

/**
 * Resolve the effective party boat crew count & XP basis points for a cast at `nowMs`.
 * When 四海同行 is active, crew members across all biomes contribute and receive full boat XP bonus;
 * once expired, it falls back cleanly to same-biome eligibility.
 */
export function resolvePartyBoatCastBonus(
  partyBoat: CastPartyBoatContext,
  nowMs: number,
): { effectiveCrewCount: number; partyBonusBasisPoints: number } {
  const boatActive = partyBoat.expiresAtMs === null || partyBoat.expiresAtMs > nowMs;
  if (!boatActive) {
    return { effectiveCrewCount: 1, partyBonusBasisPoints: 0 };
  }
  if (partyBoat.crossBiomeExpiresAtMs !== null && partyBoat.crossBiomeExpiresAtMs > nowMs) {
    return {
      effectiveCrewCount: partyBoat.crossBiomeCrewCount,
      partyBonusBasisPoints: partyBoat.crossBiomeBonusBasisPoints,
    };
  }
  if (partyBoat.eligible) {
    return {
      effectiveCrewCount: partyBoat.effectiveCrewCount,
      partyBonusBasisPoints: partyBoat.partyBonusBasisPoints,
    };
  }
  return { effectiveCrewCount: 1, partyBonusBasisPoints: 0 };
}

export function isPartyBoatJoinablePublic(input: {
  visibility: string;
  status: string;
  isPermanent: boolean;
  rentalEndsAt: Date | string | null;
  maintenanceDueAt: Date | string | null;
  memberCount: number;
  capacity: number;
}, now: Date = new Date()): boolean {
  if (input.visibility !== 'public' || input.status !== 'active') return false;
  if (input.memberCount <= 0 || input.memberCount >= input.capacity) return false;
  const expiryRaw = input.isPermanent ? input.maintenanceDueAt : input.rentalEndsAt;
  if (expiryRaw) {
    const expiryMs = new Date(expiryRaw).getTime();
    if (Number.isFinite(expiryMs) && expiryMs <= now.getTime()) return false;
  }
  return true;
}
