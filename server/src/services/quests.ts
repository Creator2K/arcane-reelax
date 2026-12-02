import { and, eq, gt } from 'drizzle-orm';
import * as schema from '../db/schema.js';

export type QuestPeriod = 'daily' | 'weekly' | 'monthly';

export const BIOME_NAMES: Record<string, string> = {
  b_001: '月落溪谷',
  b_002: '雾语湿地',
  b_003: '镜潮海岸',
  b_004: '雷痕峡湾',
  b_005: '星根洞窟',
  b_006: '霞栖湖原',
  b_007: '云汐悬湖',
  b_008: '赤砂涌泉',
  b_009: '极昼冰湾',
  b_010: '沉钟古港',
  b_011: '翡翠洪林',
  b_012: '熔潮环礁',
  b_013: '天穹鲸海',
  b_014: '时镜回流',
  b_015: '星渊圣海',
  b_016: '永烬炉海',
  b_017: '回环岁海',
};

export const WEATHER_NAMES: Record<string, string> = {
  clear: '晴朗',
  rain: '雨幕',
  gale: '强风',
  mist: '浓雾',
  heatwave: '热浪',
  tempest: '雷暴',
  wither_tide: '枯潮',
  gilded_current: '金风',
  arcane_surge: '奥秘涌流',
};

export const BAIT_TIER_NAMES: Record<string, string> = {
  basic: '基础饵',
  low: '低级饵',
  medium: '中级饵',
  high: '高级饵',
  supreme: '顶级饵',
};

export const RARITY_NAMES: Record<string, string> = {
  common: '普通',
  uncommon: '罕见',
  fine: '精良',
  rare: '稀有',
  epic: '史诗',
  legendary: '传说',
  mythic: '神话',
  exotic: '奇异',
  arcane: '奥秘',
};

export interface QuestCandidate {
  templateId: string;
  category: string;
  objectiveType: string;
  description: string;
  target: number;
  rewardRelics: number;
  rewardGold: number;
  biomeId: string | null;
  biomeName: string | null;
  isBiomeUnlocked: boolean | null;
  weatherId: string | null;
  weatherName: string | null;
  baitId: string | null;
  baitName: string | null;
  rarity: string | null;
  rarityName: string | null;
  settlementMode: string | null;
}

export interface QuestGenerationOptions {
  excludeWeatherTasks?: boolean;
}

export function periodInfoFor(period: string, now = new Date()) {
  const china = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  const today = `${china.getUTCFullYear()}-${p(china.getUTCMonth() + 1)}-${p(china.getUTCDate())}`;
  if (period === 'daily') {
    return {
      key: today,
      startsAt: new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate(), 0, 0, 0) - 8 * 3600 * 1000),
      endsAt: new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate() + 1, 0, 0, 0) - 8 * 3600 * 1000),
    };
  }
  if (period === 'weekly') {
    const monday = new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate() - ((china.getUTCDay() + 6) % 7), 0, 0, 0) - 8 * 3600 * 1000);
    return {
      key: monday.toISOString().slice(0, 10),
      startsAt: monday,
      endsAt: new Date(monday.getTime() + 7 * 24 * 3600 * 1000),
    };
  }
  return {
    key: today.slice(0, 7),
    startsAt: new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), 1, 0, 0, 0) - 8 * 3600 * 1000),
    endsAt: new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth() + 1, 1, 0, 0, 0) - 8 * 3600 * 1000),
  };
}

export function activePeriodKeys(now = new Date()): Record<QuestPeriod, string> {
  return {
    daily: periodInfoFor('daily', now).key,
    weekly: periodInfoFor('weekly', now).key,
    monthly: periodInfoFor('monthly', now).key,
  };
}

