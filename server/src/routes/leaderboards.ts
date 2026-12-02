import { FastifyInstance } from 'fastify';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, asc, sql, desc } from 'drizzle-orm';
import { requireAuth } from '../services/auth.js';
import { AppError } from '../util/errors.js';
import { RARITY_ORDER, LEVEL_EXP_FORMULA } from '../constants.js';
import { loadPlayerContext } from '../services/playerState.js';
import { SYSTEM_ACCOUNT_EMAIL_DOMAIN } from '../services/officialFishBuyback.js';
import { chinaDate } from './auth.js';
import { loadLeaderboardExcluded } from '../services/leaderboardExclusion.js';

const nonSystemPlayerCond = sql`NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = ${schema.players.accountId} AND a.email LIKE ${'%' + SYSTEM_ACCOUNT_EMAIL_DOMAIN})`;

export const LEADERBOARD_CATEGORIES = [
  'level', 'gold_balance', 'relic_balance', 'fishing_gold', 'npc_fish_sold_gold', 'fishing_relics',
  'attribute:strength', 'attribute:intelligence', 'attribute:luck', 'attribute:endurance',
  'total_casts', 'online_casts', 'offline_casts', 'total_fish_caught', 'npc_fish_sold_quantity',
  'chests_dropped', 'gear_dropped', 'discovered_fish', 'arcane_max_dry_casts',
];

const PLAYER_STAT_CATEGORIES = [
  'level', 'gold_balance', 'relic_balance', 'fishing_gold', 'npc_fish_sold_gold', 'fishing_relics',
] as const;

const ATTRIBUTE_CATEGORIES = [
  'attribute:strength', 'attribute:intelligence', 'attribute:luck', 'attribute:endurance',
] as const;

const FISHING_STAT_CATEGORIES = [
  'total_casts', 'online_casts', 'offline_casts', 'total_fish_caught',
  'npc_fish_sold_quantity', 'chests_dropped', 'gear_dropped', 'discovered_fish', 'arcane_max_dry_casts',
] as const;

export async function validateLeaderboardCategory(category: string): Promise<void> {
  if (LEADERBOARD_CATEGORIES.includes(category)) return;
  if (category.startsWith('weather:')) {
    const weatherId = category.slice('weather:'.length);
    if (!weatherId) throw new AppError('INVALID_CATEGORY', '未知的排行榜分类。', 400);
    const row = (await db.select({ id: schema.weather.id }).from(schema.weather).where(eq(schema.weather.id, weatherId)))[0];
    if (!row) throw new AppError('INVALID_CATEGORY', '未知的天气排行榜分类。', 400);
    return;
  }
  if (category.startsWith('rarity:')) {
    const rarity = category.slice('rarity:'.length);
    if (!RARITY_ORDER.includes(rarity as any)) {
      throw new AppError('INVALID_CATEGORY', '未知的稀有度排行榜分类。', 400);
    }
    return;
  }
  throw new AppError('INVALID_CATEGORY', '未知的排行榜分类。', 400);
}

