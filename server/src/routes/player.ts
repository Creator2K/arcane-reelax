import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, sql, asc } from 'drizzle-orm';
import { requireAuth, requireAuthOrNull } from '../services/auth.js';
import { AppError } from '../util/errors.js';
import { loadPlayerContext } from '../services/playerState.js';
import { PERSONAL_MEDAL_BONUS, PERSONAL_MEDAL_STAT_CAP } from '../services/tournamentScoring.js';
import { buildSession } from './auth.js';
import { computePlayerRankings } from './leaderboards.js';
import { withPlayerLock } from '../services/playerLock.js';
import { isPlayerAllowedForMarket } from '../services/qqWhitelist.js';

export async function registerPlayerRoutes(app: FastifyInstance) {
  app.get('/api/players/:publicId', async (req, reply) => {
    const authPlayer = await requireAuthOrNull(req, reply);
    const publicId = Number((req.params as any).publicId);
    const player = (await db.select().from(schema.players).where(eq(schema.players.publicId, publicId)))[0];
    if (!player) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);

    const [avatar, title, guildMember, showcaseFish, showcaseAch, inventory, achDefs, allTitles] = await Promise.all([
      db.select().from(schema.avatars).where(eq(schema.avatars.id, player.avatarId)),
      player.equippedTitleId ? db.select().from(schema.titles).where(eq(schema.titles.id, player.equippedTitleId)) : Promise.resolve([]),
      db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)),
      db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, player.id)),
      db.select().from(schema.playerAchievements).where(eq(schema.playerAchievements.playerId, player.id)),
      db.select().from(schema.fish),
      db.select().from(schema.achievementDefinitions),
      db.select().from(schema.titles),
    ]);

    let guildTag: string | null = null;
    let guildName: string | null = null;
    if (guildMember[0]) {
      const g = (await db.select().from(schema.guilds).where(eq(schema.guilds.id, guildMember[0].guildId)))[0];
      guildTag = g?.tag ?? null;
      guildName = g?.name ?? null;
    }

    const fishDefMap = new Map(inventory.map((f) => [f.id, f]));
    const fishShowcase = (player.showcaseFishIds ?? []).map((id) => {
      const def = fishDefMap.get(id);
      const inv = showcaseFish.find((x) => x.fishId === id);
      return def ? { fishId: id, name: def.name, rarity: def.rarity, imagePath: def.imagePath, quantity: inv?.quantity ?? 0 } : null;
    }).filter(Boolean);

    const achDefMap = new Map(achDefs.map((d) => [d.id, d]));
    const titleObjMap = new Map(allTitles.map((t) => [t.id, t]));
    const showcasedAchievements = (player.achievementShowcaseIds ?? []).map((id) => {
      const rec = showcaseAch.find((a) => a.achievementId === id && a.status === 'claimed');
      const def = achDefMap.get(id);
      if (!rec || !def) return null;
      const t = def.titleId ? titleObjMap.get(def.titleId) : null;
      return {
        id: def.id,
        achievementId: def.id,
        name: def.name,
        description: def.description,
        claimedAt: (rec.claimedAt ?? player.createdAt).toISOString(),
        title: t ? {
          id: t.id,
          name: t.name,
          imagePath: t.imagePath,
          description: t.description,
          style: t.textColor ? {
            textColor: t.textColor,
            backgroundColor: t.backgroundColor,
            borderColor: t.borderColor,
            borderEffect: t.borderEffect,
          } : undefined,
        } : null,
      };
    }).filter((x): x is NonNullable<typeof x> => Boolean(x));

    const ctx = await loadPlayerContext(player.id);
    const currentBiome = (await db.select().from(schema.biomes).where(eq(schema.biomes.id, player.currentBiomeId)))[0];
    const rarityNames: Record<string, string> = {
      common: '普通', uncommon: '罕见', fine: '精良', rare: '稀有', epic: '史诗',
      legendary: '传说', mythic: '神话', exotic: '奇异', arcane: '奥秘',
    };
    const biomesAll = await db.select().from(schema.biomes);
    const biomeNameMap = new Map(biomesAll.map((b) => [b.id, b.name]));
    const [personalMedalRows, playerTrophyRows] = await Promise.all([
      db.select({ medalType: schema.playerTournamentMedals.medalType }).from(schema.playerTournamentMedals).where(eq(schema.playerTournamentMedals.playerId, player.id)),
      db.select({ trophyId: schema.playerTrophies.trophyId }).from(schema.playerTrophies).where(eq(schema.playerTrophies.playerId, player.id)),
    ]);
    const personalMedalDefs = [
      { type: 'diamond', bonusPerMedal: PERSONAL_MEDAL_BONUS.diamond },
      { type: 'platinum', bonusPerMedal: PERSONAL_MEDAL_BONUS.platinum },
      { type: 'gold', bonusPerMedal: PERSONAL_MEDAL_BONUS.gold },
      { type: 'silver', bonusPerMedal: PERSONAL_MEDAL_BONUS.silver },
      { type: 'bronze', bonusPerMedal: PERSONAL_MEDAL_BONUS.bronze },
      { type: 'participation', bonusPerMedal: PERSONAL_MEDAL_BONUS.participation },
    ];
    const personalMedalCounts: Record<string, number> = Object.fromEntries(personalMedalDefs.map((d) => [d.type, 0]));
    for (const m of personalMedalRows) personalMedalCounts[m.medalType] = (personalMedalCounts[m.medalType] ?? 0) + 1;
    const personalRawBonus = personalMedalDefs.reduce((sum, d) => sum + (personalMedalCounts[d.type] ?? 0) * d.bonusPerMedal, 0);
    const ownedTrophyIds = new Set(playerTrophyRows.map((r) => r.trophyId));
    const sacrificeTrophyDefs = [
      { type: 'arcane_chaser', name: '奥术追逐者', bonusPerTrophy: 5 },
      { type: 'arcane_chased', name: '被奥术追逐者', bonusPerTrophy: 5 },
      { type: 'arcane_researcher', name: '奥术研究员', bonusPerTrophy: 2 },
    ];

    return {
      identity: {
        publicId: player.publicId,
        nickname: player.nickname,
        guildTag,
        guildName,
        level: player.level,
        reincarnationRound: ctx.reincarnation?.round ?? 0,
        avatar: avatar[0] ? { id: avatar[0].id, name: avatar[0].name, imagePath: avatar[0].imagePath, isActive: true } : { id: player.avatarId || 'moonfall-scout', name: player.avatarId || 'moonfall-scout', imagePath: `/api/avatars/${player.avatarId || 'moonfall-scout'}/image`, isActive: true },
        equippedTitle: title[0] ? { id: title[0].id, name: title[0].name, imagePath: title[0].imagePath, description: title[0].description } : null,
        nameStyle: { mode: player.nameStyleMode, colors: player.nameStyleColors ?? [], angle: player.nameStyleAngle ?? undefined },
        equippedFishShowcaseId: player.equippedFishShowcaseId,
        fishShowcase,
        achievementShowcase: showcasedAchievements.map((a) => ({
          achievementId: a.id,
          id: a.id,
          name: a.name,
          description: a.description,
          claimedAt: a.claimedAt,
          title: a.title,
        })),
      },
      isSelf: authPlayer?.id === player.id,
      registeredAt: player.createdAt.toISOString(),
      currentBiome: currentBiome ? { id: currentBiome.id, name: currentBiome.name } : null,
      guild: guildTag ? { publicId: 0, name: guildName, tag: guildTag, nameStyle: { mode: 'default', colors: [] } } : null,
      medals: {
        personalTournament: {
          medals: personalMedalDefs.map((d) => ({ ...d, count: personalMedalCounts[d.type] ?? 0 })),
          rawStatBonus: personalRawBonus,
          statBonusCap: PERSONAL_MEDAL_STAT_CAP,
          totalStatBonus: Math.min(personalRawBonus, PERSONAL_MEDAL_STAT_CAP),
        },
        weeklyTournament: { medals: [
          { type: 'champion', count: 0, bonusPerMedal: 20 }, { type: 'runner_up', count: 0, bonusPerMedal: 18 },
          { type: 'third', count: 0, bonusPerMedal: 16 }, { type: 'fourth', count: 0, bonusPerMedal: 14 },
          { type: 'fifth', count: 0, bonusPerMedal: 12 }, { type: 'participation', count: 0, bonusPerMedal: 10 },
        ], rawStatBonus: 0, effectiveStatBonus: 0, statBonusCap: 1000 },
        arcaneSacrifice: {
          trophies: sacrificeTrophyDefs.map((d) => ({ ...d, count: ownedTrophyIds.has(d.type) ? 1 : 0 })),
          totalStatBonus: sacrificeTrophyDefs.filter((d) => ownedTrophyIds.has(d.type)).reduce((sum, d) => sum + d.bonusPerTrophy, 0),
        },
      },
      achievements: showcasedAchievements,
      fish: fishShowcase.map((item: any) => {
        const def = inventory.find((f) => f.id === item.fishId);
        const invRec = showcaseFish.find((x) => x.fishId === item.fishId);
        const bId = def?.biomeId ?? player.currentBiomeId;
        return {
          id: item.fishId,
          name: item.name,
          rarity: item.rarity,
          rarityName: rarityNames[item.rarity] ?? item.rarity,
          imagePath: item.imagePath,
          biomeId: bId,
          biomeName: biomeNameMap.get(bId) ?? currentBiome?.name ?? '',
          totalCaught: invRec?.totalCaught ?? item.quantity,
        };
      }),
      worldBossCollections: { registeredCount: 0, sets: [] },
      stats: ctx.stats,
      catches: {
        total: player.totalCasts,
        fish: player.totalFishCaught,
        discovered: showcaseFish.filter((f) => f.totalCaught > 0).length,
      },
      trophies: ctx.trophyIds,
      weeklyMedals: ctx.weeklyMedalIds,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/players/:publicId/statistics', async (req, reply) => {
    await requireAuthOrNull(req, reply);
    const publicId = Number((req.params as any).publicId);
    const player = (await db.select().from(schema.players).where(eq(schema.players.publicId, publicId)))[0];
    if (!player) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);

    const [stats, weatherCasts, inv, fishRows, runAgg, weatherDefs, rankings] = await Promise.all([
      db.select().from(schema.playerStats).where(eq(schema.playerStats.playerId, player.id)),
      db.select().from(schema.playerWeatherCasts).where(eq(schema.playerWeatherCasts.playerId, player.id)),
      db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, player.id)),
      db.select().from(schema.fish),
      db.select({
        fishingGold: sql<number>`coalesce(sum(${schema.fishingRuns.batchGold}), 0)::bigint`,
        fishingExperience: sql<number>`coalesce(sum(${schema.fishingRuns.batchExperience}), 0)::bigint`,
        batchRelics: sql<number>`coalesce(sum(${schema.fishingRuns.batchRelics}), 0)::bigint`,
      }).from(schema.fishingRuns).where(eq(schema.fishingRuns.playerId, player.id)),
      db.select().from(schema.weather).orderBy(schema.weather.orderIndex),
      computePlayerRankings(player.id),
    ]);
    const st = stats[0];
    const discovered = inv.filter((x) => x.totalCaught > 0).length;
    const fishingGold = Number(runAgg[0]?.fishingGold ?? 0);
    const fishingExperience = Number(runAgg[0]?.fishingExperience ?? 0);
    const relicDropCount = Math.max(Number(player.totalRelicDrops ?? 0), Number(runAgg[0]?.batchRelics ?? 0));

    const wMap = new Map(weatherCasts.map((x) => [x.weatherId, x.casts]));
    const fishRarityById = new Map(fishRows.map((f) => [f.id, f.rarity]));

    return {
      rankings,
      totals: {
        totalCasts: player.totalCasts,
        onlineCasts: st?.onlineCasts ?? 0,
        offlineCasts: st?.offlineCasts ?? 0,
        totalFishCaught: player.totalFishCaught,
        discoveredFish: discovered,
        totalFishDefinitions: fishRows.length,
        fishpediaPercentage: Math.round((discovered / Math.max(1, fishRows.length)) * 10000) / 100,
        fishingGold,
        fishingExperience,
        relicDropCount,
        relicQuantity: player.totalRelicQuantity,
        chestsDropped: player.totalChestsDropped,
        gearDropped: player.totalGearDropped,
        npcFishSoldQuantity: player.npcFishSoldQuantity,
        npcFishSoldGold: player.npcFishSoldGold,
        chestsOpened: player.totalChestsOpened,
        gearUpgrades: player.totalGearUpgrades,
      },
      weather: weatherDefs.map((w) => ({ weatherId: w.id, name: w.name, casts: wMap.get(w.id) ?? 0 })),
      rarities: ['common', 'uncommon', 'fine', 'rare', 'epic', 'legendary', 'mythic', 'exotic', 'arcane'].map((r) => ({
        rarity: r,
        name: ({ common: '普通', uncommon: '罕见', fine: '精良', rare: '稀有', epic: '史诗', legendary: '传说', mythic: '神话', exotic: '奇异', arcane: '奥秘' } as Record<string, string>)[r],
        fishCaught: inv.filter((x) => x.totalCaught > 0 && fishRarityById.get(x.fishId) === r).reduce((sum, x) => sum + x.totalCaught, 0),
      })),
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/player-profile/settings', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return playerProfileSettings(player.id);
  });

  app.put('/api/player-profile/nickname', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);
    const nickname = z.string().trim().min(2).max(24).parse((req.body as any)?.nickname);

    const updated = await withPlayerLock(authPlayer.id, async (tx) => {
      const taken = await tx.select().from(schema.players).where(eq(schema.players.nickname, nickname));
      if (taken.length && taken[0].id !== authPlayer.id) throw new AppError('NICKNAME_TAKEN', '该角色名已被使用。');

      const renameKey = `player-rename-count:${authPlayer.id}`;
      const renameRow = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, renameKey)))[0];
      const usedCount = Number(renameRow?.value ?? 0);
      const renameCost = usedCount < 1 ? 0 : 750;

      const [row] = renameCost > 0
        ? await tx.update(schema.players).set({
            nickname,
            relics: sql`${schema.players.relics} - ${renameCost}`,
          }).where(and(eq(schema.players.id, authPlayer.id), sql`${schema.players.relics} >= ${renameCost}`)).returning()
        : await tx.update(schema.players).set({ nickname }).where(eq(schema.players.id, authPlayer.id)).returning();
      if (!row) throw new AppError('INSUFFICIENT_RELICS', '遗物不足，无法修改角色名。');

      await tx.insert(schema.globalSettings)
        .values({ key: renameKey, value: usedCount + 1 })
        .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: usedCount + 1, updatedAt: new Date() } });
      return row;
    });

    const session = await buildSession(updated);
    return {
      identity: session.publicIdentity,
      player: session.player,
      nextRenameCost: 750,
      relics: session.player.relics,
      serverTime: session.serverTime,
    };
  });

  app.put('/api/player-profile/avatar', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const avatarId = String((req.body as any)?.avatarId ?? '');
    const avatar = (await db.select().from(schema.avatars).where(eq(schema.avatars.id, avatarId)))[0];
    if (!avatar) throw new AppError('AVATAR_NOT_FOUND', '头像不存在。');
    if (avatar.source !== 'base') {
      const owned = await db.select().from(schema.playerAvatars).where(and(eq(schema.playerAvatars.playerId, player.id), eq(schema.playerAvatars.avatarId, avatarId)));
      if (!owned.length) throw new AppError('AVATAR_NOT_OWNED', '尚未解锁该头像。');
    }
    await db.update(schema.players).set({ avatarId }).where(eq(schema.players.id, player.id));
    return { identity: await publicIdentity(player.id), serverTime: new Date().toISOString() };
  });

  app.put('/api/player/equipped-title', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const titleId = (req.body as any)?.titleId ?? null;
    if (titleId) {
      const titlesState = await playerTitles(player.id);
      const title = titlesState.titles.find((item: any) => item.id === titleId);
      if (!title) throw new AppError('TITLE_NOT_FOUND', '称号不存在。');
      if (!title.isUnlocked) throw new AppError('TITLE_LOCKED', '尚未解锁该称号。');
    }
    await db.update(schema.players).set({ equippedTitleId: titleId ?? null }).where(eq(schema.players.id, player.id));
    return { ...await playerTitles(player.id), publicIdentity: await publicIdentity(player.id), serverTime: new Date().toISOString() };
  });

  app.put('/api/player-profile/name-style', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);
    const body = z.object({
      mode: z.enum(['default', 'solid', 'gradient']),
      color: z.string().optional(),
      colors: z.array(z.string()).min(2).max(4).optional(),
      angle: z.number().optional(),
    }).parse(req.body as any);
    const cost = body.mode === 'gradient'
      ? 2500 + Math.max(0, (body.colors?.length ?? 2) - 2) * 500
      : body.mode === 'solid' ? 1500 : 0;

    const updated = await withPlayerLock(authPlayer.id, async (tx) => {
      const [row] = await tx.update(schema.players).set({
        relics: sql`${schema.players.relics} - ${cost}`,
        nameStyleMode: body.mode,
        nameStyleColors: body.mode === 'default' ? [] : body.mode === 'gradient' ? (body.colors ?? []) : body.color ? [body.color] : [],
        nameStyleAngle: body.mode === 'gradient' ? (body.angle ?? 180) : null,
      }).where(and(eq(schema.players.id, authPlayer.id), sql`${schema.players.relics} >= ${cost}`)).returning();
      if (!row) throw new AppError('INSUFFICIENT_RELICS', '遗物不足。');
      return row;
    });

    const session = await buildSession(updated);
    const nextRenameCost = await getNextRenameCost(updated.id);
    return { identity: session.publicIdentity, player: session.player, nextRenameCost, relics: session.player.relics, serverTime: session.serverTime };
  });

  app.put('/api/player-profile/fish-showcase', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ fishIds: z.array(z.string()).max(6) }).parse(req.body as any);
    const uniqueFishIds = [...new Set(body.fishIds)];
    const owned = await db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, player.id));
    const ownedIds = new Set(owned.filter((row) => row.totalCaught > 0).map((row) => row.fishId));
    if (uniqueFishIds.some((id) => !ownedIds.has(id))) throw new AppError('FISH_NOT_OWNED', '只能展示已钓获的鱼。');
    await db.update(schema.players).set({ showcaseFishIds: uniqueFishIds }).where(eq(schema.players.id, player.id));
    const settings = await playerProfileSettings(player.id);
    const selectedMap = new Map(settings.fish.map((f) => [f.id, f]));
    return {
      fishShowcase: uniqueFishIds,
      fish: uniqueFishIds.map((id) => selectedMap.get(id)).filter(Boolean),
      serverTime: new Date().toISOString(),
    };
  });

  app.put('/api/player-profile/achievement-showcase', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const achievementIds = z.array(z.string()).max(6).parse((req.body as any)?.achievementIds ?? []);
    const uniqueIds = [...new Set(achievementIds)];
    const claimed = await db.select().from(schema.playerAchievements).where(and(
      eq(schema.playerAchievements.playerId, player.id),
      eq(schema.playerAchievements.status, 'claimed'),
    ));
    const claimedIds = new Set(claimed.map((row) => row.achievementId));
    if (uniqueIds.some((id) => !claimedIds.has(id))) throw new AppError('ACHIEVEMENT_NOT_CLAIMED', '只能展示已领取的成就。');
    await db.update(schema.players).set({ achievementShowcaseIds: uniqueIds }).where(eq(schema.players.id, player.id));
    const settings = await playerProfileSettings(player.id);
    const achMap = new Map(settings.achievements.map((a) => [a.id, a]));
    return {
      achievementShowcase: uniqueIds,
      achievements: uniqueIds.map((id) => achMap.get(id)).filter(Boolean),
      serverTime: new Date().toISOString(),
    };
  });

  app.put('/api/player-profile/settings', async (req, reply) => {
    const player = await requireAuth(req, reply);
    void player;
    return { success: true };
  });

  app.post('/api/player/stats/allocate', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const allocationSchema = z.object({
      strength: z.number().int().min(0).max(1_000_000),
      intelligence: z.number().int().min(0).max(1_000_000),
      luck: z.number().int().min(0).max(1_000_000),
      endurance: z.number().int().min(0).max(1_000_000),
    });
    const allocation = allocationSchema.parse(req.body as any);
    const total = allocation.strength + allocation.intelligence + allocation.luck + allocation.endurance;
    if (total === 0) {
      const session = await buildSession(player);
      return { player: session.player, serverTime: session.serverTime };
    }

    const updated = await withPlayerLock(player.id, async (tx) => {
      const [row] = await tx.update(schema.players).set({
        baseStrength: sql`${schema.players.baseStrength} + ${allocation.strength}`,
        baseIntelligence: sql`${schema.players.baseIntelligence} + ${allocation.intelligence}`,
        baseLuck: sql`${schema.players.baseLuck} + ${allocation.luck}`,
        baseEndurance: sql`${schema.players.baseEndurance} + ${allocation.endurance}`,
        unspentStatPoints: sql`${schema.players.unspentStatPoints} - ${total}`,
      }).where(and(eq(schema.players.id, player.id), sql`${schema.players.unspentStatPoints} >= ${total}`)).returning();
      if (!row) throw new AppError('INSUFFICIENT_STAT_POINTS', '属性点不足。');
      return row;
    });

    const session = await buildSession(updated);
    return { player: session.player, serverTime: session.serverTime };
  });

  app.post('/api/player/stats/reset', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);
    const meta = (await db.select().from(schema.contentMeta))[0];
    const cost = meta?.statResetCostGold ?? 10000;

    const updated = await withPlayerLock(authPlayer.id, async (tx) => {
      const p = (await tx.select().from(schema.players).where(eq(schema.players.id, authPlayer.id)))[0];
      if (!p) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
      const allocated = (p.baseStrength + p.baseIntelligence + p.baseLuck + p.baseEndurance) - 100;
      const [row] = await tx.update(schema.players).set({
        gold: sql`${schema.players.gold} - ${cost}`,
        baseStrength: 0,
        baseIntelligence: 0,
        baseLuck: 0,
        baseEndurance: 100,
        unspentStatPoints: sql`${schema.players.unspentStatPoints} + ${Math.max(0, allocated)}`,
      }).where(and(eq(schema.players.id, authPlayer.id), sql`${schema.players.gold} >= ${cost}`)).returning();
      if (!row) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      return row;
    });

    const session = await buildSession(updated);
    return { player: session.player, serverTime: session.serverTime };
  });

  app.post('/api/player/gold-penalty/acknowledge', async (req, reply) => {
    const player = await requireAuth(req, reply);
    // 安全修复：忽略客户端上报的数值，只允许确认服务端记录的真实罚款额
    const total = player.goldPenaltyTotal;
    await db.update(schema.players).set({ acknowledgedGoldPenaltyTotal: total }).where(eq(schema.players.id, player.id));
    return { goldPenaltyTotal: total, acknowledgedGoldPenaltyTotal: total, serverTime: new Date().toISOString() };
  });

  app.get('/api/player/titles', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return playerTitles(player.id);
  });

  app.get('/api/account', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const account = (await db.select().from(schema.accounts).where(eq(schema.accounts.id, player.accountId)))[0];
    const qqAllowed = await isPlayerAllowedForMarket(player.accountId);
    return {
      email: account.email,
      emailVerified: qqAllowed,
      emailVerifiedAt: qqAllowed ? account.createdAt.toISOString() : null,
      serverTime: new Date().toISOString(),
    };
  });
}

