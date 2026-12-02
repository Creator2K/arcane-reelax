import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, sql, asc } from 'drizzle-orm';
import { requireAuth } from '../services/auth.js';
import { buildSession } from './auth.js';
import { AppError } from '../util/errors.js';
import { QUEST_REROLL_COST } from '../constants.js';
import { withPlayerLock } from '../services/playerLock.js';
import { ensureQuestsTx, isArcaneSurgeActive, periodInfoFor, pickDistinctQuests, questSignature, QuestPeriod } from '../services/quests.js';
import { computeMasteryBonusBasisPoints, ensureNextMasteryTarget, recomputePlayerBiomeMastery } from '../services/mastery.js';
import { syncAchievementProgress } from '../services/achievements.js';

let achViewStaticCache: { loadedAt: number; defs: (typeof schema.achievementDefinitions.$inferSelect)[]; titles: (typeof schema.titles.$inferSelect)[] } | null = null;
async function getAchViewStatic() {
  const now = Date.now();
  if (achViewStaticCache && now - achViewStaticCache.loadedAt < 60_000) return achViewStaticCache;
  const [defs, titles] = await Promise.all([
    db.select().from(schema.achievementDefinitions).orderBy(asc(schema.achievementDefinitions.orderIndex)),
    db.select().from(schema.titles),
  ]);
  achViewStaticCache = { loadedAt: now, defs, titles };
  return achViewStaticCache;
}