export async function registerLeaderboardsRoutes(app: FastifyInstance) {
  app.get('/api/leaderboards/dates', async () => {
    const today = chinaDate();
    const dates: string[] = [];
    for (let i = 0; i < 14; i++) {
      const d = new Date(Date.now() - i * 86400000);
      const p = (n: number) => String(n).padStart(2, '0');
      const china = new Date(d.getTime() + 8 * 3600 * 1000);
      dates.push(`${china.getUTCFullYear()}-${p(china.getUTCMonth() + 1)}-${p(china.getUTCDate())}`);
    }
    return { currentDate: today, dates, serverTime: new Date().toISOString() };
  });

  app.get('/api/leaderboards', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = req.query as any;
    const category = String(q.category ?? 'level');
    await validateLeaderboardCategory(category);

    const date = String(q.date ?? chinaDate());
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 50)));

    const isHistorical = date !== chinaDate();
    const snapshot = isHistorical
      ? (await db.select().from(schema.leaderboardSnapshots).where(and(
          eq(schema.leaderboardSnapshots.category, category), eq(schema.leaderboardSnapshots.date, date),
        )))[0]
      : null;

    let entries: Array<{ playerId: string; value: number; secondaryValue?: number }> = [];
    if (snapshot) {
      entries = snapshot.entries as any;
    } else {
      entries = await computeLeaderboard(category, Math.max(limit * 3, 200));
    }

    const excludedIds = await loadLeaderboardExcluded();
    if (excludedIds.size > 0) entries = entries.filter((e) => !excludedIds.has(e.playerId));

    const [players, avatars, titles, guildMembers, guilds] = await Promise.all([
      db.select().from(schema.players),
      db.select().from(schema.avatars),
      db.select().from(schema.titles),
      db.select().from(schema.guildMembers),
      db.select().from(schema.guilds),
    ]);
    const pMap = new Map(players.map((p) => [p.id, p]));
    const avatarMap = new Map(avatars.map((a) => [a.id, a]));
    const titleMap = new Map(titles.map((t) => [t.id, t]));
    const guildMap = new Map(guilds.map((g) => [g.id, g]));
    const guildTagByPlayer = new Map<string, string | null>();
    for (const gm of guildMembers) {
      const g = guildMap.get(gm.guildId);
      if (g && !guildTagByPlayer.has(gm.playerId)) guildTagByPlayer.set(gm.playerId, g.tag);
    }

    const identityOf = (pid: string) => {
      const p = pMap.get(pid);
      if (!p) return null;
      const avatar = avatarMap.get(p.avatarId);
      const title = p.equippedTitleId ? titleMap.get(p.equippedTitleId) : null;
      return {
        publicId: p.publicId,
        nickname: p.nickname,
        guildTag: guildTagByPlayer.get(pid) ?? null,
        level: p.level,
        avatar: avatar ? { id: avatar.id, name: avatar.name, imagePath: avatar.imagePath, isActive: true } : { id: p.avatarId || 'moonfall-scout', name: p.avatarId || 'moonfall-scout', imagePath: `/api/avatars/${p.avatarId || 'moonfall-scout'}/image`, isActive: true },
        equippedTitle: title ? {
          id: title.id,
          name: title.name,
          imagePath: title.imagePath,
          description: title.description,
          style: title.textColor ? { textColor: title.textColor, backgroundColor: title.backgroundColor, borderColor: title.borderColor, borderEffect: title.borderEffect } : undefined,
        } : null,
        nameStyle: { mode: p.nameStyleMode, colors: p.nameStyleColors ?? [], angle: p.nameStyleAngle ?? undefined },
      };
    };

    const top100 = entries.slice(0, limit).map((e, i) => ({
      category,
      value: Number(e.value ?? 0),
      rank: i + 1,
      secondaryValue: Number(e.secondaryValue ?? 0),
      position: i + 1,
      identity: identityOf(e.playerId),
      isCurrentPlayer: e.playerId === player.id,
    }));

    const myIndex = entries.findIndex((e) => e.playerId === player.id);
    return {
      status: 'ready',
      date,
      category,
      isHistorical,
      generatedAt: new Date().toISOString(),
      nextRefreshAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      entries: top100,
      currentPlayer: myIndex >= 0 ? {
        category,
        value: Number(entries[myIndex].value ?? 0),
        rank: myIndex + 1,
        secondaryValue: Number(entries[myIndex].secondaryValue ?? 0),
        position: myIndex + 1,
        identity: identityOf(player.id),
        isCurrentPlayer: true,
      } : {
        category,
        value: null,
        rank: null,
        isTop100: false,
        identity: identityOf(player.id),
        isCurrentPlayer: true,
      },
      serverTime: new Date().toISOString(),
    };
  });
}

