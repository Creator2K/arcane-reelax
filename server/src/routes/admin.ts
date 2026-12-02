import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, sql, desc, asc, inArray } from 'drizzle-orm';
import { computeRmtFineAmount, evaluateTradeRef, loadRmtReviews, saveRmtReviews, lockRmtReviewsTx } from '../services/rmtReview.js';
import { lockPlayersTx } from '../services/playerLock.js';
import { AppError } from '../util/errors.js';
import { closeMarketOrder } from '../services/marketOrderLifecycle.js';
import { sendMail } from '../services/mail.js';
import { loadQqWhitelist, saveQqWhitelist } from '../services/qqWhitelist.js';
import { getBotSystemStatus, runBotBootstrapAndTick, setBotSimulationEnabled } from '../services/botSimulation.js';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import argon2 from 'argon2';
import { RARITY_ORDER } from '../constants.js';
import { loadLeaderboardExcluded, setLeaderboardExcluded, purgePlayerCompetitionData } from '../services/leaderboardExclusion.js';
import { playerProbabilityKey, ensurePlayerProbabilityOverrides, FISH_RARITY_WEIGHTS, FISHING_CATEGORY_WEIGHTS } from '../config/fishingProbability.js';
import { adminFishGrantInput, grantFishToPlayer } from '../services/adminFishGrant.js';
import { extendConvenienceEntitlementsForLighthouseTx } from '../services/lighthouseConvenience.js';
import { getAdminPlayerInspector, updateAdminPlayerAttributes, updateAdminPlayerGear } from '../services/adminPlayerInspector.js';

// Admin auth: HMAC-signed, expiring session cookie. Set credentials in .env.
const ADMIN_COOKIE = 'arcane-reelax-admin';
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || process.env.ADMIN_PASSWORD || 'replace-this-admin-session-secret';
const SESSION_MS = 12 * 60 * 60 * 1000;
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

