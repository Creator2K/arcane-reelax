import { weeklyRewardForRank, WEEKLY_REWARD_TIERS, WEEKLY_MEDAL_STAT_CAP } from '../services/weeklyTournamentRewards.js';
import { isLeaderboardExcluded } from '../services/leaderboardExclusion.js';
import { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import { z } from 'zod';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, sql, desc, asc, inArray } from 'drizzle-orm';
import { requireAuth } from '../services/auth.js';
import { AppError } from '../util/errors.js';
import { parseOffsetCursor, paginateSlice, finalizePage } from '../util/pagination.js';
import { chinaDate } from './auth.js';
import { withPlayerLock } from '../services/playerLock.js';
import { ensureNextMasteryTarget, recomputePlayerBiomeMastery } from '../services/mastery.js';
import { invalidateArcaneSurgeWeatherCache } from '../services/weather.js';
import { ARCANE_SACRIFICE_FISH_POINTS, contributionCapacity } from '../services/routeAssistantSacrifice.js';
import {
  assignWeeklyTournamentGroupTx,
  computePersonalTournamentReward,
  currentWeeklyCycleSequence,
  GUILD_TROPHY_BONUS,
  PERSONAL_MEDAL_BONUS,
  PERSONAL_MEDAL_STAT_CAP,
  PERSONAL_GROUP_IDS,
  PERSONAL_GROUP_NAMES,
  PERSONAL_UPPER_GROUP_IDS,
  personalGroupForPlayer,
  personalMedalForRank,
  resolveGroupConfigs,
  weeklyCycleWindow,
} from '../services/tournamentScoring.js';

async function buildPersonalHistoryItems(playerId: string, regs: any[]): Promise<any[]> {
  if (!regs.length) return [];
  const tournamentIds = [...new Set(regs.map((r) => r.tournamentId))];
  const [tournaments, allBiomes, allFish, catchStats] = await Promise.all([
    db.select().from(schema.tournaments).where(inArray(schema.tournaments.id, tournamentIds)),
    db.select().from(schema.biomes),
    db.select().from(schema.fish),
    db.select({
      tournamentId: schema.tournamentCatchEvents.tournamentId,
      fishId: schema.tournamentCatchEvents.fishId,
      quantity: sql<number>`sum(${schema.tournamentCatchEvents.quantity})::int`,
      points: sql<number>`sum(${schema.tournamentCatchEvents.points})::int`,
    }).from(schema.tournamentCatchEvents).where(and(
      eq(schema.tournamentCatchEvents.playerId, playerId),
      inArray(schema.tournamentCatchEvents.tournamentId, tournamentIds),
    )).groupBy(schema.tournamentCatchEvents.tournamentId, schema.tournamentCatchEvents.fishId),
  ]);
  const tMap = new Map(tournaments.map((t) => [t.id, t]));
  const biomeMap = new Map(allBiomes.map((b) => [b.id, b]));
  const fishMap = new Map(allFish.map((f) => [f.id, f]));
  const statsByTournament = new Map<string, Map<string, { quantity: number; points: number }>>();
  for (const s of catchStats) {
    const inner = statsByTournament.get(s.tournamentId) ?? new Map<string, { quantity: number; points: number }>();
    inner.set(s.fishId, { quantity: Number(s.quantity), points: Number(s.points) });
    statsByTournament.set(s.tournamentId, inner);
  }
  const groupNames: Record<string, string> = PERSONAL_GROUP_NAMES;
  return regs.map((r) => {
    const t = tMap.get(r.tournamentId);
    const groupId = r.groupId ?? 'rookie';
    const configs = t ? resolveGroupConfigs(t as any) : null;
    const cfg = configs?.[groupId] ?? (configs ? Object.values(configs)[0] : undefined);
    const biomeId = cfg?.biomeId ?? t?.biomeId ?? 'b_001';
    const rawTargets = cfg?.targets ?? ((t?.targets as Array<{ fishId: string; rarity: string; pointsPerFish: number }>) ?? []);
    const stats = statsByTournament.get(r.tournamentId) ?? new Map<string, { quantity: number; points: number }>();
    const targets = rawTargets.map((tg) => {
      const s = stats.get(tg.fishId);
      return {
        fishId: tg.fishId,
        rarity: tg.rarity,
        pointsPerFish: tg.pointsPerFish,
        caughtQuantity: Number(s?.quantity ?? 0),
        score: Number(s?.points ?? 0),
        name: fishMap.get(tg.fishId)?.name ?? '',
      };
    });
    const score = Number(r.score ?? 0);
    const rank = r.rank ?? null;
    const settled = t?.status === 'completed';
    const canceled = t?.status === 'canceled';
    const fallback = settled && rank ? computePersonalTournamentReward(rank, score) : null;
    const hasStored = Number(r.goldReward ?? 0) > 0 || Number(r.relicReward ?? 0) > 0;
    const bonusScore = settled && score >= 10
      ? (Number(r.bonusScore ?? 0) > 0 ? Number(r.bonusScore) : (fallback?.bonusScore ?? 0))
      : 0;
    const goldReward = settled && score >= 10
      ? (hasStored ? Number(r.goldReward ?? 0) : (fallback?.goldReward ?? 0))
      : 0;
    const relicReward = settled && score >= 10
      ? (hasStored ? Number(r.relicReward ?? 0) : (fallback?.relicReward ?? 0))
      : 0;
    const medalType = settled && rank && score >= 10
      ? (r.trophyType ?? fallback?.medalType ?? personalMedalForRank(rank))
      : null;
    const outcome = canceled ? 'canceled' : settled ? (score >= 10 ? 'awarded' : 'not_qualified') : 'finalizing';
    return {
      id: r.id,
      tournamentId: r.tournamentId,
      type: t?.type ?? 'personal',
      sequence: t?.sequence ?? 0,
      biomeId,
      biomeName: biomeMap.get(biomeId)?.name ?? '',
      groupId,
      groupName: groupNames[groupId] ?? groupId,
      startAt: (t?.startAt ?? r.registeredAt).toISOString(),
      endAt: (t?.endAt ?? r.registeredAt).toISOString(),
      score,
      bonusScore,
      goldReward,
      relicReward,
      medalType,
      medalBonus: medalType ? PERSONAL_MEDAL_BONUS[medalType] ?? 0 : 0,
      outcome,
      rank,
      targets,
      registeredAt: r.registeredAt.toISOString(),
    };
  });
}

async function loadGuildTagByPlayer(): Promise<Map<string, string | null>> {
  const [guildRows, guildMemberRows] = await Promise.all([
    db.select({ id: schema.guilds.id, tag: schema.guilds.tag }).from(schema.guilds),
    db.select({ playerId: schema.guildMembers.playerId, guildId: schema.guildMembers.guildId }).from(schema.guildMembers),
  ]);
  const tagByGuild = new Map(guildRows.map((g) => [g.id, g.tag]));
  return new Map(guildMemberRows.map((gm) => [gm.playerId, tagByGuild.get(gm.guildId) ?? null]));
}

async function assignPersonalGroupForTournament(
  tournament: { id: string; type?: string; biomeId: string; targets: any; groupConfigs?: any },
  level: number,
  reincarnationRound: number,
): Promise<string> {
  if (reincarnationRound === 0 && level < 2000) return 'rookie';
  const configs = resolveGroupConfigs(tournament as any);
  const upperGroups = PERSONAL_UPPER_GROUP_IDS.filter((id) => Boolean(configs[id]));
  const pool = upperGroups.length > 0 ? upperGroups : ['wave', 'tide'];
  const groupCounts = await db.select({
    groupId: schema.tournamentRegistrations.groupId,
    cnt: sql<number>`count(*)::int`,
  }).from(schema.tournamentRegistrations)
    .where(eq(schema.tournamentRegistrations.tournamentId, tournament.id))
    .groupBy(schema.tournamentRegistrations.groupId);
  const counts: Record<string, number> = {};
  for (const g of pool) {
    counts[g] = Number(groupCounts.find((row) => row.groupId === g)?.cnt ?? 0);
  }
  return personalGroupForPlayer(level, reincarnationRound, counts, pool);
}

type WeeklyAggRow = {
  playerId: string;
  score: number;
  fishHitCount: number;
  legendaryHitCount: number;
  mythicHitCount: number;
  exoticHitCount: number;
  arcaneHitCount: number;
  reachedScoreAt: string;
};
const weeklyOverviewAggCache = new Map<string, { expiresAt: number; rows: WeeklyAggRow[] }>();