export function questSignature(q: {
  objectiveType: string;
  biomeId?: string | null;
  weatherId?: string | null;
  baitId?: string | null;
  rarity?: string | null;
  settlementMode?: string | null;
}): string {
  return `${q.objectiveType}|${q.biomeId ?? ''}|${q.weatherId ?? ''}|${q.baitId ?? ''}|${q.rarity ?? ''}|${q.settlementMode ?? ''}`;
}

/** Returns true when global arcane_surge is currently active (sacrifice surge or active admin override). */
export async function isArcaneSurgeActive(conn: any, now = new Date()): Promise<boolean> {
  const [rounds, overrideRows] = await Promise.all([
    conn.select({ id: schema.arcaneSacrificeRounds.id })
      .from(schema.arcaneSacrificeRounds)
      .where(and(
        eq(schema.arcaneSacrificeRounds.status, 'completed'),
        gt(schema.arcaneSacrificeRounds.effectEndsAt, now),
      ))
      .limit(1),
    conn.select()
      .from(schema.globalSettings)
      .where(eq(schema.globalSettings.key, 'weatherOverride:all'))
      .limit(1),
  ]);
  if (rounds.length > 0) return true;
  const overrideVal = overrideRows[0]?.value as { weatherId?: string; setAt?: string } | undefined;
  if (overrideVal?.weatherId === 'arcane_surge') {
    const setMs = overrideVal.setAt ? Date.parse(overrideVal.setAt) : NaN;
    if (!Number.isFinite(setMs) || now.getTime() - setMs <= 24 * 3600 * 1000) {
      return true;
    }
  }
  return false;
}

function makeCandidate(
  period: QuestPeriod,
  keySuffix: string,
  partial: Partial<QuestCandidate> & {
    category: string;
    objectiveType: string;
    description: string;
    target: number;
  },
): QuestCandidate {
  const rewardRelics = period === 'daily' ? 50 : period === 'weekly' ? 150 : 300;
  return {
    templateId: `dyn_${period}_${keySuffix}`,
    category: partial.category,
    objectiveType: partial.objectiveType,
    description: partial.description,
    target: partial.target,
    rewardRelics,
    rewardGold: 0,
    biomeId: partial.biomeId ?? null,
    biomeName: partial.biomeName ?? null,
    isBiomeUnlocked: partial.isBiomeUnlocked ?? null,
    weatherId: partial.weatherId ?? null,
    weatherName: partial.weatherName ?? null,
    baitId: partial.baitId ?? null,
    baitName: partial.baitName ?? null,
    rarity: partial.rarity ?? null,
    rarityName: partial.rarityName ?? null,
    settlementMode: partial.settlementMode ?? null,
  };
}

const PERIOD_TARGETS = {
  daily: {
    castsTotal: 320,
    castsOnline: 300,
    castsOffline: 300,
    weatherCasts: 300,
    fishTotal: 750,
    fishBiome: 540,
    rarity: { uncommon: 250, fine: 120, rare: 60, epic: 25, legendary: 3 },
    bait: 180,
    paidBaitCasts: 200,
    paidBaitFish: 400,
    chests: 2,
    gear: 3,
  },
  weekly: {
    castsTotal: 7700,
    castsOnline: 3700,
    castsOffline: 4000,
    weatherCasts: 4000,
    fishTotal: 12000,
    fishBiome: 9000,
    rarity: { uncommon: 3500, fine: 1200, rare: 500, epic: 250, legendary: 20 },
    bait: 3200,
    paidBaitCasts: 3000,
    paidBaitFish: 6000,
    chests: 20,
    gear: 35,
  },
  monthly: {
    castsTotal: 16000,
    castsOnline: 14000,
    castsOffline: 15000,
    weatherCasts: 15000,
    fishTotal: 33100,
    fishBiome: 21000,
    rarity: { uncommon: 12000, fine: 5000, rare: 2000, epic: 900, legendary: 80 },
    bait: 12000,
    paidBaitCasts: 12000,
    paidBaitFish: 22000,
    chests: 80,
    gear: 140,
  },
} as const;

