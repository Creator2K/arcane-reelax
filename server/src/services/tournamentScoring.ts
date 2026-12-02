import { isLeaderboardExcluded } from './leaderboardExclusion.js';
import { and, asc, eq, sql } from 'drizzle-orm';
import * as schema from '../db/schema.js';
import { RARITY_ORDER } from '../constants.js';

export const TOURNAMENT_RARITY_POINTS: Record<string, number> = {
  common: 1,
  uncommon: 2,
  fine: 5,
  rare: 10,
  epic: 25,
  legendary: 50,
  mythic: 100,
  exotic: 250,
  arcane: 500,
};

export const PERSONAL_MIN_SCORE = 10;
export const PERSONAL_RELIC_REWARD_CAP = 1000;
export const PERSONAL_MEDAL_STAT_CAP = 1000;
export const PERSONAL_MEDAL_BONUS: Record<string, number> = {
  diamond: 5,
  platinum: 4,
  gold: 3,
  silver: 2,
  bronze: 2,
  participation: 2,
};

export const GUILD_MIN_SCORE = 10;
export const GUILD_FULL_BASE_SCORE = 100;
export const GUILD_TOP_MEMBERS_CAP = 30;
export const GUILD_TROPHY_BONUS: Record<string, number> = {
  diamond: 20,
  platinum: 16,
  gold: 12,
  silver: 8,
  bronze: 4,
  participation: 0,
};

export type TournamentTarget = {
  fishId: string;
  rarity: string;
  pointsPerFish: number;
};

export type TournamentGroupConfig = {
  id: string;
  name?: string;
  biomeId: string;
  biomeSlot?: number;
  groupSlot?: number;
  targets: TournamentTarget[];
};

export const PERSONAL_UPPER_GROUP_IDS = ['wave', 'tide', 'gale', 'dawn'] as const;
export const PERSONAL_GROUP_IDS = ['rookie', 'wave', 'tide', 'gale', 'dawn'] as const;
export const PERSONAL_GROUP_NAMES: Record<string, string> = {
  rookie: '新星组',
  wave: '逐浪组',
  tide: '听潮组',
  gale: '乘风组',
  dawn: '破晓组',
};

export function resolveGroupConfigs(t: {
  type?: string;
  biomeId: string;
  targets: TournamentTarget[];
  groupConfigs?: Record<string, TournamentGroupConfig> | null;
}): Record<string, TournamentGroupConfig> {
  if (t.groupConfigs && typeof t.groupConfigs === 'object' && Object.keys(t.groupConfigs).length > 0) {
    return t.groupConfigs;
  }
  const fallbackTargets = Array.isArray(t.targets) ? t.targets : [];
  if (t.type === 'guild') {
    return {
      'map-1-a': {
        id: 'map-1-a',
        biomeSlot: 1,
        groupSlot: 1,
        biomeId: t.biomeId,
        targets: fallbackTargets,
      },
    };
  }
  return {
    rookie: { id: 'rookie', name: '新星组', biomeId: t.biomeId, targets: fallbackTargets },
    wave: { id: 'wave', name: '逐浪组', biomeId: t.biomeId, targets: fallbackTargets },
    tide: { id: 'tide', name: '听潮组', biomeId: t.biomeId, targets: fallbackTargets },
    gale: { id: 'gale', name: '乘风组', biomeId: t.biomeId, targets: fallbackTargets },
    dawn: { id: 'dawn', name: '破晓组', biomeId: t.biomeId, targets: fallbackTargets },
  };
}

export function pickRandomTargetsForBiome(
  biomeFish: Array<{ id: string; rarity: string }>,
  excludeFishIds?: Set<string>,
): TournamentTarget[] {
  const targets: TournamentTarget[] = [];
  for (const rarity of RARITY_ORDER) {
    const allOfRarity = biomeFish.filter((f) => f.rarity === rarity);
    if (!allOfRarity.length) continue;
    const filtered = excludeFishIds
      ? allOfRarity.filter((f) => !excludeFishIds.has(f.id))
      : allOfRarity;
    const pool = filtered.length > 0 ? filtered : allOfRarity;
    const picked = pool[Math.floor(Math.random() * pool.length)]!;
    targets.push({
      fishId: picked.id,
      rarity,
      pointsPerFish: TOURNAMENT_RARITY_POINTS[rarity] ?? 1,
    });
  }
  return targets;
}