export async function registerCompetitionRoutes(app: FastifyInstance) {
  app.get('/api/tournaments/overview', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const now = new Date();
    const [current, upcoming, registrations, biomes, fish, playerBiomes, reincRows] = await Promise.all([
      db.select().from(schema.tournaments).where(sql`${schema.tournaments.type} = 'personal' AND ${schema.tournaments.status} = 'active'`).orderBy(desc(schema.tournaments.startAt)).limit(1),
      db.select().from(schema.tournaments).where(sql`${schema.tournaments.type} = 'personal' AND ${schema.tournaments.status} = 'scheduled' AND ${schema.tournaments.startAt} > now()`).orderBy(asc(schema.tournaments.startAt)).limit(8),
      db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.playerId, player.id)),
      db.select().from(schema.biomes),
      db.select().from(schema.fish),
      db.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, player.id)),
      db.select().from(schema.playerReincarnations).where(eq(schema.playerReincarnations.playerId, player.id)),
    ]);
    const reincRound = Number(reincRows[0]?.round ?? 0);
    const unlockedBiomes = new Set(['b_001', ...playerBiomes.filter((item) => item.isUnlocked).map((item) => item.biomeId)]);
    const biomeMap = new Map(biomes.map((b) => [b.id, b]));
    const fishMap = new Map(fish.map((f) => [f.id, f]));
    const isEligibleFor = (t: typeof schema.tournaments.$inferSelect, myRegs: any[]) => {
      const myReg = myRegs.find((r) => r.tournamentId === t.id);
      const groupId = myReg?.groupId ?? (reincRound === 0 && player.level < 2000 ? 'rookie' : 'wave');
      const cfg = resolveGroupConfigs(t as any)[groupId];
      return unlockedBiomes.has(cfg?.biomeId ?? t.biomeId);
    };

    const currentOut = current[0]
      ? await tournamentPublic(current[0], registrations.filter((r) => r.tournamentId === current[0].id), biomeMap, fishMap, isEligibleFor(current[0], registrations), player.level, reincRound)
      : null;
    const upcomingOut = [];
    for (const t of upcoming) {
      upcomingOut.push(await tournamentPublic(t, registrations.filter((r) => r.tournamentId === t.id), biomeMap, fishMap, isEligibleFor(t, registrations), player.level, reincRound));
    }
    return { current: currentOut, upcoming: upcomingOut, recentResult: null, serverTime: now.toISOString() };
  });

  app.post('/api/tournaments/register-all', async (req, reply) => {
    const player = await requireAuth(req, reply);
    if (await isLeaderboardExcluded(player.id)) throw new AppError('COMPETITION_EXCLUDED', '你已被取消比赛资格。');
    const [candidates, biomes, allBiomes, allFish, reincRows] = await Promise.all([
      db.select().from(schema.tournaments).where(sql`${schema.tournaments.type} = 'personal' AND (${schema.tournaments.status} = 'active' OR (${schema.tournaments.status} = 'scheduled' AND ${schema.tournaments.startAt} > now()))`).orderBy(asc(schema.tournaments.startAt)).limit(10),
      db.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, player.id)),
      db.select().from(schema.biomes),
      db.select().from(schema.fish),
      db.select().from(schema.playerReincarnations).where(eq(schema.playerReincarnations.playerId, player.id)),
    ]);
    const reincRound = Number(reincRows[0]?.round ?? 0);
    const unlocked = new Set(['b_001', ...biomes.filter((b) => b.isUnlocked).map((b) => b.biomeId)]);
    const biomeMap = new Map(allBiomes.map((b) => [b.id, b]));
    const fishMap = new Map(allFish.map((f) => [f.id, f]));
    const items: Array<{ tournament: any }> = [];
    for (const t of candidates) {
      let reg = (await db.select().from(schema.tournamentRegistrations).where(and(
        eq(schema.tournamentRegistrations.tournamentId, t.id), eq(schema.tournamentRegistrations.playerId, player.id),
      )))[0];
      if (!reg) {
        const groupId = await assignPersonalGroupForTournament(t, player.level, reincRound);
        const targetBiomeId = resolveGroupConfigs(t as any)[groupId]?.biomeId ?? t.biomeId;
        if (!unlocked.has(targetBiomeId)) continue;
        const [inserted] = await db.insert(schema.tournamentRegistrations).values({
          tournamentId: t.id, playerId: player.id, groupId, score: 0,
        }).returning();
        reg = inserted;
        const pub = await tournamentPublic(t, reg ? [reg] : [], biomeMap, fishMap, true, player.level, reincRound);
        items.push({ tournament: pub });
      }
    }
    return { success: true, registeredCount: items.length, items, serverTime: new Date().toISOString() };
  });

  app.get('/api/guild-tournaments/overview', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const [current, upcoming, guilds, allBiomes, allFish] = await Promise.all([
      db.select().from(schema.tournaments).where(sql`${schema.tournaments.type} = 'guild' AND ${schema.tournaments.status} = 'active'`).orderBy(desc(schema.tournaments.startAt)).limit(1),
      db.select().from(schema.tournaments).where(sql`${schema.tournaments.type} = 'guild' AND ${schema.tournaments.status} = 'scheduled' AND ${schema.tournaments.startAt} > now()`).orderBy(asc(schema.tournaments.startAt)).limit(8),
      db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)),
      db.select().from(schema.biomes),
      db.select().from(schema.fish),
    ]);
    const myGuild = guilds[0];
    const biomeMap = new Map(allBiomes.map((b) => [b.id, b]));
    const fishMap = new Map(allFish.map((f) => [f.id, f]));

    const currentOut = current[0] ? await guildTournamentPublic(current[0], myGuild, biomeMap, fishMap) : null;
    const upcomingOut = [];
    for (const t of upcoming) {
      upcomingOut.push(await guildTournamentPublic(t, myGuild, biomeMap, fishMap));
    }
    return { current: currentOut, upcoming: upcomingOut, recentResult: null, serverTime: new Date().toISOString() };
  });

  app.post('/api/tournaments/:tournamentId/register', async (req, reply) => {
    const player = await requireAuth(req, reply);
    if (await isLeaderboardExcluded(player.id)) throw new AppError('COMPETITION_EXCLUDED', '你已被取消比赛资格。');
    const tournamentId = String((req.params as any).tournamentId);
    const [tRow, reincRows] = await Promise.all([
      db.select().from(schema.tournaments).where(eq(schema.tournaments.id, tournamentId)),
      db.select().from(schema.playerReincarnations).where(eq(schema.playerReincarnations.playerId, player.id)),
    ]);
    const t = tRow[0];
    if (!t) throw new AppError('TOURNAMENT_NOT_FOUND', '赛事不存在。');
    if (t.status !== 'scheduled' && t.status !== 'active') {
      throw new AppError('TOURNAMENT_CLOSED', '该赛事已结束报名。');
    }
    const reincRound = Number(reincRows[0]?.round ?? 0);
    let reg = (await db.select().from(schema.tournamentRegistrations).where(and(
      eq(schema.tournamentRegistrations.tournamentId, tournamentId), eq(schema.tournamentRegistrations.playerId, player.id),
    )))[0];
    if (!reg) {
      const groupId = await assignPersonalGroupForTournament(t, player.level, reincRound);
      const targetBiomeId = resolveGroupConfigs(t as any)[groupId]?.biomeId ?? t.biomeId;
      if (targetBiomeId !== 'b_001') {
        const pb = (await db.select().from(schema.playerBiomes).where(and(
          eq(schema.playerBiomes.playerId, player.id), eq(schema.playerBiomes.biomeId, targetBiomeId),
        )))[0];
        if (!pb?.isUnlocked) throw new AppError('BIOME_LOCKED', '比赛地图未解锁。');
      }
      const [inserted] = await db.insert(schema.tournamentRegistrations).values({
        tournamentId, playerId: player.id, groupId, score: 0,
      }).returning();
      reg = inserted;
    }
    const [allBiomes, allFish] = await Promise.all([db.select().from(schema.biomes), db.select().from(schema.fish)]);
    const biomeMap = new Map(allBiomes.map((b) => [b.id, b]));
    const fishMap = new Map(allFish.map((f) => [f.id, f]));
    const tournament = await tournamentPublic(t, reg ? [reg] : [], biomeMap, fishMap, true, player.level, reincRound);
    return { success: true, tournament, serverTime: new Date().toISOString() };
  });

  app.post('/api/tournaments/:tournamentId/unregister', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const tournamentId = String((req.params as any).tournamentId);
    await db.delete(schema.tournamentRegistrations).where(and(
      eq(schema.tournamentRegistrations.tournamentId, tournamentId), eq(schema.tournamentRegistrations.playerId, player.id),
    ));
    return { success: true };
  });

  app.get('/api/tournaments/:tournamentId/leaderboard', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const tournamentId = String((req.params as any).tournamentId);
    const requestedGroup = typeof (req.query as any)?.group === 'string' ? String((req.query as any).group) : null;
    const t = (await db.select().from(schema.tournaments).where(eq(schema.tournaments.id, tournamentId)))[0];
    if (!t) throw new AppError('TOURNAMENT_NOT_FOUND', '赛事不存在。');
    const [regs, players, allFish, catchStats, reincRows, guildTagByPlayer] = await Promise.all([
      db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.tournamentId, tournamentId)),
      db.select().from(schema.players),
      db.select().from(schema.fish),
      db.select({
        playerId: schema.tournamentCatchEvents.playerId,
        fishId: schema.tournamentCatchEvents.fishId,
        quantity: sql<number>`sum(${schema.tournamentCatchEvents.quantity})::int`,
        points: sql<number>`sum(${schema.tournamentCatchEvents.points})::int`,
      }).from(schema.tournamentCatchEvents).where(eq(schema.tournamentCatchEvents.tournamentId, tournamentId))
        .groupBy(schema.tournamentCatchEvents.playerId, schema.tournamentCatchEvents.fishId),
      db.select().from(schema.playerReincarnations).where(eq(schema.playerReincarnations.playerId, player.id)),
      loadGuildTagByPlayer(),
    ]);
    const reincRound = Number(reincRows[0]?.round ?? 0);
    const myReg = regs.find((r) => r.playerId === player.id);
    const pMap = new Map(players.map((p) => [p.id, p]));
    const fishMap = new Map(allFish.map((f) => [f.id, f]));
    const statsByPlayer = new Map<string, Map<string, { quantity: number; points: number }>>();
    for (const s of catchStats) {
      const inner = statsByPlayer.get(s.playerId) ?? new Map<string, { quantity: number; points: number }>();
      inner.set(s.fishId, { quantity: Number(s.quantity), points: Number(s.points) });
      statsByPlayer.set(s.playerId, inner);
    }
    const groupId = requestedGroup || myReg?.groupId || (reincRound === 0 && player.level < 2000 ? 'rookie' : 'wave');
    const configs = resolveGroupConfigs(t as any);
    const groupTargets = configs[groupId]?.targets ?? ((t.targets as Array<{ fishId: string; rarity: string; pointsPerFish: number }>) ?? []);
    const groupRegs = regs.filter((r) => (r.groupId || 'rookie') === groupId);
    const sorted = [...groupRegs].sort((a, b) => Number(b.score) - Number(a.score));
    const q = (req.query ?? {}) as any;
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 50)));
    const allRows = sorted.map((r, i) => {
      const p = pMap.get(r.playerId);
      const st = statsByPlayer.get(r.playerId) ?? new Map<string, { quantity: number; points: number }>();
      return {
        rank: i + 1,
        isMe: r.playerId === player.id,
        isCurrentPlayer: r.playerId === player.id,
        playerId: r.playerId,
        publicId: p?.publicId ?? 0,
        nickname: p?.nickname ?? '未知',
        guildTag: guildTagByPlayer.get(r.playerId) ?? null,
        avatar: { id: p?.avatarId ?? 'moonfall-scout', name: p?.avatarId ?? 'moonfall-scout', imagePath: `/api/avatars/${p?.avatarId ?? 'moonfall-scout'}/image`, isActive: true },
        equippedTitle: null,
        level: p?.level ?? 0,
        reincarnationRound: 0,
        nameStyle: { mode: p?.nameStyleMode ?? 'default', colors: p?.nameStyleColors ?? [], angle: p?.nameStyleAngle ?? undefined },
        groupId: r.groupId,
        score: Number(r.score ?? 0),
        targets: groupTargets.map((tg) => {
          const s = st.get(tg.fishId);
          return {
            fishId: tg.fishId,
            rarity: tg.rarity,
            pointsPerFish: tg.pointsPerFish,
            caughtQuantity: Number(s?.quantity ?? 0),
            score: Number(s?.points ?? 0),
            name: fishMap.get(tg.fishId)?.name ?? '',
          };
        }),
      };
    });
    const me = allRows.find((r) => r.isMe) ?? null;
    const paged = paginateSlice(allRows, q.cursor, limit);
    return {
      tournamentId: t.id,
      groupId,
      status: t.status,
      topFive: allRows.slice(0, 5),
      items: paged.items,
      entries: paged.items,
      me,
      currentPlayer: me ? { rank: me.rank, score: me.score } : null,
      nextCursor: paged.nextCursor,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/tournaments/history', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    // 参与记录只展示已结算（completed/canceled）的场次；未开赛的报名在“当前与日程”里展示。
    const rawRows = await db.select({ reg: schema.tournamentRegistrations })
      .from(schema.tournamentRegistrations)
      .innerJoin(schema.tournaments, eq(schema.tournaments.id, schema.tournamentRegistrations.tournamentId))
      .where(and(
        eq(schema.tournamentRegistrations.playerId, player.id),
        inArray(schema.tournaments.status, ['completed', 'canceled']),
      ))
      .orderBy(desc(schema.tournaments.endAt), desc(schema.tournamentRegistrations.registeredAt))
      .limit(limit + 1).offset(offset);
    const rows = rawRows.map((row: any) => row.reg);
    const { items: pageRows, nextCursor } = finalizePage(rows, offset, limit);
    const items = await buildPersonalHistoryItems(player.id, pageRows);
    const nowIso = new Date().toISOString();
    return { items, nextCursor, viewedAt: nowIso, serverTime: nowIso };
  });

  app.get('/api/tournaments/archive', async (req, reply) => {
    const q = (req.query ?? {}) as any;
    const limit = Math.min(30, Math.max(1, Number(q.limit ?? 20)));
    const offset = q.cursor ? parseOffsetCursor(q.cursor) : (Math.max(1, Number(q.page ?? 1)) - 1) * limit;
    const [rawRows, allBiomes, allRegs, allPlayers, allFish, guildTagByPlayer] = await Promise.all([
      db.select().from(schema.tournaments).where(and(eq(schema.tournaments.type, 'personal'), eq(schema.tournaments.status, 'completed'))).orderBy(desc(schema.tournaments.startAt), asc(schema.tournaments.id)).limit(limit + 1).offset(offset),
      db.select().from(schema.biomes),
      db.select().from(schema.tournamentRegistrations),
      db.select().from(schema.players),
      db.select().from(schema.fish),
      loadGuildTagByPlayer(),
    ]);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    const biomeMap = new Map(allBiomes.map((b) => [b.id, b]));
    const pMap = new Map(allPlayers.map((p) => [p.id, p]));
    const fishMap = new Map(allFish.map((f) => [f.id, f]));
    const fallbackGroupDefs = [
      { id: 'rookie', name: '新星组' },
      { id: 'wave', name: '逐浪组' },
      { id: 'tide', name: '听潮组' },
    ];
    return {
      items: rows.map((t) => {
        const tRegs = allRegs.filter((r) => r.tournamentId === t.id);
        const baseTargets = ((t.targets as Array<{ fishId: string; rarity: string; pointsPerFish: number }>) ?? []).map((tg) => ({
          fishId: tg.fishId,
          rarity: tg.rarity,
          pointsPerFish: tg.pointsPerFish,
          caughtQuantity: 0,
          score: 0,
          name: fishMap.get(tg.fishId)?.name ?? '',
        }));
        const toRow = (r: typeof schema.tournamentRegistrations.$inferSelect, idx: number) => {
          const p = pMap.get(r.playerId);
          return {
            rank: r.rank ?? idx + 1,
            isMe: false,
            playerId: r.playerId,
            publicId: p?.publicId ?? 0,
            nickname: p?.nickname ?? '未知',
            guildTag: guildTagByPlayer.get(r.playerId) ?? null,
            avatar: { id: p?.avatarId ?? 'moonfall-scout', name: p?.avatarId ?? 'moonfall-scout', imagePath: `/api/avatars/${p?.avatarId ?? 'moonfall-scout'}/image`, isActive: true },
            equippedTitle: null,
            level: p?.level ?? 0,
            reincarnationRound: 0,
            nameStyle: { mode: p?.nameStyleMode ?? 'default', colors: p?.nameStyleColors ?? [], angle: p?.nameStyleAngle ?? undefined },
            score: Number(r.score ?? 0),
            targets: baseTargets,
          };
        };
        const configs = resolveGroupConfigs(t as any);
        const dynamicDefs = PERSONAL_GROUP_IDS
          .filter((id) => Boolean(configs[id]))
          .map((id) => ({ id, name: configs[id]?.name ?? PERSONAL_GROUP_NAMES[id] ?? id }));
        const groups = (dynamicDefs.length > 0 ? dynamicDefs : fallbackGroupDefs).map((gd) => {
          const gRegs = tRegs.filter((r) => r.groupId === gd.id).sort((a, b) => Number(b.score) - Number(a.score));
          const cfg = configs[gd.id];
          return {
            id: gd.id,
            name: gd.name,
            biomeId: cfg?.biomeId ?? t.biomeId,
            participantCount: gRegs.length,
            topThree: gRegs.slice(0, 3).map(toRow),
          };
        });
        const sortedAll = [...tRegs].sort((a, b) => Number(b.score) - Number(a.score));
        return {
          id: t.id,
          tournamentId: t.id,
          type: t.type,
          sequence: t.sequence,
          biomeId: t.biomeId,
          biomeName: biomeMap.get(t.biomeId)?.name ?? '',
          startAt: t.startAt.toISOString(),
          endAt: t.endAt.toISOString(),
          participantCount: tRegs.length,
          topThree: sortedAll.slice(0, 3).map(toRow),
          groups,
        };
      }),
      nextCursor,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/tournaments/medals', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const medalRows = await db.select().from(schema.playerTournamentMedals)
      .where(eq(schema.playerTournamentMedals.playerId, player.id))
      .orderBy(desc(schema.playerTournamentMedals.awardedAt));
    const definitions = [
      { type: 'diamond', bonusPerMedal: PERSONAL_MEDAL_BONUS.diamond },
      { type: 'platinum', bonusPerMedal: PERSONAL_MEDAL_BONUS.platinum },
      { type: 'gold', bonusPerMedal: PERSONAL_MEDAL_BONUS.gold },
      { type: 'silver', bonusPerMedal: PERSONAL_MEDAL_BONUS.silver },
      { type: 'bronze', bonusPerMedal: PERSONAL_MEDAL_BONUS.bronze },
      { type: 'participation', bonusPerMedal: PERSONAL_MEDAL_BONUS.participation },
    ];
    const counts: Record<string, number> = Object.fromEntries(definitions.map((d) => [d.type, 0]));
    for (const m of medalRows) counts[m.medalType] = (counts[m.medalType] ?? 0) + 1;
    const rawStatBonus = definitions.reduce((sum, d) => sum + (counts[d.type] ?? 0) * d.bonusPerMedal, 0);
    const recentTournamentIds = [...new Set(medalRows.slice(0, 5).map((m) => m.tournamentId))];
    const recentRegs = recentTournamentIds.length
      ? await db.select().from(schema.tournamentRegistrations).where(and(
          eq(schema.tournamentRegistrations.playerId, player.id),
          inArray(schema.tournamentRegistrations.tournamentId, recentTournamentIds),
        ))
      : [];
    const recent = (await buildPersonalHistoryItems(player.id, recentRegs))
      .sort((a, b) => Date.parse(b.endAt) - Date.parse(a.endAt));
    return {
      medals: definitions.map((d) => ({ ...d, count: counts[d.type] ?? 0 })),
      counts,
      rawStatBonus,
      statBonusCap: PERSONAL_MEDAL_STAT_CAP,
      totalStatBonus: Math.min(rawStatBonus, PERSONAL_MEDAL_STAT_CAP),
      recent,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/weekly-tournaments/overview', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const now = new Date();
    const cycleSequence = currentWeeklyCycleSequence(now);
    const { startAt: weekStart, endAt: weekEnd } = weeklyCycleWindow(cycleSequence);
    const group = await assignWeeklyTournamentGroupTx(db, cycleSequence, player.id);
    const cacheKey = `${cycleSequence}:${group.groupPublicId}`;
    const loadAggRows = async (): Promise<WeeklyAggRow[]> => {
      const nowMs = Date.now();
      const cached = weeklyOverviewAggCache.get(cacheKey);
      if (cached && cached.expiresAt > nowMs) return cached.rows;
      const aggRes = await db.execute(sql`
        SELECT
          e.player_id,
          COALESCE(SUM(e.points), 0)::bigint AS score,
          COUNT(*)::int AS fish_hit_count,
          COUNT(*) FILTER (WHERE f.rarity = 'legendary')::int AS legendary_hit_count,
          COUNT(*) FILTER (WHERE f.rarity = 'mythic')::int AS mythic_hit_count,
          COUNT(*) FILTER (WHERE f.rarity = 'exotic')::int AS exotic_hit_count,
          COUNT(*) FILTER (WHERE f.rarity = 'arcane')::int AS arcane_hit_count,
          MAX(e.caught_at) AS reached_score_at
        FROM weekly_tournament_catch_events e
        LEFT JOIN fish f ON f.id = e.fish_id
        WHERE e.cycle_sequence = ${cycleSequence} AND e.group_public_id = ${group.groupPublicId}
        GROUP BY e.player_id
      `);
      const rawRows = ((aggRes as any).rows ?? (Array.isArray(aggRes) ? aggRes : [])) as any[];
      const parsed: WeeklyAggRow[] = rawRows.map((r) => {
        const rawDate = r.reached_score_at;
        const iso = rawDate instanceof Date ? rawDate.toISOString() : (rawDate ? new Date(rawDate).toISOString() : weekStart.toISOString());
        return {
          playerId: String(r.player_id),
          score: Number(r.score ?? 0),
          fishHitCount: Number(r.fish_hit_count ?? 0),
          legendaryHitCount: Number(r.legendary_hit_count ?? 0),
          mythicHitCount: Number(r.mythic_hit_count ?? 0),
          exoticHitCount: Number(r.exotic_hit_count ?? 0),
          arcaneHitCount: Number(r.arcane_hit_count ?? 0),
          reachedScoreAt: iso,
        };
      });
      if (weeklyOverviewAggCache.size >= 200) {
        const oldestKey = weeklyOverviewAggCache.keys().next().value;
        if (oldestKey) weeklyOverviewAggCache.delete(oldestKey);
      }
      weeklyOverviewAggCache.set(cacheKey, { expiresAt: nowMs + 5_000, rows: parsed });
      return parsed;
    };
    const [aggRows, allPlayers, guildMemberRows, guildRows, titleRows] = await Promise.all([
      loadAggRows(),
      db.select().from(schema.players),
      db.select().from(schema.guildMembers),
      db.select().from(schema.guilds),
      db.select().from(schema.titles),
    ]);
    const guildTagById = new Map(guildRows.map((g) => [g.id, g.tag]));
    const guildTagByPlayer = new Map(guildMemberRows.map((gm) => [gm.playerId, guildTagById.get(gm.guildId) ?? null]));
    const titleMap = new Map(titleRows.map((t) => [t.id, t]));

    type WeeklyAgg = { score: number; fishHitCount: number; legendaryHitCount: number; mythicHitCount: number; exoticHitCount: number; arcaneHitCount: number; reachedScoreAt: string };
    const aggByPlayer = new Map<string, WeeklyAgg>();
    for (const row of aggRows) {
      aggByPlayer.set(row.playerId, {
        score: row.score,
        fishHitCount: row.fishHitCount,
        legendaryHitCount: row.legendaryHitCount,
        mythicHitCount: row.mythicHitCount,
        exoticHitCount: row.exoticHitCount,
        arcaneHitCount: row.arcaneHitCount,
        reachedScoreAt: row.reachedScoreAt,
      });
    }
    if (!aggByPlayer.has(player.id)) {
      aggByPlayer.set(player.id, {
        score: 0, fishHitCount: 0, legendaryHitCount: 0, mythicHitCount: 0, exoticHitCount: 0, arcaneHitCount: 0,
        reachedScoreAt: weekStart.toISOString(),
      });
    }
    const playerMap = new Map(allPlayers.map((p) => [p.id, p]));
    const sorted = [...aggByPlayer.entries()].sort((a, b) => b[1].score - a[1].score || Date.parse(a[1].reachedScoreAt) - Date.parse(b[1].reachedScoreAt));
    const formatRow = (pid: string, agg: WeeklyAgg, rank: number) => {
      const p = playerMap.get(pid);
      const title = p?.equippedTitleId ? titleMap.get(p.equippedTitleId) : null;
      return {
        rank,
        playerId: pid,
        publicId: p?.publicId ?? 0,
        nickname: p?.nickname ?? '匿名钓手',
        guildTag: guildTagByPlayer.get(pid) ?? null,
        avatar: { id: p?.avatarId ?? 'moonfall-scout', name: p?.avatarId ?? 'moonfall-scout', imagePath: `/api/avatars/${p?.avatarId ?? 'moonfall-scout'}/image`, isActive: true },
        equippedTitle: title ? {
          id: title.id,
          name: title.name,
          description: title.description,
          imagePath: title.imagePath,
          style: title.textColor ? { textColor: title.textColor, backgroundColor: title.backgroundColor, borderColor: title.borderColor, borderEffect: title.borderEffect } : undefined,
        } : null,
        nameStyle: { mode: p?.nameStyleMode ?? 'default', colors: p?.nameStyleColors ?? [], angle: p?.nameStyleAngle ?? undefined },
        score: agg.score,
        fishHitCount: agg.fishHitCount,
        legendaryHitCount: agg.legendaryHitCount,
        mythicHitCount: agg.mythicHitCount,
        exoticHitCount: agg.exoticHitCount,
        arcaneHitCount: agg.arcaneHitCount,
        reachedScoreAt: agg.reachedScoreAt,
        isRewardEligible: agg.score > 0 && rank <= 10,
        isMe: pid === player.id,
      };
    };
    const ranking = sorted.slice(0, 50).map(([pid, agg], idx) => formatRow(pid, agg, idx + 1));
    const myIdx = sorted.findIndex(([pid]) => pid === player.id);
    const myAgg = aggByPlayer.get(player.id)!;
    const myRank = myIdx >= 0 ? myIdx + 1 : ranking.length + 1;
    const projectedReward = weeklyRewardForRank(myRank, myAgg.score);
    return {
      state: 'active',
      launchAt: weekStart.toISOString(),
      current: {
        id: `weekly-${cycleSequence}`,
        sequence: cycleSequence,
        status: 'active',
        startAt: weekStart.toISOString(),
        endAt: weekEnd.toISOString(),
        groupPublicId: group.groupPublicId,
        ranking,
        me: formatRow(player.id, myAgg, myRank),
        projectedReward,
      },
      serverTime: now.toISOString(),
    };
  });

  app.get('/api/weekly-tournaments/medals', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const medals = await db.select().from(schema.playerWeeklyMedals).where(eq(schema.playerWeeklyMedals.playerId, player.id));
    const definitions = WEEKLY_REWARD_TIERS.map((tier) => ({ type: tier.medalType, bonusPerMedal: tier.medalStatBonus }));
    const counts = new Map<string, number>();
    for (const m of medals) {
      const reward = weeklyRewardForRank(m.rank);
      if (reward) counts.set(reward.medalType, (counts.get(reward.medalType) ?? 0) + 1);
    }
    const medalRows = definitions.map((d) => {
      const count = counts.get(d.type) ?? 0;
      return { type: d.type, count, bonusPerMedal: d.bonusPerMedal, rawBonus: count * d.bonusPerMedal };
    });
    const rawStatBonus = medalRows.reduce((s, r) => s + r.rawBonus, 0);
    const statBonusCap = WEEKLY_MEDAL_STAT_CAP;
    return {
      medals: medalRows,
      rawStatBonus,
      effectiveStatBonus: Math.min(statBonusCap, rawStatBonus),
      statBonusCap,
      recent: [],
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/weekly-tournaments/shop', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return weeklyShopState(player.id);
  });

  app.post('/api/weekly-tournaments/shop/purchases', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ productId: z.string(), biomeId: z.string().optional() }).parse(req.body as any);
    const state = await weeklyShopState(player.id);
    const product = state.products.find((item) => item.id === body.productId);
    if (!product) throw new AppError('PRODUCT_NOT_FOUND', '周赛商店商品不存在。');
    if (product.availability === 'owned') throw new AppError('ALREADY_OWNED', '已经拥有该商品。');
    if (product.remainingLimit <= 0) throw new AppError('WEEKLY_LIMIT', '本周兑换次数已用完。');
    if (product.price > state.source.availablePoints) throw new AppError('INSUFFICIENT_POINTS', '可用周赛积分不足。');

    const stored = await loadWeeklyShopPurchaseState(player.id);
    let masteryResult: Record<string, unknown> | null = null;
    let rewardQuantity: number | null = null;
    let unlockedAvatarId: string | null = null;
    let unlockedTitleId: string | null = null;

    if (product.productType === 'avatar' && product.avatar) {
      await ensureWeeklyAvatars();
      const owned = await db.select().from(schema.playerAvatars).where(and(eq(schema.playerAvatars.playerId, player.id), eq(schema.playerAvatars.avatarId, product.avatar.id)));
      if (!owned.length) await db.insert(schema.playerAvatars).values({ playerId: player.id, avatarId: product.avatar.id });
      unlockedAvatarId = product.avatar.id;
    } else if (product.productType === 'title' && product.title) {
      await ensureWeeklyTitles();
      const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `player-lighthouse-titles:${player.id}`)))[0];
      const ids = Array.isArray(row?.value) ? row.value.filter((item): item is string => typeof item === 'string') : [];
      const next = [...new Set([...ids, product.title.id])];
      await db.insert(schema.globalSettings).values({ key: `player-lighthouse-titles:${player.id}`, value: next })
        .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: next, updatedAt: new Date() } });
      unlockedTitleId = product.title.id;
    } else if (product.productType === 'relics') {
      rewardQuantity = Number(product.rewardQuantity ?? 0);
      await db.update(schema.players).set({ relics: sql`${schema.players.relics} + ${rewardQuantity}` }).where(eq(schema.players.id, player.id));
    } else if (product.productType === 'fragments') {
      rewardQuantity = Number(product.rewardQuantity ?? 0);
      await db.update(schema.players).set({ fragments: sql`${schema.players.fragments} + ${rewardQuantity}` }).where(eq(schema.players.id, player.id));
    } else if (product.productType === 'mastery') {
      const biomeId = body.biomeId ?? player.currentBiomeId;
      const rarity = String(product.rarity ?? 'common');
      const targets = await db.select().from(schema.masteryTargets).where(and(eq(schema.masteryTargets.biomeId, biomeId), eq(schema.masteryTargets.rarity, rarity))).orderBy(asc(schema.masteryTargets.levelIndex));
      const progressRows = await db.select().from(schema.playerMasteryProgress).where(eq(schema.playerMasteryProgress.playerId, player.id));
      const progressMap = new Map(progressRows.map((row) => [row.targetId, row]));
      let target = targets.find((item) => (progressMap.get(item.id)?.completedLevel ?? 0) < 1) ?? null;
      if (!target) {
        target = await ensureNextMasteryTarget(db, biomeId, rarity, targets.length);
      }
      if (!target) throw new AppError('MASTERY_COMPLETE', '该地图此稀有度专精已经全部完成。');
      const current = progressMap.get(target.id);
      const required = Number(target.requiredQuantity);
      const gain = Number(product.progressQuantity ?? 0);
      const newContributed = Math.min(required, Number(current?.contributedQuantity ?? 0) + gain);
      const completedLevel = newContributed >= required ? 1 : 0;
      await db.insert(schema.playerMasteryProgress).values({ playerId: player.id, targetId: target.id, completedLevel, contributedQuantity: newContributed })
        .onConflictDoUpdate({ target: [schema.playerMasteryProgress.playerId, schema.playerMasteryProgress.targetId], set: { completedLevel, contributedQuantity: newContributed } });
      if (completedLevel >= 1) {
        await ensureNextMasteryTarget(db, biomeId, target.rarity, target.levelIndex + 1);
        await recomputePlayerBiomeMastery(db, player.id, biomeId);
      }
      masteryResult = { biomeId, rarity: target.rarity, targetId: target.id, progressQuantity: gain, contributedQuantity: newContributed, requiredQuantity: required, completedLevel };
    }

    stored.spentPoints += product.price;
    stored.purchased[product.id] = (stored.purchased[product.id] ?? 0) + 1;
    await saveWeeklyShopPurchaseState(player.id, stored);
    const shop = await weeklyShopState(player.id);
    return { shop, pointsSpent: product.price, mastery: masteryResult, rewardQuantity, unlockedAvatarId, unlockedTitleId, balances: { gold: player.gold, relics: player.relics, fragments: player.fragments }, serverTime: new Date().toISOString() };
  });

  app.get('/api/weekly-tournaments/history', async (req, reply) => {
    await requireAuth(req, reply);
    return { items: [], nextCursor: null, serverTime: new Date().toISOString() };
  });

  app.get('/api/guild-tournaments/history', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(30, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    const myMembership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!myMembership) return { items: [], nextCursor: null, serverTime: new Date().toISOString() };

    const [myGuildRows, rawRows] = await Promise.all([
      db.select().from(schema.guilds).where(eq(schema.guilds.id, myMembership.guildId)),
      db.select({
        reg: schema.tournamentRegistrations,
        t: schema.tournaments,
      }).from(schema.tournamentRegistrations)
        .innerJoin(schema.tournaments, eq(schema.tournaments.id, schema.tournamentRegistrations.tournamentId))
        .where(and(
          eq(schema.tournamentRegistrations.guildId, myMembership.guildId),
          eq(schema.tournaments.type, 'guild'),
          inArray(schema.tournaments.status, ['completed', 'canceled']),
        ))
        .orderBy(desc(schema.tournaments.endAt), asc(schema.tournamentRegistrations.groupId))
        .limit(limit + 1).offset(offset),
    ]);
    const guildRow = myGuildRows[0];
    const { items: pageRows, nextCursor } = finalizePage(rawRows, offset, limit);
    if (!pageRows.length) return { items: [], nextCursor: null, serverTime: new Date().toISOString() };

    const tournamentIds = [...new Set(pageRows.map((row) => row.t.id))];
    const [trophyRows, catchRows, allPlayers] = await Promise.all([
      db.select().from(schema.guildTrophies).where(and(
        eq(schema.guildTrophies.guildId, myMembership.guildId),
        inArray(schema.guildTrophies.tournamentId, tournamentIds),
      )),
      db.select({
        tournamentId: schema.tournamentCatchEvents.tournamentId,
        groupId: schema.tournamentCatchEvents.groupId,
        playerId: schema.tournamentCatchEvents.playerId,
        points: sql<number>`sum(${schema.tournamentCatchEvents.points})::int`,
      }).from(schema.tournamentCatchEvents).where(and(
        eq(schema.tournamentCatchEvents.guildId, myMembership.guildId),
        inArray(schema.tournamentCatchEvents.tournamentId, tournamentIds),
      )).groupBy(schema.tournamentCatchEvents.tournamentId, schema.tournamentCatchEvents.groupId, schema.tournamentCatchEvents.playerId),
      db.select().from(schema.players),
    ]);
    const pMap = new Map(allPlayers.map((p) => [p.id, p]));

    const items = pageRows.map(({ reg, t }) => {
      const groupId = reg.groupId ?? 'map-1-a';
      const configs = resolveGroupConfigs(t as any);
      const cfg = configs[groupId] ?? configs['map-1-a'] ?? Object.values(configs)[0];
      const biomeId = cfg?.biomeId ?? t.biomeId;
      const guildScore = Number(reg.score ?? 0);
      const settled = t.status === 'completed';
      const canceled = t.status === 'canceled';
      const matchedTrophy = trophyRows.find((tr) => tr.tournamentId === t.id && (!tr.groupId || tr.groupId === groupId));
      const trophyType = settled && guildScore >= 10 ? (reg.trophyType ?? matchedTrophy?.trophyId ?? null) : null;
      const trophyBonus = trophyType ? (GUILD_TROPHY_BONUS[trophyType] ?? 0) : 0;

      let membersRaw: Array<{ playerId: string; contributionScore: number; goldReward: number }> =
        Array.isArray((reg.rewardDetails as any)?.members) ? (reg.rewardDetails as any).members : [];
      if (!membersRaw.length) {
        const eventsHere = catchRows.filter((ev) => ev.tournamentId === t.id && (!ev.groupId || ev.groupId === groupId));
        membersRaw = eventsHere
          .map((ev) => ({ playerId: ev.playerId, contributionScore: Number(ev.points ?? 0), goldReward: 0 }))
          .filter((m) => m.contributionScore > 0)
          .sort((a, b) => b.contributionScore - a.contributionScore);
      }

      const members = membersRaw.map((m, idx) => {
        const p = pMap.get(m.playerId);
        return {
          rank: idx + 1,
          publicId: p?.publicId ?? 0,
          nickname: p?.nickname ?? '未知玩家',
          level: p?.level ?? 0,
          avatar: { id: p?.avatarId ?? 'moonfall-scout', name: p?.avatarId ?? 'moonfall-scout', imagePath: `/api/avatars/${p?.avatarId ?? 'moonfall-scout'}/image`, isActive: true },
          equippedTitle: null,
          reincarnationRound: 0,
          nameStyle: { mode: p?.nameStyleMode ?? 'default', colors: p?.nameStyleColors ?? [], angle: p?.nameStyleAngle ?? undefined },
          isMe: m.playerId === player.id,
          contributionScore: Number(m.contributionScore ?? 0),
          goldReward: Number(m.goldReward ?? 0),
        };
      });
      const myMember = membersRaw.find((m) => m.playerId === player.id);

      return {
        tournamentId: t.id,
        groupId,
        groupName: null,
        sequence: t.sequence,
        biomeId,
        rank: reg.rank ?? null,
        outcome: canceled ? 'canceled' : settled ? (guildScore >= 10 ? 'awarded' : 'not_qualified') : 'finalizing',
        guildTag: guildRow?.tag ?? '??',
        guildScore,
        treasuryGoldReward: Number(reg.treasuryGoldReward ?? 0),
        memberContribution: Number(myMember?.contributionScore ?? 0),
        memberGoldReward: Number(myMember?.goldReward ?? 0),
        trophyType,
        trophyBonus,
        members,
      };
    });

    return { items, nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/guild-tournaments/trophies', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    const definitions = [
      { type: 'diamond', bonusPerTrophy: GUILD_TROPHY_BONUS.diamond },
      { type: 'platinum', bonusPerTrophy: GUILD_TROPHY_BONUS.platinum },
      { type: 'gold', bonusPerTrophy: GUILD_TROPHY_BONUS.gold },
      { type: 'silver', bonusPerTrophy: GUILD_TROPHY_BONUS.silver },
      { type: 'bronze', bonusPerTrophy: GUILD_TROPHY_BONUS.bronze },
      { type: 'participation', bonusPerTrophy: GUILD_TROPHY_BONUS.participation },
    ];
    const rows = membership
      ? await db.select().from(schema.guildTrophies).where(eq(schema.guildTrophies.guildId, membership.guildId))
      : [];
    const counts = Object.fromEntries(definitions.map((definition) => [definition.type, rows.filter((r) => r.trophyId === definition.type).length]));
    const trophies = definitions.map((definition) => ({ ...definition, count: counts[definition.type], totalBonus: counts[definition.type] * definition.bonusPerTrophy }));
    const totalStatBonus = trophies.reduce((sum, t) => sum + t.totalBonus, 0);
    return {
      trophies,
      items: [],
      counts,
      totalStatBonus,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/guild-tournaments/:tournamentId/register', async (req, reply) => {
    const player = await requireAuth(req, reply);
    if (await isLeaderboardExcluded(player.id)) throw new AppError('COMPETITION_EXCLUDED', '你已被取消比赛资格。');
    const tournamentId = String((req.params as any).tournamentId);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) throw new AppError('NOT_IN_GUILD', '你不在公会中。');
    if (membership.role === 'member') throw new AppError('PERMISSION_DENIED', '只有会长、副会长或官员可以报名公会赛。');
    const t = (await db.select().from(schema.tournaments).where(and(eq(schema.tournaments.id, tournamentId), eq(schema.tournaments.type, 'guild'))))[0];
    if (!t) throw new AppError('TOURNAMENT_NOT_FOUND', '公会赛不存在。');
    if (t.status !== 'scheduled' && t.status !== 'active') throw new AppError('TOURNAMENT_CLOSED', '该公会赛已结束报名。');

    const configs = resolveGroupConfigs(t as any);
    const existing = await db.select().from(schema.tournamentRegistrations).where(and(
      eq(schema.tournamentRegistrations.tournamentId, t.id),
      eq(schema.tournamentRegistrations.guildId, membership.guildId),
    ));
    if (!existing.length) {
      const hasTwoBiomes = Boolean(configs['map-2-a']);
      let biomeSlot = 1;
      if (hasTwoBiomes) {
        const allRegs = await db.select({ groupId: schema.tournamentRegistrations.groupId })
          .from(schema.tournamentRegistrations)
          .where(eq(schema.tournamentRegistrations.tournamentId, t.id));
        const map1Cnt = allRegs.filter((r) => r.groupId === 'map-1-a').length;
        const map2Cnt = allRegs.filter((r) => r.groupId === 'map-2-a').length;
        biomeSlot = map1Cnt <= map2Cnt ? 1 : 2;
      }
      const groupA = `map-${biomeSlot}-a`;
      const groupB = `map-${biomeSlot}-b`;
      const inserts: Array<typeof schema.tournamentRegistrations.$inferInsert> = [
        { tournamentId: t.id, playerId: player.id, guildId: membership.guildId, groupId: groupA, score: 0 },
      ];
      if (configs[groupB]) {
        inserts.push({ tournamentId: t.id, playerId: player.id, guildId: membership.guildId, groupId: groupB, score: 0 });
      }
      await db.insert(schema.tournamentRegistrations).values(inserts);
    }
    const [allBiomes, allFish] = await Promise.all([db.select().from(schema.biomes), db.select().from(schema.fish)]);
    const biomeMap = new Map(allBiomes.map((b) => [b.id, b]));
    const fishMap = new Map(allFish.map((f) => [f.id, f]));
    const tournament = await guildTournamentPublic(t, membership, biomeMap, fishMap);
    return { success: true, tournament, serverTime: new Date().toISOString() };
  });

  app.get('/api/guild-tournaments/:tournamentId/leaderboard', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const tournamentId = String((req.params as any).tournamentId);
    const q = (req.query ?? {}) as any;
    const requestedGroup = typeof q.group === 'string' ? q.group : null;
    const [regs, guilds, myMembership, tournament, catchStats, allFish] = await Promise.all([
      db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.tournamentId, tournamentId)),
      db.select().from(schema.guilds),
      db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)),
      db.select().from(schema.tournaments).where(eq(schema.tournaments.id, tournamentId)),
      db.select({
        guildId: schema.tournamentCatchEvents.guildId,
        groupId: schema.tournamentCatchEvents.groupId,
        fishId: schema.tournamentCatchEvents.fishId,
        quantity: sql<number>`sum(${schema.tournamentCatchEvents.quantity})::int`,
        points: sql<number>`sum(${schema.tournamentCatchEvents.points})::int`,
      }).from(schema.tournamentCatchEvents).where(eq(schema.tournamentCatchEvents.tournamentId, tournamentId))
        .groupBy(schema.tournamentCatchEvents.guildId, schema.tournamentCatchEvents.groupId, schema.tournamentCatchEvents.fishId),
      db.select().from(schema.fish),
    ]);
    const tRow = tournament[0];
    const configs = tRow ? resolveGroupConfigs(tRow as any) : {};
    const myGuildId = myMembership[0]?.guildId ?? null;
    const myFirstReg = myGuildId ? regs.find((r) => r.guildId === myGuildId) : undefined;
    const groupId = (requestedGroup && configs[requestedGroup])
      ? requestedGroup
      : (myFirstReg?.groupId && configs[myFirstReg.groupId] ? myFirstReg.groupId : (Object.keys(configs)[0] ?? 'map-1-a'));
    const rawTargets = configs[groupId]?.targets ?? ((tRow?.targets as Array<{ fishId: string; rarity: string; pointsPerFish: number }>) ?? []);

    const gMap = new Map(guilds.map((g) => [g.id, g]));
    const fishNameMap = new Map(allFish.map((f) => [f.id, f.name]));
    const statsByGuild = new Map<string, Map<string, { quantity: number; points: number }>>();
    for (const s of catchStats) {
      if (!s.guildId) continue;
      if (s.groupId && s.groupId !== groupId) continue;
      const inner = statsByGuild.get(s.guildId) ?? new Map<string, { quantity: number; points: number }>();
      const prev = inner.get(s.fishId);
      inner.set(s.fishId, {
        quantity: (prev?.quantity ?? 0) + Number(s.quantity),
        points: (prev?.points ?? 0) + Number(s.points),
      });
      statsByGuild.set(s.guildId, inner);
    }
    const groupRegs = regs.filter((r) => !!r.guildId && ((r.groupId ?? 'map-1-a') === groupId));
    const sorted = groupRegs.sort((a, b) => Number(b.score) - Number(a.score));
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 30)));
    const allItems = sorted.map((r, idx) => {
      const g = gMap.get(r.guildId!);
      const st = statsByGuild.get(r.guildId!) ?? new Map<string, { quantity: number; points: number }>();
      return {
        rank: idx + 1,
        guildId: r.guildId,
        name: g?.name ?? '未知公会',
        tag: g?.tag ?? '??',
        level: g?.level ?? 1,
        score: Number(r.score ?? 0),
        isMyGuild: r.guildId === myGuildId,
        nameStyle: { mode: g?.nameStyleMode ?? 'default', colors: g?.nameStyleColors ?? [], angle: g?.nameStyleAngle ?? undefined },
        targets: rawTargets.map((tg) => {
          const s = st.get(tg.fishId);
          return {
            score: Number(s?.points ?? 0),
            fishId: tg.fishId,
            rarity: tg.rarity,
            pointsPerFish: tg.pointsPerFish,
            caughtQuantity: Number(s?.quantity ?? 0),
            name: fishNameMap.get(tg.fishId) ?? '',
          };
        }),
      };
    });
    const myGuild = allItems.find((item) => item.isMyGuild) ?? null;
    const paged = paginateSlice(allItems, q.cursor, limit);
    return { status: tRow?.status ?? null, tournamentId, groupId, items: paged.items, topFive: allItems.slice(0, 5), myGuild, nextCursor: paged.nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/guild-tournaments/:tournamentId/contributions', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const tournamentId = String((req.params as any).tournamentId);
    const q = (req.query ?? {}) as any;
    const requestedGroup = typeof q.group === 'string' ? q.group : null;
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 35)));
    const myMembership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!myMembership) return { items: [], guildTag: null, nextCursor: null, serverTime: new Date().toISOString() };
    const [g, tournament, members, stats, memberPlayers, allFish] = await Promise.all([
      db.select().from(schema.guilds).where(eq(schema.guilds.id, myMembership.guildId)),
      db.select().from(schema.tournaments).where(eq(schema.tournaments.id, tournamentId)),
      db.select().from(schema.guildMembers).where(eq(schema.guildMembers.guildId, myMembership.guildId)),
      db.select({
        playerId: schema.tournamentCatchEvents.playerId,
        groupId: schema.tournamentCatchEvents.groupId,
        fishId: schema.tournamentCatchEvents.fishId,
        quantity: sql<number>`sum(${schema.tournamentCatchEvents.quantity})::int`,
        points: sql<number>`sum(${schema.tournamentCatchEvents.points})::int`,
      }).from(schema.tournamentCatchEvents).where(and(
        eq(schema.tournamentCatchEvents.tournamentId, tournamentId),
        eq(schema.tournamentCatchEvents.guildId, myMembership.guildId),
      )).groupBy(schema.tournamentCatchEvents.playerId, schema.tournamentCatchEvents.groupId, schema.tournamentCatchEvents.fishId),
      db.select().from(schema.players),
      db.select().from(schema.fish),
    ]);
    const tRow = tournament[0];
    const configs = tRow ? resolveGroupConfigs(tRow as any) : {};
    const activeCfg = requestedGroup && configs[requestedGroup] ? configs[requestedGroup] : Object.values(configs)[0];
    const rawTargets = activeCfg?.targets ?? ((tRow?.targets as Array<{ fishId: string; rarity: string; pointsPerFish: number }>) ?? []);
    const fishNameMap = new Map(allFish.map((f) => [f.id, f.name]));
    const playerMap = new Map(memberPlayers.map((p) => [p.id, p]));
    const statsByMember = new Map<string, Map<string, { quantity: number; points: number }>>();
    const totalsByMember = new Map<string, number>();
    for (const s of stats) {
      if (requestedGroup && s.groupId && s.groupId !== requestedGroup) continue;
      const inner = statsByMember.get(s.playerId) ?? new Map<string, { quantity: number; points: number }>();
      const prev = inner.get(s.fishId);
      inner.set(s.fishId, {
        quantity: (prev?.quantity ?? 0) + Number(s.quantity),
        points: (prev?.points ?? 0) + Number(s.points),
      });
      statsByMember.set(s.playerId, inner);
      totalsByMember.set(s.playerId, (totalsByMember.get(s.playerId) ?? 0) + Number(s.points));
    }
    const scored = members
      .map((m) => ({ member: m, contributionScore: totalsByMember.get(m.playerId) ?? 0 }))
      .filter((row) => row.contributionScore > 0)
      .sort((a, b) => b.contributionScore - a.contributionScore);
    const allItems = scored.map((row, idx) => {
      const p = playerMap.get(row.member.playerId);
      const st = statsByMember.get(row.member.playerId) ?? new Map<string, { quantity: number; points: number }>();
      return {
        rank: idx + 1,
        publicId: p?.publicId ?? 0,
        nickname: p?.nickname ?? '未知玩家',
        level: p?.level ?? 0,
        avatar: { id: p?.avatarId ?? 'moonfall-scout', name: p?.avatarId ?? 'moonfall-scout', imagePath: `/api/avatars/${p?.avatarId ?? 'moonfall-scout'}/image`, isActive: true },
        equippedTitle: null,
        reincarnationRound: 0,
        isMe: row.member.playerId === player.id,
        contributionScore: row.contributionScore,
        targets: rawTargets.map((tg) => {
          const s = st.get(tg.fishId);
          return {
            score: Number(s?.points ?? 0),
            fishId: tg.fishId,
            rarity: tg.rarity,
            pointsPerFish: tg.pointsPerFish,
            caughtQuantity: Number(s?.quantity ?? 0),
            name: fishNameMap.get(tg.fishId) ?? '',
          };
        }),
      };
    });
    const page = paginateSlice(allItems, q.cursor, limit);
    return { items: page.items, guildTag: g[0]?.tag ?? null, nextCursor: page.nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/events/arcane-sacrifice/current-leaderboard', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const resourceType = String(q.resource ?? q.resourceType ?? 'gold');
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const today = chinaDate();
    const todayRounds = await db.select().from(schema.arcaneSacrificeRounds)
      .where(and(
        eq(schema.arcaneSacrificeRounds.dayDate, today),
        eq(schema.arcaneSacrificeRounds.resourceType, resourceType),
      ))
      .orderBy(desc(schema.arcaneSacrificeRounds.roundNumber));
    const round = todayRounds.find((r) => r.status === 'open') ?? todayRounds[0];
    if (!round) {
      return { resourceType, items: [], currentPlayer: null, nextCursor: null, serverTime: new Date().toISOString() };
    }
    const [contribs, players] = await Promise.all([
      db.select().from(schema.arcaneSacrificeContributions).where(eq(schema.arcaneSacrificeContributions.roundId, round.id)),
      db.select().from(schema.players),
    ]);
    const pMap = new Map(players.map((p) => [p.id, p]));
    const { sorted } = aggregateArcaneContribs(contribs);
    const paged = paginateSlice(sorted, q.cursor, limit);
    const items = paged.items.map(([pid, stats], i) => {
      const p = pMap.get(pid);
      return {
        rank: paged.offset + i + 1,
        contribution: stats.amount,
        reachedContributionAt: stats.lastAt.toISOString(),
        identity: formatSacrificeIdentity(p),
        isCurrentPlayer: pid === player.id,
      };
    });
    const myIdx = sorted.findIndex(([pid]) => pid === player.id);
    const currentPlayer = myIdx >= 0 ? {
      rank: myIdx + 1,
      contribution: sorted[myIdx]![1].amount,
      reachedContributionAt: sorted[myIdx]![1].lastAt.toISOString(),
      identity: formatSacrificeIdentity(pMap.get(player.id)),
      isCurrentPlayer: true,
    } : null;
    return { resourceType, items, currentPlayer, nextCursor: paged.nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/events/arcane-sacrifice/rewards/:rewardId/participants', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const roundId = String((req.params as any).rewardId);
    const round = (await db.select().from(schema.arcaneSacrificeRounds).where(eq(schema.arcaneSacrificeRounds.id, roundId)))[0];
    if (!round) return { items: [], nextCursor: null, serverTime: new Date().toISOString() };
    const [contribs, players, existingSettlement] = await Promise.all([
      db.select().from(schema.arcaneSacrificeContributions).where(eq(schema.arcaneSacrificeContributions.roundId, roundId)),
      db.select().from(schema.players),
      loadArcaneRoundSettlement(roundId),
    ]);
    let settlement = existingSettlement;
    if (!settlement && round.status === 'completed' && contribs.length > 0) {
      settlement = await settleArcaneRound(roundId);
    }
    const randomSet = new Set(settlement?.randomWinnerIds ?? []);
    const partSet = new Set(settlement?.participationWinnerIds ?? []);
    const pMap = new Map(players.map((p) => [p.id, p]));
    const { sorted } = aggregateArcaneContribs(contribs);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 20)));
    const paged = paginateSlice(sorted, q.cursor, limit);
    return {
      items: paged.items.map(([pid, stats], idx) => {
        const rankIdx = paged.offset + idx;
        const p = pMap.get(pid);
        const isLeader = settlement ? settlement.leaderWinnerId === pid : rankIdx === 0;
        const trophy = isLeader ? ARCANE_CHASER : randomSet.has(pid) ? ARCANE_CHASED : null;
        const participationMedal = partSet.has(pid) ? ARCANE_RESEARCHER : null;
        return {
          rank: rankIdx + 1,
          isCurrentPlayer: pid === player.id,
          identity: formatSacrificeIdentity(p),
          contribution: stats.amount,
          shareBasisPoints: Math.min(10000, Math.round((stats.amount / Math.max(1, Number(round.target))) * 10000)),
          trophy,
          participationMedal,
        };
      }),
      nextCursor: paged.nextCursor,
      serverTime: new Date().toISOString(),
    };
  });

  // ============ EVENTS: ARCANE SACRIFICE ============
  app.get('/api/events/arcane-sacrifice', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return buildSacrificeOverview(player.id);
  });

  app.post('/api/events/arcane-sacrifice/contributions', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);
    const rawBody = (req.body ?? {}) as any;

    const zSacrificeInput = z.object({
      resourceType: z.enum(['fish', 'gold', 'relic']),
      amount: z.number().int().min(1).optional(),
      quantity: z.number().int().min(1).optional(),
      fishRarity: z.string().optional(),
      rarity: z.string().optional(),
    });
    const parsedEnvelope = z.object({
      input: zSacrificeInput.optional(),
      resourceType: z.enum(['fish', 'gold', 'relic']).optional(),
      amount: z.number().int().min(1).optional(),
      quantity: z.number().int().min(1).optional(),
      fishRarity: z.string().optional(),
      rarity: z.string().optional(),
      idempotencyKey: z.string().trim().min(1).max(128).optional(),
      expectedContribution: z.number().int().min(0).optional(),
      playerLimitPercentage: z.number().min(0).max(100).optional(),
    }).parse(rawBody);

    const effectiveInput = parsedEnvelope.input ?? zSacrificeInput.parse(rawBody);
    const resourceType = effectiveInput.resourceType;
    let inputQuantity = effectiveInput.quantity ?? effectiveInput.amount ?? 1;
    const fishRarity = effectiveInput.rarity ?? effectiveInput.fishRarity ?? 'common';
    const headerIdemp = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
    const idempotencyKey = (parsedEnvelope.idempotencyKey || headerIdemp || '').slice(0, 128) || null;

    if (resourceType === 'fish' && !['common', 'uncommon', 'fine', 'rare', 'epic'].includes(fishRarity)) {
      throw new AppError('INVALID_FISH_RARITY', '该稀有度不可用于奥术献祭。');
    }

    const today = chinaDate();
    const fishPointsMap: Record<string, number> = { common: 1, uncommon: 3, fine: 5, rare: 15, epic: 30 };

    const txOutcome = await withPlayerLock(authPlayer.id, async (tx) => {
      if (idempotencyKey) {
        const existing = (await tx.select().from(schema.arcaneSacrificeContributions).where(and(
          eq(schema.arcaneSacrificeContributions.playerId, authPlayer.id),
          eq(schema.arcaneSacrificeContributions.idempotencyKey, idempotencyKey),
        )))[0];
        if (existing) {
          const roundRow = (await tx.select().from(schema.arcaneSacrificeRounds).where(eq(schema.arcaneSacrificeRounds.id, existing.roundId)))[0];
          return {
            resourceType: existing.resourceType as 'fish' | 'gold' | 'relic',
            inputQuantity: Number(existing.inputQuantity || inputQuantity),
            contributionValue: Number(existing.amount),
            roundCompleted: Boolean(roundRow && (roundRow.status === 'completed' || Number(roundRow.progress) >= Number(roundRow.target))),
          };
        }
      }

      const lockedRoundRes = await tx.execute(sql`
        SELECT id, day_date, round_number, cycle_ordinal, resource_type, target, progress, status
        FROM "arcane_sacrifice_rounds"
        WHERE day_date = ${today} AND status = 'open'
        ORDER BY round_number ASC
        LIMIT 1
        FOR UPDATE
      `);
      const roundRow: any = (lockedRoundRes as any).rows?.[0] ?? (Array.isArray(lockedRoundRes) ? lockedRoundRes[0] : null);
      if (!roundRow) throw new AppError('ROUND_CLOSED', '当前没有可贡献的轮次。');
      if (roundRow.resource_type !== resourceType) {
        throw new AppError('WRONG_RESOURCE', `本轮需要献祭 ${roundRow.resource_type}。`);
      }

      if (parsedEnvelope.playerLimitPercentage !== undefined) {
        const existingRows = await tx.select({ amount: schema.arcaneSacrificeContributions.amount })
          .from(schema.arcaneSacrificeContributions)
          .where(and(
            eq(schema.arcaneSacrificeContributions.roundId, roundRow.id),
            eq(schema.arcaneSacrificeContributions.playerId, authPlayer.id),
          ));
        let currentPlayerContribution = 0;
        for (const row of existingRows) currentPlayerContribution += Number(row.amount ?? 0);
        if (parsedEnvelope.expectedContribution !== undefined && currentPlayerContribution !== parsedEnvelope.expectedContribution) {
          throw new AppError('SACRIFICE_STATE_CHANGED', '献祭状态已更新，请刷新后重试。', 409);
        }

        const allowedContribution = contributionCapacity({
          roundTarget: Number(roundRow.target),
          roundProgress: Number(roundRow.progress),
          currentPlayerContribution,
          playerLimitPercentage: parsedEnvelope.playerLimitPercentage,
        });
        const pointsPerInput = resourceType === 'fish'
          ? ARCANE_SACRIFICE_FISH_POINTS[fishRarity as keyof typeof ARCANE_SACRIFICE_FISH_POINTS] ?? 1
          : 1;
        const maxInputQuantity = Math.floor(allowedContribution / pointsPerInput);
        if (maxInputQuantity <= 0) {
          throw new AppError('SACRIFICE_LIMIT_REACHED', '已达到本轮自动献祭上限。', 409);
        }
        inputQuantity = Math.min(inputQuantity, maxInputQuantity);
      }

      let contributionValue = inputQuantity;
      if (resourceType === 'fish') {
        const fishDefs = await tx.select().from(schema.fish).where(eq(schema.fish.rarity, fishRarity));
        if (!fishDefs.length) throw new AppError('FISH_NOT_FOUND', '鱼种不存在。');
        const fishIdSet = new Set(fishDefs.map((f: any) => f.id));
        const invRows = await tx.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, authPlayer.id));
        const matching = invRows
          .filter((i: any) => fishIdSet.has(i.fishId) && Number(i.quantity) > 0 && (parsedEnvelope.playerLimitPercentage === undefined || !i.isLocked))
          .sort((a: any, b: any) => Number(Boolean(a.isLocked)) - Number(Boolean(b.isLocked)) || Number(b.quantity) - Number(a.quantity));
        const totalFish = matching.reduce((sum: number, i: any) => sum + Number(i.quantity), 0);
        if (totalFish < inputQuantity) throw new AppError('INSUFFICIENT_FISH', '鱼获数量不足。');

        let toConsume = inputQuantity;
        for (const item of matching) {
          if (toConsume <= 0) break;
          const take = Math.min(toConsume, Number(item.quantity));
          const updatedInv = await tx.update(schema.playerInventoryFish)
            .set({ quantity: sql`${schema.playerInventoryFish.quantity} - ${take}` })
            .where(and(
              eq(schema.playerInventoryFish.playerId, authPlayer.id),
              eq(schema.playerInventoryFish.fishId, item.fishId),
              sql`${schema.playerInventoryFish.quantity} >= ${take}`,
            ))
            .returning();
          if (!updatedInv.length) throw new AppError('INSUFFICIENT_FISH', '鱼获数量不足。');
          toConsume -= take;
        }
        if (toConsume > 0) throw new AppError('INSUFFICIENT_FISH', '鱼获数量不足。');
        contributionValue = inputQuantity * (fishPointsMap[fishRarity] ?? 1);
      } else if (resourceType === 'gold') {
        const deducted = await tx.update(schema.players)
          .set({ gold: sql`${schema.players.gold} - ${inputQuantity}` })
          .where(and(eq(schema.players.id, authPlayer.id), sql`${schema.players.gold} >= ${inputQuantity}`))
          .returning();
        if (!deducted.length) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      } else {
        const deducted = await tx.update(schema.players)
          .set({ relics: sql`${schema.players.relics} - ${inputQuantity}` })
          .where(and(eq(schema.players.id, authPlayer.id), sql`${schema.players.relics} >= ${inputQuantity}`))
          .returning();
        if (!deducted.length) throw new AppError('INSUFFICIENT_RELICS', '遗物不足。');
      }

      await tx.insert(schema.arcaneSacrificeContributions).values({
        roundId: roundRow.id,
        playerId: authPlayer.id,
        resourceType,
        amount: contributionValue,
        inputQuantity,
        idempotencyKey,
      });

      const [updatedRound] = await tx.update(schema.arcaneSacrificeRounds)
        .set({ progress: sql`${schema.arcaneSacrificeRounds.progress} + ${contributionValue}` })
        .where(eq(schema.arcaneSacrificeRounds.id, roundRow.id))
        .returning();

      let roundCompleted = false;
      if (updatedRound && Number(updatedRound.progress) >= Number(updatedRound.target)) {
        roundCompleted = true;
        if (updatedRound.status === 'open') {
          const now = new Date();
          await tx.update(schema.arcaneSacrificeRounds).set({
            status: 'completed',
            completedAt: now,
            effectEndsAt: new Date(now.getTime() + 4 * 3600 * 1000),
          }).where(eq(schema.arcaneSacrificeRounds.id, roundRow.id));
        }
      }

      return { roundId: roundRow.id, resourceType, inputQuantity, contributionValue, roundCompleted };
    });

    if (txOutcome.roundCompleted) {
      invalidateArcaneSurgeWeatherCache();
      await settleArcaneRound(txOutcome.roundId);
    }

    const overview = await buildSacrificeOverview(authPlayer.id);
    return {
      overview,
      contribution: {
        resourceType: txOutcome.resourceType,
        inputQuantity: txOutcome.inputQuantity,
        contribution: txOutcome.contributionValue,
        assetBalanceAfter: txOutcome.resourceType === 'gold'
          ? overview.availableAssets.gold
          : txOutcome.resourceType === 'relic'
            ? overview.availableAssets.relics
            : ((overview.availableAssets.fish as Record<string, number>)[fishRarity] ?? 0),
      },
      roundCompleted: txOutcome.roundCompleted,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/events/arcane-sacrifice/leaderboard', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const resourceType = String(q.resource ?? q.resourceType ?? 'gold');
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const [contribs, players] = await Promise.all([
      db.select().from(schema.arcaneSacrificeContributions).where(eq(schema.arcaneSacrificeContributions.resourceType, resourceType)),
      db.select().from(schema.players),
    ]);
    if (contribs.length === 0) {
      return { resourceType, items: [], currentPlayer: null, nextCursor: null, serverTime: new Date().toISOString() };
    }
    const pMap = new Map(players.map((p) => [p.id, p]));
    const { sorted } = aggregateArcaneContribs(contribs);
    const paged = paginateSlice(sorted, q.cursor, limit);
    const items = paged.items.map(([pid, stats], i) => ({
      rank: paged.offset + i + 1,
      contribution: stats.amount,
      reachedContributionAt: stats.lastAt.toISOString(),
      identity: formatSacrificeIdentity(pMap.get(pid)),
      isCurrentPlayer: pid === player.id,
    }));
    const myIdx = sorted.findIndex(([pid]) => pid === player.id);
    const currentPlayer = myIdx >= 0 ? {
      rank: myIdx + 1,
      contribution: sorted[myIdx]![1].amount,
      reachedContributionAt: sorted[myIdx]![1].lastAt.toISOString(),
      identity: formatSacrificeIdentity(pMap.get(player.id)),
      isCurrentPlayer: true,
    } : null;
    return {
      resourceType,
      items,
      currentPlayer,
      nextCursor: paged.nextCursor,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/events/arcane-sacrifice/rewards', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(30, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    const [rawRounds, players, contribRows] = await Promise.all([
      db.select().from(schema.arcaneSacrificeRounds).where(eq(schema.arcaneSacrificeRounds.status, 'completed')).orderBy(desc(schema.arcaneSacrificeRounds.completedAt), asc(schema.arcaneSacrificeRounds.id)).limit(limit + 1).offset(offset),
      db.select().from(schema.players),
      db.select().from(schema.arcaneSacrificeContributions),
    ]);
    const { items: rounds, nextCursor } = finalizePage(rawRounds, offset, limit);
    const pMap = new Map(players.map((p) => [p.id, p]));
    const contribsByRound = new Map<string, typeof contribRows>();
    for (const c of contribRows) {
      const list = contribsByRound.get(c.roundId) ?? [];
      list.push(c);
      contribsByRound.set(c.roundId, list);
    }

    const items = [];
    for (const r of rounds) {
      const roundContribs = contribsByRound.get(r.id) ?? [];
      const { sorted, totals } = aggregateArcaneContribs(roundContribs);
      let settlement = await loadArcaneRoundSettlement(r.id);
      if (!settlement && sorted.length > 0) {
        settlement = await settleArcaneRound(r.id);
      }
      const rankMap = new Map(sorted.map(([pid], idx) => [pid, idx + 1]));
      const partSet = new Set(settlement?.participationWinnerIds ?? []);
      const winners: any[] = [];
      const leaderId = settlement?.leaderWinnerId ?? sorted[0]?.[0] ?? null;
      if (leaderId && totals.has(leaderId)) {
        const lp = pMap.get(leaderId);
        const amount = totals.get(leaderId)!;
        if (lp) {
          winners.push({
            rank: rankMap.get(leaderId) ?? 1,
            isCurrentPlayer: leaderId === player.id,
            trophy: ARCANE_CHASER,
            participationMedal: partSet.has(leaderId) ? ARCANE_RESEARCHER : null,
            identity: formatSacrificeIdentity(lp),
            contribution: amount,
            shareBasisPoints: Math.min(10000, Math.round((amount / Math.max(1, Number(r.target))) * 10000)),
          });
        }
      }
      for (const rid of settlement?.randomWinnerIds ?? []) {
        const rp = pMap.get(rid);
        const amount = totals.get(rid) ?? 0;
        if (rp) {
          winners.push({
            rank: rankMap.get(rid) ?? 1,
            isCurrentPlayer: rid === player.id,
            trophy: ARCANE_CHASED,
            participationMedal: partSet.has(rid) ? ARCANE_RESEARCHER : null,
            identity: formatSacrificeIdentity(rp),
            contribution: amount,
            shareBasisPoints: Math.min(10000, Math.round((amount / Math.max(1, Number(r.target))) * 10000)),
          });
        }
      }
      items.push({
        roundId: r.id,
        id: r.id,
        activityDate: r.dayDate,
        dayDate: r.dayDate,
        roundNumber: r.roundNumber,
        resourceType: r.resourceType,
        target: Number(r.target),
        participantCount: sorted.length,
        completedAt: (r.completedAt ?? r.opensAt).toISOString(),
        settledAt: settlement?.settledAt ?? (r.completedAt ?? r.opensAt).toISOString(),
        winners,
        randomWinnerCount: settlement?.randomWinnerIds.length ?? 0,
      });
    }

    return {
      items,
      nextCursor,
      serverTime: new Date().toISOString(),
    };
  });

  // ============ GLOBAL NOTIFICATIONS ============
  app.get('/api/fishing/global-notifications/history', async (req, reply) => {
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    const category = String(q.category ?? 'arcane');
    const [players, fish, biomeRows] = await Promise.all([
      db.select().from(schema.players),
      db.select().from(schema.fish),
      db.select().from(schema.biomes),
    ]);
    const pMap = new Map(players.map((p) => [p.id, p]));
    const fishMap = new Map(fish.map((f) => [f.id, f]));
    const biomeMap = new Map(biomeRows.map((biome) => [biome.id, biome]));
    const fetchedRows = category === 'gift_box'
      ? await db.select().from(schema.globalNotifications)
        .where(eq(schema.globalNotifications.kind, 'arcane_surge_gift_box'))
        .orderBy(desc(schema.globalNotifications.startsAt), asc(schema.globalNotifications.id)).limit(limit + 1).offset(offset)
      : ['exotic', 'arcane'].includes(category)
        ? (await db.select({ notification: schema.globalNotifications })
          .from(schema.globalNotifications)
          .innerJoin(schema.fish, eq(schema.fish.id, schema.globalNotifications.fishId))
          .where(and(eq(schema.globalNotifications.kind, 'rare_catch'), eq(schema.fish.rarity, category)))
          .orderBy(desc(schema.globalNotifications.startsAt), asc(schema.globalNotifications.id)).limit(limit + 1).offset(offset))
          .map((row) => row.notification)
        : [];
    const { items: rawRows, nextCursor } = finalizePage(fetchedRows, offset, limit);
    return {
      items: rawRows.map((n) => {
        const p = pMap.get(n.playerId);
        const f = n.fishId ? fishMap.get(n.fishId) : null;
        return {
          id: n.id, kind: n.kind,
          startsAt: n.startsAt.toISOString(), endsAt: n.endsAt.toISOString(),
          identity: p ? { publicId: p.publicId, nickname: p.nickname, guildTag: null, level: p.level, avatar: { id: p.avatarId || 'moonfall-scout', name: p.avatarId || 'moonfall-scout', imagePath: `/api/avatars/${p.avatarId || 'moonfall-scout'}/image`, isActive: true }, equippedTitle: null, nameStyle: { mode: p.nameStyleMode ?? 'default', colors: p.nameStyleColors ?? [], angle: p.nameStyleAngle ?? undefined } } : null,
          fish: f ? { id: f.id, name: f.name, biomeId: f.biomeId, biomeName: biomeMap.get(f.biomeId)?.name ?? f.biomeId, rarity: f.rarity } : null,
          item: n.kind === 'arcane_surge_gift_box'
            ? { id: 'relic_fragment_gift_box', name: '遗物碎片礼盒', imagePath: '/items/relic-fragment-gift-box.webp' }
            : undefined,
          quantity: n.quantity,
          caughtAt: n.startsAt.toISOString(),
        };
      }),
      nextCursor,
    };
  });

  // ============ SPONSORSHIP ============
  app.get('/api/sponsorship/me', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const credits = await db.select().from(schema.sponsorshipCredits).where(eq(schema.sponsorshipCredits.playerId, player.id));
    const totalPoints = credits.reduce((sum, r) => sum + Number(r.points ?? 0), 0);
    return {
      points: totalPoints,
      totalPoints,
      redemptionEnabled: true,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/sponsorship/credits', async (req) => {
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 50)));
    const offset = parseOffsetCursor(q.cursor);
    const rawRows = await db.select().from(schema.sponsorshipCredits).orderBy(desc(schema.sponsorshipCredits.createdAt), asc(schema.sponsorshipCredits.id)).limit(limit + 1).offset(offset);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    const players = await db.select().from(schema.players);
    const pMap = new Map(players.map((p) => [p.id, p]));
    return {
      items: rows.map((r) => {
        const p = pMap.get(r.playerId);
        return { id: r.id, points: r.points, source: r.source, createdAt: r.createdAt.toISOString(), player: p ? { publicId: p.publicId, nickname: p.nickname, level: p.level } : null };
      }),
      nextCursor,
    };
  });

  const redeemCdkBatchHandler = async (req: any, reply: any) => {
    const authPlayer = await requireAuth(req, reply);
    const rawBody = (req.body ?? {}) as any;
    const parsed = z.object({
      codes: z.array(z.string().trim().min(1).max(32)).min(1).max(100),
      idempotencyKey: z.string().trim().min(1).max(128).optional(),
    }).parse({
      codes: rawBody.codes ?? [],
      idempotencyKey: rawBody.idempotencyKey,
    });

    const headerIdemp = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
    const idempotencyKey = (parsed.idempotencyKey || headerIdemp || '').slice(0, 128) || null;
    const zeroRewards = () => ({
      itemQuantity: 0,
      gold: 0,
      relics: 0,
      fragments: 0,
      chestQuantity: 0,
      dualRodEarlyAccessGranted: false,
    });

    return withPlayerLock(authPlayer.id, async (tx) => {
      const idempCacheKey = idempotencyKey
        ? `cdk-idemp:${crypto.createHash('sha256').update(`${authPlayer.id}:${idempotencyKey}`).digest('hex').slice(0, 48)}`
        : null;
      if (idempCacheKey) {
        const cached = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, idempCacheKey)))[0];
        if (cached?.value && typeof cached.value === 'object') {
          return cached.value;
        }
      }

      const redemptions: Array<{
        code: string;
        status: string;
        success: boolean;
        message: string;
        rewards: {
          itemQuantity: number;
          gold: number;
          relics: number;
          fragments: number;
          chestQuantity: number;
          dualRodEarlyAccessGranted: boolean;
        };
        globalBuff?: { queuePosition: number } | null;
      }> = [];
      let redeemedCount = 0;
      let invalidCount = 0;
      const seenInBatch = new Set<string>();
      const now = new Date();

      for (const rawCode of parsed.codes) {
        const code = rawCode.trim();
        if (seenInBatch.has(code)) {
          invalidCount += 1;
          redemptions.push({
            code,
            status: 'duplicate',
            success: false,
            message: '批次内重复兑换码。',
            rewards: zeroRewards(),
          });
          continue;
        }
        seenInBatch.add(code);

        const cdk = (await tx.select().from(schema.cdkCodes).where(eq(schema.cdkCodes.code, code)))[0];
        if (!cdk) {
          invalidCount += 1;
          redemptions.push({ code, status: 'invalid', success: false, message: '兑换码无效。', rewards: zeroRewards() });
          continue;
        }
        if (cdk.expiresAt && cdk.expiresAt <= now) {
          invalidCount += 1;
          redemptions.push({ code, status: 'expired', success: false, message: '兑换码已过期。', rewards: zeroRewards() });
          continue;
        }
        const rawAllowed = Array.isArray((cdk.payload as any)?.allowedPlayerPublicIds)
          ? ((cdk.payload as any).allowedPlayerPublicIds as unknown[]).map(Number).filter((n) => Number.isFinite(n) && n > 0)
          : [];
        if (rawAllowed.length > 0 && !rawAllowed.includes(Number(authPlayer.publicId))) {
          invalidCount += 1;
          redemptions.push({
            code,
            status: 'not_eligible',
            success: false,
            message: '该礼包码仅限指定玩家兑换。',
            rewards: zeroRewards(),
          });
          continue;
        }

        const already = (await tx.select().from(schema.cdkRedemptions).where(and(
          eq(schema.cdkRedemptions.code, code),
          eq(schema.cdkRedemptions.playerId, authPlayer.id),
        )))[0];
        if (already) {
          invalidCount += 1;
          redemptions.push({ code, status: 'already_redeemed', success: false, message: '已兑换过该礼包码。', rewards: zeroRewards() });
          continue;
        }

        const reserved = await tx.update(schema.cdkCodes)
          .set({ redemptions: sql`${schema.cdkCodes.redemptions} + 1` })
          .where(and(
            eq(schema.cdkCodes.code, code),
            sql`${schema.cdkCodes.redemptions} < ${schema.cdkCodes.maxRedemptions}`,
            sql`(${schema.cdkCodes.expiresAt} IS NULL OR ${schema.cdkCodes.expiresAt} > now())`,
          ))
          .returning();
        if (!reserved.length) {
          invalidCount += 1;
          redemptions.push({ code, status: 'exhausted', success: false, message: '兑换码已用完。', rewards: zeroRewards() });
          continue;
        }

        const insertedRedemption = await tx.insert(schema.cdkRedemptions)
          .values({ code, playerId: authPlayer.id })
          .onConflictDoNothing()
          .returning();
        if (!insertedRedemption.length) {
          await tx.update(schema.cdkCodes)
            .set({ redemptions: sql`GREATEST(0, ${schema.cdkCodes.redemptions} - 1)` })
            .where(eq(schema.cdkCodes.code, code));
          invalidCount += 1;
          redemptions.push({ code, status: 'already_redeemed', success: false, message: '已兑换过该礼包码。', rewards: zeroRewards() });
          continue;
        }

        const payload = (cdk.payload ?? {}) as any;
        const gold = Math.max(0, Number(payload.gold ?? 0));
        const relics = Math.max(0, Number(payload.relics ?? 0));
        const fragments = Math.max(0, Number(payload.fragments ?? 0));
        const itemQuantity = Math.max(0, Number(payload.itemQuantity ?? payload.giftBoxQuantity ?? 0));
        const chestId = typeof payload.chestId === 'string' && payload.chestId ? payload.chestId : null;
        const chestQuantity = chestId ? Math.max(1, Number(payload.chestQuantity ?? payload.quantity ?? 1)) : 0;
        const dualRodEarlyAccessGranted = Boolean(payload.dualRodEarlyAccess ?? payload.dualRodEarlyAccessGranted ?? false);

        if (gold > 0 || relics > 0 || fragments > 0) {
          await tx.update(schema.players).set({
            gold: sql`${schema.players.gold} + ${gold}`,
            relics: sql`${schema.players.relics} + ${relics}`,
            fragments: sql`${schema.players.fragments} + ${fragments}`,
          }).where(eq(schema.players.id, authPlayer.id));
        }

        if (chestId && chestQuantity > 0) {
          await tx.insert(schema.playerChests)
            .values({ playerId: authPlayer.id, chestId, quantity: chestQuantity })
            .onConflictDoUpdate({
              target: [schema.playerChests.playerId, schema.playerChests.chestId],
              set: { quantity: sql`${schema.playerChests.quantity} + ${chestQuantity}` },
            });
        }

        if (itemQuantity > 0) {
          const itemKey = `player-items:${authPlayer.id}`;
          const itemRow = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, itemKey)))[0];
          const prevItems = (itemRow?.value && typeof itemRow.value === 'object') ? { ...(itemRow.value as Record<string, number>) } : {};
          const itemId = typeof payload.itemId === 'string' && payload.itemId ? payload.itemId : 'relic-fragment-gift-box';
          prevItems[itemId] = Number(prevItems[itemId] ?? 0) + itemQuantity;
          await tx.insert(schema.globalSettings)
            .values({ key: itemKey, value: prevItems })
            .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: prevItems, updatedAt: new Date() } });
        }

        if (dualRodEarlyAccessGranted) {
          const earlyKey = `dualRodEarlyAccess:${authPlayer.id}`;
          const earlyVal = { granted: true, code, grantedAt: new Date().toISOString() };
          await tx.insert(schema.globalSettings)
            .values({ key: earlyKey, value: earlyVal })
            .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: earlyVal, updatedAt: new Date() } });
        }

        redeemedCount += 1;
        redemptions.push({
          code,
          status: 'redeemed',
          success: true,
          message: '兑换成功。',
          rewards: {
            itemQuantity,
            gold,
            relics,
            fragments,
            chestQuantity,
            dualRodEarlyAccessGranted,
          },
          globalBuff: null,
        });
      }

      const responsePayload = {
        redemptions,
        redeemedCount,
        invalidCount,
        results: redemptions,
        serverTime: new Date().toISOString(),
      };

      if (idempCacheKey) {
        await tx.insert(schema.globalSettings)
          .values({ key: idempCacheKey, value: responsePayload })
          .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: responsePayload, updatedAt: new Date() } });
      }

      return responsePayload;
    });
  };

  app.post('/api/sponsorship/cdks/redeem-batch', redeemCdkBatchHandler);
  app.get('/api/sponsorship/cdks/redeem-batch', redeemCdkBatchHandler);

  app.get('/api/fishing/custom-statistics/history', async (req, reply) => {
    return { items: [] };
  });
}