function sign(value: string): string {
  return createHmac('sha256', ADMIN_SESSION_SECRET).update(value).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function adminToken(username: string): string {
  const payload = Buffer.from(JSON.stringify({ username, exp: Date.now() + SESSION_MS })).toString('base64url');
  return payload + '.' + sign(payload);
}

function verifyAdminToken(token: string): { username: string; exp: number } | null {
  const at = token.indexOf('.');
  if (at < 1) return null;
  const payload = token.slice(0, at);
  const signature = token.slice(at + 1);
  if (!safeEqual(signature, sign(payload))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { username: string; exp: number };
    if (parsed.username !== ADMIN_USERNAME || !Number.isFinite(parsed.exp) || parsed.exp <= Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function requireAdmin(req: any, reply: any) {
  const token = req.cookies?.[ADMIN_COOKIE];
  if (!token || !verifyAdminToken(token)) {
    throw new AppError('ADMIN_UNAUTHENTICATED', '请先登录管理后台。', 401);
  }
  return true;
}

async function audit(actor: string, action: string, targetType: string, targetId: string | null, details: Record<string, unknown> = {}) {
  await db.insert(schema.adminAuditLogs).values({ actor, action, targetType, targetId, details });
}

function loginAttemptKey(req: any, username: string) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown') + ':' + username;
}

export async function registerAdminRoutes(app: FastifyInstance) {
  app.get('/api/admin/players/:playerId/inspector', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = z.string().uuid().parse((req.params as any).playerId);
    return getAdminPlayerInspector(playerId);
  });

  app.put('/api/admin/players/:playerId/attributes', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = z.string().uuid().parse((req.params as any).playerId);
    return updateAdminPlayerAttributes(playerId, req.body, ADMIN_USERNAME);
  });

  app.put('/api/admin/players/:playerId/gear/:gearId', async (req, reply) => {
    await requireAdmin(req, reply);
    const { playerId, gearId } = z.object({ playerId: z.string().uuid(), gearId: z.string().uuid() }).parse(req.params);
    return updateAdminPlayerGear(playerId, gearId, req.body, ADMIN_USERNAME);
  });

  app.post('/api/admin/login', async (req, reply) => {
    const body = z.object({ username: z.string().max(64), password: z.string().max(256) }).parse(req.body as any);
    if (!ADMIN_PASSWORD) {
      throw new AppError('ADMIN_NOT_CONFIGURED', '尚未配置管理员密码，请设置 ADMIN_PASSWORD 后重启服务。', 503);
    }
    const key = loginAttemptKey(req, body.username);
    const current = loginAttempts.get(key);
    if (current && current.resetAt > Date.now() && current.count >= 5) {
      throw new AppError('ADMIN_RATE_LIMITED', '登录尝试过于频繁，请 10 分钟后再试。', 429);
    }
    const ok = body.username === ADMIN_USERNAME && safeEqual(body.password, ADMIN_PASSWORD);
    if (!ok) {
      if (!current || current.resetAt <= Date.now()) loginAttempts.set(key, { count: 1, resetAt: Date.now() + 10 * 60_000 });
      else current.count++;
      await audit(body.username.slice(0, 64), 'admin.login_failed', 'admin_session', null, { ip: req.ip });
      throw new AppError('ADMIN_INVALID_CREDENTIALS', '管理员账号或密码不正确。');
    }
    loginAttempts.delete(key);
    const cookieSecure = process.env.COOKIE_SECURE !== undefined
      ? process.env.COOKIE_SECURE === 'true'
      : process.env.NODE_ENV === 'production';
    reply.setCookie(ADMIN_COOKIE, adminToken(body.username), {
      httpOnly: true, sameSite: 'strict', secure: cookieSecure, path: '/', maxAge: Math.floor(SESSION_MS / 1000),
    });
    await audit(body.username, 'admin.login', 'admin_session', null, { ip: req.ip });
    return { success: true };
  });

  app.post('/api/admin/logout', async (req, reply) => {
    reply.clearCookie(ADMIN_COOKIE, { path: '/' });
    return { success: true };
  });

  app.get('/api/admin/me', async (req, reply) => {
    await requireAdmin(req, reply);
    return { username: ADMIN_USERNAME };
  });

  // ============ overview ============
  app.get('/api/admin/overview', async (req, reply) => {
    await requireAdmin(req, reply);
    const [players, accounts, runs, orders, guilds, boats, rounds, today] = await Promise.all([
      db.select({ count: sql<number>`count(*)::int` }).from(schema.players),
      db.select({ count: sql<number>`count(*)::int` }).from(schema.accounts),
      db.select({ count: sql<number>`count(*)::int` }).from(schema.fishingRuns).where(eq(schema.fishingRuns.status, 'running')),
      db.select({ count: sql<number>`count(*)::int` }).from(schema.marketOrders).where(eq(schema.marketOrders.status, 'active')),
      db.select({ count: sql<number>`count(*)::int` }).from(schema.guilds),
      db.select({ count: sql<number>`count(*)::int` }).from(schema.partyBoats).where(eq(schema.partyBoats.status, 'active')),
      db.select({ count: sql<number>`count(*)::int` }).from(schema.arcaneSacrificeRounds),
      db.select({ count: sql<number>`count(*)::int` }).from(schema.dailyCheckIns),
    ]);
    const totals = await db.select({
      gold: sql<number>`coalesce(sum(gold),0)::bigint`,
      relics: sql<number>`coalesce(sum(relics),0)::bigint`,
      fragments: sql<number>`coalesce(sum(fragments),0)::bigint`,
    }).from(schema.players);
    return {
      counts: {
        players: Number(players[0]?.count ?? 0),
        accounts: Number(accounts[0]?.count ?? 0),
        activeRuns: Number(runs[0]?.count ?? 0),
        activeOrders: Number(orders[0]?.count ?? 0),
        guilds: Number(guilds[0]?.count ?? 0),
        partyBoats: Number(boats[0]?.count ?? 0),
        sacrificeRounds: Number(rounds[0]?.count ?? 0),
        todayCheckIns: Number(today[0]?.count ?? 0),
      },
      economy: {
        gold: Number(totals[0]?.gold ?? 0),
        relics: Number(totals[0]?.relics ?? 0),
        fragments: Number(totals[0]?.fragments ?? 0),
      },
      serverTime: new Date().toISOString(),
    };
  });

  // ============ players ============
  app.get('/api/admin/players', async (req, reply) => {
    await requireAdmin(req, reply);
    const q = req.query as any;
    const page = Math.max(1, Number(q.page ?? 1));
    const limit = Math.min(100, Number(q.limit ?? 30));
    const search = String(q.q ?? '');
    const sort = String(q.sort ?? 'level_desc');
    const orderByExpr =
      sort === 'created_desc' ? desc(schema.players.createdAt)
      : sort === 'created_asc' ? asc(schema.players.createdAt)
      : sort === 'gold_desc' ? desc(schema.players.gold)
      : sort === 'relics_desc' ? desc(schema.players.relics)
      : sort === 'fragments_desc' ? desc(schema.players.fragments)
      : sort === 'public_id_asc' ? asc(schema.players.publicId)
      : sort === 'public_id_desc' ? desc(schema.players.publicId)
      : desc(schema.players.level);
    const conds: any[] = [
      sql`NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = ${schema.players.accountId} AND (a.email LIKE '%@bot.reelax.local' OR a.email LIKE '%@system.reelax.local'))`,
    ];
    if (search) {
      conds.push(sql`(${schema.players.nickname} ilike ${'%' + search + '%'} OR ${schema.players.publicId}::text like ${'%' + search + '%'} OR EXISTS (SELECT 1 FROM accounts a WHERE a.id = ${schema.players.accountId} AND a.email ilike ${'%' + search + '%'}) OR EXISTS (SELECT 1 FROM player_login_logs l WHERE l.player_id = ${schema.players.id} AND l.ip ilike ${'%' + search + '%'}))`);
    }
    const rows = await db.select().from(schema.players).where(conds.length ? and(...conds) : undefined)
      .orderBy(orderByExpr, asc(schema.players.publicId)).limit(limit).offset((page - 1) * limit);
    const playerIds = rows.map((p) => p.id);
    const [total, accounts, reincRows, loginLogs] = await Promise.all([
      db.select({ count: sql<number>`count(*)::int` }).from(schema.players).where(conds.length ? and(...conds) : undefined),
      db.select({ id: schema.accounts.id, email: schema.accounts.email }).from(schema.accounts),
      db.select().from(schema.playerReincarnations),
      playerIds.length > 0
        ? db.select({
            playerId: schema.playerLoginLogs.playerId,
            ip: schema.playerLoginLogs.ip,
            createdAt: schema.playerLoginLogs.createdAt,
          }).from(schema.playerLoginLogs)
            .where(inArray(schema.playerLoginLogs.playerId, playerIds))
            .orderBy(desc(schema.playerLoginLogs.createdAt))
        : Promise.resolve([]),
    ]);
    const latestIpMap = new Map<string, { ip: string | null; createdAt: Date }>();
    for (const log of loginLogs) {
      if (!latestIpMap.has(log.playerId)) {
        latestIpMap.set(log.playerId, { ip: log.ip ?? null, createdAt: log.createdAt });
      }
    }
    const accountEmailMap = new Map(accounts.map((a) => [a.id, a.email]));
    const reincMap = new Map(reincRows.map((r) => [r.playerId, r.round]));
    const lbExcluded = await loadLeaderboardExcluded();
    return {
      players: rows.map((p) => {
        const ipInfo = latestIpMap.get(p.id);
        return {
          id: p.id, publicId: p.publicId, nickname: p.nickname,
          email: accountEmailMap.get(p.accountId) ?? '',
          lastIp: ipInfo?.ip ?? null,
          lastLoginAt: ipInfo?.createdAt.toISOString() ?? null,
          level: p.level, reincarnationRound: reincMap.get(p.id) ?? 0,
          experience: p.experience, gold: p.gold, relics: p.relics, fragments: p.fragments,
          unspentStatPoints: p.unspentStatPoints, marketAccessStatus: p.marketAccessStatus, leaderboardExcluded: lbExcluded.has(p.id),
          baseStrength: p.baseStrength, baseIntelligence: p.baseIntelligence, baseLuck: p.baseLuck, baseEndurance: p.baseEndurance,
          currentBiomeId: p.currentBiomeId, createdAt: p.createdAt.toISOString(),
          totalCasts: p.totalCasts, totalFishCaught: p.totalFishCaught,
        };
      }),
      total: Number(total[0]?.count ?? 0),
      page, limit,
    };
  });

  app.post('/api/admin/players/grant-all', async (req, reply) => {
    await requireAdmin(req, reply);
    const body = z.object({
      gold: z.number().int().min(0).optional().default(0),
      relics: z.number().int().min(0).optional().default(0),
      fragments: z.number().int().min(0).optional().default(0),
      reason: z.string().max(120).optional().default('全服补偿'),
    }).parse(req.body as any);
    if (body.gold <= 0 && body.relics <= 0 && body.fragments <= 0) {
      throw new AppError('VALIDATION_ERROR', '请至少填写一项发放数值。');
    }
    const updated = await db.update(schema.players).set({
      gold: sql`${schema.players.gold} + ${body.gold}`,
      relics: sql`${schema.players.relics} + ${body.relics}`,
      fragments: sql`${schema.players.fragments} + ${body.fragments}`,
    }).where(sql`NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = ${schema.players.accountId} AND (a.email LIKE '%@bot.reelax.local' OR a.email LIKE '%@system.reelax.local'))`).returning({ id: schema.players.id });
    await audit(ADMIN_USERNAME, 'player.grant_all', 'player', 'all', { ...body, affected: updated.length });
    return { success: true, affected: updated.length };
  });

  app.post('/api/admin/players/:playerId/grant-fish', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = z.string().uuid().parse((req.params as any).playerId);
    const body = adminFishGrantInput.parse(req.body);
    return grantFishToPlayer(playerId, body, ADMIN_USERNAME);
  });

  app.post('/api/admin/players/:playerId/grant-items', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    const body = z.object({
      chestId: z.string().optional().nullable().default(null),
      chestQuantity: z.number().int().min(0).max(10000).optional().default(0),
      itemId: z.string().optional().nullable().default(null),
      itemQuantity: z.number().int().min(0).max(100000).optional().default(0),
    }).parse(req.body as any);
    const p = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
    if (!p) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。');
    if (body.chestId && body.chestQuantity > 0) {
      await db.insert(schema.playerChests)
        .values({ playerId, chestId: body.chestId, quantity: body.chestQuantity })
        .onConflictDoUpdate({
          target: [schema.playerChests.playerId, schema.playerChests.chestId],
          set: { quantity: sql`${schema.playerChests.quantity} + ${body.chestQuantity}` },
        });
    }
    if (body.itemId && body.itemQuantity > 0) {
      const key = `player-items:${playerId}`;
      const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, key)))[0];
      const counts = row?.value && typeof row.value === 'object' ? { ...(row.value as Record<string, number>) } : {};
      counts[body.itemId] = Number(counts[body.itemId] ?? 0) + body.itemQuantity;
      await db.insert(schema.globalSettings).values({ key, value: counts })
        .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: counts, updatedAt: new Date() } });
    }
    await audit(ADMIN_USERNAME, 'player.grant_items', 'player', playerId, body);
    return { success: true };
  });

  app.post('/api/admin/players/:playerId/leaderboard-exclude', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    const excluded = z.boolean().parse((req.body as any)?.excluded);
    await setLeaderboardExcluded(playerId, excluded);
    if (excluded) await purgePlayerCompetitionData(playerId);
    await audit(ADMIN_USERNAME, 'player.leaderboard_exclude', 'player', playerId, { excluded });
    return { success: true, leaderboardExcluded: excluded };
  });

  app.post('/api/admin/players/:playerId/market-access', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    const status = z.enum(['enabled', 'disabled']).parse((req.body as any)?.status);
    await db.update(schema.players).set({ marketAccessStatus: status }).where(eq(schema.players.id, playerId));
    await audit(ADMIN_USERNAME, 'player.market_access', 'player', playerId, { status });
    return { success: true, marketAccessStatus: status };
  });

  app.post('/api/admin/players/:playerId/grant', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    const body = z.object({
      gold: z.number().int().optional().default(0),
      relics: z.number().int().optional().default(0),
      fragments: z.number().int().optional().default(0),
      statPoints: z.number().int().optional().default(0),
    }).parse(req.body as any);
    const p = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
    if (!p) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。');
    await db.update(schema.players).set({
      gold: sql`${schema.players.gold} + ${Math.max(0, body.gold)}`,
      relics: sql`${schema.players.relics} + ${Math.max(0, body.relics)}`,
      fragments: sql`${schema.players.fragments} + ${Math.max(0, body.fragments)}`,
      unspentStatPoints: sql`${schema.players.unspentStatPoints} + ${Math.max(0, body.statPoints)}`,
    }).where(eq(schema.players.id, playerId));
    await audit(ADMIN_USERNAME, 'player.grant', 'player', playerId, body);
    return { success: true };
  });

  app.post('/api/admin/players/:playerId/level', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    const body = z.object({ level: z.number().int().min(1).max(100000) }).parse(req.body as any);
    const p = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
    if (!p) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。');
    const statPointsGranted = (body.level - p.level) * 3;
    await db.update(schema.players).set({
      level: body.level,
      experience: 0,
      unspentStatPoints: Math.max(0, p.unspentStatPoints + statPointsGranted),
    }).where(eq(schema.players.id, playerId));
    await audit(ADMIN_USERNAME, 'player.set_level', 'player', playerId, { from: p.level, to: body.level, statPointsGranted });
    return { success: true, statPointsGranted };
  });

  app.post('/api/admin/players/:playerId/stats', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    const body = z.object({
      strength: z.number().int().min(0).max(1_000_000),
      intelligence: z.number().int().min(0).max(1_000_000),
      luck: z.number().int().min(0).max(1_000_000),
      endurance: z.number().int().min(0).max(1_000_000),
    }).parse(req.body as any);
    const p = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
    if (!p) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。');
    await db.update(schema.players).set({
      baseStrength: body.strength,
      baseIntelligence: body.intelligence,
      baseLuck: body.luck,
      baseEndurance: body.endurance,
    }).where(eq(schema.players.id, playerId));
    await audit(ADMIN_USERNAME, 'player.set_stats', 'player', playerId, {
      from: { strength: p.baseStrength, intelligence: p.baseIntelligence, luck: p.baseLuck, endurance: p.baseEndurance },
      to: body,
    });
    return { success: true };
  });

  app.get('/api/admin/players/:playerId/probability', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    const p = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
    if (!p) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
    const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, playerProbabilityKey(playerId))))[0];
    const value = row?.value as any;
    return {
      playerId,
      nickname: p.nickname,
      rarityMultipliers: value?.rarityMultipliers ?? {},
      categoryMultipliers: value?.categoryMultipliers ?? {},
      defaults: { rarityWeights: FISH_RARITY_WEIGHTS, categoryWeights: FISHING_CATEGORY_WEIGHTS },
      updatedAt: row?.updatedAt?.toISOString?.() ?? null,
      serverTime: new Date().toISOString(),
    };
  });

  app.put('/api/admin/players/:playerId/probability', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    const body = z.object({
      rarityMultipliers: z.record(z.string(), z.number().min(0).max(1000)),
      categoryMultipliers: z.object({
        relic: z.number().min(0).max(1000).optional(),
        gear: z.number().min(0).max(1000).optional(),
        chest: z.number().min(0).max(1000).optional(),
      }),
    }).parse(req.body as any);
    const p = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
    if (!p) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
    const rarityMultipliers: Record<string, number> = {};
    for (const rarity of RARITY_ORDER) rarityMultipliers[rarity] = Number(body.rarityMultipliers[rarity] ?? 1);
    const value = { rarityMultipliers, categoryMultipliers: body.categoryMultipliers };
    await db.insert(schema.globalSettings).values({ key: playerProbabilityKey(playerId), value })
      .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value, updatedAt: new Date() } });
    await ensurePlayerProbabilityOverrides(playerId, true);
    await audit(ADMIN_USERNAME, 'player.set_probability', 'player', playerId, value);
    return { success: true };
  });

  app.post('/api/admin/players/:playerId/ban', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    const body = z.object({ reason: z.string().max(200).optional().default(''), expiresAt: z.string().optional().nullable().default(null) }).parse(req.body as any);
    const p = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
    if (!p) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。');
    // ban = revoke sessions + restrict market
    await db.update(schema.players).set({ marketAccessStatus: 'banned' }).where(eq(schema.players.id, playerId));
    await db.delete(schema.sessions).where(eq(schema.sessions.accountId, p.accountId));
    await db.execute(sql`INSERT INTO banned_players (player_id, reason, expires_at, created_at) VALUES (${playerId}, ${body.reason}, ${body.expiresAt ? new Date(body.expiresAt) : null}, now()) ON CONFLICT (player_id) DO UPDATE SET reason = EXCLUDED.reason, expires_at = EXCLUDED.expires_at`);
    return { success: true };
  });

  app.post('/api/admin/players/:playerId/unban', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    await db.update(schema.players).set({ marketAccessStatus: 'enabled' }).where(eq(schema.players.id, playerId));
    await db.execute(sql`DELETE FROM banned_players WHERE player_id = ${playerId}`);
    return { success: true };
  });

  app.post('/api/admin/players/:playerId/rename', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    const nickname = z.string().trim().min(2).max(24).parse((req.body as any)?.nickname);
    const taken = await db.select().from(schema.players).where(eq(schema.players.nickname, nickname));
    if (taken.length && taken[0].id !== playerId) throw new AppError('NICKNAME_TAKEN', '角色名已被使用。');
    await db.update(schema.players).set({ nickname }).where(eq(schema.players.id, playerId));
    await audit(ADMIN_USERNAME, 'player.rename', 'player', playerId, { nickname });
    return { success: true };
  });

  app.post('/api/admin/players/:playerId/reset-password', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    const body = z.object({ password: z.string().min(8).max(64).optional() }).parse(req.body as any);
    const p = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
    if (!p) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。');
    const password = body.password ?? ('Tide-' + randomBytes(6).toString('base64url') + '!7');
    await db.update(schema.accounts).set({ passwordHash: await argon2.hash(password) }).where(eq(schema.accounts.id, p.accountId));
    await db.delete(schema.sessions).where(eq(schema.sessions.accountId, p.accountId));
    await audit(ADMIN_USERNAME, 'player.reset_password', 'player', playerId);
    return { success: true, temporaryPassword: body.password ? undefined : password };
  });

  app.post('/api/admin/players/:playerId/clear-fishing', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    await db.update(schema.fishingRuns).set({ status: 'completed', endedAt: new Date(), endReason: 'admin' }).where(and(
      eq(schema.fishingRuns.playerId, playerId), eq(schema.fishingRuns.status, 'running'),
    ));
    return { success: true };
  });

  // ============ CDK codes ============
  app.get('/api/admin/cdks', async (req, reply) => {
    await requireAdmin(req, reply);
    const rows = await db.select().from(schema.cdkCodes).orderBy(desc(schema.cdkCodes.createdAt)).limit(100);
    return { items: rows.map((c) => ({
      code: c.code, kind: c.kind, payload: c.payload, maxRedemptions: c.maxRedemptions,
      redemptions: c.redemptions, expiresAt: c.expiresAt?.toISOString() ?? null, createdAt: c.createdAt.toISOString(),
    })) };
  });

  app.post('/api/admin/cdks', async (req, reply) => {
    await requireAdmin(req, reply);
    const body = z.object({
      count: z.number().int().min(1).max(100).default(1),
      kind: z.string().default('reward'),
      gold: z.number().int().optional().default(0),
      relics: z.number().int().optional().default(0),
      fragments: z.number().int().optional().default(0),
      chestId: z.string().optional().nullable().default(null),
      chestQuantity: z.number().int().optional().default(1),
      itemId: z.string().optional().nullable().default(null),
      itemQuantity: z.number().int().min(0).optional().default(0),
      dualRodEarlyAccess: z.boolean().optional().default(false),
      maxRedemptions: z.number().int().min(1).max(100000).default(1),
      expiresDays: z.number().int().optional().nullable().default(null),
      prefix: z.string().max(12).optional().default('ARC'),
      customCode: z.string().trim().max(32).optional().nullable().default(null),
      allowedPlayerPublicIds: z.array(z.number().int().positive()).max(500).optional().default([]),
    }).parse(req.body as any);
    const allowedIds = [...new Set(body.allowedPlayerPublicIds)];
    let allowedPlayers: Array<{ publicId: number; nickname: string }> = [];
    if (allowedIds.length > 0) {
      const foundPlayers = await db.select({
        publicId: schema.players.publicId,
        nickname: schema.players.nickname,
      }).from(schema.players).where(inArray(schema.players.publicId, allowedIds));
      const foundSet = new Set(foundPlayers.map((p) => Number(p.publicId)));
      const missing = allowedIds.filter((id) => !foundSet.has(id));
      if (missing.length > 0) {
        throw new AppError('PLAYER_NOT_FOUND', `以下玩家 ID 不存在：${missing.join(', ')}`, 400);
      }
      allowedPlayers = foundPlayers.map((p) => ({ publicId: Number(p.publicId), nickname: p.nickname }));
    }
    const codes: string[] = [];
    const rows = [];
    const totalToCreate = body.customCode ? 1 : body.count;
    for (let i = 0; i < totalToCreate; i++) {
      const code = body.customCode
        ? body.customCode.toUpperCase()
        : `${body.prefix.toUpperCase()}-${randomUUID().slice(0, 8).toUpperCase()}`;
      codes.push(code);
      rows.push({
        code,
        kind: body.kind,
        payload: {
          gold: body.gold, relics: body.relics, fragments: body.fragments,
          chestId: body.chestId || null, quantity: body.chestQuantity, chestQuantity: body.chestQuantity,
          itemId: body.itemId || null, itemQuantity: body.itemQuantity,
          dualRodEarlyAccess: body.dualRodEarlyAccess,
          ...(allowedIds.length > 0 ? { allowedPlayerPublicIds: allowedIds, allowedPlayers } : {}),
        },
        maxRedemptions: body.maxRedemptions,
        expiresAt: body.expiresDays ? new Date(Date.now() + body.expiresDays * 86400000) : null,
      });
    }
    await db.insert(schema.cdkCodes).values(rows as any);
    await audit(ADMIN_USERNAME, 'cdk.create', 'cdk', codes[0] ?? 'batch', { count: codes.length, maxRedemptions: body.maxRedemptions, allowedPlayerPublicIds: allowedIds });
    return { codes };
  });

  app.post('/api/admin/cdks/:code/revoke', async (req, reply) => {
    await requireAdmin(req, reply);
    const code = decodeURIComponent(String((req.params as any).code));
    await db.transaction(async (tx) => {
      await tx.delete(schema.cdkRedemptions).where(eq(schema.cdkRedemptions.code, code));
      await tx.delete(schema.cdkCodes).where(eq(schema.cdkCodes.code, code));
    });
    await audit(ADMIN_USERNAME, 'cdk.revoke', 'cdk', code, {});
    return { success: true };
  });

  // ============ events ============
  app.post('/api/admin/events/sacrifice/round', async (req, reply) => {
    await requireAdmin(req, reply);
    const body = z.object({
      resourceType: z.enum(['fish', 'gold', 'relic']),
      target: z.number().int().min(1),
      surgeHours: z.number().int().min(1).max(24).default(4),
    }).parse(req.body as any);
    // close any open round
    await db.update(schema.arcaneSacrificeRounds).set({ status: 'completed', completedAt: new Date(), effectEndsAt: new Date() }).where(eq(schema.arcaneSacrificeRounds.status, 'open'));
    const today = chinaDate();
    const existing = await db.select().from(schema.arcaneSacrificeRounds).where(eq(schema.arcaneSacrificeRounds.dayDate, today));
    const roundNumber = existing.length + 1;
    await db.insert(schema.arcaneSacrificeRounds).values({
      dayDate: today,
      roundNumber,
      cycleOrdinal: roundNumber,
      resourceType: body.resourceType,
      target: body.target,
      progress: 0,
      status: 'open',
      opensAt: new Date(),
    });
    return { success: true, roundNumber };
  });

  app.post('/api/admin/events/sacrifice/complete', async (req, reply) => {
    await requireAdmin(req, reply);
    const round = (await db.select().from(schema.arcaneSacrificeRounds).where(eq(schema.arcaneSacrificeRounds.status, 'open')).orderBy(asc(schema.arcaneSacrificeRounds.roundNumber)).limit(1))[0];
    if (!round) throw new AppError('NO_OPEN_ROUND', '当前没有进行中的轮次。');
    await db.update(schema.arcaneSacrificeRounds).set({
      status: 'completed', completedAt: new Date(),
      progress: round.target,
      effectEndsAt: new Date(Date.now() + 4 * 3600 * 1000),
    }).where(eq(schema.arcaneSacrificeRounds.id, round.id));
    return { success: true };
  });

  // ============ weather / content control ============
  app.post('/api/admin/weather/override', async (req, reply) => {
    await requireAdmin(req, reply);
    const body = z.object({ weatherId: z.string(), biomeId: z.string().optional().nullable().default(null) }).parse(req.body as any);
    const key = body.biomeId ? `weatherOverride:${body.biomeId}` : 'weatherOverride:all';
    await db.insert(schema.globalSettings).values({ key, value: { weatherId: body.weatherId, setAt: new Date().toISOString() } })
      .onConflictDoUpdate({ target: [schema.globalSettings.key], set: { value: { weatherId: body.weatherId, setAt: new Date().toISOString() } } });
    return { success: true };
  });

  app.post('/api/admin/weather/clear-override', async (req, reply) => {
    await requireAdmin(req, reply);
    const biomeId = (req.body as any)?.biomeId ?? null;
    const key = biomeId ? `weatherOverride:${biomeId}` : 'weatherOverride:all';
    await db.delete(schema.globalSettings).where(eq(schema.globalSettings.key, key));
    return { success: true };
  });

  // ============ content ============
  app.get('/api/admin/content/overview', async (req, reply) => {
    await requireAdmin(req, reply);
    const [biomes, fish, rods, baits, weather, chests, achievements, titles, talents, quests] = await Promise.all([
      db.select().from(schema.biomes),
      db.select().from(schema.fish),
      db.select().from(schema.rods),
      db.select().from(schema.baits),
      db.select().from(schema.weather),
      db.select().from(schema.chests),
      db.select().from(schema.achievementDefinitions),
      db.select().from(schema.titles),
      db.select().from(schema.talents),
      db.select().from(schema.questTemplates),
    ]);
    return {
      counts: {
        biomes: biomes.length, fish: fish.length, rods: rods.length, baits: baits.length,
        weather: weather.length, chests: chests.length, achievements: achievements.length,
        titles: titles.length, talents: talents.length, questTemplates: quests.length,
      },
      biomes: biomes.map((b) => ({ id: b.id, name: b.name, requiredLevel: b.requiredLevel, unlockCost: b.unlockCost, valueMultiplier: b.valueMultiplier })),
      fish: fish.map((f) => ({ id: f.id, name: f.name, biomeId: f.biomeId, rarity: f.rarity, sellPrice: f.sellPrice })),
    };
  });

  // ============ fish & biome CRUD ============
  app.get('/api/admin/content/fish', async (req, reply) => {
    await requireAdmin(req, reply);
    const q = req.query as any;
    const search = String(q.q ?? '').trim();
    const biomeId = String(q.biomeId ?? '').trim();
    const rows = await db.select().from(schema.fish).where(and(
      search ? sql`(${schema.fish.name} ilike ${'%' + search + '%'} OR ${schema.fish.id} ilike ${'%' + search + '%'})` : undefined,
      biomeId ? eq(schema.fish.biomeId, biomeId) : undefined,
    )).orderBy(asc(schema.fish.biomeId), asc(schema.fish.rarity), desc(schema.fish.sellPrice)).limit(Math.min(500, Number(q.limit ?? 200)));
    return { items: rows };
  });

  app.post('/api/admin/content/fish', async (req, reply) => {
    await requireAdmin(req, reply);
    const body = z.object({
      id: z.string().min(2).max(64).regex(/^[a-z0-9_]+$/),
      name: z.string().min(1).max(64),
      description: z.string().max(255).default(''),
      biomeId: z.string().min(1).max(16),
      rarity: z.string().min(1).max(16),
      sellPrice: z.number().int().min(0),
      imagePath: z.string().max(255).default(''),
    }).parse(req.body as any);
    const existing = await db.select().from(schema.fish).where(eq(schema.fish.id, body.id));
    if (existing.length) throw new AppError('FISH_EXISTS', '鱼种 ID 已存在。');
    const row = (await db.insert(schema.fish).values(body).returning())[0];
    await audit(ADMIN_USERNAME, 'content.fish.create', 'fish', row.id, body);
    return { item: row };
  });

  app.put('/api/admin/content/fish/:fishId', async (req, reply) => {
    await requireAdmin(req, reply);
    const fishId = String((req.params as any).fishId);
    const body = z.object({
      name: z.string().min(1).max(64).optional(),
      description: z.string().max(255).optional(),
      biomeId: z.string().min(1).max(16).optional(),
      rarity: z.string().min(1).max(16).optional(),
      sellPrice: z.number().int().min(0).optional(),
      imagePath: z.string().max(255).optional(),
    }).parse(req.body as any);
    const row = (await db.update(schema.fish).set(body).where(eq(schema.fish.id, fishId)).returning())[0];
    if (!row) throw new AppError('FISH_NOT_FOUND', '鱼种不存在。', 404);
    await audit(ADMIN_USERNAME, 'content.fish.update', 'fish', fishId, body);
    return { item: row };
  });

  app.delete('/api/admin/content/fish/:fishId', async (req, reply) => {
    await requireAdmin(req, reply);
    const fishId = String((req.params as any).fishId);
    const used = await db.select({ count: sql<number>`count(*)::int` }).from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.fishId, fishId));
    if (Number(used[0]?.count ?? 0) > 0) throw new AppError('FISH_IN_USE', '背包中仍有该鱼获，暂不能删除。');
    await db.delete(schema.fish).where(eq(schema.fish.id, fishId));
    await audit(ADMIN_USERNAME, 'content.fish.delete', 'fish', fishId);
    return { success: true };
  });

  app.get('/api/admin/content/biomes', async (req, reply) => {
    await requireAdmin(req, reply);
    const rows = await db.select().from(schema.biomes).orderBy(asc(schema.biomes.orderIndex));
    const fishCounts = await db.select({ biomeId: schema.fish.biomeId, count: sql<number>`count(*)::int` }).from(schema.fish).groupBy(schema.fish.biomeId);
    const countMap = new Map(fishCounts.map((x) => [x.biomeId, Number(x.count)]));
    return { items: rows.map((row) => ({ ...row, fishCount: countMap.get(row.id) ?? 0 })) };
  });

  app.post('/api/admin/content/biomes', async (req, reply) => {
    await requireAdmin(req, reply);
    const body = z.object({
      id: z.string().regex(/^b_\d{3}$/), name: z.string().min(1).max(32), theme: z.string().min(1).max(500),
      requiredLevel: z.number().int().min(0), unlockCost: z.number().int().min(0), valueMultiplier: z.number().min(1).max(10),
      directGoldMin: z.number().int().min(0).default(50), directGoldMax: z.number().int().min(0).default(100),
      orderIndex: z.number().int().min(0).default(0),
    }).parse(req.body as any);
    const row = (await db.insert(schema.biomes).values(body).returning())[0];
    await audit(ADMIN_USERNAME, 'content.biome.create', 'biome', row.id, body);
    return { item: row };
  });

  app.put('/api/admin/content/biomes/:biomeId', async (req, reply) => {
    await requireAdmin(req, reply);
    const biomeId = String((req.params as any).biomeId);
    const body = z.object({
      name: z.string().min(1).max(32).optional(), theme: z.string().min(1).max(500).optional(),
      requiredLevel: z.number().int().min(0).optional(), unlockCost: z.number().int().min(0).optional(),
      valueMultiplier: z.number().min(1).max(10).optional(), directGoldMin: z.number().int().min(0).optional(),
      directGoldMax: z.number().int().min(0).optional(), orderIndex: z.number().int().min(0).optional(),
    }).parse(req.body as any);
    const row = (await db.update(schema.biomes).set(body).where(eq(schema.biomes.id, biomeId)).returning())[0];
    if (!row) throw new AppError('BIOME_NOT_FOUND', '地图不存在。', 404);
    await audit(ADMIN_USERNAME, 'content.biome.update', 'biome', biomeId, body);
    return { item: row };
  });

  // ============ announcements ============
  app.get('/api/admin/announcements', async (req, reply) => {
    await requireAdmin(req, reply);
    return { items: await db.select().from(schema.announcements).orderBy(desc(schema.announcements.createdAt)).limit(100) };
  });

  app.post('/api/admin/announcements', async (req, reply) => {
    await requireAdmin(req, reply);
    const body = z.object({ title: z.string().min(1).max(80), body: z.string().min(1).max(4000), level: z.enum(['info','success','warning','danger']).default('info'), expiresAt: z.string().datetime().nullable().optional() }).parse(req.body as any);
    const row = (await db.insert(schema.announcements).values({ title: body.title, body: body.body, level: body.level, expiresAt: body.expiresAt ? new Date(body.expiresAt) : null }).returning())[0];
    await audit(ADMIN_USERNAME, 'announcement.create', 'announcement', row.id, { title: row.title });
    return { item: row };
  });

  app.put('/api/admin/announcements/:announcementId', async (req, reply) => {
    await requireAdmin(req, reply);
    const id = String((req.params as any).announcementId);
    const body = z.object({ title: z.string().min(1).max(80).optional(), body: z.string().min(1).max(4000).optional(), level: z.enum(['info','success','warning','danger']).optional(), isActive: z.boolean().optional() }).parse(req.body as any);
    const row = (await db.update(schema.announcements).set(body).where(eq(schema.announcements.id, id)).returning())[0];
    if (!row) throw new AppError('ANNOUNCEMENT_NOT_FOUND', '公告不存在。', 404);
    await audit(ADMIN_USERNAME, 'announcement.update', 'announcement', id, body);
    return { item: row };
  });

  app.delete('/api/admin/announcements/:announcementId', async (req, reply) => {
    await requireAdmin(req, reply);
    const id = String((req.params as any).announcementId);
    const row = (await db.delete(schema.announcements).where(eq(schema.announcements.id, id)).returning())[0];
    if (!row) throw new AppError('ANNOUNCEMENT_NOT_FOUND', '公告不存在。', 404);
    await audit(ADMIN_USERNAME, 'announcement.delete', 'announcement', id, { title: row.title });
    return { success: true };
  });

  // ============ settings ============
  const INTERNAL_SETTING_PREFIXES = [
    'cdk-idemp:',
    'player-pity:',
    'player-items:',
    'player-rename-count:',
    'player-lighthouse-titles:',
    'dualRodEarlyAccess:',
    'daily-artifacts:',
    'fish-inventory-settings:',
    'gear-loadouts:',
    'wb-session:',
    'weekly-shop:',
    'routeAssistant:',
    'routeAssistantSettings:',
    'admin-player-probability:',
    'reincarnation:',
  ];
  const INTERNAL_SETTING_KEYS = new Set(['admin-rmt-reviews', 'leaderboard-excluded-players']);

  app.get('/api/admin/settings', async (req, reply) => {
    await requireAdmin(req, reply);
    const includeInternal = String((req.query as any)?.includeInternal ?? '') === '1';
    const rows = await db.select().from(schema.globalSettings).orderBy(asc(schema.globalSettings.key));
    const items = includeInternal
      ? rows
      : rows.filter((row) => !INTERNAL_SETTING_KEYS.has(row.key) && !INTERNAL_SETTING_PREFIXES.some((p) => row.key.startsWith(p)));
    return { items };
  });

  app.put('/api/admin/settings/:key', async (req, reply) => {
    await requireAdmin(req, reply);
    const key = String((req.params as any).key);
    if (key === 'admin-rmt-reviews') {
      throw new AppError('RMT_SETTING_PROTECTED', '请通过倒金审查专用功能修改审查数据。', 403);
    }
    const body = z.object({ value: z.unknown() }).parse(req.body as any);
    const row = (await db.insert(schema.globalSettings).values({ key, value: body.value })
      .onConflictDoUpdate({ target: [schema.globalSettings.key], set: { value: body.value, updatedAt: new Date() } }).returning())[0];
    const auditValue = key === 'mail.smtp' && body.value && typeof body.value === 'object'
      ? { ...(body.value as Record<string, unknown>), password: body.value && (body.value as any).password ? '***' : '' }
      : body.value;
    await audit(ADMIN_USERNAME, 'setting.update', 'setting', key, { value: auditValue });
    return { item: row };
  });

  app.post('/api/admin/mail/test', async (req, reply) => {
    await requireAdmin(req, reply);
    const body = z.object({ to: z.string().email() }).parse(req.body as any);
    await sendMail(body.to, '【奥术摸鱼大师】邮件配置测试', '如果你收到这封邮件，说明 SMTP 邮件服务配置成功。');
    await audit(ADMIN_USERNAME, 'settings.mail_test', 'mail', body.to, {});
    return { success: true };
  });

  // ============ market / social oversight ============
  app.get('/api/admin/market/orders', async (req, reply) => {
    await requireAdmin(req, reply);
    const rows = await db.select().from(schema.marketOrders).orderBy(desc(schema.marketOrders.createdAt)).limit(200);
    const owners = await db.select({ id: schema.players.id, nickname: schema.players.nickname, publicId: schema.players.publicId }).from(schema.players);
    const ownerMap = new Map(owners.map((o) => [o.id, o]));
    return { items: rows.map((o) => ({ ...o, owner: ownerMap.get(o.ownerId) ?? null })) };
  });

  app.post('/api/admin/market/orders/:orderId/cancel', async (req, reply) => {
    await requireAdmin(req, reply);
    const id = String((req.params as any).orderId);
    await closeMarketOrder(id);
    await audit(ADMIN_USERNAME, 'market.order.cancel', 'market_order', id);
    return { success: true };
  });

  app.get('/api/admin/social/overview', async (req, reply) => {
    await requireAdmin(req, reply);
    const [guilds, boats, members] = await Promise.all([
      db.select().from(schema.guilds)
        .where(sql`NOT EXISTS (SELECT 1 FROM players p JOIN accounts a ON a.id = p.account_id WHERE p.id = ${schema.guilds.leaderId} AND a.email LIKE '%@bot.reelax.local')`)
        .orderBy(desc(schema.guilds.level)).limit(100),
      db.select().from(schema.partyBoats).orderBy(desc(schema.partyBoats.createdAt)).limit(100),
      db.select({ guildId: schema.guildMembers.guildId, count: sql<number>`count(*)::int` }).from(schema.guildMembers).groupBy(schema.guildMembers.guildId),
    ]);
    const memberMap = new Map(members.map((m) => [m.guildId, Number(m.count)]));
    return { guilds: guilds.map((g) => ({ ...g, memberCount: memberMap.get(g.id) ?? 0 })), boats };
  });

  // ============ AI bots & bot guilds ============
  app.get('/api/admin/bots/overview', async (req, reply) => {
    await requireAdmin(req, reply);
    const [status, botCountRow, botGuilds, memberCounts] = await Promise.all([
      getBotSystemStatus(),
      db.select({
        count: sql<number>`count(*)::int`,
        minLevel: sql<number>`COALESCE(min(${schema.players.level}), 0)::int`,
        maxLevel: sql<number>`COALESCE(max(${schema.players.level}), 0)::int`,
        avgLevel: sql<number>`COALESCE(round(avg(${schema.players.level})), 0)::int`,
      })
        .from(schema.players)
        .innerJoin(schema.accounts, eq(schema.players.accountId, schema.accounts.id))
        .where(sql`${schema.accounts.email} LIKE '%@bot.reelax.local'`),
      db.select().from(schema.guilds)
        .where(sql`EXISTS (SELECT 1 FROM players p JOIN accounts a ON a.id = p.account_id WHERE p.id = ${schema.guilds.leaderId} AND a.email LIKE '%@bot.reelax.local')`)
        .orderBy(desc(schema.guilds.level), asc(schema.guilds.name)),
      db.select({ guildId: schema.guildMembers.guildId, count: sql<number>`count(*)::int` }).from(schema.guildMembers).groupBy(schema.guildMembers.guildId),
    ]);
    const mMap = new Map(memberCounts.map((m) => [m.guildId, Number(m.count)]));
    return {
      status,
      summary: {
        botCount: Number(botCountRow[0]?.count ?? 0),
        botGuildCount: botGuilds.length,
        minLevel: Number(botCountRow[0]?.minLevel ?? 0),
        maxLevel: Number(botCountRow[0]?.maxLevel ?? 0),
        avgLevel: Number(botCountRow[0]?.avgLevel ?? 0),
      },
      guilds: botGuilds.map((g) => ({
        id: g.id,
        name: g.name,
        tag: g.tag,
        level: g.level,
        treasuryGold: g.treasuryGold,
        announcement: g.announcement,
        memberCount: mMap.get(g.id) ?? 0,
      })),
    };
  });

  app.get('/api/admin/bots/players', async (req, reply) => {
    await requireAdmin(req, reply);
    const q = (req.query ?? {}) as any;
    const page = Math.max(1, Number(q.page ?? 1));
    const limit = Math.min(100, Math.max(10, Number(q.limit ?? 30)));
    const search = String(q.q ?? '').trim();
    const guildId = String(q.guildId ?? '').trim();

    const conds: any[] = [
      sql`EXISTS (SELECT 1 FROM accounts a WHERE a.id = ${schema.players.accountId} AND a.email LIKE '%@bot.reelax.local')`,
    ];
    if (search) {
      conds.push(sql`(${schema.players.nickname} ilike ${'%' + search + '%'} OR ${schema.players.publicId}::text like ${'%' + search + '%'})`);
    }
    if (guildId) {
      conds.push(sql`EXISTS (SELECT 1 FROM guild_members gm WHERE gm.player_id = ${schema.players.id} AND gm.guild_id = ${guildId})`);
    }

    const [rows, totalRow, memberships, guilds] = await Promise.all([
      db.select().from(schema.players).where(and(...conds)).orderBy(desc(schema.players.level), asc(schema.players.publicId)).limit(limit).offset((page - 1) * limit),
      db.select({ count: sql<number>`count(*)::int` }).from(schema.players).where(and(...conds)),
      db.select().from(schema.guildMembers),
      db.select({ id: schema.guilds.id, name: schema.guilds.name, tag: schema.guilds.tag }).from(schema.guilds),
    ]);
    const guildMap = new Map(guilds.map((g) => [g.id, g]));
    const memberGuildMap = new Map(memberships.map((m) => [m.playerId, guildMap.get(m.guildId) ?? null]));

    return {
      items: rows.map((p) => {
        const g = memberGuildMap.get(p.id);
        return {
          id: p.id,
          publicId: p.publicId,
          nickname: p.nickname,
          level: p.level,
          gold: p.gold,
          currentBiomeId: p.currentBiomeId,
          totalCasts: p.totalCasts,
          totalFishCaught: p.totalFishCaught,
          baseStrength: p.baseStrength,
          baseIntelligence: p.baseIntelligence,
          baseLuck: p.baseLuck,
          baseEndurance: p.baseEndurance,
          guildId: g?.id ?? null,
          guildName: g?.name ?? '无公会',
          guildTag: g?.tag ?? '',
        };
      }),
      total: Number(totalRow[0]?.count ?? 0),
      page,
      limit,
    };
  });

  app.post('/api/admin/bots/toggle', async (req, reply) => {
    await requireAdmin(req, reply);
    const enabled = z.boolean().parse((req.body as any)?.enabled);
    const res = await setBotSimulationEnabled(enabled);
    await audit(ADMIN_USERNAME, 'bots.toggle', 'bot_system', 'global', res);
    return { success: true, ...res };
  });

  app.post('/api/admin/bots/sync-now', async (req, reply) => {
    await requireAdmin(req, reply);
    await runBotBootstrapAndTick(true);
    await audit(ADMIN_USERNAME, 'bots.sync_now', 'bot_system', 'global', {});
    return { success: true };
  });

  app.put('/api/admin/bots/guilds/:guildId', async (req, reply) => {
    await requireAdmin(req, reply);
    const guildId = String((req.params as any).guildId);
    const body = z.object({
      name: z.string().trim().min(1).max(24).optional(),
      tag: z.string().trim().min(1).max(8).optional(),
      level: z.number().int().min(1).max(500).optional(),
      announcement: z.string().max(120).optional(),
    }).parse(req.body as any);
    const updated = (await db.update(schema.guilds).set(body).where(eq(schema.guilds.id, guildId)).returning())[0];
    if (!updated) throw new AppError('GUILD_NOT_FOUND', '人机公会不存在。', 404);
    await audit(ADMIN_USERNAME, 'bots.guild.update', 'guild', guildId, body);
    return { guild: updated };
  });

  app.put('/api/admin/bots/players/:playerId', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    const body = z.object({
      nickname: z.string().trim().min(1).max(24).optional(),
      level: z.number().int().min(1).max(20_000).optional(),
      gold: z.number().int().min(0).optional(),
    }).parse(req.body as any);
    const updated = (await db.update(schema.players).set(body).where(eq(schema.players.id, playerId)).returning())[0];
    if (!updated) throw new AppError('PLAYER_NOT_FOUND', '人机玩家不存在。', 404);
    await audit(ADMIN_USERNAME, 'bots.player.update', 'player', playerId, body);
    return { player: updated };
  });

  app.delete('/api/admin/bots/players/:playerId', async (req, reply) => {
    await requireAdmin(req, reply);
    const playerId = String((req.params as any).playerId);
    const p = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
    if (!p) throw new AppError('PLAYER_NOT_FOUND', '人机玩家不存在。', 404);
    await db.delete(schema.accounts).where(eq(schema.accounts.id, p.accountId));
    await audit(ADMIN_USERNAME, 'bots.player.delete', 'player', playerId, { nickname: p.nickname });
    return { success: true };
  });

  app.get('/api/admin/audit', async (req, reply) => {
    await requireAdmin(req, reply);
    const limit = Math.min(500, Number((req.query as any).limit ?? 200));
    return { items: await db.select().from(schema.adminAuditLogs).orderBy(desc(schema.adminAuditLogs.createdAt)).limit(limit) };
  });

  // ============ leaderboard ============
  app.post('/api/admin/leaderboards/regenerate', async (req, reply) => {
    await requireAdmin(req, reply);
    const today = chinaDate();
    const categories = ['level', 'gold', 'totalCasts', 'totalFishCaught', 'fishpedia'];
    for (const category of categories) {
      const entries = await computeFor(category);
      await db.insert(schema.leaderboardSnapshots).values({ category, date: today, generatedAt: new Date(), entries })
        .onConflictDoUpdate({ target: [schema.leaderboardSnapshots.category, schema.leaderboardSnapshots.date], set: { entries, generatedAt: new Date() } });
    }
    return { success: true, date: today };
  });

  // ============ global buff ============
  app.get('/api/admin/global-buffs', async (req, reply) => {
    await requireAdmin(req, reply);
    const rows = await db.select().from(schema.globalBuffs).where(sql`${schema.globalBuffs.endsAt} > now()`).orderBy(desc(schema.globalBuffs.endsAt));
    return {
      items: rows.map((b) => ({
        id: b.id,
        buffType: b.buffType,
        bonusBasisPoints: b.bonusBasisPoints,
        startsAt: b.startsAt.toISOString(),
        endsAt: b.endsAt.toISOString(),
      })),
    };
  });

  app.post('/api/admin/global-buff', async (req, reply) => {
    await requireAdmin(req, reply);
    const body = z.object({
      buffType: z.enum(['experience', 'gold', 'strength', 'intelligence', 'luck', 'endurance']),
      bonusBasisPoints: z.number().int(),
      durationHours: z.number().int().min(1).max(720),
    }).parse(req.body as any);
    await db.insert(schema.globalBuffs).values({
      buffType: body.buffType,
      bonusBasisPoints: body.bonusBasisPoints,
      startsAt: new Date(),
      endsAt: new Date(Date.now() + body.durationHours * 3600 * 1000),
    });
    await audit(ADMIN_USERNAME, 'global_buff.create', 'buff', body.buffType, body);
    return { success: true };
  });

  app.delete('/api/admin/global-buffs/:buffId', async (req, reply) => {
    await requireAdmin(req, reply);
    const buffId = String((req.params as any).buffId);
    await db.delete(schema.globalBuffs).where(eq(schema.globalBuffs.id, buffId));
    await audit(ADMIN_USERNAME, 'global_buff.delete', 'buff', buffId);
    return { success: true };
  });

  // ============ lighthouse & broadcast ============
  app.post('/api/admin/lighthouse/light', async (req, reply) => {
    await requireAdmin(req, reply);
    const minutes = z.number().int().min(1).max(43200).parse((req.body as any)?.minutes ?? 60);
    const key = 'lighthouse-lottery-state';
    const nextState = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key})::bigint)`);
      const now = new Date();
      const row = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, key)))[0];
      const prev = (row?.value && typeof row.value === 'object' ? row.value : {}) as any;
      const prevMs = typeof prev.litUntil === 'string' ? Date.parse(prev.litUntil) : Number.NaN;
      const baseMs = Number.isFinite(prevMs) ? Math.max(now.getTime(), prevMs) : now.getTime();
      const litUntilIso = new Date(baseMs + minutes * 60_000).toISOString();
      const state = {
        totalContributedGold: Number(prev.totalContributedGold ?? 0),
        currentStepGold: Number(prev.currentStepGold ?? 0),
        litUntil: litUntilIso,
      };
      await tx.insert(schema.globalSettings).values({ key, value: state })
        .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: state, updatedAt: now } });
      await extendConvenienceEntitlementsForLighthouseTx(
        tx,
        Number.isFinite(prevMs) ? new Date(prevMs) : null,
        new Date(litUntilIso),
        now,
      );
      return state;
    });
    await audit(ADMIN_USERNAME, 'lighthouse.light', 'lighthouse', key, { minutes, litUntil: nextState.litUntil });
    return { success: true, litUntil: nextState.litUntil };
  });

  app.post('/api/admin/broadcast', async (req, reply) => {
    await requireAdmin(req, reply);
    const body = z.object({
      message: z.string().trim().min(1).max(200),
      minutes: z.number().int().min(1).max(1440).optional().default(30),
    }).parse(req.body as any);
    const now = new Date();
    await db.insert(schema.announcements).values({
      title: '全服通知',
      content: body.message,
      level: 'warning',
      isPinned: true,
      startsAt: now,
      endsAt: new Date(now.getTime() + body.minutes * 60_000),
    } as any);
    await audit(ADMIN_USERNAME, 'broadcast.send', 'announcement', 'global', body);
    return { success: true };
  });

  // ============ QQ whitelist ============
  app.get('/api/admin/qq-whitelist', async (req, reply) => {
    await requireAdmin(req, reply);
    const cfg = await loadQqWhitelist();
    return {
      enabled: cfg.enabled,
      qqNumbers: cfg.qqNumbers,
      count: cfg.qqNumbers.length,
      updatedAt: cfg.updatedAt,
    };
  });

  app.put('/api/admin/qq-whitelist', async (req, reply) => {
    await requireAdmin(req, reply);
    const body = z.object({
      enabled: z.boolean().optional(),
      qqNumbers: z.array(z.string()).optional(),
      rawText: z.string().optional(),
      mode: z.enum(['replace', 'append', 'remove']).optional().default('replace'),
    }).parse(req.body as any);
    const saved = await saveQqWhitelist(body);
    await audit(ADMIN_USERNAME, 'security.qq_whitelist.update', 'setting', 'security.qqWhitelist', {
      enabled: saved.enabled,
      mode: body.mode,
      count: saved.qqNumbers.length,
    });
    return {
      enabled: saved.enabled,
      qqNumbers: saved.qqNumbers,
      count: saved.qqNumbers.length,
      updatedAt: saved.updatedAt,
    };
  });


  // ============ RMT / Gold-transfer detection & review (倒金审查) ============
  app.get('/api/admin/rmt/reviews', async (req, reply) => {
    await requireAdmin(req, reply);
    const q = (req.query ?? {}) as any;
    const minRatio = Math.max(1, Number(q.minRatio ?? 5));
    const minGross = Math.max(0, Number(q.minGross ?? 100000));
    const statusFilter = String(q.status ?? 'all');
    const assetTypeFilter = String(q.assetType ?? 'all');
    const limit = Math.min(300, Math.max(1, Number(q.limit ?? 100)));

    const [tradeRows, reviewsMap, fishRows] = await Promise.all([
      db.select().from(schema.marketTrades).orderBy(desc(schema.marketTrades.createdAt)).limit(2000),
      loadRmtReviews(),
      db.select().from(schema.fish),
    ]);

    const orderIds = [...new Set(tradeRows.flatMap((t) => [t.sellerOrderId, t.buyerOrderId]).filter((id): id is string => !!id))];
    const playerIds = [...new Set(tradeRows.flatMap((t) => [t.sellerId, t.buyerId]).filter(Boolean))];

    const [orderRows, playerRows, bannedRows] = await Promise.all([
      orderIds.length ? db.select().from(schema.marketOrders).where(inArray(schema.marketOrders.id, orderIds)) : Promise.resolve([]),
      playerIds.length ? db.select({
        id: schema.players.id,
        publicId: schema.players.publicId,
        nickname: schema.players.nickname,
        level: schema.players.level,
        gold: schema.players.gold,
        goldPenaltyTotal: schema.players.goldPenaltyTotal,
        marketAccessStatus: schema.players.marketAccessStatus,
      }).from(schema.players).where(inArray(schema.players.id, playerIds)) : Promise.resolve([]),
      playerIds.length ? db.select().from(schema.bannedPlayers).where(inArray(schema.bannedPlayers.playerId, playerIds)) : Promise.resolve([]),
    ]);

    const gearIds = [...new Set(orderRows.map((o) => o.gearId).filter((id): id is string => !!id))];
    const gearRows = gearIds.length ? await db.select().from(schema.gearItems).where(inArray(schema.gearItems.id, gearIds)) : [];

    const fishMap = new Map(fishRows.map((f) => [f.id, f]));
    const orderMap = new Map(orderRows.map((o) => [o.id, o]));
    const gearMap = new Map(gearRows.map((g) => [g.id, g]));
    const playerMap = new Map(playerRows.map((p) => [p.id, p]));
    const bannedSet = new Set(bannedRows.map((b) => b.playerId));

    const flaggedAll: any[] = [];
    let pendingCount = 0;
    let handledCount = 0;

    for (const t of tradeRows) {
      if (assetTypeFilter !== 'all' && t.assetType !== assetTypeFilter) continue;
      const metrics = evaluateTradeRef(t, fishMap, orderMap, gearMap);
      if (metrics.priceRatio < minRatio || metrics.gross < minGross) continue;

      const review = reviewsMap[t.id] ?? null;
      const reviewStatus = review?.status ?? 'pending';
      if (reviewStatus === 'pending') pendingCount += 1;
      else handledCount += 1;

      if (statusFilter === 'pending' && reviewStatus !== 'pending') continue;
      if (statusFilter === 'handled' && reviewStatus === 'pending') continue;

      const seller = playerMap.get(t.sellerId);
      const buyer = playerMap.get(t.buyerId);
      flaggedAll.push({
        id: t.id,
        assetType: t.assetType,
        assetName: metrics.assetName,
        assetRarity: metrics.assetRarity,
        assetQuality: metrics.assetQuality,
        assetUpgradeLevel: metrics.assetUpgradeLevel,
        assetUnavailable: metrics.assetUnavailable,
        assetHistoryEstimated: metrics.assetHistoryEstimated,
        referenceReliable: metrics.referenceReliable,
        unitPrice: Number(t.unitPrice),
        quantity: Number(t.quantity),
        gross: metrics.gross,
        refUnitValue: metrics.refUnitValue,
        refTotalValue: metrics.refTotalValue,
        excessGold: metrics.excessGold,
        priceRatio: metrics.priceRatio,
        seller: {
          id: t.sellerId,
          publicId: seller?.publicId ?? 0,
          nickname: seller?.nickname ?? t.sellerId.slice(0, 8),
          level: seller?.level ?? 0,
          gold: Number(seller?.gold ?? 0),
          goldPenaltyTotal: Number(seller?.goldPenaltyTotal ?? 0),
          marketAccessStatus: seller?.marketAccessStatus ?? 'enabled',
          isBanned: bannedSet.has(t.sellerId) || seller?.marketAccessStatus === 'banned',
        },
        buyer: {
          id: t.buyerId,
          publicId: buyer?.publicId ?? 0,
          nickname: buyer?.nickname ?? t.buyerId.slice(0, 8),
          level: buyer?.level ?? 0,
          gold: Number(buyer?.gold ?? 0),
          goldPenaltyTotal: Number(buyer?.goldPenaltyTotal ?? 0),
          marketAccessStatus: buyer?.marketAccessStatus ?? 'enabled',
          isBanned: bannedSet.has(t.buyerId) || buyer?.marketAccessStatus === 'banned',
        },
        reviewStatus,
        review,
        createdAt: t.createdAt.toISOString(),
      });
    }

    return {
      items: flaggedAll.slice(0, limit),
      summary: { totalFlagged: flaggedAll.length, pendingCount, handledCount },
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/admin/rmt/trades/:tradeId/action', async (req, reply) => {
    await requireAdmin(req, reply);
    const tradeId = z.string().uuid().parse((req.params as any).tradeId);
    const body = z.object({
      target: z.enum(['seller', 'buyer', 'both']).default('seller'),
      fineMultiplier: z.number().min(0).max(100).default(0),
      fineBase: z.enum(['gross', 'excess']).default('gross'),
      closeMarket: z.boolean().default(false),
      banAccount: z.boolean().default(false),
      banReason: z.string().max(200).optional().default('倒金违规'),
      ignoreOnly: z.boolean().default(false),
      note: z.string().max(200).optional().default(''),
    }).parse(req.body as any);

    const trade = (await db.select().from(schema.marketTrades).where(eq(schema.marketTrades.id, tradeId)))[0];
    if (!trade) throw new AppError('TRADE_NOT_FOUND', '未找到该成交记录。', 404);

    const [fishRows, orderRows] = await Promise.all([
      trade.fishId ? db.select().from(schema.fish).where(eq(schema.fish.id, trade.fishId)) : Promise.resolve([]),
      trade.sellerOrderId || trade.buyerOrderId
        ? db.select().from(schema.marketOrders).where(inArray(schema.marketOrders.id, [trade.sellerOrderId, trade.buyerOrderId].filter((x): x is string => !!x)))
        : Promise.resolve([]),
    ]);
    const gearIds = orderRows.map((o) => o.gearId).filter((x): x is string => !!x);
    const gearRows = gearIds.length ? await db.select().from(schema.gearItems).where(inArray(schema.gearItems.id, gearIds)) : [];

    const metrics = evaluateTradeRef(
      trade,
      new Map(fishRows.map((f) => [f.id, f])),
      new Map(orderRows.map((o) => [o.id, o])),
      new Map(gearRows.map((g) => [g.id, g])),
    );

    const baseVal = body.fineBase === 'excess' ? metrics.excessGold : metrics.gross;
    const fineAmount = body.ignoreOnly ? 0 : computeRmtFineAmount(baseVal, body.fineMultiplier);

    const targetIds = body.ignoreOnly
      ? []
      : body.target === 'both'
        ? [...new Set([trade.sellerId, trade.buyerId])]
        : body.target === 'buyer'
          ? [trade.buyerId]
          : [trade.sellerId];

    const affectedPlayers: Array<{ playerId: string; nickname: string; goldAfter: number; marketAccessStatus: string }> = [];

    await db.transaction(async (tx) => {
      await lockRmtReviewsTx(tx);
      const reviews = await loadRmtReviews(tx);
      if (reviews[tradeId]?.status && reviews[tradeId].status !== 'pending') {
        throw new AppError('RMT_ALREADY_HANDLED', '该交易已处理，不能重复处置。', 409);
      }
      await lockPlayersTx(tx, targetIds);
      if (!body.ignoreOnly && targetIds.length > 0) {
        const targetPlayers = await tx.select().from(schema.players).where(inArray(schema.players.id, targetIds)).orderBy(asc(schema.players.id));
        for (const tp of targetPlayers) {
          let nextMarketStatus = tp.marketAccessStatus;
          if (body.banAccount) nextMarketStatus = 'banned';
          else if (body.closeMarket) nextMarketStatus = 'disabled';

          const [updated] = await tx.update(schema.players).set({
            gold: sql`${schema.players.gold} - ${fineAmount}`,
            goldPenaltyTotal: sql`${schema.players.goldPenaltyTotal} + ${fineAmount}`,
            marketAccessStatus: nextMarketStatus,
          }).where(eq(schema.players.id, tp.id)).returning();

          if (body.banAccount) {
            await tx.delete(schema.sessions).where(eq(schema.sessions.accountId, tp.accountId));
            await tx.execute(sql`INSERT INTO banned_players (player_id, reason, expires_at, created_at) VALUES (${tp.id}, ${body.banReason || '倒金违规'}, NULL, now()) ON CONFLICT (player_id) DO UPDATE SET reason = EXCLUDED.reason, expires_at = EXCLUDED.expires_at`);
          }

          affectedPlayers.push({
            playerId: tp.id,
            nickname: tp.nickname,
            goldAfter: Number(updated?.gold ?? tp.gold),
            marketAccessStatus: nextMarketStatus,
          });
        }
      }

      reviews[tradeId] = {
        status: body.ignoreOnly ? 'ignored' : 'penalized',
        target: body.ignoreOnly ? null : body.target,
        fineMultiplier: body.ignoreOnly ? 0 : body.fineMultiplier,
        fineBase: body.fineBase,
        fineAmount,
        closeMarket: body.ignoreOnly ? false : body.closeMarket,
        banAccount: body.ignoreOnly ? false : body.banAccount,
        banReason: body.banReason,
        note: body.note,
        handledBy: ADMIN_USERNAME,
        handledAt: new Date().toISOString(),
        affectedPlayers,
      };
      await saveRmtReviews(reviews, tx);
      await tx.insert(schema.adminAuditLogs).values({
        actor: ADMIN_USERNAME, action: body.ignoreOnly ? 'rmt.ignore' : 'rmt.penalize',
        targetType: 'market_trade', targetId: tradeId,
        details: { ...body, fineAmount, affectedPlayers },
      });
    });

    return { success: true, fineAmount, affectedPlayers };
  });

  // ============ logs ============
  app.get('/api/admin/logs', async (req, reply) => {
    await requireAdmin(req, reply);
    const q = req.query as any;
    const limit = Math.min(200, Number(q.limit ?? 100));
    const [loginLogs, redemptionLogs, tradeLogs, players] = await Promise.all([
      db.select().from(schema.playerLoginLogs).orderBy(desc(schema.playerLoginLogs.createdAt)).limit(limit),
      db.select().from(schema.cdkRedemptions).orderBy(desc(schema.cdkRedemptions.redeemedAt)).limit(limit),
      db.select().from(schema.marketTrades).orderBy(desc(schema.marketTrades.createdAt)).limit(limit),
      db.select({ id: schema.players.id, publicId: schema.players.publicId, nickname: schema.players.nickname }).from(schema.players),
    ]);
    const pMap = new Map(players.map((p) => [p.id, p]));
    return {
      logins: loginLogs.map((l) => ({
        playerId: l.playerId,
        nickname: pMap.get(l.playerId)?.nickname ?? l.playerId.slice(0, 8),
        ip: l.ip, userAgent: l.userAgent, createdAt: l.createdAt.toISOString(),
      })),
      redemptions: redemptionLogs.map((r) => ({
        code: r.code,
        playerId: r.playerId,
        publicId: pMap.get(r.playerId)?.publicId ?? 0,
        nickname: pMap.get(r.playerId)?.nickname ?? r.playerId.slice(0, 8),
        redeemedAt: r.redeemedAt.toISOString(),
      })),
      trades: tradeLogs.map((t) => ({
        id: t.id,
        assetType: t.assetType,
        fishId: t.fishId,
        quantity: t.quantity,
        unitPrice: t.unitPrice,
        sellerNickname: pMap.get(t.sellerId)?.nickname ?? t.sellerId.slice(0, 8),
        buyerNickname: pMap.get(t.buyerId)?.nickname ?? t.buyerId.slice(0, 8),
        createdAt: t.createdAt.toISOString(),
      })),
    };
  });
}

function chinaDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const china = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${china.getUTCFullYear()}-${p(china.getUTCMonth() + 1)}-${p(china.getUTCDate())}`;
}

async function computeFor(category: string): Promise<Array<{ playerId: string; rank: number; value: number; secondaryValue?: number }>> {
  const rows = await db.select({
    playerId: schema.players.id,
    value: category === 'level' ? schema.players.level : category === 'gold' ? schema.players.gold : category === 'totalCasts' ? schema.players.totalCasts : schema.players.totalFishCaught,
    secondaryValue: category === 'level' ? schema.players.experience : sql<number>`0`,
  }).from(schema.players).orderBy(desc(category === 'level' ? schema.players.level : category === 'gold' ? schema.players.gold : category === 'totalCasts' ? schema.players.totalCasts : schema.players.totalFishCaught)).limit(500);
  return rows.map((r, i) => ({ playerId: r.playerId, rank: i + 1, value: Number(r.value), secondaryValue: Number(r.secondaryValue ?? 0) }));
}
