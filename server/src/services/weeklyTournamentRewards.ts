export const WEEKLY_MEDAL_STAT_CAP = 1000;

export const WEEKLY_REWARD_TIERS = [
  { maxRank: 1, medalId: 'weekly_gold', name: '周赛金牌', medalType: 'champion', medalStatBonus: 20, arcaneChestQuantity: 5, mythicChestQuantity: 0, fragments: 75 },
  { maxRank: 2, medalId: 'weekly_silver', name: '周赛银牌', medalType: 'runner_up', medalStatBonus: 18, arcaneChestQuantity: 3, mythicChestQuantity: 2, fragments: 60 },
  { maxRank: 3, medalId: 'weekly_bronze', name: '周赛铜牌', medalType: 'third', medalStatBonus: 16, arcaneChestQuantity: 2, mythicChestQuantity: 1, fragments: 50 },
  { maxRank: 4, medalId: 'weekly_iron', name: '周赛第四名勋章', medalType: 'fourth', medalStatBonus: 14, arcaneChestQuantity: 0, mythicChestQuantity: 3, fragments: 40 },
  { maxRank: 5, medalId: 'weekly_fifth', name: '周赛第五名勋章', medalType: 'fifth', medalStatBonus: 12, arcaneChestQuantity: 0, mythicChestQuantity: 2, fragments: 30 },
  { maxRank: 10, medalId: 'weekly_stone', name: '周赛参与勋章', medalType: 'participation', medalStatBonus: 10, arcaneChestQuantity: 0, mythicChestQuantity: 1, fragments: 20 },
] as const;

export const WEEKLY_MEDAL_DEFINITIONS = WEEKLY_REWARD_TIERS.map((tier, orderIndex) => ({
  id: tier.medalId, name: tier.name, allStatBonus: tier.medalStatBonus, orderIndex,
}));

export function weeklyRewardForRank(rank: number, score = 1) {
  if (!Number.isInteger(rank) || rank < 1 || rank > 10 || !Number.isFinite(score) || score <= 0) return null;
  const tier = WEEKLY_REWARD_TIERS.find((candidate) => rank <= candidate.maxRank)!;
  return {
    medalId: tier.medalId,
    medalType: tier.medalType,
    medalStatBonus: tier.medalStatBonus,
    arcaneChestQuantity: tier.arcaneChestQuantity,
    mythicChestQuantity: tier.mythicChestQuantity,
    fragments: tier.fragments,
  };
}

export type WeeklyScoreRow = {
  cycleSequence: number;
  groupPublicId: number;
  playerId: string;
  score: number;
  reachedScoreAt: string;
};

export type WeeklyRewardGrant = WeeklyScoreRow & {
  rank: number;
  reward: NonNullable<ReturnType<typeof weeklyRewardForRank>>;
};

export function buildWeeklyRewardPlan(rows: WeeklyScoreRow[]): WeeklyRewardGrant[] {
  const groups = new Map<string, WeeklyScoreRow[]>();
  const memberships = new Set<string>();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.cycleSequence) || !Number.isSafeInteger(row.groupPublicId) ||
        !Number.isSafeInteger(row.score) || row.score < 0 || !Number.isFinite(Date.parse(row.reachedScoreAt))) {
      throw new Error('Invalid weekly score aggregate for player ' + row.playerId);
    }
    const membership = row.cycleSequence + ':' + row.playerId;
    if (memberships.has(membership)) throw new Error('Duplicate weekly player/cycle: ' + membership);
    memberships.add(membership);
    const key = row.cycleSequence + ':' + row.groupPublicId;
    const members = groups.get(key) ?? [];
    members.push(row);
    groups.set(key, members);
  }
  const grants: WeeklyRewardGrant[] = [];
  for (const members of groups.values()) {
    members.sort((a, b) => b.score - a.score ||
      Date.parse(a.reachedScoreAt) - Date.parse(b.reachedScoreAt) ||
      a.playerId.localeCompare(b.playerId));
    members.forEach((row, index) => {
      const rank = index + 1;
      const reward = weeklyRewardForRank(rank, row.score);
      if (reward) grants.push({ ...row, rank, reward });
    });
  }
  return grants.sort((a, b) => a.cycleSequence - b.cycleSequence ||
    a.groupPublicId - b.groupPublicId || a.rank - b.rank);
}

export function weeklyRewardTotals(grants: WeeklyRewardGrant[]) {
  return grants.reduce((total, grant) => ({
    players: total.players + 1,
    fragments: total.fragments + grant.reward.fragments,
    arcaneChestQuantity: total.arcaneChestQuantity + grant.reward.arcaneChestQuantity,
    mythicChestQuantity: total.mythicChestQuantity + grant.reward.mythicChestQuantity,
  }), { players: 0, fragments: 0, arcaneChestQuantity: 0, mythicChestQuantity: 0 });
}