export async function registerProgressionRoutes(app: FastifyInstance) {
  app.get('/api/quests', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const rows = await withPlayerLock(player.id, async (tx) => {
      await ensureQuestsTx(tx, player.id);
      await autoClaimCompletedQuestsTx(tx, player.id);
      return tx.select().from(schema.playerQuests).where(eq(schema.playerQuests.playerId, player.id));
    });
    const playerBiomes = await db.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, player.id));
    const unlockedSet = new Set(['b_001', ...playerBiomes.filter((pb) => pb.isUnlocked).map((pb) => pb.biomeId)]);
    const periods = ['daily', 'weekly', 'monthly'];
    return {
      periods: periods.map((period) => questPeriodPublic(period, rows, unlockedSet)),
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/quests/:questId/claim', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);
    const questId = String((req.params as any).questId);

    await withPlayerLock(authPlayer.id, async (tx) => {
      const quest = (await tx.select().from(schema.playerQuests).where(and(
        eq(schema.playerQuests.id, questId),
        eq(schema.playerQuests.playerId, authPlayer.id),
      )))[0];
      if (!quest) throw new AppError('QUEST_NOT_FOUND', '任务不存在。');
      if (quest.status === 'claimed') {
        // Idempotent no-op: already claimed, do not double-award
        return;
      }
      if (quest.status !== 'completed') {
        throw new AppError('QUEST_NOT_COMPLETED', '任务尚未完成。');
      }

      const claimed = await tx.update(schema.playerQuests)
        .set({ status: 'claimed', claimedAt: new Date() })
        .where(and(
          eq(schema.playerQuests.id, quest.id),
          eq(schema.playerQuests.playerId, authPlayer.id),
          eq(schema.playerQuests.status, 'completed'),
        ))
        .returning();

      if (claimed.length > 0) {
        await tx.update(schema.players).set({
          gold: sql`${schema.players.gold} + ${quest.rewardGold}`,
          relics: sql`${schema.players.relics} + ${quest.rewardRelics}`,
        }).where(eq(schema.players.id, authPlayer.id));
      }
    });

    const [rows, playerBiomes, playerPublic] = await Promise.all([
      db.select().from(schema.playerQuests).where(eq(schema.playerQuests.playerId, authPlayer.id)),
      db.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, authPlayer.id)),
      shortPlayer(authPlayer.id),
    ]);
    const unlockedSet = new Set(['b_001', ...playerBiomes.filter((pb) => pb.isUnlocked).map((pb) => pb.biomeId)]);
    return {
      periods: ['daily', 'weekly', 'monthly'].map((period) => questPeriodPublic(period, rows, unlockedSet)),
      player: playerPublic,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/quests/:periodType/reroll', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);
    const periodType = z.enum(['daily', 'weekly', 'monthly']).parse((req.params as any).periodType);
    const body = z.object({ periodKey: z.string().min(1).max(32) }).parse(req.body as any);
    const periodInfo = periodInfoFor(periodType);
    if (body.periodKey !== periodInfo.key) throw new AppError('QUEST_PERIOD_EXPIRED', '当前任务周期已经结束，请刷新后重试。');

    const { rows, updatedGold, unlockedSet } = await withPlayerLock(authPlayer.id, async (tx) => {
      await ensureQuestsTx(tx, authPlayer.id);
      await autoClaimCompletedQuestsTx(tx, authPlayer.id);
      const [current, playerBiomes] = await Promise.all([
        tx.select().from(schema.playerQuests).where(and(
          eq(schema.playerQuests.playerId, authPlayer.id),
          eq(schema.playerQuests.period, periodType),
          eq(schema.playerQuests.periodKey, periodInfo.key),
        )),
        tx.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, authPlayer.id)),
      ]);
      if (current.length === 0) throw new AppError('QUEST_REROLL_UNAVAILABLE', '当前没有可重随的任务。');
      if (current.every((quest: any) => quest.status === 'claimed' || quest.status === 'completed')) {
        throw new AppError('QUESTS_ALREADY_COMPLETED', '本周期任务已全部完成，无法重随。');
      }

      const [deducted] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${QUEST_REROLL_COST}` })
        .where(and(eq(schema.players.id, authPlayer.id), sql`${schema.players.gold} >= ${QUEST_REROLL_COST}`))
        .returning();
      if (!deducted) throw new AppError('QUEST_REROLL_INSUFFICIENT_GOLD', '金币不足，任务没有发生变化。');

      const unlockedSet = new Set<string>(['b_001', ...playerBiomes.filter((pb: any) => pb.isUnlocked).map((pb: any) => pb.biomeId)]);
      const sorted = [...current].sort((a: any, b: any) => a.slot - b.slot);
      const completedQuests = sorted.filter((q: any) => q.status === 'claimed' || q.status === 'completed');
      const inProgressQuests = sorted.filter((q: any) => q.status !== 'claimed' && q.status !== 'completed');
      const keptSignatures = new Set<string>(completedQuests.map((q: any) => questSignature(q)));
      const previousSignatures = new Set<string>(inProgressQuests.map((q: any) => questSignature(q)));
      const excludeWeatherTasks = await isArcaneSurgeActive(tx);
      const replacements = pickDistinctQuests(
        periodType as QuestPeriod,
        unlockedSet,
        inProgressQuests.length,
        keptSignatures,
        previousSignatures,
        { excludeWeatherTasks },
      );

      for (let i = 0; i < inProgressQuests.length; i += 1) {
        const quest = inProgressQuests[i]!;
        const replacement = replacements[i];
        if (!replacement) throw new AppError('QUEST_REROLL_UNAVAILABLE', '可用任务模板不足，无法重随。');
        await tx.update(schema.playerQuests).set({
          ...replacement,
          periodKey: periodInfo.key,
          progress: 0,
          status: 'in_progress',
          completedAt: null,
          claimedAt: null,
        }).where(eq(schema.playerQuests.id, quest.id));
      }

      const rows = await tx.select().from(schema.playerQuests).where(eq(schema.playerQuests.playerId, authPlayer.id));
      return { rows, updatedGold: deducted.gold, unlockedSet };
    });

    return {
      period: questPeriodPublic(periodType, rows, unlockedSet),
      gold: updatedGold,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/achievements', async (req, reply) => {
    const player = await requireAuth(req, reply);
    await syncAchievementProgress(player.id, true);
    const [{ defs, titles }, progress] = await Promise.all([
      getAchViewStatic(),
      db.select().from(schema.playerAchievements).where(eq(schema.playerAchievements.playerId, player.id)),
    ]);
    const progMap = new Map(progress.map((p) => [p.achievementId, p]));
    const titleMap = new Map(titles.map((t) => [t.id, t.name]));
    const seriesNames = new Map(defs.filter((s) => s.seriesId).map((s) => [s.seriesId, s.seriesName ?? s.seriesId]));
    const achievements = defs.map((d) => {
      const rec = progMap.get(d.id);
      return {
        id: d.id,
        version: d.version,
        category: d.category,
        name: d.name,
        description: d.description,
        progress: rec?.progress ?? 0,
        threshold: d.threshold,
        status: rec?.status ?? 'in_progress',
        reward: {
          relics: d.rewardRelics,
          title: d.titleId ? { id: d.titleId, name: titleMap.get(d.titleId) ?? d.titleId } : null,
        },
        claimedAt: rec?.claimedAt?.toISOString() ?? null,
        series: d.seriesId ? {
          id: d.seriesId,
          name: d.seriesName ?? seriesNames.get(d.seriesId) ?? '成就系列',
          step: d.seriesStep,
          totalSteps: d.seriesTotalSteps,
        } : null,
      };
    });
    const claimed = achievements.filter((a) => a.status === 'claimed').length;
    const claimable = achievements.filter((a) => a.status === 'claimable').length;
    return {
      achievements,
      summary: { claimed, claimable, total: achievements.length },
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/achievements/:achievementId/claim', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);
    const achievementId = String((req.params as any).achievementId);
    const def = (await db.select().from(schema.achievementDefinitions).where(eq(schema.achievementDefinitions.id, achievementId)))[0];
    if (!def) throw new AppError('ACHIEVEMENT_NOT_FOUND', '成就不存在。');

    const updatedRec = await withPlayerLock(authPlayer.id, async (tx) => {
      const rec = (await tx.select().from(schema.playerAchievements).where(and(
        eq(schema.playerAchievements.playerId, authPlayer.id),
        eq(schema.playerAchievements.achievementId, achievementId),
      )))[0];
      if (!rec) throw new AppError('ACHIEVEMENT_NOT_CLAIMABLE', '该成就暂不可领取。');
      if (rec.status === 'claimed') {
        return rec;
      }
      if (rec.status !== 'claimable') {
        throw new AppError('ACHIEVEMENT_NOT_CLAIMABLE', '该成就暂不可领取。');
      }

      const claimed = await tx.update(schema.playerAchievements)
        .set({ status: 'claimed', claimedAt: new Date() })
        .where(and(
          eq(schema.playerAchievements.playerId, authPlayer.id),
          eq(schema.playerAchievements.achievementId, achievementId),
          eq(schema.playerAchievements.status, 'claimable'),
        ))
        .returning();

      if (!claimed.length) throw new AppError('ACHIEVEMENT_NOT_CLAIMABLE', '该成就暂不可领取。');

      if (def.rewardRelics > 0) {
        await tx.update(schema.players)
          .set({ relics: sql`${schema.players.relics} + ${def.rewardRelics}` })
          .where(eq(schema.players.id, authPlayer.id));
      }
      return claimed[0];
    });

    const [titles, allTitles, playerRow] = await Promise.all([
      buildTitles(authPlayer.id),
      db.select().from(schema.titles),
      db.select().from(schema.players).where(eq(schema.players.id, authPlayer.id)),
    ]);
    return {
      achievement: achievementPublic(def, updatedRec, new Map(allTitles.map((title) => [title.id, title.name]))),
      titles,
      relics: playerRow[0].relics,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/achievements/claim-all', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);
    const definitions = new Map((await db.select().from(schema.achievementDefinitions)).map((definition) => [definition.id, definition]));

    const claimedRows = await withPlayerLock(authPlayer.id, async (tx) => {
      const transitioned = await tx.update(schema.playerAchievements)
        .set({ status: 'claimed', claimedAt: new Date() })
        .where(and(
          eq(schema.playerAchievements.playerId, authPlayer.id),
          eq(schema.playerAchievements.status, 'claimable'),
        ))
        .returning();

      let relics = 0;
      for (const rec of transitioned) {
        relics += definitions.get(rec.achievementId)?.rewardRelics ?? 0;
      }
      if (relics > 0) {
        await tx.update(schema.players)
          .set({ relics: sql`${schema.players.relics} + ${relics}` })
          .where(eq(schema.players.id, authPlayer.id));
      }
      return transitioned;
    });

    const [titles, allTitles, playerRow] = await Promise.all([
      buildTitles(authPlayer.id),
      db.select().from(schema.titles),
      db.select().from(schema.players).where(eq(schema.players.id, authPlayer.id)),
    ]);
    const titleMap = new Map(allTitles.map((title) => [title.id, title.name]));
    return {
      achievements: claimedRows
        .map((row: any) => {
          const definition = definitions.get(row.achievementId);
          return definition ? achievementPublic(definition, row, titleMap) : null;
        })
        .filter(Boolean),
      titles,
      relics: playerRow[0].relics,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/mastery', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return buildMasteryState(player.id);
  });

  app.post('/api/mastery/:targetId/contribute', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const targetId = String((req.params as any).targetId);
    const qty = Math.max(1, Number((req.body as any)?.quantity ?? 1));
    const res = await contributeMastery(player.id, targetId, qty);
    const state = await buildMasteryState(player.id);
    const biome = state.biomes.find((b) => b.biomeId === res.biomeId) ?? state.biomes[0];
    return {
      success: true,
      biome,
      points: state.points,
      masteryLevelsGained: res.biomeLevelsGained,
      pointsEarned: res.biomeLevelsGained,
      completedRarities: res.rarityCompleted ? [res.rarity] : [],
      consumed: res.contributed > 0 ? [{ fishId: res.fishId, rarity: res.rarity, quantity: res.contributed }] : [],
      contributed: res.contributed,
      serverTime: state.serverTime,
    };
  });

  app.post('/api/mastery/:biomeId/requirements/:rarity/contribute', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const biomeId = String((req.params as any).biomeId);
    const rarity = String((req.params as any).rarity);
    const quantity = Math.max(1, Number((req.body as any)?.quantity ?? 1));
    const targets = await db.select().from(schema.masteryTargets).where(and(eq(schema.masteryTargets.biomeId, biomeId), eq(schema.masteryTargets.rarity, rarity))).orderBy(asc(schema.masteryTargets.levelIndex));
    const progress = await db.select().from(schema.playerMasteryProgress).where(eq(schema.playerMasteryProgress.playerId, player.id));
    const map = new Map(progress.map((row) => [row.targetId, row]));
    let target = targets.find((item) => (map.get(item.id)?.completedLevel ?? 0) < 1) ?? null;
    if (!target) {
      target = await ensureNextMasteryTarget(db, biomeId, rarity, targets.length);
    }
    if (!target) throw new AppError('TARGET_NOT_FOUND', '专精目标不存在或已完成。');
    const res = await contributeMastery(player.id, target.id, quantity);
    const state = await buildMasteryState(player.id);
    const biome = state.biomes.find((b) => b.biomeId === biomeId) ?? state.biomes[0];
    return {
      success: true,
      biome,
      points: state.points,
      masteryLevelsGained: res.biomeLevelsGained,
      pointsEarned: res.biomeLevelsGained,
      completedRarities: res.rarityCompleted ? [rarity] : [],
      consumed: res.contributed > 0 ? [{ fishId: res.fishId, rarity, quantity: res.contributed }] : [],
      contributed: res.contributed,
      serverTime: state.serverTime,
    };
  });

  app.post('/api/mastery/:biomeId/contribute-all', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const biomeId = String((req.params as any).biomeId);
    const excluded = new Set<string>(Array.isArray((req.body as any)?.excludedRarities) ? (req.body as any).excludedRarities : []);
    const targets = await db.select().from(schema.masteryTargets).where(eq(schema.masteryTargets.biomeId, biomeId)).orderBy(asc(schema.masteryTargets.levelIndex));
    const progress = await db.select().from(schema.playerMasteryProgress).where(eq(schema.playerMasteryProgress.playerId, player.id));
    const map = new Map(progress.map((row) => [row.targetId, row]));
    let totalContributed = 0;
    let totalBiomeLevelsGained = 0;
    const completedRarities: string[] = [];
    const consumed: Array<{ fishId: string; rarity: string; quantity: number }> = [];
    const seenRarity = new Set<string>();
    for (const target of targets) {
      if (excluded.has(target.rarity) || seenRarity.has(target.rarity)) continue;
      if ((map.get(target.id)?.completedLevel ?? 0) >= 1) continue;
      seenRarity.add(target.rarity);
      const inv = (await db.select().from(schema.playerInventoryFish).where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, target.fishId))))[0];
      if (!inv || inv.quantity <= 0 || inv.isLocked) continue;
      try {
        const result = await contributeMastery(player.id, target.id, inv.quantity);
        totalContributed += Number(result.contributed ?? 0);
        totalBiomeLevelsGained += Number(result.biomeLevelsGained ?? 0);
        if (result.rarityCompleted) completedRarities.push(target.rarity);
        if (result.contributed > 0) consumed.push({ fishId: target.fishId, rarity: target.rarity, quantity: result.contributed });
      } catch {
        // skip individual rarity if waiting, fish insufficient, or target maxed
      }
    }
    const state = await buildMasteryState(player.id);
    const biome = state.biomes.find((b) => b.biomeId === biomeId) ?? state.biomes[0];
    return {
      success: true,
      biome,
      points: state.points,
      masteryLevelsGained: totalBiomeLevelsGained,
      pointsEarned: totalBiomeLevelsGained,
      completedRarities,
      consumed,
      contributed: totalContributed,
      serverTime: state.serverTime,
    };
  });

  app.get('/api/mastery/talents', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return buildTalentsState(player.id);
  });

  app.post('/api/mastery/talents/:talentId/upgrade', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);
    const talentId = String((req.params as any).talentId);
    const talent = (await db.select().from(schema.talents).where(eq(schema.talents.id, talentId)))[0];
    if (!talent) throw new AppError('TALENT_NOT_FOUND', '天赋不存在。');

    await withPlayerLock(authPlayer.id, async (tx) => {
      const [playerBiomes, playerTalents] = await Promise.all([
        tx.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, authPlayer.id)),
        tx.select().from(schema.playerTalents).where(eq(schema.playerTalents.playerId, authPlayer.id)),
      ]);
      const rankMap = new Map<string, number>(playerTalents.map((t: any) => [String(t.talentId), Number(t.rank ?? 0)]));
      const rank: number = rankMap.get(talentId) ?? 0;
      if (rank >= talent.maxRank) throw new AppError('TALENT_MAX', '该天赋已满级。');
      if (talent.prerequisiteTalentId) {
        const prereqRank: number = rankMap.get(talent.prerequisiteTalentId) ?? 0;
        const needed = Math.max(Number(talent.prerequisiteRank ?? 1), rank + 1);
        if (prereqRank < needed) {
          throw new AppError('TALENT_PREREQUISITE_REQUIRED', '前置天赋等级不足。请先把前置天赋提升到相同等级。');
        }
      }
      const earned = playerBiomes.reduce((s: number, pb: any) => s + Number(pb.masteryLevel ?? 0), 0);
      const spent = playerTalents.reduce((s: number, pt: any) => s + upgradeCostFor(Number(pt.rank ?? 0)), 0);
      const available = Math.max(0, earned - spent);
      const stepCost = Math.max(1, upgradeCostFor(rank + 1) - upgradeCostFor(rank));
      if (available < stepCost) {
        throw new AppError('MASTERY_POINTS_INSUFFICIENT', '可用专精点不足。提升任意地图的整体专精等级后再升级。');
      }
      await tx.insert(schema.playerTalents).values({ playerId: authPlayer.id, talentId, rank: rank + 1 })
        .onConflictDoUpdate({ target: [schema.playerTalents.playerId, schema.playerTalents.talentId], set: { rank: rank + 1 } });
    });
    return buildTalentsState(authPlayer.id);
  });

  app.post('/api/mastery/talents/reset', async (req, reply) => {
    const authPlayer = await requireAuth(req, reply);
    const ranksReset = await withPlayerLock(authPlayer.id, async (tx) => {
      const existing = await tx.select().from(schema.playerTalents).where(eq(schema.playerTalents.playerId, authPlayer.id));
      const totalRanks = existing.reduce((s: number, t: any) => s + Number(t.rank ?? 0), 0);
      if (totalRanks <= 0) throw new AppError('NO_TALENTS_TO_RESET', '当前没有可重置的天赋。');
      const [deducted] = await tx.update(schema.players).set({
        gold: sql`${schema.players.gold} - 50000000`,
        relics: sql`${schema.players.relics} - 2500`,
      }).where(and(
        eq(schema.players.id, authPlayer.id),
        sql`${schema.players.gold} >= 50000000 AND ${schema.players.relics} >= 2500`,
      )).returning();
      if (!deducted) throw new AppError('INSUFFICIENT_RESOURCES', '金币或遗物不足。');
      await tx.update(schema.playerTalents).set({ rank: 0 }).where(eq(schema.playerTalents.playerId, authPlayer.id));
      return totalRanks;
    });
    const [talentsState, playerOut] = await Promise.all([
      buildTalentsState(authPlayer.id),
      shortPlayer(authPlayer.id),
    ]);
    return { ...talentsState, player: playerOut, ranksReset };
  });
}

async function autoClaimCompletedQuestsTx(tx: any, playerId: string) {
  const claimed = await tx.update(schema.playerQuests)
    .set({ status: 'claimed', claimedAt: new Date() })
    .where(and(
      eq(schema.playerQuests.playerId, playerId),
      eq(schema.playerQuests.status, 'completed'),
      sql`${schema.playerQuests.claimedAt} IS NULL`,
    ))
    .returning();
  if (!claimed.length) return;
  let addGold = 0;
  let addRelics = 0;
  for (const q of claimed) {
    addGold += Number(q.rewardGold ?? 0);
    addRelics += Number(q.rewardRelics ?? 0);
  }
  if (addGold > 0 || addRelics > 0) {
    await tx.update(schema.players).set({
      gold: sql`${schema.players.gold} + ${addGold}`,
      relics: sql`${schema.players.relics} + ${addRelics}`,
    }).where(eq(schema.players.id, playerId));
  }
}

function rarityNameOf(id: string): string {
  const map: Record<string, string> = {
    common: '普通', uncommon: '罕见', fine: '精良', rare: '稀有', epic: '史诗',
    legendary: '传说', mythic: '神话', exotic: '奇异', arcane: '奥秘',
  };
  return map[id] ?? id;
}

function upgradeCostFor(rank: number): number {
  let total = 0;
  for (let r = 1; r <= rank; r += 1) {
    total += r <= 2 ? 1 : r <= 5 ? 2 : 3;
  }
  return total;
}

function achievementPublic(
  definition: typeof schema.achievementDefinitions.$inferSelect,
  record: typeof schema.playerAchievements.$inferSelect,
  titleMap: Map<string, string>,
) {
  return {
    id: definition.id,
    version: definition.version,
    category: definition.category,
    name: definition.name,
    description: definition.description,
    progress: record?.progress ?? 0,
    threshold: definition.threshold,
    status: record?.status ?? 'in_progress',
    reward: {
      relics: definition.rewardRelics,
      title: definition.titleId ? { id: definition.titleId, name: titleMap.get(definition.titleId) ?? definition.titleId } : null,
    },
    claimedAt: record?.claimedAt?.toISOString() ?? null,
    series: definition.seriesId ? {
      id: definition.seriesId,
      name: definition.seriesName ?? '成就系列',
      step: definition.seriesStep,
      totalSteps: definition.seriesTotalSteps,
    } : null,
  };
}

function questPeriodPublic(
  period: string,
  rows: (typeof schema.playerQuests.$inferSelect)[],
  unlockedSet?: Set<string>,
) {
  const info = periodInfoFor(period);
  const tasks = rows
    .filter((row) => row.period === period && row.periodKey === info.key)
    .sort((a, b) => a.slot - b.slot);
  const completedCount = tasks.filter((task) => task.status === 'claimed' || task.status === 'completed').length;
  return {
    type: period,
    key: info.key,
    startsAt: info.startsAt.toISOString(),
    endsAt: info.endsAt.toISOString(),
    completedCount,
    totalCount: tasks.length,
    canReroll: tasks.length > 0 && completedCount < tasks.length,
    rerollGoldCost: QUEST_REROLL_COST,
    tasks: tasks.map((q) => questPublic(q, unlockedSet)),
  };
}

function questPublic(q: typeof schema.playerQuests.$inferSelect, unlockedSet?: Set<string>) {
  return {
    id: q.id,
    slot: q.slot,
    category: q.category,
    objectiveType: q.objectiveType,
    description: q.description,
    target: q.target,
    progress: q.progress,
    rewardRelics: q.rewardRelics,
    rewardGold: q.rewardGold,
    status: q.status === 'claimed' ? 'completed' : q.status,
    completedAt: (q.completedAt ?? q.claimedAt)?.toISOString() ?? null,
    biomeId: q.biomeId,
    biomeName: q.biomeName,
    isBiomeUnlocked: q.biomeId ? (unlockedSet ? unlockedSet.has(q.biomeId) : q.isBiomeUnlocked) : null,
    weatherId: q.weatherId,
    weatherName: q.weatherName,
    baitId: q.baitId,
    baitName: q.baitName,
    rarity: q.rarity,
    rarityName: q.rarityName,
    settlementMode: q.settlementMode,
  };
}

async function syncAchievements(playerId: string) {
  const player = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  if (!player) return;
  const [defs, progress] = await Promise.all([
    db.select().from(schema.achievementDefinitions),
    db.select().from(schema.playerAchievements).where(eq(schema.playerAchievements.playerId, playerId)),
  ]);
  const progMap = new Map(progress.map((p) => [p.achievementId, p]));

  for (const d of defs) {
    const rec = progMap.get(d.id);
    if (rec && rec.status === 'claimed') continue;
    const value = await achievementValue(playerId, d.id, player);
    if (!rec && value >= d.threshold) {
      await db.insert(schema.playerAchievements).values({ playerId, achievementId: d.id, progress: value, status: 'claimable' })
        .onConflictDoNothing();
    } else if (rec && value >= d.threshold && rec.status === 'in_progress') {
      await db.update(schema.playerAchievements).set({ progress: value, status: 'claimable' }).where(and(eq(schema.playerAchievements.playerId, playerId), eq(schema.playerAchievements.achievementId, d.id)));
    } else if (rec && rec.status === 'in_progress' && value > rec.progress) {
      await db.update(schema.playerAchievements).set({ progress: value }).where(and(eq(schema.playerAchievements.playerId, playerId), eq(schema.playerAchievements.achievementId, d.id)));
    }
  }
}

async function achievementValue(playerId: string, achievementId: string, player: typeof schema.players.$inferSelect): Promise<number> {
  const [stats, weatherCasts, baitCasts, biomeCasts, inv, playerBiomes, mastery, rods, fishRows] = await Promise.all([
    db.select().from(schema.playerStats).where(eq(schema.playerStats.playerId, playerId)),
    db.select().from(schema.playerWeatherCasts).where(eq(schema.playerWeatherCasts.playerId, playerId)),
    db.select().from(schema.playerBaitCasts).where(eq(schema.playerBaitCasts.playerId, playerId)),
    db.select().from(schema.playerBiomeCasts).where(eq(schema.playerBiomeCasts.playerId, playerId)),
    db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, playerId)),
    db.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, playerId)),
    db.select().from(schema.playerMasteryProgress).where(eq(schema.playerMasteryProgress.playerId, playerId)),
    db.select().from(schema.playerRods).where(eq(schema.playerRods.playerId, playerId)),
    db.select().from(schema.fish),
  ]);

  const s = stats[0];
  const wMap = new Map(weatherCasts.map((x) => [x.weatherId, x.casts]));
  const bMap = new Map(baitCasts.map((x) => [x.baitId, x.casts]));
  const bcMap = new Map(biomeCasts.map((x) => [x.biomeId, x.casts]));
  const invList = inv.filter((x) => x.totalCaught > 0);
  const unlocked = playerBiomes.filter((x) => x.isUnlocked).length;
  const masteryTotal = mastery.reduce((sum, m) => sum + (m.completedLevel ?? 0), 0);
  const rodTotalLevels = rods.reduce((sum, r) => sum + Math.max(0, r.level - 1), 0);
  const discoveredByBiome = new Map<string, number>();
  const fishDefMap = new Map(fishRows.map((f) => [f.id, f]));
  const biomeFishCount = new Map<string, number>();
  for (const f of fishRows) biomeFishCount.set(f.biomeId, (biomeFishCount.get(f.biomeId) ?? 0) + 1);
  for (const i of invList) {
    const def = fishDefMap.get(i.fishId);
    if (def) discoveredByBiome.set(def.biomeId, (discoveredByBiome.get(def.biomeId) ?? 0) + 1);
  }

  let m = achievementId.match(/^casts_(\d+)$/); if (m) return player.totalCasts;
  m = achievementId.match(/^level_(\d+)$/); if (m) return player.level;
  m = achievementId.match(/^fish_(\d+)$/); if (m) return player.totalFishCaught;
  m = achievementId.match(/^login_days_(\d+)$/); if (m) return s?.loginDays ?? 0;
  m = achievementId.match(/^discover_(\d+)$/); if (m) return invList.length;
  m = achievementId.match(/^npc_sell_(\d+)$/); if (m) return player.npcFishSoldQuantity;
  m = achievementId.match(/^online_casts_(\d+)$/); if (m) return s?.onlineCasts ?? 0;
  m = achievementId.match(/^offline_casts_(\d+)$/); if (m) return s?.offlineCasts ?? 0;
  m = achievementId.match(/^fishing_relics_(\d+)$/); if (m) return player.totalRelicQuantity;
  m = achievementId.match(/^chests_dropped_(\d+)$/); if (m) return player.totalChestsDropped;
  m = achievementId.match(/^gear_dropped_(\d+)$/); if (m) return player.totalGearDropped;
  m = achievementId.match(/^chests_opened_(\d+)$/); if (m) return player.totalChestsOpened;
  m = achievementId.match(/^gear_upgrade_(\d+)$/); if (m) return player.totalGearUpgrades;
  m = achievementId.match(/^market_trade_(\d+)$/); if (m) return s?.marketTrades ?? 0;
  m = achievementId.match(/^personal_tournaments_(\d+)$/); if (m) return s?.personalTournaments ?? 0;
  m = achievementId.match(/^guild_tournaments_(\d+)$/); if (m) return s?.guildTournaments ?? 0;
  m = achievementId.match(/^mastery_(\d+)$/); if (m) return masteryTotal;
  m = achievementId.match(/^rod_level_(\d+)$/); if (m) return rodTotalLevels;
  m = achievementId.match(/^biomes_(\d+)$/); if (m) return unlocked;
  m = achievementId.match(/^weather_(\w+)_casts_(\d+)$/); if (m) return wMap.get(m[1]) ?? 0;
  m = achievementId.match(/^bait_(\w+)_casts_(\d+)$/); if (m) return bMap.get('bait_' + m[1]) ?? 0;
  m = achievementId.match(/^biome_b_(\d+)_casts_(\d+)$/); if (m) return bcMap.get('b_' + m[1]) ?? 0;
  m = achievementId.match(/^biome_b_(\d+)_collection_(\d+)$/); if (m) return discoveredByBiome.get('b_' + m[1]) ?? 0;
  m = achievementId.match(/^first_(legendary|mythic|exotic|arcane)$/); if (m) {
    const key = ('first' + m[1][0].toUpperCase() + m[1].slice(1) + 'At') as 'firstLegendaryAt';
    return s?.[key] ? 1 : 0;
  }
  switch (achievementId) {
    case 'capital_has_entered': return 1;
    case 'moonfall_complete': return (discoveredByBiome.get('b_001') ?? 0) >= (biomeFishCount.get('b_001') ?? 66) ? 1 : 0;
    case 'all_biomes_complete': {
      let complete = true;
      for (const [biomeId, total] of biomeFishCount) {
        if ((discoveredByBiome.get(biomeId) ?? 0) < total) { complete = false; break; }
      }
      return complete ? 1 : 0;
    }
    default: return player.totalCasts;
  }
}

async function buildTitles(playerId: string) {
  const [defs, progress] = await Promise.all([
    db.select().from(schema.achievementDefinitions),
    db.select().from(schema.playerAchievements).where(eq(schema.playerAchievements.playerId, playerId)),
  ]);
  const claimed = new Set(progress.filter((p) => p.status === 'claimed').map((p) => p.achievementId));
  const titleIds = defs.filter((d) => d.titleId && claimed.has(d.id)).map((d) => d.titleId!);
  const titles = await db.select().from(schema.titles);
  const titleMap = new Map(titles.map((t) => [t.id, t]));
  return {
    titles: titleIds.map((id) => {
      const t = titleMap.get(id);
      return t ? { id: t.id, name: t.name, description: t.description, imagePath: t.imagePath, isUnlocked: true, isEquipped: false } : null;
    }).filter(Boolean),
  };
}

async function shortPlayer(playerId: string) {
  const p = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  return (await buildSession(p)).player;
}

async function buildMasteryState(playerId: string) {
  const [biomes, playerBiomes, targets, progress, inventory, fishDefs, playerTalents] = await Promise.all([
    db.select().from(schema.biomes).orderBy(schema.biomes.orderIndex),
    db.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, playerId)),
    db.select().from(schema.masteryTargets),
    db.select().from(schema.playerMasteryProgress).where(eq(schema.playerMasteryProgress.playerId, playerId)),
    db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, playerId)),
    db.select().from(schema.fish),
    db.select().from(schema.playerTalents).where(eq(schema.playerTalents.playerId, playerId)),
  ]);
  const progMap = new Map(progress.map((p) => [p.targetId, p]));
  const invMap = new Map(inventory.map((i) => [i.fishId, i]));
  const fishMap = new Map(fishDefs.map((f) => [f.id, f]));

  const MASTERY_RARITIES = ['common', 'uncommon', 'fine', 'rare', 'epic', 'legendary', 'mythic', 'exotic', 'arcane'] as const;
  const MAX_RARITY_LEAD = 3;

  let totalLevel = 0;
  const biomeList = [];
  for (const b of biomes) {
    const pb = playerBiomes.find((x) => x.biomeId === b.id);
    const rarityCompletedMap = new Map<string, number>();
    const rarityTargetsByRarity = new Map<string, typeof targets>();
    for (const rarity of MASTERY_RARITIES) {
      const rarityTargets = targets
        .filter((t) => t.biomeId === b.id && t.rarity === rarity)
        .sort((a, b2) => a.levelIndex - b2.levelIndex);
      rarityTargetsByRarity.set(rarity, rarityTargets);
      const completedCount = rarityTargets.filter((item) => (progMap.get(item.id)?.completedLevel ?? 0) >= 1).length;
      rarityCompletedMap.set(rarity, completedCount);
    }
    const biomeLevel = Math.min(...MASTERY_RARITIES.map((rarity) => rarityCompletedMap.get(rarity) ?? 0));
    const isUnlocked = b.id === 'b_001' || (pb?.isUnlocked ?? false);
    if (isUnlocked) totalLevel += biomeLevel;

    const rarities = [];
    for (const rarity of MASTERY_RARITIES) {
      const rarityTargets = rarityTargetsByRarity.get(rarity) ?? [];
      if (!rarityTargets.length) continue;
      const completedLevel = rarityCompletedMap.get(rarity) ?? 0;
      let activeTarget = rarityTargets.find((item) => (progMap.get(item.id)?.completedLevel ?? 0) < 1) ?? null;
      if (!activeTarget) {
        activeTarget = await ensureNextMasteryTarget(db, b.id, rarity, completedLevel);
      }
      const isMaxed = !activeTarget;
      const isWaiting = !isMaxed && completedLevel >= biomeLevel + MAX_RARITY_LEAD;
      const rec = activeTarget ? progMap.get(activeTarget.id) : null;
      const fish = activeTarget && !isWaiting ? fishMap.get(activeTarget.fishId) : null;
      const inv = activeTarget && !isWaiting ? invMap.get(activeTarget.fishId) : null;
      const requiredQuantity = activeTarget && !isWaiting ? Number(activeTarget.requiredQuantity) : 0;
      const contributedQuantity = activeTarget && !isWaiting ? Math.min(requiredQuantity, Math.max(0, Number(rec?.contributedQuantity ?? 0))) : 0;
      const completedTargets = rarityTargets.filter((item) => (progMap.get(item.id)?.completedLevel ?? 0) >= 1);
      const xpBonusBasisPoints = completedTargets.reduce((sum, item) => sum + Number(item.xpBonusBasisPointsPerLevel ?? computeMasteryBonusBasisPoints(item.rarity)), 0);
      const directGoldBonusBasisPoints = completedTargets.reduce((sum, item) => sum + Number(item.directGoldBonusBasisPointsPerLevel ?? computeMasteryBonusBasisPoints(item.rarity)), 0);
      rarities.push({
        rarity,
        rarityName: rarityNameOf(rarity),
        completedLevel,
        targetLevel: isMaxed || isWaiting ? null : completedLevel + 1,
        isWaiting,
        fish: fish ? { id: fish.id, name: fish.name, imagePath: fish.imagePath } : null,
        requiredQuantity,
        contributedQuantity,
        remainingQuantity: isMaxed || isWaiting ? 0 : Math.max(0, requiredQuantity - contributedQuantity),
        availableQuantity: inv?.quantity ?? 0,
        isFishLocked: inv?.isLocked ?? false,
        xpBonusBasisPoints,
        directGoldBonusBasisPoints,
      });
    }
    const rarityXpSum = rarities.reduce((sum, r) => sum + Number(r.xpBonusBasisPoints ?? 0), 0);
    const rarityGoldSum = rarities.reduce((sum, r) => sum + Number(r.directGoldBonusBasisPoints ?? 0), 0);
    biomeList.push({
      biomeId: b.id,
      biomeName: b.name,
      requiredLevel: b.requiredLevel,
      isUnlocked,
      masteryLevel: biomeLevel,
      xpBonusBasisPoints: rarityXpSum,
      directGoldBonusBasisPoints: rarityGoldSum,
      rarities,
    });
  }
  const spent = playerTalents.reduce((sum, pt) => sum + upgradeCostFor(Number(pt.rank ?? 0)), 0);
  const available = Math.max(0, totalLevel - spent);
  return {
    points: { earned: totalLevel, spent, available },
    totalLevel,
    highestBiomeLevel: Math.max(0, ...biomeList.map((b) => b.masteryLevel)),
    biomes: biomeList,
    serverTime: new Date().toISOString(),
  };
}

async function buildTalentsState(playerId: string) {
  const [talents, playerTalents, playerBiomes, playerRows] = await Promise.all([
    db.select().from(schema.talents).orderBy(schema.talents.orderIndex),
    db.select().from(schema.playerTalents).where(eq(schema.playerTalents.playerId, playerId)),
    db.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, playerId)),
    db.select().from(schema.players).where(eq(schema.players.id, playerId)),
  ]);
  const player = playerRows[0];
  const rankMap = new Map(playerTalents.map((t) => [t.talentId, Number(t.rank ?? 0)]));
  const earned = playerBiomes.reduce((sum, pb) => sum + Number(pb.masteryLevel ?? 0), 0);
  const spent = playerTalents.reduce((sum, pt) => sum + upgradeCostFor(Number(pt.rank ?? 0)), 0);
  const available = Math.max(0, earned - spent);
  const totalRanks = playerTalents.reduce((sum, pt) => sum + Number(pt.rank ?? 0), 0);
  const canReset = totalRanks > 0 && Number(player?.gold ?? 0) >= 50000000 && Number(player?.relics ?? 0) >= 2500;

  return {
    points: { earned, spent, available },
    talents: talents.map((t) => {
      const rank = rankMap.get(t.id) ?? 0;
      const eff = typeof t.effectPerRank === 'number' ? t.effectPerRank * rank : t.effectPerRank;
      const nextEff = typeof t.effectPerRank === 'number' ? t.effectPerRank * (rank + 1) : t.effectPerRank;
      const stepCost = Math.max(1, upgradeCostFor(rank + 1) - upgradeCostFor(rank));
      const prereqOk = !t.prerequisiteTalentId || (rankMap.get(t.prerequisiteTalentId) ?? 0) >= Math.max(Number(t.prerequisiteRank ?? 1), rank + 1);
      const isMax = rank >= t.maxRank;
      const hasPoints = available >= stepCost;
      const canUpgrade = !isMax && prereqOk && hasPoints;
      const blockedReason = isMax ? 'max_rank' : !prereqOk ? 'prerequisite' : !hasPoints ? 'points' : null;
      return {
        id: t.id,
        name: t.name,
        description: t.description,
        rank,
        effectKind: t.effectKind,
        effectPerRank: t.effectPerRank,
        currentEffect: eff,
        nextEffect: nextEff,
        upgradeCost: stepCost,
        prerequisiteTalentId: t.prerequisiteTalentId,
        prerequisiteRank: t.prerequisiteRank,
        canUpgrade,
        blockedReason,
      };
    }),
    reset: { cost: { gold: 50000000, relics: 2500 }, canReset },
    serverTime: new Date().toISOString(),
  };
}

async function contributeMastery(playerId: string, targetId: string, qty: number) {
  const [targetRows, fishRows] = await Promise.all([
    db.select().from(schema.masteryTargets).where(eq(schema.masteryTargets.id, targetId)),
    db.select().from(schema.fish),
  ]);
  const target = targetRows[0];
  if (!target) throw new AppError('TARGET_NOT_FOUND', '专精目标不存在。');

  const outcome = await withPlayerLock(playerId, async (tx) => {
    const [invRows, rec, biomeTargets, biomeProgress, playerBiomeRows] = await Promise.all([
      tx.select().from(schema.playerInventoryFish).where(and(
        eq(schema.playerInventoryFish.playerId, playerId),
        eq(schema.playerInventoryFish.fishId, target.fishId),
      )),
      tx.select().from(schema.playerMasteryProgress).where(and(
        eq(schema.playerMasteryProgress.playerId, playerId),
        eq(schema.playerMasteryProgress.targetId, targetId),
      )),
      tx.select().from(schema.masteryTargets).where(eq(schema.masteryTargets.biomeId, target.biomeId)),
      tx.select().from(schema.playerMasteryProgress).where(eq(schema.playerMasteryProgress.playerId, playerId)),
      tx.select().from(schema.playerBiomes).where(and(
        eq(schema.playerBiomes.playerId, playerId),
        eq(schema.playerBiomes.biomeId, target.biomeId),
      )),
    ]);

    const MASTERY_RARITIES = ['common', 'uncommon', 'fine', 'rare', 'epic', 'legendary', 'mythic', 'exotic', 'arcane'] as const;
    const bpMap = new Map(biomeProgress.map((p: any) => [p.targetId, p]));
    const completedByRarity = (overrideTargetId?: string, overrideCompleted?: number) => {
      const counts = new Map<string, number>();
      for (const r of MASTERY_RARITIES) counts.set(r, 0);
      for (const bt of biomeTargets) {
        const lv = bt.id === overrideTargetId
          ? Number(overrideCompleted ?? 0)
          : Number((bpMap.get(bt.id) as any)?.completedLevel ?? 0);
        if (lv >= 1) counts.set(bt.rarity, (counts.get(bt.rarity) ?? 0) + 1);
      }
      return counts;
    };

    const beforeCounts = completedByRarity();
    const prevBiomeLevel = Math.min(...MASTERY_RARITIES.map((r) => beforeCounts.get(r) ?? 0));
    const currentRarityLevel = beforeCounts.get(target.rarity) ?? 0;
    if ((rec[0]?.completedLevel ?? 0) >= 1) {
      throw new AppError('TARGET_COMPLETED', '该专精目标已完成。');
    }
    if (currentRarityLevel >= prevBiomeLevel + 3) {
      throw new AppError('MASTERY_WAITING', `该稀有度已领先当前地图最低等级（Lv ${prevBiomeLevel}）3 级，请先推进其他稀有度。`);
    }

    const inv = invRows[0];
    if (inv?.isLocked) throw new AppError('FISH_LOCKED', '该鱼种已锁定。');
    const currentContributed = Number(rec[0]?.contributedQuantity ?? 0);
    const required = Number(target.requiredQuantity);
    const canAdd = Math.min(qty, inv?.quantity ?? 0, Math.max(0, required - currentContributed));
    if (canAdd <= 0) throw new AppError('INVENTORY_QUANTITY_INSUFFICIENT', '鱼获数量不足。');

    const deducted = await tx.update(schema.playerInventoryFish)
      .set({ quantity: sql`${schema.playerInventoryFish.quantity} - ${canAdd}` })
      .where(and(
        eq(schema.playerInventoryFish.playerId, playerId),
        eq(schema.playerInventoryFish.fishId, target.fishId),
        sql`${schema.playerInventoryFish.quantity} >= ${canAdd}`,
      ))
      .returning();
    if (!deducted.length) throw new AppError('INVENTORY_QUANTITY_INSUFFICIENT', '鱼获数量不足。');

    const newTotal = currentContributed + canAdd;
    const completedLevel = newTotal >= required ? 1 : 0;
    const rarityCompleted = completedLevel >= 1;
    await tx.insert(schema.playerMasteryProgress)
      .values({ playerId, targetId: target.id, contributedQuantity: newTotal, completedLevel })
      .onConflictDoUpdate({
        target: [schema.playerMasteryProgress.playerId, schema.playerMasteryProgress.targetId],
        set: { contributedQuantity: newTotal, completedLevel },
      });

    let biomeLevelsGained = 0;
    if (rarityCompleted) {
      const afterCounts = completedByRarity(target.id, completedLevel);
      const newBiomeLevel = Math.min(...MASTERY_RARITIES.map((r) => afterCounts.get(r) ?? 0));
      biomeLevelsGained = Math.max(0, newBiomeLevel - prevBiomeLevel);
      let totalXpBp = 0;
      let totalGoldBp = 0;
      for (const bt of biomeTargets) {
        const lv = bt.id === target.id ? completedLevel : Number((bpMap.get(bt.id) as any)?.completedLevel ?? 0);
        if (lv >= 1) {
          totalXpBp += Number(bt.xpBonusBasisPointsPerLevel ?? computeMasteryBonusBasisPoints(bt.rarity));
          totalGoldBp += Number(bt.directGoldBonusBasisPointsPerLevel ?? computeMasteryBonusBasisPoints(bt.rarity));
        }
      }
      await ensureNextMasteryTarget(tx, target.biomeId, target.rarity, target.levelIndex + 1);
      const playerBiome = playerBiomeRows[0];
      await tx.insert(schema.playerBiomes).values({
        playerId,
        biomeId: target.biomeId,
        isUnlocked: playerBiome?.isUnlocked ?? (target.biomeId === 'b_001'),
        masteryLevel: newBiomeLevel,
        xpBonusBasisPoints: totalXpBp,
        directGoldBonusBasisPoints: totalGoldBp,
      }).onConflictDoUpdate({
        target: [schema.playerBiomes.playerId, schema.playerBiomes.biomeId],
        set: {
          masteryLevel: newBiomeLevel,
          xpBonusBasisPoints: totalXpBp,
          directGoldBonusBasisPoints: totalGoldBp,
        },
      });

      // Sync active fishing run snapshot immediately so map mastery takes effect without restarting
      const runningRuns = await tx.select().from(schema.fishingRuns).where(and(
        eq(schema.fishingRuns.playerId, playerId),
        eq(schema.fishingRuns.status, 'running'),
        eq(schema.fishingRuns.biomeId, target.biomeId),
      ));
      for (const run of runningRuns) {
        const snap: any = { ...(run.snapshot ?? {}) };
        snap.effects = {
          ...(snap.effects ?? {}),
          mapMasteryLevel: newBiomeLevel,
          mapXpBonusBasisPoints: totalXpBp,
          mapDirectGoldBonusBasisPoints: totalGoldBp,
        };
        await tx.update(schema.fishingRuns).set({ snapshot: snap }).where(eq(schema.fishingRuns.id, run.id));
      }
    }
    return { canAdd, rarityCompleted, biomeLevelsGained };
  });

  return {
    success: true,
    biomeId: target.biomeId,
    rarity: target.rarity,
    fishId: target.fishId,
    fishName: fishRows.find((fish) => fish.id === target.fishId)?.name ?? target.fishId,
    contributed: outcome.canAdd,
    rarityCompleted: outcome.rarityCompleted,
    biomeLevelsGained: outcome.biomeLevelsGained,
    serverTime: new Date().toISOString(),
  };
}