async function playerTitles(playerId: string) {
  const [achievements, titles, playerAch, player, lighthouseSetting] = await Promise.all([
    db.select().from(schema.achievementDefinitions),
    db.select().from(schema.titles).orderBy(asc(schema.titles.orderIndex)),
    db.select().from(schema.playerAchievements).where(eq(schema.playerAchievements.playerId, playerId)),
    db.select().from(schema.players).where(eq(schema.players.id, playerId)),
    db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `player-lighthouse-titles:${playerId}`)),
  ]);
  const achMap = new Map(playerAch.map((a) => [a.achievementId, a]));
  const unlocked = new Set<string>();
  for (const achievement of achievements) {
    if (achievement.titleId && achMap.get(achievement.id)?.status === 'claimed') unlocked.add(achievement.titleId);
  }
  if (Array.isArray(lighthouseSetting[0]?.value)) {
    for (const id of lighthouseSetting[0].value) if (typeof id === 'string') unlocked.add(id);
  }
  return {
    titles: titles.map((title) => ({
      id: title.id,
      name: title.name,
      description: title.description,
      imagePath: title.imagePath,
      textColor: title.textColor,
      backgroundColor: title.backgroundColor,
      borderColor: title.borderColor,
      borderEffect: title.borderEffect,
      isUnlocked: unlocked.has(title.id) || title.isInternal,
      isEquipped: player[0]?.equippedTitleId === title.id,
    })),
    equippedTitle: player[0]?.equippedTitleId ? titles.find((t) => t.id === player[0].equippedTitleId) ?? null : null,
    serverTime: new Date().toISOString(),
  };
}