async function tournamentPublic(
  t: typeof schema.tournaments.$inferSelect,
  myRegs: any[],
  biomeMap: Map<string, any>,
  fishMap: Map<string, any>,
  eligible = true,
  playerLevel = 1,
  reincarnationRound = 0,
) {
  const configs = resolveGroupConfigs(t as any);
  const allRegs = await db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.tournamentId, t.id));
  const myReg = myRegs.find((r) => r.tournamentId === t.id);
  const myStats = myReg ? await db.select({
    fishId: schema.tournamentCatchEvents.fishId,
    quantity: sql<number>`sum(${schema.tournamentCatchEvents.quantity})::int`,
    points: sql<number>`sum(${schema.tournamentCatchEvents.points})::int`,
  }).from(schema.tournamentCatchEvents).where(and(
    eq(schema.tournamentCatchEvents.tournamentId, t.id),
    eq(schema.tournamentCatchEvents.playerId, myReg.playerId),
  )).groupBy(schema.tournamentCatchEvents.fishId) : [] as Array<{ fishId: string; quantity: number; points: number }>;
  const statsByFish = new Map(myStats.map((s) => [s.fishId, s]));
  const mapTargets = (raw: Array<{ fishId: string; rarity: string; pointsPerFish: number }>, includeStats: boolean) =>
    raw.map((tg) => {
      const s = includeStats ? statsByFish.get(tg.fishId) : undefined;
      return {
        score: Number(s?.points ?? 0),
        fishId: tg.fishId,
        rarity: tg.rarity,
        pointsPerFish: tg.pointsPerFish,
        caughtQuantity: Number(s?.quantity ?? 0),
        name: fishMap.get(tg.fishId)?.name ?? '',
      };
    });

  const dynamicGroupDefs = PERSONAL_GROUP_IDS
    .filter((id) => Boolean(configs[id]))
    .map((id) => ({ id, name: configs[id]?.name ?? PERSONAL_GROUP_NAMES[id] ?? id }));
  const groupDefs = dynamicGroupDefs.length > 0 ? dynamicGroupDefs : [
    { id: 'rookie', name: '新星组' },
    { id: 'wave', name: '逐浪组' },
    { id: 'tide', name: '听潮组' },
  ];
  const defaultGroupId = myReg?.groupId ?? (reincarnationRound === 0 && playerLevel < 2000 ? 'rookie' : 'wave');
  const groups = groupDefs.map((gd) => {
    const cfg = configs[gd.id];
    const gTargets = cfg?.targets ?? ((t.targets as Array<{ fishId: string; rarity: string; pointsPerFish: number }>) ?? []);
    return {
      id: gd.id,
      name: gd.name,
      biomeId: cfg?.biomeId ?? t.biomeId,
      registeredCount: allRegs.filter((r) => r.groupId === gd.id).length,
      targets: mapTargets(gTargets, !myReg || myReg.groupId === gd.id),
    };
  });
  const defaultBiomeId = configs[defaultGroupId]?.biomeId ?? t.biomeId;
  const targets = groups.find((g) => g.id === defaultGroupId)?.targets ?? mapTargets((t.targets as any[]) ?? [], true);
  const canOpen = t.status === 'scheduled' || t.status === 'active';
  return {
    id: t.id,
    type: t.type,
    sequence: t.sequence,
    status: t.status,
    biomeId: defaultBiomeId,
    biomeName: biomeMap.get(defaultBiomeId)?.name ?? '',
    startAt: t.startAt.toISOString(),
    endAt: t.endAt.toISOString(),
    registeredCount: allRegs.length,
    registeredGuildCount: allRegs.length,
    myGroupId: myReg?.groupId ?? null,
    defaultGroupId,
    score: Number(myReg?.score ?? 0),
    isRegistered: !!myReg,
    registered: !!myReg,
    entryStatus: myReg ? 'registered' : null,
    canRegister: canOpen && eligible && !myReg,
    targets,
    groups,
  };
}

