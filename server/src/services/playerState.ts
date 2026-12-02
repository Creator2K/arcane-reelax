import { WEEKLY_MEDAL_STAT_CAP } from './weeklyTournamentRewards.js';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { and, eq, gt, sql } from 'drizzle-orm';
import { collapsePlayerBuffs } from './buffs.js';
import { reincarnationTalentEffects } from './reincarnationTalents.js';
import { RARITY_XP_MULTIPLIERS, LEVEL_EXP_FORMULA } from '../constants.js';
import { gearStatsAtLevel } from './gearGeneration.js';
import { extractMagicStoneBonuses } from './magicStone.js';
import { PERSONAL_MEDAL_BONUS, PERSONAL_MEDAL_STAT_CAP } from './tournamentScoring.js';

export type StatBreakdown = {
  base: Record<string, number>;
  rod: Record<string, number>;
  gear: Record<string, number>;
  medals: Record<string, number>;
  personalTrophyBonuses: Record<string, number>;
  guild: Record<string, number>;
  guildTrophies: Record<string, number>;
  artifacts: Record<string, number>;
  artifactPercentage: Record<string, number>;
  reincarnation: Record<string, number>;
  total: Record<string, number>;
};

export interface FullPlayerContext {
  player: typeof schema.players.$inferSelect;
  stats: StatBreakdown;
  currentBiome: typeof schema.biomes.$inferSelect | null;
  playerBiomes: (typeof schema.playerBiomes.$inferSelect)[];
  guild: (typeof schema.guilds.$inferSelect & { guildBoost: (typeof schema.guildBoosts.$inferSelect) | null }) | null;
  guildTotems: (typeof schema.guildTotems.$inferSelect)[];
  playerBuffs: (typeof schema.playerBuffs.$inferSelect)[];
  globalBuffs: (typeof schema.globalBuffs.$inferSelect)[];
  activeParty: (typeof schema.partyBoats.$inferSelect) & { effectiveCrewCount: number };
  rodLevel: number;
  rodStats: Record<string, number>;
  talents: Record<string, number>;
  trophyIds: string[];
  weeklyMedalIds: string[];
  membership: (typeof schema.guildMembers.$inferSelect) | null;
  artifacts: Array<typeof schema.playerArtifacts.$inferSelect & { definition: typeof schema.lighthouseArtifacts.$inferSelect }>;
  reincarnation: typeof schema.playerReincarnations.$inferSelect;
  magicStoneEquipmentRanks: Record<string, number>;
  magicStonePercentageBasisPoints: Record<'strength' | 'intelligence' | 'luck' | 'endurance', number>;
}

