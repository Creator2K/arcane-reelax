import { eq, and, asc } from 'drizzle-orm';
import * as schema from '../db/schema.js';

export const MASTERY_RARITIES = [
  'common',
  'uncommon',
  'fine',
  'rare',
  'epic',
  'legendary',
  'mythic',
  'exotic',
  'arcane',
] as const;

export const MASTERY_BASE_REQUIRED_QUANTITY: Record<string, number> = {
  common: 2500,
  uncommon: 1500,
  fine: 750,
  rare: 300,
  epic: 75,
  legendary: 25,
  mythic: 10,
  exotic: 2,
  arcane: 1,
};

/**
 * Compute required fish quantity for a mastery target level (`0`-based).
 * Non-arcane rarities use ceiling-rounded 1.2x growth; arcane aligns with official
 * rules (`Math.round(1.2^lv)` capped at 7: Lv1-3=1, Lv4-6=2, Lv7=3, Lv8-9=4, Lv10=5, Lv11=6, Lv12+=7).
 */
export function computeMasteryRequiredQuantity(rarity: string, levelIndex: number): number {
  const base = MASTERY_BASE_REQUIRED_QUANTITY[rarity] ?? 2500;
  const lv = Math.max(0, Math.floor(levelIndex));
  if (rarity === 'arcane') {
    const rounded = Math.round(base * Math.pow(1.2, lv));
    return Math.min(7, Math.max(1, rounded));
  }
  const raw = Math.ceil(base * Math.pow(1.2, lv) - 1e-9);
  return Math.min(1_000_000_000_000, Math.max(1, raw));
}

export interface MasteryLockTargetInput {
  id: string;
  biomeId: string;
  rarity: string;
  levelIndex: number;
  fishId: string;
}

/**
 * Compute the set of fish IDs that belong to the player's current biome mastery stage.
 * Only unlocked biomes are considered, and only rarities strictly at `biomeLevel`
 * (not leading rarities or waiting rarities) have their next incomplete target locked.
 */
export function computeCurrentStageMasteryFishIds(input: {
  unlockedBiomeIds: Set<string>;
  targets: MasteryLockTargetInput[];
  completedTargetIds: Set<string>;
}): Set<string> {
  const byBiome = new Map<string, MasteryLockTargetInput[]>();
  for (const target of input.targets) {
    if (!input.unlockedBiomeIds.has(target.biomeId)) continue;
    const list = byBiome.get(target.biomeId);
    if (list) list.push(target);
    else byBiome.set(target.biomeId, [target]);
  }

  const activeFishIds = new Set<string>();
  for (const biomeTargets of byBiome.values()) {
    const completedCounts = new Map<string, number>();
    const byRarity = new Map<string, MasteryLockTargetInput[]>();
    for (const rarity of MASTERY_RARITIES) {
      const list = biomeTargets
        .filter((item) => item.rarity === rarity)
        .sort((a, b) => a.levelIndex - b.levelIndex);
      byRarity.set(rarity, list);
      const completedCount = list.filter((item) => input.completedTargetIds.has(item.id)).length;
      completedCounts.set(rarity, completedCount);
    }

    const biomeLevel = Math.min(
      ...MASTERY_RARITIES.map((rarity) => completedCounts.get(rarity) ?? 0),
    );

    for (const rarity of MASTERY_RARITIES) {
      if ((completedCounts.get(rarity) ?? 0) !== biomeLevel) continue;
      const nextTarget = (byRarity.get(rarity) ?? []).find(
        (item) => !input.completedTargetIds.has(item.id),
      );
      if (nextTarget) {
        activeFishIds.add(nextTarget.fishId);
      }
    }
  }
  return activeFishIds;
}

/**
 * Return permanent XP and direct gold bonus (in basis points) per completed rarity level.
 * common..legendary grant 50 bp (+0.5%); mythic..arcane grant 100 bp (+1%).
 */
export function computeMasteryBonusBasisPoints(rarity: string): number {
  return rarity === 'mythic' || rarity === 'exotic' || rarity === 'arcane' ? 100 : 50;
}

/**
 * Ensure the mastery_targets row for (biomeId, rarity, nextLevelIndex) exists in DB.
 * Dynamically generates uncapped levels beyond the seeded lv0..lv4 rows on demand.
 */