async function guildTournamentPublic(
  t: typeof schema.tournaments.$inferSelect,
  myGuild: typeof schema.guildMembers.$inferSelect | undefined,
  biomeMap: Map<string, any>,
  fishMap: Map<string, any>,
) {
  const configs = resolveGroupConfigs(t as any);
  const allRegs = await db.select().from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.tournamentId, t.id));
  const myGuildRegs = myGuild ? allRegs.filter((r) => r.guildId === myGuild.guildId) : [];
  const myCatchRows = myGuild ? await db.select({
    groupId: schema.tournamentCatchEvents.groupId,
    fishId: schema.tournamentCatchEvents.fishId,
    quantity: sql<number>`sum(${schema.tournamentCatchEvents.quantity})::int`,
    points: sql<number>`sum(${schema.tournamentCatchEvents.points})::int`,
  }).from(schema.tournamentCatchEvents).where(and(
    eq(schema.tournamentCatchEvents.tournamentId, t.id),
    eq(schema.tournamentCatchEvents.guildId, myGuild.guildId),
    eq(schema.tournamentCatchEvents.playerId, myGuild.playerId),
  )).groupBy(schema.tournamentCatchEvents.groupId, schema.tournamentCatchEvents.fishId) : [];

  const sortedCfgs = Object.values(configs).sort((a, b) =>
    Number(a.biomeSlot ?? 1) - Number(b.biomeSlot ?? 1) || Number(a.groupSlot ?? 1) - Number(b.groupSlot ?? 1),
  );

  const groups = sortedCfgs.map((cfg) => {
    const reg = myGuildRegs.find((r) => (r.groupId ?? 'map-1-a') === cfg.id);
    const statsHere = myCatchRows.filter((s) => !s.groupId || s.groupId === cfg.id);
    const byFish = new Map(statsHere.map((s) => [s.fishId, s]));
    const memberContribution = statsHere.reduce((sum, s) => sum + Number(s.points ?? 0), 0);
    return {
      id: cfg.id,
      groupSlot: cfg.groupSlot ?? 1,
      biomeSlot: cfg.biomeSlot ?? 1,
      biomeId: cfg.biomeId,
      guildScore: Number(reg?.score ?? 0),
      registeredGuildCount: new Set(allRegs.filter((r) => (r.groupId ?? 'map-1-a') === cfg.id).map((r) => r.guildId).filter(Boolean)).size,
      memberContribution,
      targets: cfg.targets.map((tg) => {
        const s = byFish.get(tg.fishId);
        return {
          score: Number(s?.points ?? 0),
          fishId: tg.fishId,
          rarity: tg.rarity,
          pointsPerFish: tg.pointsPerFish,
          caughtQuantity: Number(s?.quantity ?? 0),
          name: fishMap.get(tg.fishId)?.name ?? '',
        };
      }),
    };
  });

  const primaryReg = myGuildRegs.find((r) => r.groupId?.endsWith('-a')) ?? myGuildRegs[0];
  const primaryGroup = groups.find((g) => g.id === (primaryReg?.groupId ?? 'map-1-a')) ?? groups[0];
  const assignedBiomeId = primaryGroup?.biomeId ?? t.biomeId;
  const distinctGuilds = new Set(allRegs.map((r) => r.guildId).filter(Boolean));
  const canOpen = t.status === 'scheduled' || t.status === 'active';

  return {
    id: t.id,
    type: t.type,
    sequence: t.sequence,
    status: t.status,
    biomeId: primaryGroup?.biomeId ?? t.biomeId,
    assignedBiomeId: myGuildRegs.length > 0 ? assignedBiomeId : null,
    biomeName: biomeMap.get(assignedBiomeId)?.name ?? '',
    startAt: t.startAt.toISOString(),
    endAt: t.endAt.toISOString(),
    registeredCount: distinctGuilds.size,
    registeredGuildCount: distinctGuilds.size,
    entryStatus: myGuildRegs.length > 0 ? 'registered' : null,
    canRegister: canOpen && !!myGuild && myGuild.role !== 'member' && myGuildRegs.length === 0,
    guildScore: primaryGroup?.guildScore ?? 0,
    guildRank: primaryReg?.rank ?? null,
    memberContribution: primaryGroup?.memberContribution ?? 0,
    targets: primaryGroup?.targets ?? [],
    groups,
  };
}