export function buildQuestCandidatePool(
  period: QuestPeriod,
  unlockedBiomes: Set<string>,
  options: QuestGenerationOptions = {},
): QuestCandidate[] {
  const t = PERIOD_TARGETS[period];
  const fmt = (n: number) => n.toLocaleString('zh-CN');
  const pool: QuestCandidate[] = [];

  pool.push(
    makeCandidate(period, 'casts_total', {
      category: 'fishing',
      objectiveType: 'casts_total',
      description: `结算 ${fmt(t.castsTotal)} 次抛竿`,
      target: t.castsTotal,
    }),
    makeCandidate(period, 'mode_online', {
      category: 'fishing',
      objectiveType: 'casts_in_mode',
      description: `以在线模式结算 ${fmt(t.castsOnline)} 次抛竿`,
      target: t.castsOnline,
      settlementMode: 'online',
    }),
    makeCandidate(period, 'mode_offline', {
      category: 'fishing',
      objectiveType: 'casts_in_mode',
      description: `以离线模式结算 ${fmt(t.castsOffline)} 次抛竿`,
      target: t.castsOffline,
      settlementMode: 'offline',
    }),
    makeCandidate(period, 'fish_total', {
      category: 'fishing',
      objectiveType: 'fish_total',
      description: `收获 ${fmt(t.fishTotal)} 条鱼`,
      target: t.fishTotal,
    }),
    makeCandidate(period, 'paid_bait_used', {
      category: 'resources',
      objectiveType: 'paid_bait_used',
      description: `使用付费鱼饵结算 ${fmt(t.paidBaitCasts)} 次抛竿`,
      target: t.paidBaitCasts,
    }),
    makeCandidate(period, 'fish_with_paid_bait', {
      category: 'resources',
      objectiveType: 'fish_with_paid_bait',
      description: `使用付费鱼饵收获 ${fmt(t.paidBaitFish)} 条鱼`,
      target: t.paidBaitFish,
    }),
    makeCandidate(period, 'chests_found', {
      category: 'discovery',
      objectiveType: 'chests_found',
      description: `钓获 ${fmt(t.chests)} 个金币宝箱`,
      target: t.chests,
    }),
    makeCandidate(period, 'gear_found', {
      category: 'discovery',
      objectiveType: 'gear_found',
      description: `钓获 ${fmt(t.gear)} 件装备`,
      target: t.gear,
    }),
  );

  // During arcane_surge, weather quests cannot progress and must not be rolled or generated.
  if (!options.excludeWeatherTasks) {
    const hasNonStarterBiome = [...unlockedBiomes].some((id) => id !== 'b_001');
    const weatherIds = ['clear', 'rain', 'gale', 'mist', 'heatwave', 'tempest'];
    if (hasNonStarterBiome) {
      weatherIds.push('gilded_current');
      // Align with reelax.cn: daily quests never roll wither_tide.
      if (period !== 'daily') {
        weatherIds.push('wither_tide');
      }
    }
    for (const wId of weatherIds) {
      const wName = WEATHER_NAMES[wId] ?? wId;
      pool.push(
        makeCandidate(period, `weather_${wId}`, {
          category: 'conditions',
          objectiveType: 'casts_in_weather',
          description: `在${wName}中结算 ${fmt(t.weatherCasts)} 次抛竿`,
          target: t.weatherCasts,
          weatherId: wId,
          weatherName: wName,
        }),
      );
    }
  }

  const biomeList = unlockedBiomes.size > 0 ? [...unlockedBiomes].filter((b) => BIOME_NAMES[b]) : ['b_001'];
  if (biomeList.length === 0) biomeList.push('b_001');
  for (const bId of biomeList) {
    const bName = BIOME_NAMES[bId] ?? bId;
    pool.push(
      makeCandidate(period, `biome_${bId}`, {
        category: 'exploration',
        objectiveType: 'fish_in_biome',
        description: `在${bName}收获 ${fmt(t.fishBiome)} 条鱼`,
        target: t.fishBiome,
        biomeId: bId,
        biomeName: bName,
        isBiomeUnlocked: true,
      }),
    );
  }

  for (const [rar, target] of Object.entries(t.rarity) as Array<[keyof typeof t.rarity, number]>) {
    const rName = RARITY_NAMES[rar] ?? rar;
    pool.push(
      makeCandidate(period, `rarity_${rar}`, {
        category: 'discovery',
        objectiveType: 'fish_rarity_at_least',
        description: `收获 ${fmt(target)} 条${rName}及以上鱼获`,
        target,
        rarity: rar,
        rarityName: rName,
      }),
    );
  }

  for (const [tier, baitName] of Object.entries(BAIT_TIER_NAMES)) {
    pool.push(
      makeCandidate(period, `bait_${tier}`, {
        category: 'resources',
        objectiveType: 'fish_with_specific_bait',
        description: `使用${baitName}收获 ${fmt(t.bait)} 条鱼`,
        target: t.bait,
        baitId: `bait_${tier}`,
        baitName,
      }),
    );
  }

  return pool;
}

