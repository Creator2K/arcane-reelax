import { eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { categoryProbabilities, fishRarityProbabilities } from '../config/fishingProbability.js';
import { reincarnationTalentEffects } from './reincarnationTalents.js';
import { extractMagicStoneBonuses } from './magicStone.js';

export interface PlayerPityState {
  exoticCurrentDryCasts: number;
  exoticMaxDryCasts: number;
  arcaneCurrentDryCasts: number;
  arcaneMaxDryCasts: number;
  initialized?: boolean;
}

export function pitySettingKey(playerId: string): string {
  return `player-pity:${playerId}`;
}

export async function loadPlayerPityState(playerId: string, conn: any = db): Promise<PlayerPityState> {
  const row = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, pitySettingKey(playerId))))[0];
  const raw = row?.value && typeof row.value === 'object' ? (row.value as Record<string, unknown>) : null;
  if (!raw) {
    return {
      exoticCurrentDryCasts: 0,
      exoticMaxDryCasts: 0,
      arcaneCurrentDryCasts: 0,
      arcaneMaxDryCasts: 0,
      initialized: false,
    };
  }
  return {
    exoticCurrentDryCasts: Math.max(0, Math.floor(Number(raw.exoticCurrentDryCasts ?? 0))),
    exoticMaxDryCasts: Math.max(0, Math.floor(Number(raw.exoticMaxDryCasts ?? 0))),
    arcaneCurrentDryCasts: Math.max(0, Math.floor(Number(raw.arcaneCurrentDryCasts ?? 0))),
    arcaneMaxDryCasts: Math.max(0, Math.floor(Number(raw.arcaneMaxDryCasts ?? 0))),
    initialized: true,
  };
}

export async function savePlayerPityState(playerId: string, state: PlayerPityState, conn: any = db): Promise<void> {
  const value = {
    exoticCurrentDryCasts: Math.max(0, Math.floor(state.exoticCurrentDryCasts)),
    exoticMaxDryCasts: Math.max(0, Math.floor(state.exoticMaxDryCasts)),
    arcaneCurrentDryCasts: Math.max(0, Math.floor(state.arcaneCurrentDryCasts)),
    arcaneMaxDryCasts: Math.max(0, Math.floor(state.arcaneMaxDryCasts)),
  };
  await conn.insert(schema.globalSettings)
    .values({ key: pitySettingKey(playerId), value })
    .onConflictDoUpdate({
      target: schema.globalSettings.key,
      set: { value, updatedAt: new Date() },
    });
}

export async function loadPityReductionPercent(playerId: string, conn: any = db): Promise<number> {
  const [row, gearRows] = await Promise.all([
    conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `reincarnation:${playerId}`)),
    conn.select().from(schema.gearItems).where(eq(schema.gearItems.ownerId, playerId)),
  ]);
  const ranks = (row[0]?.value as any)?.ranks ?? { origin: 1 };
  const magicStone = extractMagicStoneBonuses(gearRows);
  const effects = reincarnationTalentEffects(ranks, magicStone.equipmentRanks);
  return Math.max(0, Math.min(50, Number(effects.pity_reduction ?? 0)));
}

export function computeRareFishHardPity(args: {
  selectedLuck: number;
  bait: {
    minRarityIndex?: number | null;
    maxRarityIndex?: number | null;
    luck?: number | null;
    allowsRelic?: boolean | null;
    allowsGear?: boolean | null;
    allowsChest?: boolean | null;
    fishRarityMultipliers?: Record<string, number> | null;
  } | null | undefined;
  weather?: {
    rarityMultipliers?: Record<string, number> | null;
    gearCategoryMultiplier?: number | null;
    relicCategoryMultiplier?: number | null;
  } | null;
  pityReductionPercent?: number;
  exoticLuckCap?: number;
  arcaneLuckCap?: number;
}) {
  const selectedLuck = Math.max(0, Number(args.selectedLuck ?? 0));
  const baitLuck = Math.max(0, Number(args.bait?.luck ?? 0));
  const effectiveLuck = selectedLuck + baitLuck;

  const categories = categoryProbabilities({
    allowsRelic: Boolean(args.bait?.allowsRelic),
    allowsGear: Boolean(args.bait?.allowsGear),
    allowsChest: Boolean(args.bait?.allowsChest),
    weatherGearMultiplier: args.weather?.gearCategoryMultiplier ?? 1,
    weatherRelicMultiplier: args.weather?.relicCategoryMultiplier ?? 1,
  });
  const fishCategoryProb = categories.find((item) => item.rarity === 'fish')?.probability ?? 0.98;

  const exoticCap = Math.max(50_000, Number(args.exoticLuckCap ?? 50_000));
  const arcaneCap = Math.max(50_000, Number(args.arcaneLuckCap ?? 50_000));
  const exoticRarities = fishRarityProbabilities({
    minRarityIndex: args.bait?.minRarityIndex ?? 0,
    maxRarityIndex: args.bait?.maxRarityIndex ?? 8,
    selectedLuck: Math.min(selectedLuck, exoticCap),
    baitLuck,
    baitMultipliers: (args.bait?.fishRarityMultipliers ?? {}) as Record<string, number>,
    weatherMultipliers: (args.weather?.rarityMultipliers ?? {}) as Record<string, number>,
  });
  const arcaneRarities = arcaneCap === exoticCap ? exoticRarities : fishRarityProbabilities({
    minRarityIndex: args.bait?.minRarityIndex ?? 0,
    maxRarityIndex: args.bait?.maxRarityIndex ?? 8,
    selectedLuck: Math.min(selectedLuck, arcaneCap),
    baitLuck,
    baitMultipliers: (args.bait?.fishRarityMultipliers ?? {}) as Record<string, number>,
    weatherMultipliers: (args.weather?.rarityMultipliers ?? {}) as Record<string, number>,
  });
  const exoticProb = fishCategoryProb * (exoticRarities.find((item) => item.rarity === 'exotic')?.probability ?? 0);
  const arcaneProb = fishCategoryProb * (arcaneRarities.find((item) => item.rarity === 'arcane')?.probability ?? 0);

  const reductionMult = Math.max(0.5, 1 - Math.max(0, Math.min(50, Number(args.pityReductionPercent ?? 0))) / 100);
  const exoticHardPityCasts = exoticProb > 0 ? Math.max(1, Math.ceil((2 / exoticProb) * reductionMult)) : null;
  const arcaneHardPityCasts = arcaneProb > 0 ? Math.max(1, Math.ceil((2 / arcaneProb) * reductionMult)) : null;

  return {
    effectiveLuck,
    exoticHardPityCasts,
    arcaneHardPityCasts,
  };
}