export async function computeArcaneMaxDryCastsByPlayer(): Promise<Map<string, number>> {
  const runs = await db.select({
    playerId: schema.fishingRuns.playerId,
    results: schema.fishingRuns.results,
  }).from(schema.fishingRuns).orderBy(asc(schema.fishingRuns.startedAt), asc(schema.fishingRuns.id));

  const currentByPlayer = new Map<string, number>();
  const maxByPlayer = new Map<string, number>();

  for (const r of runs) {
    const arr = Array.isArray(r.results) ? (r.results as any[]) : [];
    if (!arr.length) continue;
    let cur = currentByPlayer.get(r.playerId) ?? 0;
    let max = maxByPlayer.get(r.playerId) ?? 0;
    for (const item of arr) {
      if (item?.kind === 'fish' && item?.rarity === 'arcane') {
        cur = 0;
      } else {
        cur += 1;
        if (cur > max) max = cur;
      }
    }
    currentByPlayer.set(r.playerId, cur);
    maxByPlayer.set(r.playerId, max);
  }
  return maxByPlayer;
}

type CachedPlayerTotalStat = { playerId: string; total: Record<'strength' | 'intelligence' | 'luck' | 'endurance', number> };
let allPlayerStatsCache: { expiresAt: number; data: CachedPlayerTotalStat[] } | null = null;
let allPlayerStatsInflight: Promise<CachedPlayerTotalStat[]> | null = null;

async function loadAllPlayerTotalStatsCached(): Promise<CachedPlayerTotalStat[]> {
  const now = Date.now();
  if (allPlayerStatsCache && allPlayerStatsCache.expiresAt > now) {
    return allPlayerStatsCache.data;
  }
  if (allPlayerStatsInflight) return allPlayerStatsInflight;
  allPlayerStatsInflight = (async () => {
    const allPlayers = await db.select({ id: schema.players.id }).from(schema.players).where(nonSystemPlayerCond);
    const out: CachedPlayerTotalStat[] = [];
    const CHUNK = 30;
    for (let i = 0; i < allPlayers.length; i += CHUNK) {
      const slice = allPlayers.slice(i, i + CHUNK);
      const batch = await Promise.all(
        slice.map(async (p) => {
          const ctx = await loadPlayerContext(p.id);
          return {
            playerId: p.id,
            total: {
              strength: Number(ctx.stats.total.strength ?? 0),
              intelligence: Number(ctx.stats.total.intelligence ?? 0),
              luck: Number(ctx.stats.total.luck ?? 0),
              endurance: Number(ctx.stats.total.endurance ?? 0),
            },
          };
        }),
      );
      out.push(...batch);
    }
    allPlayerStatsCache = { expiresAt: Date.now() + 60_000, data: out };
    return out;
  })().finally(() => {
    allPlayerStatsInflight = null;
  });
  return allPlayerStatsInflight;
}