export async function loadPlayerContext(playerId: string, conn: any = db): Promise<FullPlayerContext> {
  const player = (await conn.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  if (!player) throw new Error('player not found');

  const playerRods = await conn.select().from(schema.playerRods).where(eq(schema.playerRods.playerId, playerId));
  const gear = await conn.select().from(schema.gearItems).where(eq(schema.gearItems.ownerId, playerId));
  const playerBiomes = await conn.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, playerId));
  const membershipRows = await conn.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, playerId));
  const nowForBuffs = new Date();
  const buffs = await conn.select().from(schema.playerBuffs).where(and(eq(schema.playerBuffs.playerId, playerId), gt(schema.playerBuffs.endsAt, nowForBuffs)));
  const globalBuffs = await conn.select().from(schema.globalBuffs).where(gt(schema.globalBuffs.endsAt, nowForBuffs));
  const partyMemberRows = await conn.select().from(schema.partyBoatMembers).innerJoin(schema.partyBoats, eq(schema.partyBoatMembers.boatId, schema.partyBoats.id)).where(eq(schema.partyBoatMembers.playerId, playerId));
  const talentRows = await conn.select().from(schema.playerTalents).where(eq(schema.playerTalents.playerId, playerId));
  const trophyRows = await conn.select().from(schema.playerTrophies).where(eq(schema.playerTrophies.playerId, playerId));
  const personalMedalRows = await conn.select({
    medalType: schema.playerTournamentMedals.medalType,
    count: sql<number>`count(*)::int`,
  }).from(schema.playerTournamentMedals).where(eq(schema.playerTournamentMedals.playerId, playerId)).groupBy(schema.playerTournamentMedals.medalType);
  const medalRows = await conn.select().from(schema.playerWeeklyMedals).where(eq(schema.playerWeeklyMedals.playerId, playerId));
  const artifactRows = await conn.select().from(schema.playerArtifacts).where(eq(schema.playerArtifacts.playerId, playerId));
  const [artifactDefs, trophyDefs, weeklyMedalDefs] = await Promise.all([
    conn.select().from(schema.lighthouseArtifacts).where(eq(schema.lighthouseArtifacts.isActive, true)),
    conn.select().from(schema.tournamentTrophies),
    conn.select().from(schema.weeklyTournamentMedals),
  ]);
  const reincarnationRow = await conn.select().from(schema.playerReincarnations).where(eq(schema.playerReincarnations.playerId, playerId));
  const reincarnationSetting = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `reincarnation:${playerId}`)))[0];
  const arcaneTrophySetting = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `arcane-trophies:${playerId}`)))[0];

  const currentBiome = (await conn.select().from(schema.biomes).where(eq(schema.biomes.id, player.currentBiomeId)))[0] ?? null;

  let guild = null;
  let guildTotemsRows: (typeof schema.guildTotems.$inferSelect)[] = [];
  let guildTrophyRows: (typeof schema.guildTrophies.$inferSelect)[] = [];
  const membership = membershipRows[0] ?? null;
  if (membership) {
    const g = (await conn.select().from(schema.guilds).where(eq(schema.guilds.id, membership.guildId)))[0];
    if (g) {
      const [ts, gbRows, gtRows] = await Promise.all([
        conn.select().from(schema.guildTotems).where(eq(schema.guildTotems.guildId, g.id)),
        conn.select().from(schema.guildBoosts).where(eq(schema.guildBoosts.guildId, g.id)),
        conn.select().from(schema.guildTrophies).where(eq(schema.guildTrophies.guildId, g.id)),
      ]);
      guildTotemsRows = ts;
      guildTrophyRows = gtRows;
      const now = new Date();
      const activeGuildBoosts = gbRows.filter((b: any) => b.isActive && b.endsAt && new Date(b.endsAt) > now);
      const guildBoost = activeGuildBoosts.find((b: any) => b.type === player.currentBiomeId) ?? activeGuildBoosts[0] ?? null;
      guild = { ...g, guildBoost, guildBoosts: activeGuildBoosts };
    }
  }

  let activeParty: (typeof schema.partyBoats.$inferSelect) & { effectiveCrewCount: number } = null as never;
  if (partyMemberRows[0]) {
    const boat = partyMemberRows[0].party_boats;
    const countRow = await conn
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.partyBoatMembers)
      .where(eq(schema.partyBoatMembers.boatId, boat.id));
    activeParty = { ...boat, effectiveCrewCount: Math.max(1, Number(countRow[0]?.count ?? 1)) };
  }

  // rod stats
  const rodsContent = await conn.select().from(schema.rods);
  const equippedRod = playerRods.find((r: any) => r.rodId === player.equippedRodId && r.isOwned) ?? null;
  const rodDef = equippedRod ? rodsContent.find((r: any) => r.id === equippedRod.rodId) : null;
  const rodStats: Record<string, number> = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  if (rodDef && equippedRod) {
    for (const [k, v] of Object.entries(rodDef.statPerLevel ?? {})) {
      rodStats[k] = (v as number) * Math.max(0, equippedRod.level);
    }
  }

  const definitionMap = new Map(artifactDefs.map((a: any) => [a.id, a]));
  const ownedArtifacts = artifactRows.map((a: any) => ({ ...a, definition: definitionMap.get(a.artifactId)! })).filter((a: any) => a.definition);
  const reincarnation = reincarnationRow[0] ?? {
    playerId, round: 0, strengthPoints: 0, intelligencePoints: 0, luckPoints: 0, endurancePoints: 0, updatedAt: new Date(),
  };
  const magicStoneBonuses = extractMagicStoneBonuses(gear);
  const reincarnationRankEffects = reincarnationTalentEffects(
    (reincarnationSetting?.value as any)?.ranks ?? { origin: 1 },
    magicStoneBonuses.equipmentRanks,
  );
  const ARCANE_TROPHY_IDS = new Set(['arcane_chaser', 'arcane_chased', 'arcane_researcher']);
  const nonArcaneTrophyBonus = trophyRows
    .filter((row: any) => !ARCANE_TROPHY_IDS.has(row.trophyId))
    .reduce((sum: number, row: any) => sum + (trophyDefs.find((def: any) => def.id === row.trophyId)?.allStatBonus ?? 0), 0);
  const arcaneTrophyCounts = arcaneTrophySetting?.value && typeof arcaneTrophySetting.value === 'object'
    ? (arcaneTrophySetting.value as Record<string, unknown>)
    : null;
  const arcaneTrophyBonus = arcaneTrophyCounts
    ? (Math.max(0, Number(arcaneTrophyCounts.arcane_chaser ?? 0)) * 5
       + Math.max(0, Number(arcaneTrophyCounts.arcane_chased ?? 0)) * 5
       + Math.max(0, Number(arcaneTrophyCounts.arcane_researcher ?? 0)) * 2)
    : trophyRows
        .filter((row: any) => ARCANE_TROPHY_IDS.has(row.trophyId))
        .reduce((sum: number, row: any) => sum + (trophyDefs.find((def: any) => def.id === row.trophyId)?.allStatBonus ?? 0), 0);
  const trophyBonus = nonArcaneTrophyBonus + arcaneTrophyBonus;
  const guildTrophyBonus = guildTrophyRows.reduce((sum: number, row: any) => sum + (trophyDefs.find((def: any) => def.id === row.trophyId)?.allStatBonus ?? 0), 0);
  const weeklyMedalBonus = Math.min(WEEKLY_MEDAL_STAT_CAP, medalRows.reduce((sum: number, row: any) => sum + (weeklyMedalDefs.find((def: any) => def.id === row.medalId)?.allStatBonus ?? 0), 0));
  // 个人赛奖牌（官服 v0.9.0）：钻石 +5 / 铂金 +4 / 黄金 +3 / 白银·青铜·参与 +2，有效全属性累计上限 1000
  const personalMedalBonus = Math.min(PERSONAL_MEDAL_STAT_CAP, personalMedalRows.reduce(
    (sum: number, row: any) => sum + (PERSONAL_MEDAL_BONUS[row.medalType] ?? 0) * Number(row.count ?? 0), 0));
  const allActiveBuffs = [
    ...buffs,
    ...globalBuffs.map((gb: any) => ({ buffType: gb.buffType, bonusBasisPoints: gb.bonusBasisPoints, endsAt: gb.endsAt })),
  ];
  const stats = computeStats(player, rodStats, gear, allActiveBuffs as any, ownedArtifacts, reincarnation, reincarnationRankEffects, personalMedalBonus, weeklyMedalBonus, trophyBonus, guildTrophyBonus, guildTotemsRows, magicStoneBonuses);

  const talentRanks: Record<string, number> = {};
  for (const t of talentRows) talentRanks[t.talentId] = t.rank;

  return {
    player,
    stats,
    currentBiome,
    playerBiomes,
    guild,
    guildTotems: guildTotemsRows,
    playerBuffs: buffs,
    globalBuffs,
    activeParty,
    rodLevel: equippedRod?.level ?? 1,
    rodStats,
    talents: talentRanks,
    trophyIds: trophyRows.map((t: any) => t.trophyId),
    weeklyMedalIds: medalRows.map((m: any) => m.medalId),
    membership,
    artifacts: ownedArtifacts,
    reincarnation,
    magicStoneEquipmentRanks: magicStoneBonuses.equipmentRanks,
    magicStonePercentageBasisPoints: magicStoneBonuses.percentageBasisPoints,
  };
}