async function playerProfileSettings(playerId: string) {
  const player = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  const [identity, allAvatars, playerAvatars, titleState, progress, definitions, inventory, fishDefinitions, biomes, allTitles] = await Promise.all([
    publicIdentity(playerId),
    db.select().from(schema.avatars).where(eq(schema.avatars.isActive, true)).orderBy(asc(schema.avatars.orderIndex)),
    db.select().from(schema.playerAvatars).where(eq(schema.playerAvatars.playerId, playerId)),
    playerTitles(playerId),
    db.select().from(schema.playerAchievements).where(eq(schema.playerAchievements.playerId, playerId)),
    db.select().from(schema.achievementDefinitions).orderBy(asc(schema.achievementDefinitions.orderIndex)),
    db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, playerId)),
    db.select().from(schema.fish),
    db.select().from(schema.biomes),
    db.select().from(schema.titles),
  ]);
  const ownedAvatarIds = new Set(playerAvatars.map((item) => item.avatarId));
  const avatars = allAvatars
    .filter((avatar) => avatar.source === 'base' || ownedAvatarIds.has(avatar.id))
    .map((avatar) => ({ id: avatar.id, name: avatar.name, imagePath: avatar.imagePath, source: avatar.source }));
  const titleObjMap = new Map(allTitles.map((title) => [title.id, title]));
  const progressMap = new Map(progress.filter((row) => row.status === 'claimed').map((row) => [row.achievementId, row]));
  const achievements = definitions
    .filter((definition) => progressMap.has(definition.id))
    .map((definition) => {
      const rec = progressMap.get(definition.id);
      const t = definition.titleId ? titleObjMap.get(definition.titleId) : null;
      return {
        id: definition.id,
        name: definition.name,
        description: definition.description,
        claimedAt: (rec?.claimedAt ?? player.createdAt).toISOString(),
        title: t ? {
          id: t.id,
          name: t.name,
          imagePath: t.imagePath,
          description: t.description,
          style: t.textColor ? {
            textColor: t.textColor,
            backgroundColor: t.backgroundColor,
            borderColor: t.borderColor,
            borderEffect: t.borderEffect,
          } : undefined,
        } : null,
        isSelected: (player.achievementShowcaseIds ?? []).includes(definition.id),
      };
    });
  const fishDefMap = new Map(fishDefinitions.map((fish) => [fish.id, fish]));
  const biomeMap = new Map(biomes.map((biome) => [biome.id, biome.name]));
  const rarityNames: Record<string, string> = {
    common: '普通', uncommon: '罕见', fine: '精良', rare: '稀有', epic: '史诗',
    legendary: '传说', mythic: '神话', exotic: '奇异', arcane: '奥秘',
  };
  const showcasedFishIds = player.showcaseFishIds ?? [];
  const fish = inventory
    .filter((row) => row.totalCaught > 0)
    .map((row) => {
      const definition = fishDefMap.get(row.fishId);
      return {
        id: row.fishId,
        name: definition?.name ?? row.fishId,
        biomeId: definition?.biomeId ?? null,
        biomeName: definition ? biomeMap.get(definition.biomeId) ?? '' : '',
        rarity: definition?.rarity ?? 'common',
        rarityName: rarityNames[definition?.rarity ?? 'common'] ?? definition?.rarity ?? '普通',
        totalCaught: row.totalCaught,
        imagePath: definition?.imagePath ?? '',
        isSelected: showcasedFishIds.includes(row.fishId),
      };
    });
  return {
    identity,
    avatars,
    titles: titleState.titles,
    achievements,
    fish,
    nextRenameCost: await getNextRenameCost(player.id),
    relics: player.relics,
    nameStyle: identity.nameStyle,
    achievementShowcase: player.achievementShowcaseIds ?? [],
    fishShowcase: showcasedFishIds,
    serverTime: new Date().toISOString(),
  };
}