export function personalGroupForPlayer(
  level: number,
  reincarnationRound: number,
  groupCounts?: Record<string, number>,
  upperGroups: readonly string[] = PERSONAL_UPPER_GROUP_IDS,
): string {
  if (reincarnationRound === 0 && level < 2000) return 'rookie';
  const pool = upperGroups.length > 0 ? upperGroups : PERSONAL_UPPER_GROUP_IDS;
  let minCount = Infinity;
  for (const g of pool) {
    const c = Number(groupCounts?.[g] ?? 0);
    if (c < minCount) minCount = c;
  }
  const tied = pool.filter((g) => Number(groupCounts?.[g] ?? 0) === minCount);
  const candidates = tied.length > 0 ? tied : pool;
  return candidates[Math.floor(Math.random() * candidates.length)]!;
}

export function personalMedalForRank(rank: number): string {
  if (rank === 1) return 'diamond';
  if (rank <= 3) return 'platinum';
  if (rank <= 5) return 'gold';
  if (rank <= 7) return 'silver';
  if (rank <= 10) return 'bronze';
  return 'participation';
}

export function guildTrophyForRank(rank: number): string {
  if (rank === 1) return 'diamond';
  if (rank <= 2) return 'platinum';
  if (rank <= 3) return 'gold';
  if (rank <= 5) return 'silver';
  if (rank <= 10) return 'bronze';
  return 'participation';
}

export function computePersonalTournamentReward(rank: number, score: number): {
  qualified: boolean;
  bonusScore: number;
  goldReward: number;
  relicReward: number;
  medalType: string | null;
  medalBonus: number;
} {
  if (!Number.isFinite(score) || score < PERSONAL_MIN_SCORE) {
    return {
      qualified: false,
      bonusScore: 0,
      goldReward: 0,
      relicReward: 0,
      medalType: null,
      medalBonus: 0,
    };
  }
  const bonusScore = Math.max(0, Math.floor(score) - PERSONAL_MIN_SCORE);
  const rankMult = rank === 1 ? 1.5 : rank <= 3 ? 1.3 : rank <= 5 ? 1.2 : rank <= 10 ? 1.1 : 1.0;
  const goldReward = 20_000 + Math.floor(bonusScore * 1_500 * rankMult);
  const relicReward = Math.min(PERSONAL_RELIC_REWARD_CAP, 10 + Math.floor(bonusScore * 0.75 * rankMult));
  const medalType = personalMedalForRank(rank);
  const medalBonus = PERSONAL_MEDAL_BONUS[medalType] ?? 0;
  return {
    qualified: true,
    bonusScore,
    goldReward,
    relicReward,
    medalType,
    medalBonus,
  };
}

export function computeGuildTournamentReward(
  rank: number,
  guildScore: number,
  memberContributions: Array<{ playerId: string; contributionScore: number }>,
): {
  qualified: boolean;
  treasuryGoldReward: number;
  trophyType: string | null;
  trophyBonus: number;
  memberRewards: Map<string, number>;
} {
  const memberRewards = new Map<string, number>();
  if (!Number.isFinite(guildScore) || guildScore < GUILD_MIN_SCORE) {
    return {
      qualified: false,
      treasuryGoldReward: 0,
      trophyType: null,
      trophyBonus: 0,
      memberRewards,
    };
  }
  const baseTreasury = rank === 1
    ? 2_000_000
    : rank === 2
      ? 1_200_000
      : rank === 3
        ? 800_000
        : rank <= 5
          ? 500_000
          : rank <= 10
            ? 300_000
            : 150_000;

  let treasuryGoldReward: number;
  if (guildScore < GUILD_FULL_BASE_SCORE) {
    treasuryGoldReward = Math.floor((baseTreasury * guildScore) / GUILD_FULL_BASE_SCORE);
  } else {
    const excess = guildScore - GUILD_FULL_BASE_SCORE;
    const tier1 = Math.min(excess, 900);
    const tier2 = Math.min(Math.max(0, excess - 900), 4_000);
    const tier3 = Math.max(0, excess - 4_900);
    const excessGold = tier1 * 1_500 + tier2 * 1_200 + tier3 * 900;
    treasuryGoldReward = baseTreasury + excessGold;
  }

  const trophyType = guildTrophyForRank(rank);
  const trophyBonus = GUILD_TROPHY_BONUS[trophyType] ?? 0;
  const scale = Math.min(1, guildScore / GUILD_FULL_BASE_SCORE);
  const rankMult = rank === 1 ? 1.5 : rank === 2 ? 1.3 : rank === 3 ? 1.15 : 1.0;

  for (const m of memberContributions) {
    const contrib = Math.max(0, Math.floor(Number(m.contributionScore ?? 0)));
    if (contrib <= 0) {
      memberRewards.set(m.playerId, 0);
      continue;
    }
    const reward = Math.floor((20_000 * scale + contrib * 1_500) * rankMult);
    memberRewards.set(m.playerId, reward);
  }

  return {
    qualified: true,
    treasuryGoldReward,
    trophyType,
    trophyBonus,
    memberRewards,
  };
}