export async function computeLeaderboard(category: string, limit: number): Promise<Array<{ playerId: string; value: number; secondaryValue?: number }>> {
  await validateLeaderboardCategory(category);

  if (category === 'level') {
    const rows = await db.select({
      playerId: schema.players.id,
      value: schema.players.level,
      secondaryValue: schema.players.experience,
    }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(schema.players.level), desc(schema.players.experience)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value), secondaryValue: Number(r.secondaryValue ?? 0) }));
  }
  if (category === 'gold_balance') {
    const rows = await db.select({ playerId: schema.players.id, value: schema.players.gold }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(schema.players.gold)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }
  if (category === 'relic_balance') {
    const rows = await db.select({ playerId: schema.players.id, value: schema.players.relics }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(schema.players.relics)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }
  if (category === 'fishing_gold') {
    const rows = await db.select({
      playerId: schema.players.id,
      value: sql<number>`(select coalesce(sum(batch_gold), 0) from fishing_runs fr where fr.player_id = players.id)::bigint`,
    }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(sql`(select coalesce(sum(batch_gold), 0) from fishing_runs fr where fr.player_id = players.id)`)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }
  if (category === 'npc_fish_sold_gold') {
    const rows = await db.select({ playerId: schema.players.id, value: schema.players.npcFishSoldGold }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(schema.players.npcFishSoldGold)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }
  if (category === 'fishing_relics') {
    const rows = await db.select({ playerId: schema.players.id, value: schema.players.totalRelicQuantity }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(schema.players.totalRelicQuantity)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }
  if (category.startsWith('attribute:')) {
    const attr = category.split(':')[1] as 'strength' | 'intelligence' | 'luck' | 'endurance';
    if (!['strength', 'intelligence', 'luck', 'endurance'].includes(attr)) {
      throw new AppError('INVALID_CATEGORY', '未知的属性排行榜分类。', 400);
    }
    const allStats = await loadAllPlayerTotalStatsCached();
    return allStats
      .map((entry) => ({ playerId: entry.playerId, value: Number(entry.total[attr] ?? 0) }))
      .sort((a, b) => b.value - a.value)
      .slice(0, limit);
  }
  if (category === 'total_casts') {
    const rows = await db.select({ playerId: schema.players.id, value: schema.players.totalCasts }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(schema.players.totalCasts)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }
  if (category === 'online_casts' || category === 'offline_casts') {
    const expr = category === 'online_casts'
      ? sql<number>`coalesce((select ps.online_casts from player_stats ps where ps.player_id = players.id), 0)::bigint`
      : sql<number>`coalesce((select ps.offline_casts from player_stats ps where ps.player_id = players.id), 0)::bigint`;
    const rows = await db.select({
      playerId: schema.players.id,
      value: expr,
    }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(expr)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }
  if (category === 'total_fish_caught') {
    const rows = await db.select({ playerId: schema.players.id, value: schema.players.totalFishCaught }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(schema.players.totalFishCaught)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }
  if (category === 'npc_fish_sold_quantity') {
    const rows = await db.select({ playerId: schema.players.id, value: schema.players.npcFishSoldQuantity }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(schema.players.npcFishSoldQuantity)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }
  if (category === 'chests_dropped') {
    const rows = await db.select({ playerId: schema.players.id, value: schema.players.totalChestsDropped }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(schema.players.totalChestsDropped)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }
  if (category === 'gear_dropped') {
    const rows = await db.select({ playerId: schema.players.id, value: schema.players.totalGearDropped }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(schema.players.totalGearDropped)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }
  if (category === 'discovered_fish') {
    const expr = sql<number>`(select count(*) from player_inventory_fish pif where pif.player_id = players.id and pif.total_caught > 0)::int`;
    const rows = await db.select({
      playerId: schema.players.id,
      value: expr,
    }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(expr)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }
  if (category === 'arcane_max_dry_casts') {
    const [players, dryMap] = await Promise.all([
      db.select({ id: schema.players.id }).from(schema.players).where(nonSystemPlayerCond),
      computeArcaneMaxDryCastsByPlayer(),
    ]);
    return players
      .map((p) => ({ playerId: p.id, value: dryMap.get(p.id) ?? 0 }))
      .sort((a, b) => b.value - a.value)
      .slice(0, limit);
  }
  if (category.startsWith('weather:')) {
    const weatherId = category.slice('weather:'.length);
    const expr = sql<number>`coalesce((select pwc.casts from player_weather_casts pwc where pwc.player_id = players.id and pwc.weather_id = ${weatherId}), 0)::bigint`;
    const rows = await db.select({
      playerId: schema.players.id,
      value: expr,
    }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(expr)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }
  if (category.startsWith('rarity:')) {
    const rarity = category.slice('rarity:'.length);
    const expr = sql<number>`coalesce((select sum(pif.total_caught) from player_inventory_fish pif inner join fish f on f.id = pif.fish_id where pif.player_id = players.id and f.rarity = ${rarity}), 0)::bigint`;
    const rows = await db.select({
      playerId: schema.players.id,
      value: expr,
    }).from(schema.players).where(nonSystemPlayerCond).orderBy(desc(expr)).limit(limit);
    return rows.map((r) => ({ playerId: r.playerId, value: Number(r.value) }));
  }

  throw new AppError('INVALID_CATEGORY', '未知的排行榜分类。', 400);
}

let rankingsBoardsCache: {
  builtAt: number;
  rankedAt: string;
  weatherCategories: string[];
  rarityCategories: string[];
  boards: Map<string, Array<{ playerId: string; value: number }>>;
} | null = null;
let rankingsBoardsInflight: Promise<{
  builtAt: number;
  rankedAt: string;
  weatherCategories: string[];
  rarityCategories: string[];
  boards: Map<string, Array<{ playerId: string; value: number }>>;
}> | null = null;

async function getCachedRankingsBoards() {
  const now = Date.now();
  if (rankingsBoardsCache && now - rankingsBoardsCache.builtAt < 60_000) {
    return rankingsBoardsCache;
  }
  if (rankingsBoardsInflight) {
    return rankingsBoardsInflight;
  }
  rankingsBoardsInflight = (async () => {
    const weatherDefs = await db.select().from(schema.weather).orderBy(asc(schema.weather.orderIndex));
    const weatherCategories = weatherDefs.map((w) => `weather:${w.id}`);
    const rarityCategories = RARITY_ORDER.map((r) => `rarity:${r}`);
    const allCategories = [
      ...PLAYER_STAT_CATEGORIES,
      ...ATTRIBUTE_CATEGORIES,
      ...FISHING_STAT_CATEGORIES,
      ...weatherCategories,
      ...rarityCategories,
    ];
    const boards = new Map<string, Array<{ playerId: string; value: number }>>();
    await Promise.all(
      allCategories.map(async (cat) => {
        const entries = await computeLeaderboard(cat, 1000);
        boards.set(cat, entries);
      }),
    );
    const built = {
      builtAt: Date.now(),
      rankedAt: new Date().toISOString(),
      weatherCategories,
      rarityCategories,
      boards,
    };
    rankingsBoardsCache = built;
    return built;
  })();
  try {
    return await rankingsBoardsInflight;
  } finally {
    rankingsBoardsInflight = null;
  }
}

export async function computePlayerRankings(playerId: string) {
  const [player, cached] = await Promise.all([
    db.select().from(schema.players).where(eq(schema.players.id, playerId)).then((r) => r[0]),
    getCachedRankingsBoards(),
  ]);
  if (!player) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);

  const { weatherCategories, rarityCategories, boards } = cached;

  const metricFor = (category: string) => {
    const list = boards.get(category) ?? [];
    const idx = list.findIndex((e) => e.playerId === playerId);
    const val = idx >= 0 ? Number(list[idx].value ?? 0) : 0;
    const alwaysRanked = category === 'level' || category.startsWith('attribute:');
    const rank = idx >= 0 && (alwaysRanked || val > 0) ? idx + 1 : null;
    if (category === 'level') {
      return {
        category,
        value: Number(player.level),
        rank: idx >= 0 ? idx + 1 : 1,
        currentExperience: Number(player.experience),
        experienceToNextLevel: LEVEL_EXP_FORMULA(player.level),
      };
    }
    return { category, value: val, rank };
  };

  return {
    status: 'ready' as const,
    rankedAt: new Date().toISOString(),
    playerStatistics: PLAYER_STAT_CATEGORIES.map(metricFor),
    attributes: ATTRIBUTE_CATEGORIES.map(metricFor),
    fishingStatistics: FISHING_STAT_CATEGORIES.map(metricFor),
    weatherStatistics: weatherCategories.map(metricFor),
    rarityStatistics: rarityCategories.map(metricFor),
  };
}