const ARCANE_CHASER = { type: 'arcane_chaser', name: '奥术追逐者', allStatBonus: 5 };
const ARCANE_CHASED = { type: 'arcane_chased', name: '被奥术追逐者', allStatBonus: 5 };
const ARCANE_RESEARCHER = { type: 'arcane_researcher', name: '奥术研究员', allStatBonus: 2 };

type ArcaneRoundSettlement = {
  roundId: string;
  settledAt: string;
  leaderWinnerId: string | null;
  randomWinnerIds: string[];
  participationWinnerIds: string[];
};

type ArcaneTrophyCounts = {
  arcane_chaser: number;
  arcane_chased: number;
  arcane_researcher: number;
};

function formatSacrificeIdentity(p: typeof schema.players.$inferSelect | undefined) {
  return {
    publicId: p?.publicId ?? 0,
    nickname: p?.nickname ?? '匿名钓手',
    guildTag: null,
    level: p?.level ?? 1,
    avatar: {
      id: p?.avatarId ?? 'default',
      name: p?.avatarId ?? 'default',
      imagePath: `/api/avatars/${p?.avatarId ?? 'default'}/image`,
      isActive: true,
    },
    equippedTitle: null,
    nameStyle: {
      mode: p?.nameStyleMode ?? 'default',
      colors: p?.nameStyleColors ?? [],
      angle: p?.nameStyleAngle ?? undefined,
    },
  };
}

