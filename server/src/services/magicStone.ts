import { and, eq } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { REINCARNATION_TALENTS } from '../config/reincarnationTalents.js';
import { GearStat, qualityStarsFor, rollGearStats } from './gearGeneration.js';

export type MagicStoneAffix =
  | { kind: 'flat'; stat: GearStat; value: number }
  | { kind: 'percent'; stat: GearStat; value: number }
  | { kind: 'talent'; nodeId: string; value: number };

export const MAGIC_STONE_MAX_AFFIXES: Record<string, number> = {
  mythic: 1,
  exotic: 2,
  arcane: 3,
};

export const MAGIC_STONE_OPEN_SLOT_COSTS = [1, 3, 10] as const;
export const MAGIC_STONE_REROLL_CARBON_COSTS = [20, 30, 50] as const;
export const MAGIC_STONE_REROLL_GOLD = 5_000_000;
export const MAGIC_STONE_ASCEND_MIN_LB = 11;
export const MAGIC_STONE_ASCEND_RULES: Record<string, { rarity: 'exotic' | 'arcane'; carbon: number }> = {
  mythic: { rarity: 'exotic', carbon: 500 },
  exotic: { rarity: 'arcane', carbon: 2000 },
};

const GEAR_STATS: GearStat[] = ['strength', 'intelligence', 'luck', 'endurance'];
const PERCENT_VALUES = [2, 4, 6, 8, 10] as const;
const PERCENT_WEIGHTS = [20, 45, 30, 4, 1] as const;
const FLAT_VALUES = [500, 1000] as const;
const BASE_TALENT_VALUES = [2, 3, 4, 5] as const;
const PERCENT_TALENT_VALUES = [6, 7, 8, 9, 10] as const;

const SPECIAL_TALENT_POOL = [
  { nodeId: 'intelligence_xp', weight: 10, values: [1, 2], valueWeights: [90, 10] },
  { nodeId: 'stamina_signin', weight: 30, values: [1, 2], valueWeights: [80, 20] },
  { nodeId: 'strength_strange', weight: 30, values: [1], valueWeights: [100] },
  { nodeId: 'strength_mythic', weight: 30, values: [1], valueWeights: [100] },
] as const;

const ULTIMATE_TALENT_NODES = [
  'intelligence_ultimate',
  'stamina_ultimate',
  'luck_ultimate',
  'strength_ultimate',
] as const;

function pickWeighted<T>(items: readonly T[], weights: readonly number[]): T {
  const total = weights.reduce((sum, w) => sum + w, 0);
  let roll = Math.random() * total;
  for (let i = 0; i < items.length; i += 1) {
    roll -= weights[i];
    if (roll <= 0) return items[i];
  }
  return items[items.length - 1];
}

function talentNodesForStat(stat: GearStat, kind: 'base' | 'percent'): string[] {
  const key = stat === 'endurance' ? 'stamina' : stat;
  const effectKey = kind === 'base' ? key : `${key}_percent`;
  const targetVal = kind === 'base' ? 200 : 0.5;
  return (REINCARNATION_TALENTS.nodes as readonly any[])
    .filter((node) => node.available && Object.keys(node.levels[0]?.effects ?? {}).length === 1 && node.levels[0]?.effects[effectKey] === targetVal)
    .map((node) => node.id as string);
}

export function rollMagicStoneAffix(): MagicStoneAffix {
  const kind = pickWeighted(['flat', 'percent', 'talent'] as const, [50, 30, 20]);
  if (kind === 'flat') {
    const stat = GEAR_STATS[Math.floor(Math.random() * GEAR_STATS.length)];
    const value = FLAT_VALUES[Math.floor(Math.random() * FLAT_VALUES.length)];
    return { kind: 'flat', stat, value };
  }
  if (kind === 'percent') {
    const stat = GEAR_STATS[Math.floor(Math.random() * GEAR_STATS.length)];
    const value = pickWeighted(PERCENT_VALUES, PERCENT_WEIGHTS);
    return { kind: 'percent', stat, value };
  }
  const category = pickWeighted(['base', 'percent', 'special', 'ultimate'] as const, [40, 40, 18, 2]);
  if (category === 'base' || category === 'percent') {
    const stat = GEAR_STATS[Math.floor(Math.random() * GEAR_STATS.length)];
    const pool = talentNodesForStat(stat, category);
    const nodeId = pool[Math.floor(Math.random() * pool.length)] ?? 'strength_1';
    const values = category === 'base' ? BASE_TALENT_VALUES : PERCENT_TALENT_VALUES;
    const value = values[Math.floor(Math.random() * values.length)];
    return { kind: 'talent', nodeId, value };
  }
  if (category === 'special') {
    const picked = pickWeighted(SPECIAL_TALENT_POOL, SPECIAL_TALENT_POOL.map((item) => item.weight));
    const value = pickWeighted(picked.values, picked.valueWeights);
    return { kind: 'talent', nodeId: picked.nodeId, value };
  }
  const nodeId = ULTIMATE_TALENT_NODES[Math.floor(Math.random() * ULTIMATE_TALENT_NODES.length)];
  return { kind: 'talent', nodeId, value: 1 };
}

