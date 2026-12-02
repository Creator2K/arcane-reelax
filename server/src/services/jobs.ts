import { settleExpiredGearOrders } from './marketOrderLifecycle.js';
import { finalizeEndedWeeklyTournaments } from './weeklyTournamentSettlement.js';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, desc, asc, sql, lt, inArray } from 'drizzle-orm';
import { computeLeaderboard } from '../routes/leaderboards.js';
import {
  computeGuildTournamentReward,
  computePersonalTournamentReward,
  GUILD_TOP_MEMBERS_CAP,
  PERSONAL_UPPER_GROUP_IDS,
  pickRandomTargetsForBiome,
  TournamentGroupConfig,
} from './tournamentScoring.js';
import { startBotSimulation } from './botSimulation.js';

// Scheduled jobs: leaderboard snapshots, tournament finalization, event rotation.

function chinaDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const china = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${china.getUTCFullYear()}-${p(china.getUTCMonth() + 1)}-${p(china.getUTCDate())}`;
}

function biomeNumericOrder(biome: { id: string; orderIndex?: number }): number {
  const m = /^b_(\d+)$/.exec(biome.id);
  if (m) return Number(m[1]);
  return Number(biome.orderIndex ?? 999);
}

function buildTournamentGroupConfigs(
  type: 'personal' | 'guild',
  sequence: number,
  biomes: Array<typeof schema.biomes.$inferSelect>,
  unlockedBiomeIds: Set<string>,
  fishByBiome: Map<string, Array<typeof schema.fish.$inferSelect>>,
): {
  primaryBiomeId: string;
  primaryTargets: Array<{ fishId: string; rarity: string; pointsPerFish: number }>;
  groupConfigs: Record<string, TournamentGroupConfig>;
} {
  const eligible = biomes.filter((b) => unlockedBiomeIds.has(b.id));
  const fallbackPool = eligible.length > 0 ? eligible : [biomes[0]!];

  if (type === 'personal') {
    const rookieCandidates = fallbackPool.filter((b) => biomeNumericOrder(b) <= 4);
    const rookiePool = rookieCandidates.length > 0 ? rookieCandidates : [biomes[0]!];
    const upperCandidates = fallbackPool.filter((b) => biomeNumericOrder(b) <= 12);
    const upperPool = upperCandidates.length > 0 ? upperCandidates : fallbackPool;

    const rookieBiome = rookiePool[(sequence * 5) % rookiePool.length]!;
    const upperBiome = upperPool[(sequence * 7) % upperPool.length]!;
    const rookieTargets = pickRandomTargetsForBiome(fishByBiome.get(rookieBiome.id) ?? []);
    const upperTargets = pickRandomTargetsForBiome(fishByBiome.get(upperBiome.id) ?? []);

    return {
      primaryBiomeId: upperBiome.id,
      primaryTargets: upperTargets,
      groupConfigs: {
        rookie: { id: 'rookie', name: '新星组', biomeId: rookieBiome.id, targets: rookieTargets },
        wave: { id: 'wave', name: '逐浪组', biomeId: upperBiome.id, targets: upperTargets },
        tide: { id: 'tide', name: '听潮组', biomeId: upperBiome.id, targets: upperTargets },
        gale: { id: 'gale', name: '乘风组', biomeId: upperBiome.id, targets: upperTargets },
        dawn: { id: 'dawn', name: '破晓组', biomeId: upperBiome.id, targets: upperTargets },
      },
    };
  }

  const guildCandidates = fallbackPool.filter((b) => biomeNumericOrder(b) <= 10);
  const guildPool = guildCandidates.length > 0 ? guildCandidates : fallbackPool;
  const biome1 = guildPool[(sequence * 7 + 3) % guildPool.length]!;
  const otherPool = guildPool.filter((b) => b.id !== biome1.id);
  const biome2 = otherPool.length > 0 ? otherPool[(sequence * 5 + 1) % otherPool.length]! : biome1;

  const targets1A = pickRandomTargetsForBiome(fishByBiome.get(biome1.id) ?? []);
  const targets1B = pickRandomTargetsForBiome(
    fishByBiome.get(biome1.id) ?? [],
    new Set(targets1A.map((t) => t.fishId)),
  );
  const targets2A = pickRandomTargetsForBiome(fishByBiome.get(biome2.id) ?? []);
  const targets2B = pickRandomTargetsForBiome(
    fishByBiome.get(biome2.id) ?? [],
    new Set(targets2A.map((t) => t.fishId)),
  );

  return {
    primaryBiomeId: biome1.id,
    primaryTargets: targets1A,
    groupConfigs: {
      'map-1-a': { id: 'map-1-a', biomeSlot: 1, groupSlot: 1, biomeId: biome1.id, targets: targets1A },
      'map-1-b': { id: 'map-1-b', biomeSlot: 1, groupSlot: 2, biomeId: biome1.id, targets: targets1B },
      'map-2-a': { id: 'map-2-a', biomeSlot: 2, groupSlot: 1, biomeId: biome2.id, targets: targets2A },
      'map-2-b': { id: 'map-2-b', biomeSlot: 2, groupSlot: 2, biomeId: biome2.id, targets: targets2B },
    },
  };
}

async function regenerateLeaderboards() {
  const today = chinaDate();
  const categories = ['level', 'gold_balance', 'relic_balance', 'fishing_gold', 'npc_fish_sold_gold', 'fishing_relics', 'attribute:strength', 'attribute:intelligence', 'attribute:luck', 'attribute:endurance', 'total_casts', 'online_casts', 'offline_casts', 'total_fish_caught', 'npc_fish_sold_quantity', 'chests_dropped', 'gear_dropped', 'discovered_fish', 'arcane_max_dry_casts'];
  for (const category of categories) {
    const rows = await computeLeaderboard(category, 500);
    const entries = rows.map((r, i) => ({ playerId: r.playerId, rank: i + 1, value: Number(r.value), secondaryValue: Number((r as any).secondaryValue ?? 0) }));
    await db.insert(schema.leaderboardSnapshots).values({ category, date: today, generatedAt: new Date(), entries })
      .onConflictDoUpdate({ target: [schema.leaderboardSnapshots.category, schema.leaderboardSnapshots.date], set: { entries, generatedAt: new Date() } });
  }
  console.log('[job] leaderboards regenerated for', today);
}

function shuffleArray<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

async function rebalancePersonalTournamentGroups(
  tournamentId: string,
  groupConfigs?: Record<string, TournamentGroupConfig> | null,
) {
  const availableUpper = groupConfigs
    ? PERSONAL_UPPER_GROUP_IDS.filter((id) => Boolean(groupConfigs[id]))
    : [...PERSONAL_UPPER_GROUP_IDS];
  const upperPool = availableUpper.length > 0 ? availableUpper : ['wave', 'tide'];

  const rows = await db
    .select({
      regId: schema.tournamentRegistrations.id,
      playerId: schema.tournamentRegistrations.playerId,
      groupId: schema.tournamentRegistrations.groupId,
      level: schema.players.level,
    })
    .from(schema.tournamentRegistrations)
    .innerJoin(schema.players, eq(schema.players.id, schema.tournamentRegistrations.playerId))
    .where(eq(schema.tournamentRegistrations.tournamentId, tournamentId));

  if (!rows.length) return;
  const playerIds = rows.map((r) => r.playerId);
  const reincRows = await db
    .select({ playerId: schema.playerReincarnations.playerId, round: schema.playerReincarnations.round })
    .from(schema.playerReincarnations)
    .where(inArray(schema.playerReincarnations.playerId, playerIds));
  const reincMap = new Map(reincRows.map((r) => [r.playerId, Number(r.round ?? 0)]));

  const updates: Array<{ regId: string; groupId: string }> = [];
  const upperEntries: typeof rows = [];

  for (const row of rows) {
    const reincRound = reincMap.get(row.playerId) ?? 0;
    if (reincRound === 0 && row.level < 2000) {
      if (row.groupId !== 'rookie') updates.push({ regId: row.regId, groupId: 'rookie' });
    } else {
      upperEntries.push(row);
    }
  }

  const shuffled = shuffleArray(upperEntries);
  for (let i = 0; i < shuffled.length; i++) {
    const targetGroup = upperPool[i % upperPool.length]!;
    if (shuffled[i]!.groupId !== targetGroup) {
      updates.push({ regId: shuffled[i]!.regId, groupId: targetGroup });
    }
  }

  for (const u of updates) {
    await db.update(schema.tournamentRegistrations)
      .set({ groupId: u.groupId })
      .where(eq(schema.tournamentRegistrations.id, u.regId));
  }
  if (updates.length > 0) {
    console.log('[job] rebalanced personal tournament groups', { tournamentId, updated: updates.length, upperPool });
  }
}

async function activateDueTournaments() {
  const activated = await db.update(schema.tournaments)
    .set({ status: 'active' })
    .where(sql`${schema.tournaments.status} = 'scheduled' AND ${schema.tournaments.startAt} <= now() AND ${schema.tournaments.endAt} > now()`)
    .returning({ id: schema.tournaments.id, type: schema.tournaments.type, groupConfigs: schema.tournaments.groupConfigs });
  for (const t of activated) {
    if (t.type === 'personal') {
      await rebalancePersonalTournamentGroups(t.id, t.groupConfigs as any);
    }
  }
}

async function cancelMissedTournaments() {
  const canceled = await db.update(schema.tournaments)
    .set({ status: 'canceled' })
    .where(sql`${schema.tournaments.status} = 'scheduled' AND ${schema.tournaments.endAt} <= now()`)
    .returning({ id: schema.tournaments.id, type: schema.tournaments.type });
  for (const t of canceled) {
    console.log('[job] tournament window missed while offline, canceled:', t.type, t.id);
  }
}

async function generateScheduledTournaments() {
  const now = new Date();
  await activateDueTournaments();

  const [allTournaments, biomes, fish, unlockedBiomeRows] = await Promise.all([
    db.select().from(schema.tournaments).orderBy(asc(schema.tournaments.sequence)),
    db.select().from(schema.biomes).orderBy(asc(schema.biomes.orderIndex)),
    db.select().from(schema.fish),
    db.selectDistinct({ biomeId: schema.playerBiomes.biomeId })
      .from(schema.playerBiomes)
      .where(eq(schema.playerBiomes.isUnlocked, true)),
  ]);
  if (!biomes.length || !fish.length) return;
  const unlockedBiomeIds = new Set<string>(['b_001', ...unlockedBiomeRows.map((r) => r.biomeId)]);
  const fishByBiome = new Map<string, Array<typeof schema.fish.$inferSelect>>();
  for (const f of fish) {
    const arr = fishByBiome.get(f.biomeId) ?? [];
    arr.push(f);
    fishByBiome.set(f.biomeId, arr);
  }

  // Backfill groupConfigs on upcoming scheduled tournaments (including 5-group upgrade)
  for (const item of allTournaments) {
    if (item.status === 'scheduled' && item.startAt > now && item.type === 'personal' && item.groupConfigs) {
      const cfgs = item.groupConfigs as Record<string, TournamentGroupConfig>;
      if (!cfgs.gale || !cfgs.dawn) {
        const refCfg = cfgs.wave ?? cfgs.tide ?? { id: 'wave', name: '逐浪组', biomeId: item.biomeId, targets: (item.targets as any) ?? [] };
        const nextConfigs: Record<string, TournamentGroupConfig> = {
          ...cfgs,
          gale: cfgs.gale ?? { id: 'gale', name: '乘风组', biomeId: refCfg.biomeId, targets: refCfg.targets },
          dawn: cfgs.dawn ?? { id: 'dawn', name: '破晓组', biomeId: refCfg.biomeId, targets: refCfg.targets },
        };
        await db.update(schema.tournaments).set({ groupConfigs: nextConfigs }).where(eq(schema.tournaments.id, item.id));
        await rebalancePersonalTournamentGroups(item.id, nextConfigs);
      }
      continue;
    }
    if (item.status === 'scheduled' && item.startAt > now && !item.groupConfigs && (item.type === 'personal' || item.type === 'guild')) {
      const built = buildTournamentGroupConfigs(item.type, item.sequence, biomes, unlockedBiomeIds, fishByBiome);
      await db.update(schema.tournaments).set({
        biomeId: built.primaryBiomeId,
        targets: built.primaryTargets,
        groupConfigs: built.groupConfigs,
      }).where(eq(schema.tournaments.id, item.id));

      if (item.type === 'guild') {
        const existingRegs = await db.select().from(schema.tournamentRegistrations)
          .where(eq(schema.tournamentRegistrations.tournamentId, item.id));
        const byGuild = new Map<string, Array<typeof schema.tournamentRegistrations.$inferSelect>>();
        for (const r of existingRegs) {
          if (!r.guildId) continue;
          const list = byGuild.get(r.guildId) ?? [];
          list.push(r);
          byGuild.set(r.guildId, list);
        }
        let b1Count = 0;
        let b2Count = 0;
        for (const [guildId, list] of byGuild) {
          if (list.length >= 2) continue;
          const slot = b1Count <= b2Count ? 1 : 2;
          if (slot === 1) b1Count += 1;
          else b2Count += 1;
          const gA = `map-${slot}-a`;
          const gB = `map-${slot}-b`;
          const first = list[0]!;
          await db.update(schema.tournamentRegistrations).set({ groupId: gA }).where(eq(schema.tournamentRegistrations.id, first.id));
          await db.insert(schema.tournamentRegistrations).values({
            tournamentId: item.id,
            playerId: first.playerId,
            guildId,
            groupId: gB,
            score: 0,
          }).onConflictDoNothing();
        }
      }
    }
  }

  const existing = new Set(allTournaments.map((item) => `${item.type}:${item.startAt.getTime()}`));
  const scheduledCount = { personal: 0, guild: 0 };
  for (const item of allTournaments) {
    if (item.status === 'scheduled' && item.startAt > now && (item.type === 'personal' || item.type === 'guild')) scheduledCount[item.type] += 1;
  }
  let sequence = allTournaments.reduce((max, item) => Math.max(max, item.sequence), 0);
  const schedules = {
    personal: [{ count: 8, hours: [10, 15] }],
    guild: [{ count: 4, hours: [20] }],
  } as const;

  for (const type of ['personal', 'guild'] as const) {
    const config = schedules[type][0];
    for (let dayOffset = 0; dayOffset < 21 && scheduledCount[type] < config.count; dayOffset += 1) {
      for (const chinaHour of config.hours) {
        if (scheduledCount[type] >= config.count) break;
        const startAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + dayOffset, chinaHour - 8, 0, 0));
        const endAt = new Date(startAt.getTime() + 60 * 60 * 1000);
        if (startAt <= now) continue;
        const key = `${type}:${startAt.getTime()}`;
        if (existing.has(key)) continue;
        sequence += 1;
        const built = buildTournamentGroupConfigs(type, sequence, biomes, unlockedBiomeIds, fishByBiome);
        await db.insert(schema.tournaments).values({
          type,
          sequence,
          status: 'scheduled',
          biomeId: built.primaryBiomeId,
          startAt,
          endAt,
          minimumGuilds: type === 'guild' ? 2 : 1,
          targets: built.primaryTargets,
          groupConfigs: built.groupConfigs,
        });
        existing.add(key);
        scheduledCount[type] += 1;
      }
    }
  }
  console.log('[job] tournament schedule ready', scheduledCount);
}

export function personalTournamentRewardForRank(rank: number, score = 10) {
  const r = computePersonalTournamentReward(rank, score);
  return { gold: r.goldReward, relics: r.relicReward, bonusScore: r.bonusScore, medalType: r.medalType };
}

async function finalizeEndedTournaments() {
  const ended = await db.select().from(schema.tournaments).where(sql`${schema.tournaments.status} = 'active' AND ${schema.tournaments.endAt} <= now()`);
  for (const t of ended) {
    const regs = await db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.tournamentId, t.id));
    const settleTx = async (tx: any) => {
      const [marked] = await tx.update(schema.tournaments)
        .set({ status: 'completed' })
        .where(sql`${schema.tournaments.id} = ${t.id} AND ${schema.tournaments.status} = 'active'`)
        .returning();
      if (!marked) return;

      if (t.type === 'personal') {
        const byGroup = new Map<string, typeof regs>();
        for (const reg of regs) {
          const g = reg.groupId || 'rookie';
          const list = byGroup.get(g) ?? [];
          list.push(reg);
          byGroup.set(g, list);
        }
        for (const [, groupRegs] of byGroup) {
          const sorted = [...groupRegs].sort((a, b) =>
            Number(b.score) - Number(a.score) || a.registeredAt.getTime() - b.registeredAt.getTime(),
          );
          for (let i = 0; i < sorted.length; i++) {
            const rank = i + 1;
            const reg = sorted[i]!;
            const score = Number(reg.score ?? 0);
            const reward = computePersonalTournamentReward(rank, score);

            await tx.update(schema.tournamentRegistrations).set({
              rank,
              bonusScore: reward.bonusScore,
              goldReward: reward.goldReward,
              relicReward: reward.relicReward,
              trophyType: reward.medalType,
            }).where(eq(schema.tournamentRegistrations.id, reg.id));

            await tx.insert(schema.playerStats).values({
              playerId: reg.playerId,
              personalTournaments: 1,
            }).onConflictDoUpdate({
              target: [schema.playerStats.playerId],
              set: { personalTournaments: sql`${schema.playerStats.personalTournaments} + 1` },
            });

            if (reward.qualified && reward.medalType) {
              await tx.update(schema.players).set({
                gold: sql`${schema.players.gold} + ${reward.goldReward}`,
                relics: sql`${schema.players.relics} + ${reward.relicReward}`,
              }).where(eq(schema.players.id, reg.playerId));

              await tx.insert(schema.playerTournamentMedals).values({
                playerId: reg.playerId,
                tournamentId: t.id,
                medalType: reward.medalType,
                rank,
              }).onConflictDoNothing();
            }
          }
        }
      } else if (t.type === 'guild') {
        const [catchEvents, allGuildMembers] = await Promise.all([
          tx.select().from(schema.tournamentCatchEvents).where(eq(schema.tournamentCatchEvents.tournamentId, t.id)),
          tx.select().from(schema.guildMembers),
        ]);
        const currentMembersByGuild = new Map<string, Set<string>>();
        for (const gm of allGuildMembers) {
          const set = currentMembersByGuild.get(gm.guildId) ?? new Set<string>();
          set.add(gm.playerId);
          currentMembersByGuild.set(gm.guildId, set);
        }

        const byGroup = new Map<string, typeof regs>();
        for (const reg of regs) {
          if (!reg.guildId) continue;
          const g = reg.groupId || 'map-1-a';
          const list = byGroup.get(g) ?? [];
          list.push(reg);
          byGroup.set(g, list);
        }

        const statsRecordedPlayers = new Set<string>();
        for (const [groupKey, groupRegs] of byGroup) {
          const computed = groupRegs.map((reg) => {
            const guildId = reg.guildId!;
            const activeMembers = currentMembersByGuild.get(guildId) ?? new Set<string>();
            const memberTotals = new Map<string, number>();
            for (const ev of catchEvents) {
              if (ev.guildId !== guildId) continue;
              if (ev.groupId && ev.groupId !== groupKey) continue;
              if (!activeMembers.has(ev.playerId)) continue;
              memberTotals.set(ev.playerId, (memberTotals.get(ev.playerId) ?? 0) + Number(ev.points ?? 0));
            }
            const memberContribs = [...memberTotals.entries()]
              .map(([playerId, contributionScore]) => ({ playerId, contributionScore }))
              .filter((m) => m.contributionScore > 0)
              .sort((a, b) => b.contributionScore - a.contributionScore);

            // 官服 v0.20.0：每个目标组只将贡献最高的 30 名成员计入公会总分；所有有贡献成员均按各自贡献领个人金币
            const top30Score = memberContribs
              .slice(0, GUILD_TOP_MEMBERS_CAP)
              .reduce((sum, m) => sum + m.contributionScore, 0);

            return {
              reg,
              guildId,
              guildScore: top30Score,
              memberContribs,
            };
          });

          computed.sort((a, b) =>
            b.guildScore - a.guildScore || a.reg.registeredAt.getTime() - b.reg.registeredAt.getTime(),
          );

          for (let i = 0; i < computed.length; i++) {
            const rank = i + 1;
            const entry = computed[i]!;
            const reward = computeGuildTournamentReward(rank, entry.guildScore, entry.memberContribs);
            const membersSummary = entry.memberContribs.map((m) => ({
              playerId: m.playerId,
              contributionScore: m.contributionScore,
              goldReward: reward.memberRewards.get(m.playerId) ?? 0,
            }));

            await tx.update(schema.tournamentRegistrations).set({
              rank,
              score: entry.guildScore,
              treasuryGoldReward: reward.treasuryGoldReward,
              trophyType: reward.trophyType,
              rewardDetails: { members: membersSummary },
            }).where(eq(schema.tournamentRegistrations.id, entry.reg.id));

            if (reward.qualified && reward.trophyType) {
              if (reward.treasuryGoldReward > 0) {
                await tx.update(schema.guilds).set({
                  treasuryGold: sql`${schema.guilds.treasuryGold} + ${reward.treasuryGoldReward}`,
                }).where(eq(schema.guilds.id, entry.guildId));
              }

              await tx.insert(schema.guildTrophies).values({
                guildId: entry.guildId,
                tournamentId: t.id,
                groupId: entry.reg.groupId ?? groupKey,
                trophyId: reward.trophyType,
              });

              for (const m of membersSummary) {
                if (m.goldReward > 0) {
                  await tx.update(schema.players).set({
                    gold: sql`${schema.players.gold} + ${m.goldReward}`,
                  }).where(eq(schema.players.id, m.playerId));

                  if (!statsRecordedPlayers.has(m.playerId)) {
                    statsRecordedPlayers.add(m.playerId);
                    await tx.insert(schema.playerStats).values({
                      playerId: m.playerId,
                      guildTournaments: 1,
                    }).onConflictDoUpdate({
                      target: [schema.playerStats.playerId],
                      set: { guildTournaments: sql`${schema.playerStats.guildTournaments} + 1` },
                    });
                  }
                }
              }
            }
          }
        }
      }
    };
    for (let attempt = 0; ; attempt += 1) {
      try {
        await db.transaction(settleTx);
        break;
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        if (attempt < 2 && /deadlock|死锁|40P01/i.test(msg)) {
          await new Promise((resolve) => setTimeout(resolve, 3000 + attempt * 4000));
          continue;
        }
        throw e;
      }
    }
    console.log('[job] tournament finalized with rewards:', t.type, t.id, 'participants:', regs.length);
  }
}

async function rotateEvents() {
  const today = chinaDate();
  await db.update(schema.arcaneSacrificeRounds)
    .set({ status: 'closed', completedAt: new Date() })
    .where(sql`${schema.arcaneSacrificeRounds.status} = 'open' AND ${schema.arcaneSacrificeRounds.dayDate} < ${today}`);

  const rounds = await db.select().from(schema.arcaneSacrificeRounds).where(eq(schema.arcaneSacrificeRounds.dayDate, today)).orderBy(desc(schema.arcaneSacrificeRounds.roundNumber));
  const open = rounds.filter((r) => r.status === 'open');
  const completed = rounds.filter((r) => r.status === 'completed');
  if (open.length === 0 && completed.length < 2) {
    const nextTypes = ['fish', 'gold', 'relic'];
    const resourceType = nextTypes[completed.length % 3];
    const baseTargets: Record<string, number> = { fish: 4862900, gold: 185403000, relic: 250000 };
    await db.insert(schema.arcaneSacrificeRounds).values({
      dayDate: today,
      roundNumber: rounds.length + 1,
      cycleOrdinal: rounds.length + 1,
      resourceType,
      target: baseTargets[resourceType],
      progress: 0,
      status: 'open',
      opensAt: new Date(),
    });
    console.log('[job] sacrifice round opened:', resourceType);
  }
}

let started = false;

export function startScheduledJobs() {
  if (started) return;
  started = true;
  console.log('[jobs] scheduled jobs started');
  const run = async () => {
    try {
      await regenerateLeaderboards();
    } catch (e) { console.error('[job] leaderboard error', e); }
    try {
      await generateScheduledTournaments();
      await finalizeEndedWeeklyTournaments();
    } catch (e) { console.error('[job] tournament error', e); }
    try {
      await rotateEvents();
    } catch (e) { console.error('[job] event error', e); }
  };
  const tournamentTick = async () => {
    try {
      await activateDueTournaments();
      await finalizeEndedTournaments();
      await cancelMissedTournaments();
    } catch (e) { console.error('[job] tournament error', e); }
  };
  startBotSimulation();
  const gearExpiryTick = async () => {
    try { await settleExpiredGearOrders(); } catch (e) { console.error('[job] gear order expiry error', e); }
  };
  setInterval(gearExpiryTick, 30 * 1000);
  setTimeout(gearExpiryTick, 5000);
  setInterval(run, 10 * 60 * 1000);
  setInterval(tournamentTick, 60 * 1000);
  setTimeout(run, 12000);
  setTimeout(tournamentTick, 15000);
}