async function getNextRenameCost(playerId: string): Promise<number> {
  const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `player-rename-count:${playerId}`)))[0];
  return Number(row?.value ?? 0) < 1 ? 0 : 750;
}

async function publicIdentity(playerId: string) {
  const player = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  const [avatar, title] = await Promise.all([
    db.select().from(schema.avatars).where(eq(schema.avatars.id, player.avatarId)),
    player.equippedTitleId ? db.select().from(schema.titles).where(eq(schema.titles.id, player.equippedTitleId)) : Promise.resolve([]),
  ]);
  return {
    publicId: player.publicId,
    nickname: player.nickname,
    guildTag: null,
    level: player.level,
    avatar: avatar[0] ? { id: avatar[0].id, name: avatar[0].name, imagePath: avatar[0].imagePath, isActive: true } : { id: player.avatarId || 'moonfall-scout', name: player.avatarId || 'moonfall-scout', imagePath: `/api/avatars/${player.avatarId || 'moonfall-scout'}/image`, isActive: true },
    equippedTitle: title[0] ? { id: title[0].id, name: title[0].name, imagePath: title[0].imagePath, description: title[0].description } : null,
    nameStyle: { mode: player.nameStyleMode, colors: player.nameStyleColors ?? [], angle: player.nameStyleAngle ?? undefined },
  };
}