export async function ensureNextMasteryTarget(
  txOrDb: any,
  biomeId: string,
  rarity: string,
  nextLevelIndex: number,
) {
  const lv = Math.max(0, Math.floor(nextLevelIndex));
  const id = `${biomeId}_${rarity}_lv${lv}`;

  const existingById = await txOrDb
    .select()
    .from(schema.masteryTargets)
    .where(eq(schema.masteryTargets.id, id));
  if (existingById[0]) return existingById[0];

  const existingByKey = await txOrDb
    .select()
    .from(schema.masteryTargets)
    .where(and(
      eq(schema.masteryTargets.biomeId, biomeId),
      eq(schema.masteryTargets.rarity, rarity),
      eq(schema.masteryTargets.levelIndex, lv),
    ));
  if (existingByKey[0]) return existingByKey[0];

  const fishList = await txOrDb
    .select()
    .from(schema.fish)
    .where(and(eq(schema.fish.biomeId, biomeId), eq(schema.fish.rarity, rarity)))
    .orderBy(asc(schema.fish.id));
  if (!fishList.length) return null;

  const fishId = fishList[lv % fishList.length].id;
  const bonusBp = computeMasteryBonusBasisPoints(rarity);
  const requiredQuantity = computeMasteryRequiredQuantity(rarity, lv);

  await txOrDb
    .insert(schema.masteryTargets)
    .values({
      id,
      biomeId,
      rarity,
      fishId,
      levelIndex: lv,
      requiredQuantity,
      xpBonusBasisPointsPerLevel: bonusBp,
      directGoldBonusBasisPointsPerLevel: bonusBp,
      maxLevel: 1,
    })
    .onConflictDoNothing();

  const created = await txOrDb
    .select()
    .from(schema.masteryTargets)
    .where(eq(schema.masteryTargets.id, id));
  return created[0] ?? null;
}

/**
 * Recompute a player's biome mastery level and XP/gold bonuses from completed targets,
 * upsert player_biomes, and sync any active running fishing_runs snapshots.
 */
export async function recomputePlayerBiomeMastery(
  txOrDb: any,
  playerId: string,
  biomeId: string,
) {
  const [biomeTargets, biomeProgress, playerBiomeRows] = await Promise.all([
    txOrDb.select().from(schema.masteryTargets).where(eq(schema.masteryTargets.biomeId, biomeId)),
    txOrDb.select().from(schema.playerMasteryProgress).where(eq(schema.playerMasteryProgress.playerId, playerId)),
    txOrDb.select().from(schema.playerBiomes).where(and(
      eq(schema.playerBiomes.playerId, playerId),
      eq(schema.playerBiomes.biomeId, biomeId),
    )),
  ]);

  const bpMap = new Map<string, any>(biomeProgress.map((p: any) => [p.targetId, p]));
  const counts = new Map<string, number>();
  for (const r of MASTERY_RARITIES) counts.set(r, 0);

  let totalXpBp = 0;
  let totalGoldBp = 0;
  for (const bt of biomeTargets) {
    const lv = Number(bpMap.get(bt.id)?.completedLevel ?? 0);
    if (lv >= 1) {
      counts.set(bt.rarity, (counts.get(bt.rarity) ?? 0) + 1);
      totalXpBp += Number(bt.xpBonusBasisPointsPerLevel ?? computeMasteryBonusBasisPoints(bt.rarity));
      totalGoldBp += Number(bt.directGoldBonusBasisPointsPerLevel ?? computeMasteryBonusBasisPoints(bt.rarity));
    }
  }

  const newBiomeLevel = Math.min(...MASTERY_RARITIES.map((r) => counts.get(r) ?? 0));
  const playerBiome = playerBiomeRows[0];

  await txOrDb
    .insert(schema.playerBiomes)
    .values({
      playerId,
      biomeId,
      isUnlocked: playerBiome?.isUnlocked ?? (biomeId === 'b_001'),
      masteryLevel: newBiomeLevel,
      xpBonusBasisPoints: totalXpBp,
      directGoldBonusBasisPoints: totalGoldBp,
    })
    .onConflictDoUpdate({
      target: [schema.playerBiomes.playerId, schema.playerBiomes.biomeId],
      set: {
        masteryLevel: newBiomeLevel,
        xpBonusBasisPoints: totalXpBp,
        directGoldBonusBasisPoints: totalGoldBp,
      },
    });

  const runningRuns = await txOrDb
    .select()
    .from(schema.fishingRuns)
    .where(and(
      eq(schema.fishingRuns.playerId, playerId),
      eq(schema.fishingRuns.status, 'running'),
      eq(schema.fishingRuns.biomeId, biomeId),
    ));

  for (const run of runningRuns) {
    const snap: any = { ...(run.snapshot ?? {}) };
    snap.effects = {
      ...(snap.effects ?? {}),
      mapMasteryLevel: newBiomeLevel,
      mapXpBonusBasisPoints: totalXpBp,
      mapDirectGoldBonusBasisPoints: totalGoldBp,
    };
    await txOrDb
      .update(schema.fishingRuns)
      .set({ snapshot: snap })
      .where(eq(schema.fishingRuns.id, run.id));
  }

  return {
    masteryLevel: newBiomeLevel,
    xpBonusBasisPoints: totalXpBp,
    directGoldBonusBasisPoints: totalGoldBp,
  };
}