function computeStats(
  player: typeof schema.players.$inferSelect,
  rodStats: Record<string, number>,
  gear: (typeof schema.gearItems.$inferSelect)[],
  buffs: (typeof schema.playerBuffs.$inferSelect)[],
  artifacts: Array<typeof schema.playerArtifacts.$inferSelect & { definition: typeof schema.lighthouseArtifacts.$inferSelect }>,
  reincarnation: typeof schema.playerReincarnations.$inferSelect,
  reincarnationRankEffects: Record<string, number>,
  personalMedalBonus: number,
  weeklyMedalBonus: number,
  trophyBonus: number,
  guildTrophyBonus: number,
  guildTotems: (typeof schema.guildTotems.$inferSelect)[],
  magicStoneBonuses: ReturnType<typeof extractMagicStoneBonuses>,
): StatBreakdown {
  const base = {
    strength: player.baseStrength,
    intelligence: player.baseIntelligence,
    luck: player.baseLuck,
    endurance: player.baseEndurance,
  };
  const rod = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  for (const k of ['strength', 'intelligence', 'luck', 'endurance'] as const) rod[k] = rodStats[k] ?? 0;

  const gearStats = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  for (const g of gear.filter((x) => x.isEquipped)) {
    const effective = gearStatsAtLevel(g.baseStats ?? {}, g.upgradeLevel, g.limitBreakPercent ?? 0);
    for (const k of ['strength', 'intelligence', 'luck', 'endurance'] as const) {
      gearStats[k] += effective[k] ?? 0;
    }
  }
  for (const k of ['strength', 'intelligence', 'luck', 'endurance'] as const) {
    gearStats[k] += magicStoneBonuses.flatStats[k] ?? 0;
  }

  const personalTrophyBonuses = { personalTournament: personalMedalBonus, weeklyTournament: weeklyMedalBonus, arcaneSacrifice: trophyBonus };
  const medalBonus = personalMedalBonus + weeklyMedalBonus + trophyBonus;
  const medals = { strength: medalBonus, intelligence: medalBonus, luck: medalBonus, endurance: medalBonus };
  const guildStats = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  const guildTrophies = { strength: guildTrophyBonus, intelligence: guildTrophyBonus, luck: guildTrophyBonus, endurance: guildTrophyBonus };
  const artifactStats = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  const artifactPctRate = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  const reincarnationStats = {
    strength: reincarnation.strengthPoints + Number(reincarnationRankEffects.strength ?? 0),
    intelligence: reincarnation.intelligencePoints + Number(reincarnationRankEffects.intelligence ?? 0),
    luck: reincarnation.luckPoints + Number(reincarnationRankEffects.luck ?? 0),
    endurance: reincarnation.endurancePoints + Number(reincarnationRankEffects.stamina ?? 0),
  };
  const reincarnationPercent = {
    strength: Number(reincarnationRankEffects.strength_percent ?? 0) / 100,
    intelligence: Number(reincarnationRankEffects.intelligence_percent ?? 0) / 100,
    luck: Number(reincarnationRankEffects.luck_percent ?? 0) / 100,
    endurance: Number(reincarnationRankEffects.stamina_percent ?? 0) / 100,
  };
  for (const item of artifacts) {
    const amount = item.definition.baseBonus * item.level;
    if (item.definition.statType === 'all') {
      for (const key of ['strength','intelligence','luck','endurance'] as const) artifactStats[key] += amount;
    } else if (item.definition.statType in artifactStats) {
      artifactStats[item.definition.statType as keyof typeof artifactStats] += amount;
    } else if (item.definition.statType.endsWith('_pct')) {
      const key = item.definition.statType.replace('_pct', '') as keyof typeof artifactPctRate;
      if (key in artifactPctRate) artifactPctRate[key] += item.level * 0.0005;
    }
  }

  const preGuild = {
    strength: base.strength + rod.strength + gearStats.strength + medals.strength + artifactStats.strength + reincarnationStats.strength + guildTrophies.strength,
    intelligence: base.intelligence + rod.intelligence + gearStats.intelligence + medals.intelligence + artifactStats.intelligence + reincarnationStats.intelligence + guildTrophies.intelligence,
    luck: base.luck + rod.luck + gearStats.luck + medals.luck + artifactStats.luck + reincarnationStats.luck + guildTrophies.luck,
    endurance: base.endurance + rod.endurance + gearStats.endurance + medals.endurance + artifactStats.endurance + reincarnationStats.endurance + guildTrophies.endurance,
  };
  for (const stat of ['strength', 'luck'] as const) {
    const level = guildTotems.find((totem) => totem.type === stat)?.level ?? 0;
    guildStats[stat] = Math.floor(preGuild[stat] * level / 100);
  }

  const artifactPercentage = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  const total = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  for (const stat of ['strength', 'intelligence', 'luck', 'endurance'] as const) {
    const raw = preGuild[stat] + guildStats[stat];
    const artPctBonus = Math.round(raw * artifactPctRate[stat]);
    const stonePctBonus = Math.round(raw * ((magicStoneBonuses.percentStats[stat] ?? 0) / 100));
    const reincPctBonus = Math.round(raw * reincarnationPercent[stat]);
    artifactPercentage[stat] = artPctBonus;
    gearStats[stat] += stonePctBonus;
    reincarnationStats[stat] += reincPctBonus;
    total[stat] = raw + artPctBonus + stonePctBonus + reincPctBonus;
  }
  const staminaConvPct = Math.max(0, Number(reincarnationRankEffects.stamina_conversion ?? 0));
  const staminaBonus = staminaConvPct > 0 ? Math.floor(total.endurance * staminaConvPct / 100) : 0;
  if (staminaBonus > 0) {
    for (const stat of ['strength', 'intelligence', 'luck'] as const) {
      reincarnationStats[stat] += staminaBonus;
      total[stat] += staminaBonus;
    }
  }

  return { base, rod, gear: gearStats, medals, personalTrophyBonuses, guild: guildStats, guildTrophies, artifacts: artifactStats, artifactPercentage, reincarnation: reincarnationStats, total };
}

export function experienceToNextLevel(level: number): number {
  return LEVEL_EXP_FORMULA(level);
}

export function levelMultiplier(level: number): number {
  if (level <= 1000) return level;
  return 1000 + (level - 1000) / 2.5;
}

export function xpForCast(args: {
  rarity: string;
  level: number;
  masteryMultiplier: number;
  weatherXpMultiplier: number;
  intelligence: number;
  guildMultiplier: number;
  shopMultiplier: number;
  activityMultiplier: number;
}): number {
  const { rarity, level, masteryMultiplier, weatherXpMultiplier, intelligence, guildMultiplier, shopMultiplier, activityMultiplier } = args;
  const base = 6.5 + Math.random() * 0.5;
  const rarityMult = RARITY_XP_MULTIPLIERS[rarity] ?? 1.05;
  const intelMult = Math.min(6, 1 + intelligence / 100);
  return Math.floor(base * levelMultiplier(level) * rarityMult * masteryMultiplier * weatherXpMultiplier * intelMult * guildMultiplier * shopMultiplier * activityMultiplier);
}
