import { describe, expect, it } from 'vitest';
import {
  CROSS_BIOME_XP_TIERS,
  getCrossBiomeXpTier,
  getCrossBiomeXpCost,
  computeExtendedCrossBiomeEndsAt,
  computePartyBoatBonusBasisPoints,
  resolvePartyBoatCastBonus,
  isPartyBoatJoinablePublic,
} from './partyBoatCrossBiome.js';

describe('partyBoatCrossBiome', () => {
  it('defines the 1d and 7d stackable pricing tiers in relics and fragments', () => {
    expect(CROSS_BIOME_XP_TIERS.map((t) => t.id)).toEqual(['1d', '7d']);
    expect(getCrossBiomeXpTier('2h')).toBeNull();
    const t1d = getCrossBiomeXpTier('1d')!;
    const t7d = getCrossBiomeXpTier('7d')!;
    expect(getCrossBiomeXpCost(t1d, 'relic')).toBe(700);
    expect(getCrossBiomeXpCost(t1d, 'fragment')).toBe(70);
    expect(getCrossBiomeXpCost(t7d, 'relic')).toBe(4200);
    expect(getCrossBiomeXpCost(t7d, 'fragment')).toBe(420);
  });

  it('starts from now when inactive and stacks when active', () => {
    const now = new Date('2026-12-02T10:00:00.000Z');
    const first = computeExtendedCrossBiomeEndsAt(null, 2 * 3600_000, now);
    expect(first.toISOString()).toBe('2026-12-02T12:00:00.000Z');

    const expired = new Date('2026-12-02T09:00:00.000Z');
    expect(computeExtendedCrossBiomeEndsAt(expired, 2 * 3600_000, now).toISOString()).toBe('2026-12-02T12:00:00.000Z');

    const stacked = computeExtendedCrossBiomeEndsAt(first, 24 * 3600_000, now);
    expect(stacked.toISOString()).toBe('2026-12-03T12:00:00.000Z');
  });

  it('grants full crew XP across biomes while 四海同行 is active and falls back after expiry', () => {
    const t0 = Date.parse('2026-12-02T10:00:00.000Z');
    const crossExpiry = t0 + 60_000;

    // Player in another biome (eligible=false for same biome), 7 total crew on galleon (+3000 bp)
    const diffBiomeCtx = {
      eligible: false,
      expiresAtMs: t0 + 3600_000,
      effectiveCrewCount: 2,
      partyBonusBasisPoints: computePartyBoatBonusBasisPoints(2, 7, 3000),
      crossBiomeExpiresAtMs: crossExpiry,
      crossBiomeCrewCount: 7,
      crossBiomeBonusBasisPoints: computePartyBoatBonusBasisPoints(7, 7, 3000),
    };
    expect(resolvePartyBoatCastBonus(diffBiomeCtx, t0 + 10_000)).toEqual({
      effectiveCrewCount: 7,
      partyBonusBasisPoints: 3000,
    });
    expect(resolvePartyBoatCastBonus(diffBiomeCtx, crossExpiry + 1)).toEqual({
      effectiveCrewCount: 1,
      partyBonusBasisPoints: 0,
    });

    // Player on same biome falls back to same-biome count (2 crew => 500 bp) after 四海同行 expires
    const sameBiomeCtx = { ...diffBiomeCtx, eligible: true };
    expect(resolvePartyBoatCastBonus(sameBiomeCtx, crossExpiry + 1)).toEqual({
      effectiveCrewCount: 2,
      partyBonusBasisPoints: 500,
    });
  });

  it('filters public joinable boats to active, non-expired, public boats with open seats', () => {
    const now = new Date('2026-12-02T11:00:00.000Z');
    const future = new Date('2026-12-10T11:00:00.000Z');
    const past = new Date('2026-12-01T11:00:00.000Z');
    expect(isPartyBoatJoinablePublic({
      visibility: 'public', status: 'active', isPermanent: true,
      rentalEndsAt: null, maintenanceDueAt: future, memberCount: 6, capacity: 7,
    }, now)).toBe(true);
    expect(isPartyBoatJoinablePublic({
      visibility: 'public', status: 'active', isPermanent: true,
      rentalEndsAt: null, maintenanceDueAt: future, memberCount: 7, capacity: 7,
    }, now)).toBe(false);
    expect(isPartyBoatJoinablePublic({
      visibility: 'private', status: 'active', isPermanent: true,
      rentalEndsAt: null, maintenanceDueAt: future, memberCount: 6, capacity: 7,
    }, now)).toBe(false);
    expect(isPartyBoatJoinablePublic({
      visibility: 'public', status: 'active', isPermanent: false,
      rentalEndsAt: past, maintenanceDueAt: future, memberCount: 2, capacity: 5,
    }, now)).toBe(false);
  });
});