export const WEEKLY_GROUP_MAX_SIZE = 10;

export async function assignWeeklyTournamentGroupTx(tx: any, cycleSequence: number, playerId: string) {
  const existing = (await tx.select().from(schema.weeklyTournamentGroups).where(and(
    eq(schema.weeklyTournamentGroups.cycleSequence, cycleSequence),
    eq(schema.weeklyTournamentGroups.playerId, playerId),
  )).limit(1))[0];
  if (existing) return existing;

  const groupCounts = await tx
    .select({
      groupPublicId: schema.weeklyTournamentGroups.groupPublicId,
      cnt: sql<number>`count(*)::int`,
    })
    .from(schema.weeklyTournamentGroups)
    .where(eq(schema.weeklyTournamentGroups.cycleSequence, cycleSequence))
    .groupBy(schema.weeklyTournamentGroups.groupPublicId)
    .orderBy(asc(schema.weeklyTournamentGroups.groupPublicId));

  let targetGroupId = 1;
  if (groupCounts.length > 0) {
    const open = groupCounts.find((g: any) => Number(g.cnt) < WEEKLY_GROUP_MAX_SIZE);
    targetGroupId = open
      ? Number(open.groupPublicId)
      : Number(groupCounts[groupCounts.length - 1].groupPublicId) + 1;
  }

  await tx.insert(schema.weeklyTournamentGroups).values({
    cycleSequence,
    groupPublicId: targetGroupId,
    playerId,
  }).onConflictDoNothing();

  const assigned = (await tx.select().from(schema.weeklyTournamentGroups).where(and(
    eq(schema.weeklyTournamentGroups.cycleSequence, cycleSequence),
    eq(schema.weeklyTournamentGroups.playerId, playerId),
  )).limit(1))[0];
  return assigned;
}

const CHINA_OFFSET_MS = 8 * 3600_000;
const WEEK_MS = 7 * 86400_000;
// 1970-01-05 00:00:00 UTC+8 was a Monday
const MONDAY_EPOCH_OFFSET_MS = 4 * 86400_000;

export function currentWeeklyCycleSequence(now = new Date()): number {
  return Math.floor((now.getTime() + CHINA_OFFSET_MS - MONDAY_EPOCH_OFFSET_MS) / WEEK_MS);
}

export function weeklyCycleWindow(cycleSequence: number): { startAt: Date; endAt: Date } {
  const startMs = cycleSequence * WEEK_MS + MONDAY_EPOCH_OFFSET_MS - CHINA_OFFSET_MS;
  return {
    startAt: new Date(startMs),
    endAt: new Date(startMs + WEEK_MS),
  };
}

// 周赛计分：只有稀有贡献鱼（传说/神话/奇异/奥秘）有额外加分，数值对齐 reelax.cn 官服；
// 其余渔获每杆固定 1 分。
export const WEEKLY_RARITY_POINTS: Record<string, number> = {
  legendary: 1200,
  mythic: 3000,
  exotic: 10000,
  arcane: 30000,
};

export async function recordWeeklyTournamentScoresTx(tx: any, playerId: string, results: any[]): Promise<void> {
  const fishCatches = results.filter((r) => r.kind === 'fish' && r.fishId && Number(r.quantity ?? 0) > 0);
  if (!fishCatches.length) return;
  if (await isLeaderboardExcluded(playerId)) return;

  const now = new Date();
  const cycleSequence = currentWeeklyCycleSequence(now);
  const groupRow = await assignWeeklyTournamentGroupTx(tx, cycleSequence, playerId);

  // Per reelax.cn rules: weekly tournament scores per fish cast (not multiplied by fish quantity or personal/guild competition buffs).
  // Only rarity-contribution fish (legendary+) earn extra points; everything else scores 1 point per cast.
  const events = fishCatches.map((c) => {
    const pts = WEEKLY_RARITY_POINTS[String(c.rarity ?? 'common')] ?? 1;
    const caughtAt = c.caughtAt ? new Date(c.caughtAt) : now;
    return {
      cycleSequence,
      groupPublicId: groupRow.groupPublicId,
      playerId,
      fishId: c.fishId,
      points: pts,
      caughtAt: Number.isFinite(caughtAt.getTime()) ? caughtAt : now,
    };
  });
  for (let i = 0; i < events.length; i += 1000) {
    await tx.insert(schema.weeklyTournamentCatchEvents).values(events.slice(i, i + 1000));
  }
}