function aggregateArcaneContribs(contribs: Array<typeof schema.arcaneSacrificeContributions.$inferSelect>) {
  const totals = new Map<string, number>();
  const agg = new Map<string, { amount: number; lastAt: Date }>();
  for (const c of contribs) {
    const prev = agg.get(c.playerId);
    const amt = Number(c.amount ?? 0);
    const ts = c.createdAt ?? new Date(0);
    if (!prev) {
      agg.set(c.playerId, { amount: amt, lastAt: ts });
    } else {
      prev.amount += amt;
      if (ts > prev.lastAt) prev.lastAt = ts;
    }
    totals.set(c.playerId, (totals.get(c.playerId) ?? 0) + amt);
  }
  const sorted = [...agg.entries()].sort((a, b) => {
    if (b[1].amount !== a[1].amount) return b[1].amount - a[1].amount;
    if (a[1].lastAt.getTime() !== b[1].lastAt.getTime()) return a[1].lastAt.getTime() - b[1].lastAt.getTime();
    return a[0].localeCompare(b[0]);
  });
  return { totals, sorted };
}

async function loadArcaneRoundSettlement(roundId: string): Promise<ArcaneRoundSettlement | null> {
  const key = `arcane-sacrifice-settlement:${roundId}`;
  const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, key)))[0];
  if (row?.value && typeof row.value === 'object') {
    return row.value as ArcaneRoundSettlement;
  }
  return null;
}