function shuffle<T>(arr: T[]): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

export function pickDistinctQuests(
  period: QuestPeriod,
  unlockedBiomes: Set<string>,
  count: number,
  keptSignatures: Set<string>,
  avoidSignatures: Set<string>,
  options: QuestGenerationOptions = {},
): QuestCandidate[] {
  if (count <= 0) return [];
  const shuffled = shuffle(buildQuestCandidatePool(period, unlockedBiomes, options));
  const picked: QuestCandidate[] = [];
  const chosenSigs = new Set<string>(keptSignatures);
  const usedTypes = new Set<string>();

  for (const cand of shuffled) {
    if (picked.length >= count) break;
    const sig = questSignature(cand);
    if (chosenSigs.has(sig) || avoidSignatures.has(sig)) continue;
    if (usedTypes.has(cand.objectiveType)) continue;
    picked.push(cand);
    chosenSigs.add(sig);
    usedTypes.add(cand.objectiveType);
  }

  for (const cand of shuffled) {
    if (picked.length >= count) break;
    const sig = questSignature(cand);
    if (chosenSigs.has(sig) || avoidSignatures.has(sig)) continue;
    picked.push(cand);
    chosenSigs.add(sig);
  }

  for (const cand of shuffled) {
    if (picked.length >= count) break;
    const sig = questSignature(cand);
    if (chosenSigs.has(sig)) continue;
    picked.push(cand);
    chosenSigs.add(sig);
  }

  return picked;
}

export async function ensureQuestsTx(tx: any, playerId: string, now = new Date()) {
  const [playerBiomes, excludeWeatherTasks] = await Promise.all([
    tx.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, playerId)),
    isArcaneSurgeActive(tx, now),
  ]);
  const unlockedSet = new Set<string>(['b_001', ...playerBiomes.filter((pb: any) => pb.isUnlocked).map((pb: any) => pb.biomeId)]);

  for (const period of ['daily', 'weekly', 'monthly'] as const) {
    const info = periodInfoFor(period, now);
    const existing = await tx.select().from(schema.playerQuests).where(and(
      eq(schema.playerQuests.playerId, playerId),
      eq(schema.playerQuests.period, period),
      eq(schema.playerQuests.periodKey, info.key),
    ));
    if (existing.length > 0) continue;

    const chosen = pickDistinctQuests(period, unlockedSet, 5, new Set(), new Set(), { excludeWeatherTasks });
    for (let idx = 0; idx < chosen.length; idx += 1) {
      const q = chosen[idx]!;
      await tx.insert(schema.playerQuests).values({
        playerId,
        period,
        periodKey: info.key,
        slot: idx + 1,
        ...q,
      }).onConflictDoNothing();
    }
  }
}