export function extractMagicStoneBonuses(gear: Array<typeof schema.gearItems.$inferSelect>) {
  const flatStats: Record<GearStat, number> = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  const percentStats: Record<GearStat, number> = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  const equipmentRanks: Record<string, number> = {};
  for (const g of gear) {
    if (!g.isEquipped || g.slot !== 'magic_stone') continue;
    const affixes = Array.isArray((g as any).specialAffixes) ? ((g as any).specialAffixes as MagicStoneAffix[]) : [];
    for (const affix of affixes) {
      if (!affix || typeof affix !== 'object') continue;
      if (affix.kind === 'flat' && affix.stat in flatStats) {
        flatStats[affix.stat] += Math.max(0, Math.floor(Number(affix.value ?? 0)));
      } else if (affix.kind === 'percent' && affix.stat in percentStats) {
        percentStats[affix.stat] += Math.max(0, Number(affix.value ?? 0));
      } else if (affix.kind === 'talent' && typeof affix.nodeId === 'string') {
        const val = Math.max(0, Math.floor(Number(affix.value ?? 0)));
        if (val > 0) equipmentRanks[affix.nodeId] = (equipmentRanks[affix.nodeId] ?? 0) + val;
      }
    }
  }
  const percentageBasisPoints: Record<GearStat, number> = {
    strength: Math.round(percentStats.strength * 100),
    intelligence: Math.round(percentStats.intelligence * 100),
    luck: Math.round(percentStats.luck * 100),
    endurance: Math.round(percentStats.endurance * 100),
  };
  return { flatStats, percentStats, percentageBasisPoints, equipmentRanks };
}

export async function ensureMagicStoneTemplateTx(tx: any): Promise<void> {
  await tx.insert(schema.gearTemplates).values({
    id: 'magic_stone',
    name: '魔法石',
    slot: 'magic_stone',
    minRarityIndex: 6,
    maxRarityIndex: 8,
    baseStatBudget: 100,
    allowedStats: ['strength', 'intelligence', 'luck', 'endurance'],
  }).onConflictDoNothing();
}

export async function ensureMagicStoneTx(tx: any, playerId: string) {
  const existing = (await tx.select().from(schema.gearItems).where(and(
    eq(schema.gearItems.ownerId, playerId),
    eq(schema.gearItems.slot, 'magic_stone'),
  )).limit(1))[0];
  if (existing) {
    if (!existing.isEquipped || existing.equippedSlot !== 'magic_stone') {
      const [fixed] = await tx.update(schema.gearItems)
        .set({ isEquipped: true, equippedSlot: 'magic_stone', isMarketListed: false, updatedAt: new Date() })
        .where(eq(schema.gearItems.id, existing.id))
        .returning();
      return fixed ?? existing;
    }
    return existing;
  }
  await ensureMagicStoneTemplateTx(tx);
  const quality = 50;
  const baseStats = rollGearStats('magic_stone', quality, 'mythic');
  const [created] = await tx.insert(schema.gearItems).values({
    ownerId: playerId,
    templateId: 'magic_stone',
    name: '魔法石',
    slot: 'magic_stone',
    rarity: 'mythic',
    quality,
    qualityStars: qualityStarsFor(quality),
    baseStats,
    upgradeLevel: 0,
    limitBreakPercent: 0,
    specialAffixes: [],
    cultivationRevision: 0,
    isEquipped: true,
    equippedSlot: 'magic_stone',
    isMarketListed: false,
    isLocked: false,
    sourceBiomeId: null,
  }).returning();
  return created;
}