async function getPlayerArcaneTrophyCounts(playerId: string): Promise<ArcaneTrophyCounts> {
  const key = `arcane-trophies:${playerId}`;
  const [settingRow, trophyRows] = await Promise.all([
    db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, key)),
    db.select().from(schema.playerTrophies).where(eq(schema.playerTrophies.playerId, playerId)),
  ]);
  if (settingRow[0]?.value && typeof settingRow[0].value === 'object') {
    const v = settingRow[0].value as Record<string, unknown>;
    return {
      arcane_chaser: Math.max(0, Number(v.arcane_chaser ?? 0)),
      arcane_chased: Math.max(0, Number(v.arcane_chased ?? 0)),
      arcane_researcher: Math.max(0, Number(v.arcane_researcher ?? 0)),
    };
  }
  const counts: ArcaneTrophyCounts = { arcane_chaser: 0, arcane_chased: 0, arcane_researcher: 0 };
  for (const t of trophyRows) {
    if (t.trophyId in counts) counts[t.trophyId as keyof ArcaneTrophyCounts] += 1;
  }
  return counts;
}

async function settleArcaneRound(roundId: string): Promise<ArcaneRoundSettlement> {
  const existing = await loadArcaneRoundSettlement(roundId);
  if (existing) return existing;

  const [roundRows, contribs] = await Promise.all([
    db.select().from(schema.arcaneSacrificeRounds).where(eq(schema.arcaneSacrificeRounds.id, roundId)),
    db.select().from(schema.arcaneSacrificeContributions).where(eq(schema.arcaneSacrificeContributions.roundId, roundId)),
  ]);
  const round = roundRows[0];
  const { sorted } = aggregateArcaneContribs(contribs);
  const settledAt = (round?.completedAt ?? new Date()).toISOString();

  if (!round || sorted.length === 0) {
    const empty: ArcaneRoundSettlement = {
      roundId,
      settledAt,
      leaderWinnerId: null,
      randomWinnerIds: [],
      participationWinnerIds: [],
    };
    await db.insert(schema.globalSettings).values({ key: `arcane-sacrifice-settlement:${roundId}`, value: empty })
      .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: empty, updatedAt: new Date() } });
    return empty;
  }

  const target = Math.max(1, Number(round.target));
  const leaderWinnerId = sorted[0]![0];
  const randomCandidates = sorted
    .slice(1)
    .filter(([, stats]) => Math.round((stats.amount / target) * 10000) >= 100)
    .map(([pid]) => pid);

  const randomCount = randomCandidates.length <= 3
    ? randomCandidates.length
    : Math.max(3, Math.ceil(randomCandidates.length / 15));
  for (let i = randomCandidates.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [randomCandidates[i], randomCandidates[j]] = [randomCandidates[j]!, randomCandidates[i]!];
  }
  const randomWinnerIds = randomCandidates.slice(0, randomCount);

  const participationWinnerIds = sorted
    .filter(([pid, stats]) => pid === leaderWinnerId || Math.round((stats.amount / target) * 10000) >= 50)
    .map(([pid]) => pid);

  const settlement: ArcaneRoundSettlement = {
    roundId,
    settledAt,
    leaderWinnerId,
    randomWinnerIds,
    participationWinnerIds,
  };

  await db.insert(schema.globalSettings).values({ key: `arcane-sacrifice-settlement:${roundId}`, value: settlement })
    .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: settlement, updatedAt: new Date() } });

  const randomSet = new Set(randomWinnerIds);
  const partSet = new Set(participationWinnerIds);
  const recipients = new Set<string>([leaderWinnerId, ...randomWinnerIds, ...participationWinnerIds]);

  for (const pid of recipients) {
    const counts = await getPlayerArcaneTrophyCounts(pid);
    const trophyInserts: Array<{ playerId: string; trophyId: string }> = [];
    if (pid === leaderWinnerId) {
      counts.arcane_chaser += 1;
      trophyInserts.push({ playerId: pid, trophyId: 'arcane_chaser' });
    }
    if (randomSet.has(pid)) {
      counts.arcane_chased += 1;
      trophyInserts.push({ playerId: pid, trophyId: 'arcane_chased' });
    }
    if (partSet.has(pid)) {
      counts.arcane_researcher += 1;
      trophyInserts.push({ playerId: pid, trophyId: 'arcane_researcher' });
    }
    await db.insert(schema.globalSettings).values({ key: `arcane-trophies:${pid}`, value: counts })
      .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: counts, updatedAt: new Date() } });
    if (trophyInserts.length > 0) {
      await db.insert(schema.playerTrophies).values(trophyInserts).onConflictDoNothing();
    }
  }

  return settlement;
}

async function buildSacrificeOverview(playerId: string) {
  const today = chinaDate();
  const [rounds, contributions, inv, playerRow, trophyCounts] = await Promise.all([
    db.select().from(schema.arcaneSacrificeRounds).where(eq(schema.arcaneSacrificeRounds.dayDate, today)).orderBy(asc(schema.arcaneSacrificeRounds.roundNumber)),
    db.select().from(schema.arcaneSacrificeContributions).where(eq(schema.arcaneSacrificeContributions.playerId, playerId)),
    db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, playerId)),
    db.select().from(schema.players).where(eq(schema.players.id, playerId)),
    getPlayerArcaneTrophyCounts(playerId),
  ]);

  const completed = rounds.filter((r) => r.status === 'completed');
  const settlementByRound = new Map<string, ArcaneRoundSettlement>();
  for (const r of completed) {
    let settlement = await loadArcaneRoundSettlement(r.id);
    if (!settlement && Number(r.progress ?? 0) > 0) {
      settlement = await settleArcaneRound(r.id);
    }
    if (settlement) settlementByRound.set(r.id, settlement);
  }
  const current = rounds.find((r) => r.status === 'open') ?? null;
  const nextTypes = ['fish', 'gold', 'relic'];
  const surge = completed[completed.length - 1];

  const fish = await db.select().from(schema.fish);
  const fishMap = new Map(fish.map((f) => [f.id, f]));
  const fishAssets: Record<string, number> = {};
  for (const i of inv) {
    const def = fishMap.get(i.fishId);
    if (def && ['common', 'uncommon', 'fine', 'rare', 'epic'].includes(def.rarity)) {
      fishAssets[def.rarity] = (fishAssets[def.rarity] ?? 0) + i.quantity;
    }
  }

  const nextTargetMap: Record<string, number> = {
    fish: 4862900,
    gold: 185403000,
    relic: 12000,
  };
  const displayRounds: Array<any> = rounds.length > 0 ? (rounds.length > 2 ? rounds.slice(-2) : [...rounds]) : [1, 2].map((roundNumber) => ({
    id: `virtual_${today}_${roundNumber}`,
    dayDate: today,
    roundNumber,
    status: 'scheduled',
    cycleOrdinal: 0,
    resourceType: roundNumber === 1 ? 'fish' : 'gold',
    target: roundNumber === 1 ? 4862900 : 3000000,
    progress: 0,
    opensAt: new Date(Date.now() + (roundNumber - 1) * 4 * 3600000),
    completedAt: null,
    rewardSettlesAt: null,
    settledAt: null,
    effectEndsAt: null,
  }));
  if (displayRounds.length === 1) {
    const first = displayRounds[0];
    const nextOrdinal = Number(first.cycleOrdinal ?? 1) + 1;
    const nextType = nextTypes[(Math.max(0, nextTypes.indexOf(first.resourceType)) + 1) % nextTypes.length];
    const cooldownEnd = first.effectEndsAt
      ? new Date(first.effectEndsAt)
      : new Date((first.completedAt ? new Date(first.completedAt).getTime() : Date.now()) + 2 * 3600000);
    displayRounds.push({
      id: `virtual_${today}_2`,
      dayDate: today,
      roundNumber: Number(first.roundNumber ?? 1) + 1,
      status: first.status === 'completed' ? 'cooldown' : 'scheduled',
      cycleOrdinal: nextOrdinal,
      resourceType: nextType,
      target: nextTargetMap[nextType] ?? 3000000,
      progress: 0,
      opensAt: cooldownEnd,
      completedAt: null,
      rewardSettlesAt: null,
      settledAt: null,
      effectEndsAt: null,
    });
  }

  const playerContrib = contributions.filter((c) => c.roundId === current?.id);
  const todayRoundIds = new Set(rounds.map((r) => r.id));
  const todayContrib = { fish: 0, gold: 0, relic: 0 };
  for (const c of contributions) {
    if (!todayRoundIds.has(c.roundId)) continue;
    if (c.resourceType === 'fish') todayContrib.fish += c.amount;
    if (c.resourceType === 'gold') todayContrib.gold += c.amount;
    if (c.resourceType === 'relic') todayContrib.relic += c.amount;
  }

  const nextResourceType = current
    ? nextTypes[(Math.max(0, nextTypes.indexOf(current.resourceType)) + 1) % 3]
    : nextTypes[completed.length % 3];
  const leaderboard = await sacrificeLeaderboard(today, playerId);
  const totalStatBonus = trophyCounts.arcane_chaser * 5 + trophyCounts.arcane_chased * 5 + trophyCounts.arcane_researcher * 2;

  return {
    status: 'ready',
    serverTime: new Date().toISOString(),
    day: { date: today, startsAt: dayStart().toISOString(), endsAt: nextChinaMidnight().toISOString(), completedRounds: completed.length, isCarriedOver: false },
    rounds: displayRounds.map((r) => {
      const settlement = settlementByRound.get(r.id);
      const fallbackSettledAt = (r as any).settledAt?.toISOString?.() ?? (r.status === 'completed' ? r.completedAt?.toISOString() ?? null : null);
      return {
        roundNumber: r.roundNumber,
        status: r.status,
        cycleOrdinal: r.cycleOrdinal,
        resourceType: r.resourceType,
        target: r.target,
        progress: r.progress,
        remaining: Math.max(0, r.target - r.progress),
        opensAt: r.opensAt.toISOString(),
        completedAt: r.completedAt?.toISOString() ?? null,
        rewardSettlesAt: (r as any).rewardSettlesAt?.toISOString?.() ?? null,
        settledAt: settlement?.settledAt ?? fallbackSettledAt,
        effectEndsAt: r.effectEndsAt?.toISOString() ?? null,
      };
    }),
    currentRound: current ? {
      roundNumber: current.roundNumber,
      status: current.status,
      cycleOrdinal: current.cycleOrdinal,
      resourceType: current.resourceType,
      target: current.target,
      progress: current.progress,
      remaining: Math.max(0, current.target - current.progress),
      opensAt: current.opensAt.toISOString(),
      completedAt: current.completedAt?.toISOString() ?? null,
      rewardSettlesAt: null,
      settledAt: null,
      effectEndsAt: current.effectEndsAt?.toISOString() ?? null,
    } : null,
    nextResourceType,
    surge: surge && surge.effectEndsAt && surge.effectEndsAt > new Date()
      ? { isActive: true, startedAt: surge.completedAt?.toISOString(), endsAt: surge.effectEndsAt.toISOString(), nextBoundaryAt: surge.effectEndsAt.toISOString() }
      : { isActive: false, startedAt: null, endsAt: null, nextBoundaryAt: null },
    todayContributions: todayContrib,
    currentPlayerRoundContribution: current ? {
      contribution: playerContrib.reduce((s, c) => s + c.amount, 0),
      remaining: Math.max(0, current.target - playerContrib.reduce((s, c) => s + c.amount, 0)),
      limitBasisPoints: 10000,
    } : null,
    availableAssets: {
      gold: playerRow[0].gold,
      relics: playerRow[0].relics,
      fish: { common: fishAssets.common ?? 0, uncommon: fishAssets.uncommon ?? 0, fine: fishAssets.fine ?? 0, rare: fishAssets.rare ?? 0, epic: fishAssets.epic ?? 0 },
    },
    rewards: {
      leaderboardTrophy: ARCANE_CHASER,
      randomTrophy: ARCANE_CHASED,
      participationMedal: ARCANE_RESEARCHER,
      randomWinnerLimit: 3,
      randomGroupSize: 15,
      minimumRandomWinnerCount: 3,
      randomShareThresholdBasisPoints: 100,
      participationShareThresholdBasisPoints: 50,
      playerTrophies: { counts: trophyCounts, totalStatBonus },
    },
    rotationVersion: 'arcane-sacrifice-rotation-v1',
    targetFormulaVersion: 'arcane-sacrifice-target-v2',
    fishPoints: { common: 1, uncommon: 3, fine: 5, rare: 15, epic: 30 },
    todayLeaderboard: leaderboard,
    currentPlayerRank: leaderboard.find((e: any) => e.isCurrentPlayer)?.rank ?? null,
  };
}

async function sacrificeLeaderboard(today: string, currentPlayerId: string) {
  const round = (await db.select().from(schema.arcaneSacrificeRounds).where(and(
    eq(schema.arcaneSacrificeRounds.dayDate, today), eq(schema.arcaneSacrificeRounds.status, 'open'),
  )).orderBy(desc(schema.arcaneSacrificeRounds.roundNumber)).limit(1))[0];
  if (!round) return [];
  const [contribs, players] = await Promise.all([
    db.select().from(schema.arcaneSacrificeContributions).where(eq(schema.arcaneSacrificeContributions.roundId, round.id)),
    db.select().from(schema.players),
  ]);
  const pMap = new Map(players.map((p) => [p.id, p]));
  const { sorted } = aggregateArcaneContribs(contribs);
  return sorted.slice(0, 20).map(([pid, stats], i) => {
    const p = pMap.get(pid);
    return {
      rank: i + 1,
      contribution: stats.amount,
      reachedContributionAt: stats.lastAt.toISOString(),
      identity: formatSacrificeIdentity(p),
      isCurrentPlayer: pid === currentPlayerId,
    };
  });
}

function dayStart(): Date {
  const now = new Date();
  const china = new Date(now.getTime() + 8 * 3600 * 1000);
  return new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate(), 0, 0, 0) - 8 * 3600 * 1000);
}

function nextChinaMidnight(): Date {
  const now = new Date();
  const china = new Date(now.getTime() + 8 * 3600 * 1000);
  return new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate() + 1, 0, 0, 0) - 8 * 3600 * 1000);
}

const WEEKLY_SHOP_AVATARS = [
  { id: 'weekly_avatar_cloud_tide_courier', name: '云汐旅人', description: '永久解锁的原创头像。', price: 600000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000001' },
  { id: 'weekly_avatar_sunlit_reef_herald', name: '晴礁报潮者', description: '永久解锁的原创头像。', price: 600000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000004' },
  { id: 'weekly_avatar_reedwind_lantern_artisan', name: '苇风鱼灯师', description: '永久解锁的原创头像。', price: 600000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000007' },
  { id: 'weekly_avatar_prism_navigator', name: '棱流领航者', description: '永久解锁的高阶原创头像。', price: 1200000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000002' },
  { id: 'weekly_avatar_astral_tide_observer', name: '星汐观测者', description: '永久解锁的高阶原创头像。', price: 1200000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000005' },
  { id: 'weekly_avatar_stormtide_ranger', name: '雷潮巡弋者', description: '永久解锁的高阶原创头像。', price: 1200000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000008' },
  { id: 'weekly_avatar_celestial_sovereign', name: '星海潮冕', description: '永久解锁的最高阶典藏头像。', price: 2000000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000003' },
  { id: 'weekly_avatar_leviathan_oracle', name: '鲲潮神谕', description: '永久解锁的最高阶典藏头像。', price: 2000000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000006' },
  { id: 'weekly_avatar_solar_tide_archon', name: '曜潮执政官', description: '永久解锁的最高阶典藏头像。', price: 2000000, weeklyLimit: 1, avatarId: '14000000-0000-4000-8000-000000000009' },
];
const WEEKLY_SHOP_TITLES = [
  { id: 'weekly_title_cloud_tide_roamer', titleId: 'weekly_shop_cloud_tide_roamer', name: '云汐漫游者', description: '愿每一次出发都有潮声相伴。', price: 450000, style: { textColor: '#0B5E68', backgroundColor: '#E1F7F5', borderColor: '#49B4BE', borderEffect: 'tournament-tide' } },
  { id: 'weekly_title_deep_blue_dreamer', titleId: 'weekly_shop_deep_blue_dreamer', name: '深蓝异想家', description: '在无人抵达的水色里继续想象。', price: 900000, style: { textColor: '#DCEEFF', backgroundColor: '#0B2A50', borderColor: '#3D8EDB', borderEffect: 'tournament-abyss' } },
  { id: 'weekly_title_stellar_guide', titleId: 'weekly_shop_stellar_guide', name: '星海引路人', description: '以星光标记远方，以潮汐校准归途。', price: 1400000, style: { textColor: '#F6EEFF', backgroundColor: '#211747', borderColor: '#B48AFF', borderEffect: 'tournament-stellar' } },
  { id: 'weekly_title_all_tides_sovereign', titleId: 'weekly_shop_all_tides_sovereign', name: '万象潮主', description: '万千潮汐在此交汇，唯此名回应星海。', price: 2000000, style: { textColor: '#FFE8A3', backgroundColor: '#2E1D32', borderColor: '#F0BA4D', borderEffect: 'tournament-sovereign' } },
];
const WEEKLY_MASTERY_PRODUCTS = [
  ['common', '普通专精补给', 50000, 5, 1000], ['uncommon', '罕见专精补给', 100000, 3, 600],
  ['fine', '精良专精补给', 120000, 3, 300], ['rare', '稀有专精补给', 150000, 2, 90],
  ['epic', '史诗专精补给', 180000, 2, 24], ['legendary', '传说专精补给', 240000, 2, 8],
  ['mythic', '神话专精补给', 300000, 2, 3], ['exotic', '奇异专精补给', 600000, 2, 1],
  ['arcane', '奥秘专精补给', 1200000, 1, 1],
] as const;
const RARITY_NAMES: Record<string, string> = { common: '普通', uncommon: '罕见', fine: '精良', rare: '稀有', epic: '史诗', legendary: '传说', mythic: '神话', exotic: '奇异', arcane: '奥秘' };

function weeklyShopWindow() {
  const now = new Date();
  const china = new Date(now.getTime() + 8 * 3600_000);
  const day = (china.getUTCDay() + 6) % 7;
  const mondayUtc = Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate() - day) - 8 * 3600_000;
  return { weekStart: chinaDate(new Date(mondayUtc)), resetsAt: new Date(mondayUtc + 7 * 86400_000).toISOString() };
}

function weeklyShopSettingKey(playerId: string) {
  return `weekly-shop:${playerId}:${weeklyShopWindow().weekStart}`;
}

async function loadWeeklyShopPurchaseState(playerId: string) {
  const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, weeklyShopSettingKey(playerId))))[0];
  const value = row?.value as { spentPoints?: number; purchased?: Record<string, number> } | undefined;
  return { spentPoints: Number(value?.spentPoints ?? 0), purchased: value?.purchased ?? {} };
}

async function saveWeeklyShopPurchaseState(playerId: string, value: { spentPoints: number; purchased: Record<string, number> }) {
  const key = weeklyShopSettingKey(playerId);
  await db.insert(schema.globalSettings).values({ key, value }).onConflictDoUpdate({ target: schema.globalSettings.key, set: { value, updatedAt: new Date() } });
}

async function ensureWeeklyAvatars() {
  for (const item of WEEKLY_SHOP_AVATARS) {
    await db.insert(schema.avatars).values({ id: item.avatarId, name: item.name, imagePath: `/api/avatars/${item.avatarId}/image`, source: 'weekly', isActive: true, orderIndex: 100 })
      .onConflictDoNothing();
  }
}

async function ensureWeeklyTitles() {
  for (const item of WEEKLY_SHOP_TITLES) {
    await db.insert(schema.titles).values({ id: item.titleId, name: item.name, description: item.description, imagePath: '', textColor: item.style.textColor, backgroundColor: item.style.backgroundColor, borderColor: item.style.borderColor, borderEffect: null, isInternal: false })
      .onConflictDoNothing();
  }
}

async function weeklyShopState(playerId: string) {
  const player = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  if (!player) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
  await Promise.all([ensureWeeklyAvatars(), ensureWeeklyTitles()]);
  const [earnedRows, ownedAvatars, purchaseState, ownedTitles, targets, progressRows, fishRows] = await Promise.all([
    db.select({ earnedPoints: sql<string>`COALESCE(SUM(${schema.weeklyTournamentCatchEvents.points}), 0)::bigint` })
      .from(schema.weeklyTournamentCatchEvents)
      .where(eq(schema.weeklyTournamentCatchEvents.playerId, playerId)),
    db.select().from(schema.playerAvatars).where(eq(schema.playerAvatars.playerId, playerId)),
    loadWeeklyShopPurchaseState(playerId),
    db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `player-lighthouse-titles:${playerId}`)),
    db.select().from(schema.masteryTargets).orderBy(asc(schema.masteryTargets.biomeId), asc(schema.masteryTargets.levelIndex)),
    db.select().from(schema.playerMasteryProgress).where(eq(schema.playerMasteryProgress.playerId, playerId)),
    db.select().from(schema.fish),
  ]);
  const window = weeklyShopWindow();
  const earnedPoints = Number(earnedRows[0]?.earnedPoints ?? 0);
  const spentPoints = purchaseState.spentPoints;
  const availablePoints = Math.max(0, earnedPoints - spentPoints);
  const ownedAvatarIds = new Set(ownedAvatars.map((row) => row.avatarId));
  const ownedTitleIds = new Set(Array.isArray(ownedTitles[0]?.value) ? ownedTitles[0].value.filter((item): item is string => typeof item === 'string') : []);
  const progressMap = new Map(progressRows.map((row) => [row.targetId, row]));
  const fishMap = new Map(fishRows.map((row) => [row.id, row]));
  const biomeRows = await db.select().from(schema.biomes);
  const biomeMap = new Map(biomeRows.map((row) => [row.id, row]));
  const products: any[] = [];
  for (const item of WEEKLY_SHOP_AVATARS) {
    const isOwned = ownedAvatarIds.has(item.avatarId);
    const purchasedCount = purchaseState.purchased[item.id] ?? 0;
    const remainingLimit = Math.max(0, item.weeklyLimit - purchasedCount);
    products.push({
      id: item.id, name: item.name, description: item.description, price: item.price,
      weeklyLimit: item.weeklyLimit, purchasedCount, remainingLimit,
      availability: isOwned ? 'owned' : remainingLimit <= 0 ? 'sold_out' : availablePoints < item.price ? 'insufficient_points' : 'available',
      productType: 'avatar', avatar: { id: item.avatarId, name: item.name, imagePath: `/api/avatars/${item.avatarId}/image`, isActive: true }, isOwned,
    });
  }
  for (const item of WEEKLY_SHOP_TITLES) {
    const isOwned = ownedTitleIds.has(item.titleId);
    const purchasedCount = purchaseState.purchased[item.id] ?? 0;
    const remainingLimit = Math.max(0, 1 - purchasedCount);
    products.push({
      id: item.id, name: item.name, description: item.description, price: item.price,
      weeklyLimit: 1, purchasedCount, remainingLimit,
      availability: isOwned ? 'owned' : remainingLimit <= 0 ? 'sold_out' : availablePoints < item.price ? 'insufficient_points' : 'available',
      productType: 'title', title: { id: item.titleId, name: item.name, description: item.description, style: item.style }, isOwned,
    });
  }
  const relicPurchased = purchaseState.purchased.weekly_relic_bundle ?? 0;
  const relicRemaining = Math.max(0, 3 - relicPurchased);
  products.push({ id: 'weekly_relic_bundle', name: '遗物补给匣', description: '立即获得 300 遗物。', price: 100000, weeklyLimit: 3, purchasedCount: relicPurchased, remainingLimit: relicRemaining, availability: relicRemaining <= 0 ? 'limit_reached' : availablePoints >= 100000 ? 'available' : 'insufficient_points', productType: 'relics', rewardQuantity: 300 });
  const fragmentPurchased = purchaseState.purchased.weekly_fragment_bundle ?? 0;
  const fragmentRemaining = Math.max(0, 2 - fragmentPurchased);
  products.push({ id: 'weekly_fragment_bundle', name: '奥秘碎片匣', description: '立即获得 100 奥秘碎片。', price: 150000, weeklyLimit: 2, purchasedCount: fragmentPurchased, remainingLimit: fragmentRemaining, availability: fragmentRemaining <= 0 ? 'limit_reached' : availablePoints >= 150000 ? 'available' : 'insufficient_points', productType: 'fragments', rewardQuantity: 100 });
  for (const [rarity, name, price, limit, progressQuantity] of WEEKLY_MASTERY_PRODUCTS) {
    const id = `weekly_mastery_${rarity}`;
    const purchasedCount = purchaseState.purchased[id] ?? 0;
    const remainingLimit = Math.max(0, limit - purchasedCount);
    products.push({
      id, name, description: `为所选地图的当前${RARITY_NAMES[rarity]}专精目标增加进度。`, price,
      weeklyLimit: limit, purchasedCount, remainingLimit,
      availability: remainingLimit <= 0 ? 'limit_reached' : availablePoints < price ? 'insufficient_points' : 'available', productType: 'mastery',
      rarity, rarityName: RARITY_NAMES[rarity], progressQuantity,
    });
  }
  const seen = new Set<string>();
  const masteryTargets: any[] = [];
  for (const target of targets) {
    const key = `${target.biomeId}:${target.rarity}`;
    if (seen.has(key)) continue;
    const progress = progressMap.get(target.id);
    if ((progress?.completedLevel ?? 0) >= target.maxLevel) continue;
    seen.add(key);
    const fish = fishMap.get(target.fishId);
    if (!fish) continue;
    const contributedQuantity = Number(progress?.contributedQuantity ?? 0);
    masteryTargets.push({
      biomeId: target.biomeId, biomeName: biomeMap.get(target.biomeId)?.name ?? target.biomeId,
      rarity: target.rarity, rarityName: RARITY_NAMES[target.rarity] ?? target.rarity,
      targetLevel: (progress?.completedLevel ?? 0) + 1,
      fish: { id: fish.id, name: fish.name, imagePath: fish.imagePath },
      requiredQuantity: Number(target.requiredQuantity), contributedQuantity, remainingQuantity: Math.max(0, Number(target.requiredQuantity) - contributedQuantity),
    });
  }
  const previousEnd = new Date(Date.parse(window.resetsAt) - 7 * 86400_000).toISOString();
  const previousStart = new Date(Date.parse(previousEnd) - 7 * 86400_000).toISOString();
  return {
    state: 'open',
    source: { tournamentId: `weekly-shop-${window.weekStart}`, sequence: 0, startAt: previousStart, endAt: previousEnd, purchaseEndsAt: window.resetsAt, weeklyLimitResetsAt: window.resetsAt, earnedPoints, spentPoints, availablePoints },
    products,
    masteryTargets,
    hasPendingPoints: false,
    serverTime: new Date().toISOString(),
  };
}
