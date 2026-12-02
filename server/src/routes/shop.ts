import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, gt, sql, desc, inArray } from 'drizzle-orm';
import { requireAuth } from '../services/auth.js';
import { AppError } from '../util/errors.js';
import { chinaDate } from './auth.js';
import { EXCHANGE_LIMITS } from '../constants.js';
import { collapsePlayerBuffs, grantGlobalBuff, grantPlayerBuff } from '../services/buffs.js';
import { getWeatherForBiome, nextCycleStart } from '../services/weather.js';
import { loadPlayerContext } from '../services/playerState.js';
import { withPlayerLock } from '../services/playerLock.js';
import { computePurchasedConvenienceWindow, loadLighthouseLitUntil, resolveConvenienceEntitlementStatus } from '../services/lighthouseConvenience.js';
import { buildDailyCheckInLeaderboard, type DailyCheckInLeaderboardEntry } from '../services/dailyCheckInLeaderboard.js';
import {
  planFishContribution,
  targetContributionForSetting,
} from '../services/routeAssistantSacrifice.js';

export async function registerShopRoutes(app: FastifyInstance) {
  app.get('/api/shop', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = req.query as any;
    const tab = String(q.tab ?? 'relic');
    const page = Math.max(1, Number(q.page ?? 1));
    const limit = Math.min(100, Number(q.limit ?? 8));
    const queuePage = Math.max(1, Number(q.queuePage ?? 1));
    const queueLimit = Math.min(100, Number(q.queueLimit ?? 8));

    const [shop, buffs, avatars] = await Promise.all([
      db.select().from(schema.shopBuffs).orderBy(schema.shopBuffs.orderIndex),
      db.select().from(schema.shopBuffs).where(eq(schema.shopBuffs.shop, tab)).orderBy(schema.shopBuffs.orderIndex),
      db.select().from(schema.avatars).where(eq(schema.avatars.source, 'shop')),
    ]);

    const buffProducts = buffs.filter((b) => b.shop === tab);
    const avatarProducts = avatars.map((a) => {
      const price = a.priceRelics ?? a.priceFragments ?? 0;
      const currency = a.priceRelics ? 'relic' : a.priceFragments ? 'fragment' : 'relic';
      return {
        id: a.id,
        name: a.name,
        description: '永久解锁的原创个人资料头像',
        shop: tab,
        currency,
        productType: 'avatar',
        price,
        isActive: true,
        isOwned: false,
        avatar: { id: a.id, name: a.name, imagePath: a.imagePath, isActive: true },
      };
    });

    const totalItems = buffProducts.length + (tab === 'relic' ? avatarProducts.length : 0);
    const paged = buffProducts.slice((page - 1) * limit, page * limit);

    const balances = {
      gold: player.gold,
      relics: player.relics,
      fragments: player.fragments,
    };

    const now = new Date();
    const personalBuffs = await db.select().from(schema.playerBuffs).where(and(
      eq(schema.playerBuffs.playerId, player.id), gt(schema.playerBuffs.endsAt, now),
    ));
    const globalBuffs = await db.select().from(schema.globalBuffs).where(gt(schema.globalBuffs.endsAt, now));

    const exchangeQuotes = {
      goldToRelic: await exchangeQuote('goldToRelic'),
      goldToFragment: await exchangeQuote('goldToFragment'),
    };

    const pageCount = Math.max(1, Math.ceil(totalItems / limit));
    const queue = await db.select().from(schema.globalBuffs).where(gt(schema.globalBuffs.endsAt, now)).orderBy(schema.globalBuffs.startsAt);

    return {
      tab,
      buffProducts: paged,
      avatarProducts: tab === 'avatar' ? avatarProducts.slice((page - 1) * limit, page * limit) : [],
      page,
      totalPages: pageCount,
      totalItems,
      balances,
      personalBuffs: collapsePlayerBuffs(personalBuffs).map((b) => buffPublic(b, shop)),
      globalBuffs: globalBuffs.map((b) => buffPublic(b, shop)),
      exchangeQuotes,
      nextStateChangeAt: null,
      queue: queue.slice((queuePage - 1) * queueLimit, queuePage * queueLimit),
      queuePage,
      queueTotalPages: Math.max(1, Math.ceil(queue.length / queueLimit)),
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/shop/v2', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = req.query as any;
    const tab = String(q.tab ?? 'relic');
    const page = Math.max(1, Number(q.page ?? 1));
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 24)));
    const queuePage = Math.max(1, Number(q.queuePage ?? 1));
    const queueLimit = Math.min(50, Math.max(1, Number(q.queueLimit ?? 10)));
    const now = new Date();
    const [allShopBuffs, buffs, avatars, personalBuffs, activeGlobalBuffs, weeklyState] = await Promise.all([
      db.select().from(schema.shopBuffs).orderBy(schema.shopBuffs.orderIndex),
      db.select().from(schema.shopBuffs).where(eq(schema.shopBuffs.shop, tab)).orderBy(schema.shopBuffs.orderIndex),
      tab === 'relic' ? db.select().from(schema.avatars).where(eq(schema.avatars.source, 'shop')).orderBy(schema.avatars.orderIndex) : Promise.resolve([]),
      db.select().from(schema.playerBuffs).where(and(eq(schema.playerBuffs.playerId, player.id), gt(schema.playerBuffs.endsAt, now))),
      tab === 'fragment' ? db.select().from(schema.globalBuffs).where(gt(schema.globalBuffs.endsAt, now)).orderBy(schema.globalBuffs.startsAt) : Promise.resolve([]),
      tab === 'exchange' ? weeklyExchangeState(player.id) : Promise.resolve(null),
    ]);
    const buffProducts = buffs.map((item: any) => ({
      id: item.id,
      name: item.name,
      description: item.description,
      shop: item.shop,
      currency: item.currency,
      productType: item.productType,
      price: item.price,
      isActive: item.isActive,
      isOwned: false,
      buff: {
        category: item.buffCategory,
        bonusBasisPoints: item.bonusBasisPoints,
        durationSeconds: item.durationSeconds,
      },
    }));
    const avatarProducts = avatars.map((item: any) => {
      const currency = item.priceRelics ? 'relic' : 'fragment';
      const price = item.priceRelics ?? item.priceFragments ?? 0;
      return {
        id: item.id,
        name: item.name,
        description: '永久解锁的原创个人资料头像',
        shop: tab,
        currency,
        productType: 'avatar',
        price,
        isActive: item.isActive,
        isOwned: false,
        avatar: { id: item.id, name: item.name, imagePath: item.imagePath, isActive: item.isActive },
      };
    });
    const totalItems = avatarProducts.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / limit));
    const start = (page - 1) * limit;
    const purchaserIds = [...new Set(activeGlobalBuffs.map((b) => b.purchaserId).filter((id): id is string => !!id))];
    const purchaserRows = purchaserIds.length
      ? await db.select().from(schema.players).where(sql`${schema.players.id} IN (${sql.join(purchaserIds.map((id) => sql`${id}`), sql`, `)})`)
      : [];
    const purchaserMap = new Map(purchaserRows.map((p) => [p.id, p]));
    const mappedGlobalBuffs = activeGlobalBuffs.map((b, idx) => {
      const p = b.purchaserId ? purchaserMap.get(b.purchaserId) : null;
      return {
        ...buffPublic(b, allShopBuffs),
        source: 'player_shop',
        queuePosition: idx + 1,
        purchaser: {
          publicId: p?.publicId ?? 0,
          nickname: p?.nickname ?? '神秘钓手',
          guildTag: null,
          level: p?.level ?? 1,
          avatar: { id: p?.avatarId ?? 'moonfall-scout', name: p?.avatarId ?? 'moonfall-scout', imagePath: `/api/avatars/${p?.avatarId ?? 'moonfall-scout'}/image`, isActive: true },
          equippedTitle: null,
          nameStyle: { mode: p?.nameStyleMode ?? 'default', colors: p?.nameStyleColors ?? [], angle: p?.nameStyleAngle ?? undefined },
        },
      };
    });
    return {
      tab,
      buffProducts,
      avatarProducts: avatarProducts.slice(start, start + limit),
      page,
      totalPages,
      totalItems,
      balances: { gold: player.gold, relics: player.relics, fragments: player.fragments },
      personalBuffs: collapsePlayerBuffs(personalBuffs).map((b) => buffPublic(b, allShopBuffs)),
      globalBuffs: tab === 'fragment' ? {
        activePlayerBuff: mappedGlobalBuffs[0] ?? null,
        activeAdminBuffs: [],
        queue: mappedGlobalBuffs.slice((queuePage - 1) * queueLimit, queuePage * queueLimit),
        queuePage,
        queueTotalPages: Math.max(1, Math.ceil(mappedGlobalBuffs.length / queueLimit)),
        queueTotalItems: mappedGlobalBuffs.length,
      } : null,
      exchangeQuotes: weeklyState?.exchangeQuotes ?? [],
      fragmentExchange: weeklyState?.fragmentExchange ?? null,
      nextStateChangeAt: weeklyState?.nextStateChangeAt ?? null,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/shop/purchases', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({
      productId: z.string(),
      productType: z.enum(['personal_buff', 'global_buff', 'avatar']).optional(),
      quantity: z.number().int().min(1).max(999).optional().default(1),
    }).parse(req.body as any);

    const avatar = (await db.select().from(schema.avatars).where(eq(schema.avatars.id, body.productId)))[0];
    if (avatar || body.productType === 'avatar') {
      if (!avatar) throw new AppError('PRODUCT_NOT_FOUND', '商品不存在。');
      const price = avatar.priceRelics ?? avatar.priceFragments ?? 0;
      const currency = avatar.priceRelics ? 'relics' : 'fragments';
      if (player[currency as 'relics'] < price) throw new AppError('INSUFFICIENT_FUNDS', '余额不足。');
      const owned = await db.select().from(schema.playerAvatars).where(and(
        eq(schema.playerAvatars.playerId, player.id), eq(schema.playerAvatars.avatarId, avatar.id),
      ));
      if (owned.length) throw new AppError('ALREADY_OWNED', '已拥有该头像。');
      await withPlayerLock(player.id, async (tx) => {
        const ownedNow = await tx.select().from(schema.playerAvatars).where(and(
          eq(schema.playerAvatars.playerId, player.id), eq(schema.playerAvatars.avatarId, avatar.id),
        ));
        if (ownedNow.length) throw new AppError('ALREADY_OWNED', '已拥有该头像。');
        await debitShopBalance(tx, player.id, currency, price);
        await tx.insert(schema.playerAvatars).values({ playerId: player.id, avatarId: avatar.id });
      });
      const product = {
        id: avatar.id, name: avatar.name, description: '永久解锁的原创个人资料头像', shop: 'relic',
        currency: avatar.priceRelics ? 'relic' : 'fragment', productType: 'avatar', price, isActive: true, isOwned: true,
        avatar: { id: avatar.id, name: avatar.name, imagePath: avatar.imagePath, isActive: true },
      };
      return { success: true, product, quantity: 1, ownedAvatarId: avatar.id, balances: await balancesOf(player.id), serverTime: new Date().toISOString() };
    }

    const buff = (await db.select().from(schema.shopBuffs).where(eq(schema.shopBuffs.id, body.productId)))[0];
    if (!buff) throw new AppError('PRODUCT_NOT_FOUND', '商品不存在。');
    const totalPrice = buff.price * body.quantity;
    const currency = buff.currency === 'relic' ? 'relics' : 'fragments';
    if (player[currency as 'relics'] < totalPrice) throw new AppError('INSUFFICIENT_FUNDS', '余额不足。');

    const now = new Date();
    let grantedPersonalBuff: any = null;
    let grantedGlobalBuff: any = null;
    await withPlayerLock(player.id, async (tx) => {
      await debitShopBalance(tx, player.id, currency, totalPrice);
      if (buff.isGlobal) {
        grantedGlobalBuff = await grantGlobalBuff(tx, {
          purchaserId: player.id,
          buffType: buff.buffCategory,
          bonusBasisPoints: buff.bonusBasisPoints,
          durationSeconds: buff.durationSeconds * body.quantity,
        });
      } else {
        grantedPersonalBuff = await grantPlayerBuff(tx, {
          playerId: player.id,
          source: 'personal_shop',
          buffType: buff.buffCategory,
          bonusBasisPoints: buff.bonusBasisPoints,
          durationSeconds: buff.durationSeconds * body.quantity,
        });
      }
    });
    const product = {
      id: buff.id, name: buff.name, description: buff.description, shop: buff.shop, currency: buff.currency,
      productType: buff.productType, price: buff.price, isActive: true, isOwned: false,
      buff: { category: buff.buffCategory, bonusBasisPoints: buff.bonusBasisPoints, durationSeconds: buff.durationSeconds },
    };
    return {
      success: true,
      product,
      quantity: body.quantity,
      balances: await balancesOf(player.id),
      serverTime: new Date().toISOString(),
      personalBuff: grantedPersonalBuff ? {
        id: grantedPersonalBuff.id,
        source: 'personal_shop',
        shop: buff.shop,
        category: buff.buffCategory,
        buffType: buff.buffCategory,
        productId: buff.id,
        productName: buff.name,
        bonusBasisPoints: buff.bonusBasisPoints,
        startsAt: grantedPersonalBuff.startsAt.toISOString(),
        endsAt: grantedPersonalBuff.endsAt.toISOString(),
        status: 'active',
      } : undefined,
      globalBuff: grantedGlobalBuff ? {
        id: grantedGlobalBuff.id,
        source: 'player_shop',
        buffType: buff.buffCategory,
        bonusBasisPoints: buff.bonusBasisPoints,
        startsAt: grantedGlobalBuff.startsAt.toISOString(),
        endsAt: grantedGlobalBuff.endsAt.toISOString(),
        status: 'active',
        purchaser: { id: player.id, nickname: player.nickname },
      } : undefined,
    };
  });

  app.get('/api/shop/weekly-exchange-quote', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const query = req.query as any;
    const target = z.enum(['relic', 'fragment']).parse(query.target);
    const quantity = z.number().int().min(1).max(1_000_000).parse(Number(query.quantity));
    return weeklyExchangeQuote(player.id, target, quantity);
  });

  app.post('/api/shop/weekly-exchanges', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({
      target: z.enum(['relic', 'fragment']),
      quantity: z.number().int().min(1).max(1_000_000),
      maxGoldCost: z.number().int().positive(),
    }).parse(req.body as any);
    const quote = await withPlayerLock(player.id, async (tx) => {
      const quote = await weeklyExchangeQuote(player.id, body.target, body.quantity, tx);
      if (quote.goldCost > body.maxGoldCost) throw new AppError('PRICE_CHANGED', '兑换价格已经变化，请重新确认。');
      await debitShopBalance(tx, player.id, 'gold', quote.goldCost);
      await tx.update(schema.players).set(body.target === 'relic'
        ? { relics: sql`${schema.players.relics} + ${body.quantity}` }
        : { fragments: sql`${schema.players.fragments} + ${body.quantity}` })
        .where(eq(schema.players.id, player.id));
      await tx.insert(schema.exchangeLogs).values({ playerId: player.id, kind: `weekly-${body.target}`, amount: body.quantity, goldCost: quote.goldCost, date: quote.quote.weekStart });
      return quote;
    });
    const state = await weeklyExchangeState(player.id);
    const updatedQuote = state.exchangeQuotes.find((item) => item.target === body.target)!;
    return {
      target: body.target, quantity: body.quantity, goldCost: quote.goldCost, quote: updatedQuote,
      balances: await balancesOf(player.id), ...state, serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/shop/fragment-exchanges', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ quantity: z.number().int().min(1).max(1_000_000), expectedRelicsPerFragment: z.number().int().min(1).max(1_000_000) }).parse(req.body as any);
    const ratio = 5;
    if (body.expectedRelicsPerFragment !== ratio) throw new AppError('RATIO_CHANGED', '兑换比例已经变化，请重新确认。');
    const relicsReceived = body.quantity * ratio;
    await withPlayerLock(player.id, async (tx) => {
      const state = await weeklyExchangeState(player.id, tx);
      if (body.quantity > state.fragmentExchange.remainingQuantity) throw new AppError('WEEKLY_LIMIT', '本周碎片兑换额度不足。');
      await debitShopBalance(tx, player.id, 'fragments', body.quantity);
      await tx.update(schema.players).set({ relics: sql`${schema.players.relics} + ${relicsReceived}` }).where(eq(schema.players.id, player.id));
      await tx.insert(schema.exchangeLogs).values({ playerId: player.id, kind: 'weekly-fragment-relic', amount: body.quantity, goldCost: 0, date: state.fragmentExchange.weekStart });
    });
    const next = await weeklyExchangeState(player.id);
    return { fragmentsSpent: body.quantity, relicsReceived, balances: await balancesOf(player.id), ...next, serverTime: new Date().toISOString() };
  });

  app.get('/api/convenience', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return convenienceState(player.id);
  });

  app.put('/api/convenience/route-assistant/enabled', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const enabled = Boolean((req.body as any)?.enabled);
    const [entitlements, partyMemberRows, lighthouseLitUntil] = await Promise.all([
      db.select().from(schema.convenienceEntitlements).where(eq(schema.convenienceEntitlements.playerId, player.id)),
      db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)),
      loadLighthouseLitUntil(),
    ]);
    const now = new Date();
    const lighthouseLit = !!lighthouseLitUntil && lighthouseLitUntil > now;
    const route = entitlements.find((item) => item.productId === 'route-assistant' && item.isActive && !!item.endsAt && item.endsAt > now);
    if (enabled && !route && !lighthouseLit) throw new AppError('ROUTE_ASSISTANT_NOT_OWNED', '需要先购买航线助手。');
    const partyMember = partyMemberRows[0];
    if (enabled && partyMember && partyMember.role !== 'captain' && partyMember.role !== 'helm') {
      const currentSettings = await loadRouteSettings(player.id);
      if (currentSettings.isAutoTravelEnabled) {
        await upsertSetting(`routeAssistantSettings:${player.id}`, { ...currentSettings, isAutoTravelEnabled: false });
      }
    }
    await upsertSetting(`routeAssistant:${player.id}`, enabled);
    return convenienceState(player.id);
  });

  app.put('/api/convenience/route-assistant/settings', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const current = await loadRouteSettings(player.id);
    const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
    const next = {
      ...current,
      ...body,
      baitByScene: { ...current.baitByScene, ...(body.baitByScene as Record<string, unknown> | undefined) },
      arcaneSacrificeTargetByResource: { ...current.arcaneSacrificeTargetByResource, ...(body.arcaneSacrificeTargetByResource as Record<string, unknown> | undefined) },
    };
    await upsertSetting(`routeAssistantSettings:${player.id}`, next);
    return convenienceState(player.id);
  });

  app.post('/api/convenience/purchases', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({
      productId: z.enum(['unlimited-online-fishing', 'route-assistant']),
      durationDays: z.number().int().min(1).max(30),
    }).parse(req.body as any);
    const products = [
      { id: 'unlimited-online-fishing', days: [{ durationDays: 1, durationSeconds: 86400, price: 100 }, { durationDays: 30, durationSeconds: 2592000, price: 1000 }] },
      { id: 'route-assistant', days: [{ durationDays: 1, durationSeconds: 86400, price: 100 }, { durationDays: 30, durationSeconds: 2592000, price: 1000 }] },
    ];
    const product = products.find((p) => p.id === body.productId);
    const option = product?.days.find((o) => o.durationDays === body.durationDays);
    if (!product || !option) throw new AppError('INVALID_OPTION', '无效的购买时长。');
    if (player.relics < option.price) throw new AppError('INSUFFICIENT_RELICS', '遗物不足。');

    const now = new Date();
    await withPlayerLock(player.id, async (tx) => {
      const [deducted] = await tx.update(schema.players)
        .set({ relics: sql`${schema.players.relics} - ${option.price}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.relics} >= ${option.price}`))
        .returning();
      if (!deducted) throw new AppError('INSUFFICIENT_RELICS', '遗物不足。');

      const [existingRows, lighthouseLitUntil] = await Promise.all([
        tx.select().from(schema.convenienceEntitlements).where(and(
          eq(schema.convenienceEntitlements.playerId, player.id),
          eq(schema.convenienceEntitlements.productId, body.productId),
        )),
        loadLighthouseLitUntil(tx),
      ]);
      const existing = existingRows[0];
      const { startsAt, endsAt } = computePurchasedConvenienceWindow({
        now,
        existingEndsAt: existing?.endsAt,
        lighthouseLitUntil,
        durationSeconds: option.durationSeconds,
      });

      await tx.insert(schema.convenienceEntitlements).values({
        playerId: player.id,
        productId: body.productId,
        isActive: true,
        endsAt,
      }).onConflictDoUpdate({
        target: [schema.convenienceEntitlements.playerId, schema.convenienceEntitlements.productId],
        set: { isActive: true, endsAt },
      });

      await tx.insert(schema.conveniencePurchases).values({
        playerId: player.id,
        productId: body.productId,
        durationSeconds: option.durationSeconds,
        priceGold: option.price,
        startsAt,
        endsAt,
      });
    });

    const state = await convenienceState(player.id);
    return {
      productId: body.productId,
      durationDays: body.durationDays,
      state,
      serverTime: state.serverTime,
    };
  });

  app.post('/api/route-assistant/travel', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const now = new Date();
    const serverTime = now.toISOString();
    const reevaluateAt = nextCycleStart().toISOString();

    const [entitlements, enabledRow, settings, partyMemberRows, lighthouseLitUntil] = await Promise.all([
      db.select().from(schema.convenienceEntitlements).where(eq(schema.convenienceEntitlements.playerId, player.id)),
      db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `routeAssistant:${player.id}`)),
      loadRouteSettings(player.id),
      db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, player.id)),
      loadLighthouseLitUntil(),
    ]);

    const lighthouseLit = !!lighthouseLitUntil && lighthouseLitUntil > now;
    const routeEntitlement = entitlements.find((item) => item.productId === 'route-assistant' && item.isActive && !!item.endsAt && item.endsAt > now);
    const isEnabled = enabledRow[0]?.value === true;
    const partyMember = partyMemberRows[0] ?? null;
    const boat = partyMember
      ? (await db.select().from(schema.partyBoats).where(eq(schema.partyBoats.id, partyMember.boatId)))[0] ?? null
      : null;
    const scope: 'personal' | 'party' = boat ? 'party' : 'personal';
    const currentBiomeId = scope === 'party' ? (boat?.biomeId ?? player.currentBiomeId) : player.currentBiomeId;

    const idleResponse = (reason: string, targetBiomeId = currentBiomeId) => ({
      status: 'idle',
      scope,
      reason,
      targetBiomeId,
      currentBiomeId,
      personalTravel: null,
      partyTravel: null,
      executeAt: null,
      reevaluateAt,
      serverTime,
    });

    if ((!routeEntitlement && !lighthouseLit) || !isEnabled || !settings.isAutoTravelEnabled) {
      return idleResponse('disabled');
    }
    if (scope === 'party' && partyMember && partyMember.role !== 'captain' && partyMember.role !== 'helm') {
      return idleResponse('no_party_permission');
    }

    const [allBiomes, playerBiomeRows, activeTournaments, guildMembershipRows] = await Promise.all([
      db.select().from(schema.biomes).orderBy(schema.biomes.orderIndex),
      db.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, player.id)),
      db.select().from(schema.tournaments).where(eq(schema.tournaments.status, 'active')),
      db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)),
    ]);

    const unlockedSet = new Set<string>(['b_001']);
    for (const pb of playerBiomeRows) {
      if (pb.isUnlocked) unlockedSet.add(pb.biomeId);
    }

    if (scope === 'party' && boat && settings.isPartyAllMembersUnlockedOnly) {
      const crewRows = await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.boatId, boat.id));
      const crewIds = crewRows.map((m) => m.playerId).filter((id) => id !== player.id);
      if (crewIds.length > 0) {
        const crewBiomes = await db.select().from(schema.playerBiomes).where(inArray(schema.playerBiomes.playerId, crewIds));
        const byPlayer = new Map<string, Set<string>>();
        for (const cid of crewIds) byPlayer.set(cid, new Set(['b_001']));
        for (const row of crewBiomes) {
          if (row.isUnlocked) byPlayer.get(row.playerId)?.add(row.biomeId);
        }
        for (const biomeId of [...unlockedSet]) {
          for (const cid of crewIds) {
            if (!byPlayer.get(cid)?.has(biomeId)) {
              unlockedSet.delete(biomeId);
              break;
            }
          }
        }
      }
    }

    const candidates = allBiomes.filter((b) => unlockedSet.has(b.id));
    if (candidates.length === 0) return idleResponse('no_unlocked_biomes');

    const guildMember = guildMembershipRows[0] ?? null;
    const [activeGuildBoosts, tournamentRegs] = await Promise.all([
      guildMember
        ? db.select().from(schema.guildBoosts).where(and(eq(schema.guildBoosts.guildId, guildMember.guildId), eq(schema.guildBoosts.isActive, true)))
        : Promise.resolve([]),
      activeTournaments.length > 0
        ? db.select().from(schema.tournamentRegistrations).where(inArray(schema.tournamentRegistrations.tournamentId, activeTournaments.map((t) => t.id)))
        : Promise.resolve([]),
    ]);

    const weatherByBiome = new Map<string, Awaited<ReturnType<typeof getWeatherForBiome>>['weather']>();
    await Promise.all(candidates.map(async (b) => {
      const w = await getWeatherForBiome(b.id);
      weatherByBiome.set(b.id, w.weather);
    }));

    const activeBoostBiomeIds = new Set(
      activeGuildBoosts.filter((b) => !!b.endsAt && new Date(b.endsAt) > now).map((b) => b.type),
    );

    let targetBiomeId: string | null = null;
    let reason = 'no_route_change';

    for (const priority of settings.priorities ?? ['competition', 'golden', 'experience']) {
      if (priority === 'competition') {
        const matched = activeTournaments.find((t) => {
          if (!t.biomeId || !unlockedSet.has(t.biomeId)) return false;
          if (t.type === 'guild' && guildMember) {
            return tournamentRegs.some((r) => r.tournamentId === t.id && r.guildId === guildMember.guildId);
          }
          if (t.type === 'personal') {
            return tournamentRegs.some((r) => r.tournamentId === t.id && r.playerId === player.id);
          }
          return false;
        });
        if (matched?.biomeId) {
          targetBiomeId = matched.biomeId;
          reason = 'competition';
          break;
        }
      } else if (priority === 'golden') {
        const goldenBiomes = candidates
          .filter((b) => weatherByBiome.get(b.id)?.id === 'golden_tide')
          .sort((a, b) => b.orderIndex - a.orderIndex);
        if (goldenBiomes[0]) {
          targetBiomeId = goldenBiomes[0].id;
          reason = 'golden';
          break;
        }
      } else if (priority === 'experience') {
        const scored = candidates
          .map((b) => {
            const weatherBp = Number((weatherByBiome.get(b.id) as any)?.experienceBonusBasisPoints ?? 0);
            const boostBp = activeBoostBiomeIds.has(b.id) ? 5000 : 0;
            return { biome: b, score: weatherBp + boostBp };
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score || b.biome.orderIndex - a.biome.orderIndex);
        if (scored[0]) {
          targetBiomeId = scored[0].biome.id;
          reason = 'experience';
          break;
        }
      } else if (priority === 'specified') {
        if (settings.specifiedBiomeId && unlockedSet.has(settings.specifiedBiomeId)) {
          targetBiomeId = settings.specifiedBiomeId;
          reason = 'specified';
          break;
        }
      }
    }

    if (!targetBiomeId) {
      if (settings.specifiedBiomeId && unlockedSet.has(settings.specifiedBiomeId)) {
        targetBiomeId = settings.specifiedBiomeId;
        reason = 'specified';
      } else {
        return idleResponse('no_route_change');
      }
    }

    const resolvedTarget: string = targetBiomeId;
    if (resolvedTarget === currentBiomeId) {
      return idleResponse('already_at_target', resolvedTarget);
    }

    const forwardHeaders: Record<string, string> = {};
    if (typeof req.headers.cookie === 'string') forwardHeaders.cookie = req.headers.cookie;

    if (scope === 'party') {
      const injected = await app.inject({
        method: 'POST',
        url: '/api/party-boats/current-biome',
        headers: forwardHeaders,
        payload: { biomeId: resolvedTarget },
      });
      if (injected.statusCode >= 400) {
        return idleResponse('travel_failed', resolvedTarget);
      }
      const partyTravel = injected.json();
      return {
        status: partyTravel?.changed ? 'traveled' : 'idle',
        scope: 'party',
        reason,
        targetBiomeId: resolvedTarget,
        currentBiomeId: partyTravel?.currentBoatBiomeId ?? resolvedTarget,
        personalTravel: null,
        partyTravel,
        executeAt: null,
        reevaluateAt,
        serverTime: partyTravel?.serverTime ?? serverTime,
      };
    }

    const injected = await app.inject({
      method: 'PUT',
      url: '/api/player/current-biome',
      headers: forwardHeaders,
      payload: { biomeId: resolvedTarget },
    });
    if (injected.statusCode >= 400) {
      return idleResponse('travel_failed', resolvedTarget);
    }
    const personalTravel = injected.json();
    return {
      status: 'traveled',
      scope: 'personal',
      reason,
      targetBiomeId: resolvedTarget,
      currentBiomeId: personalTravel?.player?.currentBiomeId ?? resolvedTarget,
      personalTravel,
      partyTravel: null,
      executeAt: null,
      reevaluateAt,
      serverTime: personalTravel?.serverTime ?? serverTime,
    };
  });

  app.post('/api/route-assistant/world-boss/register', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const forwardHeaders: Record<string, string> = {};
    if (typeof req.headers.cookie === 'string') forwardHeaders.cookie = req.headers.cookie;

    const overviewRes = await app.inject({
      method: 'GET',
      url: '/api/events/world-boss',
      headers: forwardHeaders,
    });
    const overview = overviewRes.statusCode < 400 ? overviewRes.json() : { session: null, nextPrepareAt: new Date(Date.now() + 3 * 3600_000).toISOString(), serverTime: new Date().toISOString() };
    const session = overview?.session;
    if (!session || (session.status !== 'preparing' && session.status !== 'active') || session.player?.selectedStat !== null || session.player?.isLocked) {
      return { overview, serverTime: new Date().toISOString() };
    }

    const ctx = await loadPlayerContext(player.id);
    const stats = ctx.stats.total;
    const weakness = session.boss?.weaknessStat as 'strength' | 'intelligence' | 'luck' | 'endurance' | undefined;
    const defense = session.boss?.defenseStat as 'strength' | 'intelligence' | 'luck' | 'endurance' | undefined;
    const statKeys: Array<'strength' | 'intelligence' | 'luck' | 'endurance'> = ['strength', 'intelligence', 'luck', 'endurance'];
    const bestStat = statKeys.reduce((best, key) => {
      const score = (k: typeof key) => Number(stats[k] ?? 0) * (k === weakness ? 1.5 : k === defense ? 0.5 : 1);
      return score(key) > score(best) ? key : best;
    }, weakness ?? 'strength');

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/events/world-boss/selection',
      headers: forwardHeaders,
      payload: { stat: bestStat },
    });
    const regData = regRes.statusCode < 400 ? regRes.json() : { overview };
    return { overview: regData.overview ?? overview, serverTime: new Date().toISOString() };
  });

  app.post('/api/route-assistant/arcane-sacrifice/contribute', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const settings = await loadRouteSettings(player.id);
    if (!settings.isAutoArcaneSacrificeEnabled) {
      return { action: 'noop', contribution: null, serverTime: new Date().toISOString() };
    }

    const forwardHeaders: Record<string, string> = {};
    if (typeof req.headers.cookie === 'string') forwardHeaders.cookie = req.headers.cookie;

    const stateRes = await app.inject({
      method: 'GET',
      url: '/api/events/arcane-sacrifice',
      headers: forwardHeaders,
    });
    if (stateRes.statusCode >= 400) {
      return { action: 'noop', contribution: null, serverTime: new Date().toISOString() };
    }
    const sacrifice = stateRes.json();
    const round = sacrifice?.currentRound;
    if (sacrifice?.status !== 'ready' || !round || round.status !== 'open' || !round.resourceType) {
      return { action: 'noop', contribution: null, serverTime: new Date().toISOString() };
    }

    const resourceType = round.resourceType as 'fish' | 'gold' | 'relic';
    const rawTargetSetting = Number(settings.arcaneSacrificeTargetByResource?.[resourceType] ?? 0);
    const targetSetting = rawTargetSetting === 50 || rawTargetSetting === 100 ? rawTargetSetting : 0;
    const roundRemaining = Math.max(0, Number(round.target ?? 0) - Number(round.progress ?? 0));
    const currentContrib = Number(sacrifice?.currentPlayerRoundContribution?.contribution ?? 0);
    const desiredContrib = targetContributionForSetting(Number(round.target ?? 0), targetSetting);
    const needed = Math.min(roundRemaining, Math.max(0, desiredContrib - currentContrib));
    if (needed <= 0) {
      return { action: 'noop', contribution: null, serverTime: new Date().toISOString() };
    }

    const maximumContribution = needed;
    const playerLimitPercentage = targetSetting / 100;
    const payloads: Array<Record<string, unknown>> = [];
    if (resourceType === 'gold') {
      const avail = Number(sacrifice?.availableAssets?.gold ?? 0);
      const qty = Math.min(avail, needed);
      if (qty > 0) payloads.push({ resourceType: 'gold', quantity: qty });
    } else if (resourceType === 'relic') {
      const avail = Number(sacrifice?.availableAssets?.relics ?? 0);
      const qty = Math.min(avail, needed);
      if (qty > 0) payloads.push({ resourceType: 'relic', quantity: qty });
    } else if (resourceType === 'fish') {
      const allowedRarities = Array.isArray(settings.arcaneSacrificeFishRarities)
        ? settings.arcaneSacrificeFishRarities
        : [];
      if (allowedRarities.length === 0) {
        return { action: 'noop', contribution: null, serverTime: new Date().toISOString() };
      }
      const fishDefs = await db.select().from(schema.fish);
      const fishRarityById = new Map(fishDefs.map((f) => [f.id, f.rarity]));
      const invRows = await db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, player.id));
      const countByRarity: Record<string, number> = {};
      for (const row of invRows) {
        if (row.quantity <= 0 || row.isLocked) continue;
        const r = fishRarityById.get(row.fishId);
        if (!r || !allowedRarities.includes(r)) continue;
        countByRarity[r] = (countByRarity[r] ?? 0) + Number(row.quantity);
      }
      const fishPlan = planFishContribution({
        needed,
        maximumContribution,
        allowedRarities,
        inventoryByRarity: countByRarity,
      });
      if (!fishPlan) {
        return { action: 'noop', contribution: null, serverTime: new Date().toISOString() };
      }
      for (const step of fishPlan.steps) {
        payloads.push({ resourceType: 'fish', quantity: step.quantity, rarity: step.rarity });
      }
    }

    if (payloads.length === 0) {
      return { action: 'noop', contribution: null, serverTime: new Date().toISOString() };
    }

    const contributionResults: Array<Record<string, any>> = [];
    let expectedContribution = currentContrib;
    for (let stepIndex = 0; stepIndex < payloads.length; stepIndex += 1) {
      const payload = payloads[stepIndex]!;
      const idempotencyKey = [
        'route-assistant',
        sacrifice?.day?.date ?? '',
        round.roundNumber ?? '',
        player.id,
        desiredContrib,
        currentContrib,
        stepIndex,
      ].join(':');
      const contribRes = await app.inject({
        method: 'POST',
        url: '/api/events/arcane-sacrifice/contributions',
        headers: forwardHeaders,
        payload: {
          ...payload,
          expectedContribution,
          playerLimitPercentage,
          idempotencyKey,
        },
      });
      if (contribRes.statusCode >= 400) {
        return { action: 'state-changed', contribution: null, serverTime: new Date().toISOString() };
      }
      const result = contribRes.json() as Record<string, any>;
      contributionResults.push(result);
      expectedContribution += Number(result?.contribution?.contribution ?? 0);
    }
    const contributions = contributionResults.map((result) => result.contribution).filter(Boolean);
    const contribution = contributions.length <= 1
      ? contributions[0] ?? null
      : {
          resourceType,
          inputQuantity: contributions.reduce((total, item) => total + Number(item.inputQuantity ?? 0), 0),
          contribution: contributions.reduce((total, item) => total + Number(item.contribution ?? 0), 0),
          steps: contributions,
        };
    return { action: 'contributed', contribution, serverTime: new Date().toISOString() };
  });

  app.post('/api/route-assistant/personal-experience-buff/purchase', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const shop = z.enum(['relic', 'fragment']).parse((req.body as any)?.shop);
    const settings = await loadRouteSettings(player.id);
    const buffs = await db.select().from(schema.shopBuffs)
      .where(and(eq(schema.shopBuffs.shop, shop), eq(schema.shopBuffs.buffCategory, 'experience'), eq(schema.shopBuffs.isGlobal, false)))
      .orderBy(schema.shopBuffs.orderIndex);
    const preferredProductId = shop === 'relic' ? settings.experienceBuffAutomation?.relic?.productId : undefined;
    const buff = (preferredProductId ? buffs.find((b) => b.id === preferredProductId) : null) ?? buffs[0];
    if (!buff) throw new AppError('PRODUCT_NOT_FOUND', '经验增益商品不存在。');
    const currency = buff.currency === 'relic' ? 'relics' : 'fragments';
    const minBalance = shop === 'relic'
      ? Number(settings.experienceBuffAutomation?.relic?.minimumBalance ?? 0)
      : Number(settings.experienceBuffAutomation?.fragment?.minimumBalance ?? 0);
    const currentBalance = currency === 'relics' ? player.relics : player.fragments;
    if (currentBalance - buff.price < minBalance || currentBalance < buff.price) {
      throw new AppError('INSUFFICIENT_FUNDS', '余额不足或低于保留阈值。');
    }
    const now = new Date();
    const endsAt = new Date(now.getTime() + buff.durationSeconds * 1000);
    await db.transaction(async (tx) => {
      const [deducted] = await tx.update(schema.players)
        .set(currency === 'relics' ? { relics: sql`${schema.players.relics} - ${buff.price}` } : { fragments: sql`${schema.players.fragments} - ${buff.price}` })
        .where(and(
          eq(schema.players.id, player.id),
          currency === 'relics' ? sql`${schema.players.relics} >= ${buff.price}` : sql`${schema.players.fragments} >= ${buff.price}`,
        ))
        .returning();
      if (!deducted) throw new AppError('INSUFFICIENT_FUNDS', '余额不足。');
      await tx.insert(schema.playerBuffs).values({ playerId: player.id, source: 'player_shop', buffType: buff.buffCategory, bonusBasisPoints: buff.bonusBasisPoints, startsAt: now, endsAt });
    });
    return {
      balances: await balancesOf(player.id),
      personalBuff: { id: crypto.randomUUID(), shop, category: buff.buffCategory, productId: buff.id, productName: buff.name, bonusBasisPoints: buff.bonusBasisPoints, startsAt: now.toISOString(), endsAt: endsAt.toISOString(), status: 'active' },
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/route-assistant/guild-experience-boost/activate', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const settings = await loadRouteSettings(player.id);
    const membership = (await db.select().from(schema.guildMembers).where(eq(schema.guildMembers.playerId, player.id)))[0];
    if (!membership) throw new AppError('NOT_IN_GUILD', '你不在公会中。');
    const guild = (await db.select().from(schema.guilds).where(eq(schema.guilds.id, membership.guildId)))[0];
    if (!guild) throw new AppError('NOT_IN_GUILD', '公会不存在。');
    const minTreasury = Number(settings.experienceBuffAutomation?.guild?.minimumTreasuryGold ?? 0);
    if (guild.treasuryGold - 100_000 < minTreasury) {
      throw new AppError('INSUFFICIENT_TREASURY', '公会金库低于保留阈值。');
    }
    const forwardHeaders: Record<string, string> = {};
    if (typeof req.headers.cookie === 'string') forwardHeaders.cookie = req.headers.cookie;
    const injected = await app.inject({
      method: 'POST',
      url: `/api/guilds/me/boosts/${encodeURIComponent(player.currentBiomeId)}`,
      headers: forwardHeaders,
      payload: { units: 1 },
    });
    if (injected.statusCode >= 400) {
      const errBody = injected.json();
      throw new AppError(errBody?.code ?? 'BOOST_ACTIVATE_FAILED', errBody?.message ?? '开启公会地图增益失败。', injected.statusCode);
    }
    const resData = injected.json();
    const boost = resData?.boost ?? {
      biomeId: player.currentBiomeId,
      startsAt: new Date().toISOString(),
      endsAt: new Date(Date.now() + 3600_000).toISOString(),
    };
    return {
      action: 'activated',
      boost: {
        biomeId: boost.biomeId ?? player.currentBiomeId,
        startsAt: boost.startsAt,
        endsAt: boost.endsAt,
      },
      serverTime: resData?.serverTime ?? new Date().toISOString(),
    };
  });

  app.get('/api/daily-check-in', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return dailyCheckInState(player.id);
  });

  app.get('/api/daily-check-in/leaderboard', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const { type, limit } = z.object({
      type: z.enum(['today', 'streak']).default('today'),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    }).parse(req.query);
    const today = chinaDate();
    const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    // Load complete histories only for players who can appear on this board.
    // Truncating records before ranking loses streaks and the current player's rank.
    const eligiblePlayers = db.select({ playerId: schema.dailyCheckIns.playerId }).from(schema.dailyCheckIns)
      .where(inArray(schema.dailyCheckIns.date, type === 'today' ? [today] : [today, yesterday]));
    const rows = await db.select({
      playerId: schema.dailyCheckIns.playerId,
      date: schema.dailyCheckIns.date,
      claimedAt: schema.dailyCheckIns.claimedAt,
    }).from(schema.dailyCheckIns).where(inArray(schema.dailyCheckIns.playerId, eligiblePlayers));
    const ranked = buildDailyCheckInLeaderboard({ rows, type, today, currentPlayerId: player.id, limit });
    const playerIds = [...new Set([...ranked.entries.map((entry) => entry.playerId), ...(ranked.currentPlayer ? [ranked.currentPlayer.playerId] : [])])];
    const players = playerIds.length ? await db.select().from(schema.players).where(inArray(schema.players.id, playerIds)) : [];
    const playerMap = new Map(players.map((item) => [item.id, item]));
    const withIdentity = ({ playerId, ...entry }: DailyCheckInLeaderboardEntry) => {
      const owner = playerMap.get(playerId);
      return {
        ...entry,
        identity: {
          publicId: owner?.publicId ?? 0, nickname: owner?.nickname ?? '未知玩家', guildTag: null, level: owner?.level ?? 0,
          avatar: { id: owner?.avatarId ?? 'moonfall-scout', name: owner?.avatarId ?? 'moonfall-scout', imagePath: `/api/avatars/${owner?.avatarId ?? 'moonfall-scout'}/image`, isActive: true },
          equippedTitle: null, nameStyle: { mode: owner?.nameStyleMode ?? 'default', colors: owner?.nameStyleColors ?? [], angle: owner?.nameStyleAngle ?? undefined },
        },
      };
    };
    return {
      chinaDate: today, type,
      entries: ranked.entries.map(withIdentity),
      currentPlayer: ranked.currentPlayer ? withIdentity(ranked.currentPlayer) : null,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/daily-check-in/claim', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const { claim, chestBalance } = await withPlayerLock(player.id, async (tx) => {
    const today = chinaDate();
    const rows = await tx.select().from(schema.dailyCheckIns).where(eq(schema.dailyCheckIns.playerId, player.id)).orderBy(desc(schema.dailyCheckIns.claimedAt));
    const last = rows[0];
    if (last?.date === today) throw new AppError('ALREADY_CHECKED_IN', '今日已签到。');

    const rewards = [
      { gold: 100000, relics: 50, fragments: 0, chest: null },
      { gold: 100000, relics: 0, fragments: 10, chest: null },
      { gold: 0, relics: 0, fragments: 0, chest: { definitionId: 'magic_gear_chest', name: '魔法宝箱', quantity: 1 } },
      { gold: 0, relics: 200, fragments: 0, chest: null },
      { gold: 0, relics: 0, fragments: 0, chest: { definitionId: 'mysterious_gear_chest', name: '神话宝箱', quantity: 1 } },
      { gold: 0, relics: 0, fragments: 25, chest: null },
      { gold: 0, relics: 0, fragments: 0, chest: { definitionId: 'arcane_gear_chest', name: '奥术宝箱', quantity: 1 } },
    ];
    let cycleIndex = 1;
    if (last) {
      const lastDate = new Date(`${last.date}T00:00:00+08:00`);
      const todayDate = new Date(`${today}T00:00:00+08:00`);
      const diff = Math.round((todayDate.getTime() - lastDate.getTime()) / 86400000);
      cycleIndex = diff === 1 ? (last.cycleIndex % 7) + 1 : 1;
    }
    const reward = rewards[cycleIndex - 1];
    const claim = (await tx.insert(schema.dailyCheckIns).values({
      playerId: player.id, date: today, cycleIndex, rewardDay: cycleIndex,
    }).returning())[0];

    let chestBalance: any = null;
    if (reward.chest) {
      await tx.insert(schema.playerChests).values({ playerId: player.id, chestId: reward.chest.definitionId, quantity: reward.chest.quantity })
        .onConflictDoUpdate({ target: [schema.playerChests.playerId, schema.playerChests.chestId], set: { quantity: sql`${schema.playerChests.quantity} + ${reward.chest.quantity}` } });
      chestBalance = (await tx.select().from(schema.playerChests).where(and(eq(schema.playerChests.playerId, player.id), eq(schema.playerChests.chestId, reward.chest.definitionId))))[0];
    }
    await tx.update(schema.players).set({
      gold: sql`${schema.players.gold} + ${reward.gold}`,
      relics: sql`${schema.players.relics} + ${reward.relics}`,
      fragments: sql`${schema.players.fragments} + ${reward.fragments}`,
    }).where(eq(schema.players.id, player.id));
    return { claim, chestBalance };
    });

    return {
      claim,
      balances: await balancesOf(player.id),
      chestBalance: chestBalance ? { chestId: chestBalance.chestId, quantity: chestBalance.quantity } : null,
      state: await dailyCheckInState(player.id),
      serverTime: new Date().toISOString(),
    };
  });
}

async function exchangeQuote(kind: 'goldToRelic' | 'goldToFragment', conn: any = db) {
  const today = chinaDate();
  const isRelic = kind === 'goldToRelic';
  const dailyMax = isRelic ? EXCHANGE_LIMITS.goldToRelicDailyMax : EXCHANGE_LIMITS.goldToFragmentDailyMax;
  const basePrice = isRelic ? EXCHANGE_LIMITS.goldToRelicInitialPrice : EXCHANGE_LIMITS.goldToFragmentInitialPrice;
  const step = isRelic ? EXCHANGE_LIMITS.goldToRelicStep : EXCHANGE_LIMITS.goldToFragmentStep;
  const total = await conn.select({ total: sql<number>`COALESCE(sum(amount), 0)::int` }).from(schema.exchangeLogs).where(eq(schema.exchangeLogs.date, today));
  const used = Number(total[0]?.total ?? 0);
  const currentUnitPrice = basePrice + used * step;
  return {
    kind,
    dailyLimit: dailyMax,
    usedToday: used,
    remainingToday: Math.max(0, dailyMax - used),
    currentUnitPrice,
    nextUnitPrice: currentUnitPrice + step,
    resetsAt: nextChinaMidnight().toISOString(),
  };
}

const WEEKLY_EXCHANGE_CONFIG = {
  relic: { weeklyLimit: 3000, baseUnitPrice: 3000, growthBasisPoints: 15000 },
  fragment: { weeklyLimit: 300, baseUnitPrice: 30000, growthBasisPoints: 10000 },
};
const FRAGMENT_WEEKLY_LIMIT = 1000;
const RELICS_PER_FRAGMENT = 5;

function chinaWeekStart(date = new Date()) {
  const china = new Date(date.getTime() + 8 * 3600_000);
  const day = (china.getUTCDay() + 6) % 7;
  const mondayUtc = Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate() - day) - 8 * 3600_000;
  const start = new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate() - day));
  return {
    weekStart: `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}-${String(start.getUTCDate()).padStart(2, '0')}`,
    resetsAt: new Date(mondayUtc + 7 * 86400_000).toISOString(),
  };
}

function weeklyUnitPrice(target: 'relic' | 'fragment', sold: number) {
  const config = WEEKLY_EXCHANGE_CONFIG[target];
  const progress = config.weeklyLimit > 0 ? Math.max(0, sold) / config.weeklyLimit : 0;
  return Math.floor(config.baseUnitPrice * Math.pow(1 + config.growthBasisPoints / 10_000, progress));
}

function weeklyExchangeCost(target: 'relic' | 'fragment', sold: number, quantity: number) {
  let cost = 0;
  for (let index = 0; index < quantity; index += 1) cost += weeklyUnitPrice(target, sold + index);
  return cost;
}

async function weeklyExchangeState(playerId: string, conn: any = db) {
  const week = chinaWeekStart();
  const logs = await conn.select().from(schema.exchangeLogs).where(and(eq(schema.exchangeLogs.playerId, playerId), eq(schema.exchangeLogs.date, week.weekStart)));
  const soldFor = (kind: string) => logs.filter((row: typeof schema.exchangeLogs.$inferSelect) => row.kind === kind).reduce((sum: number, row: typeof schema.exchangeLogs.$inferSelect) => sum + Number(row.amount), 0);
  const exchangeQuotes = (['relic', 'fragment'] as const).map((target) => {
    const config = WEEKLY_EXCHANGE_CONFIG[target];
    const soldQuantity = soldFor(`weekly-${target}`);
    const remainingQuantity = Math.max(0, config.weeklyLimit - soldQuantity);
    return {
      target,
      weekStart: week.weekStart,
      resetsAt: week.resetsAt,
      weeklyLimit: config.weeklyLimit,
      baseUnitPrice: config.baseUnitPrice,
      growthBasisPoints: config.growthBasisPoints,
      soldQuantity,
      remainingQuantity,
      nextUnitPrice: remainingQuantity > 0 ? weeklyUnitPrice(target, soldQuantity) : null,
    };
  });
  const spentQuantity = soldFor('weekly-fragment-relic');
  return {
    exchangeQuotes,
    fragmentExchange: {
      relicsPerFragment: RELICS_PER_FRAGMENT,
      weeklyLimit: FRAGMENT_WEEKLY_LIMIT,
      spentQuantity,
      remainingQuantity: Math.max(0, FRAGMENT_WEEKLY_LIMIT - spentQuantity),
      weekStart: week.weekStart,
      resetsAt: week.resetsAt,
    },
    nextStateChangeAt: week.resetsAt,
  };
}

async function weeklyExchangeQuote(playerId: string, target: 'relic' | 'fragment', quantity: number, conn: any = db) {
  const state = await weeklyExchangeState(playerId, conn);
  const quote = state.exchangeQuotes.find((item) => item.target === target)!;
  if (quantity > quote.remainingQuantity) throw new AppError('WEEKLY_LIMIT', '本周兑换额度不足。');
  return {
    target,
    quantity,
    goldCost: weeklyExchangeCost(target, quote.soldQuantity, quantity),
    quote,
    balances: await balancesOf(playerId, conn),
    serverTime: new Date().toISOString(),
  };
}

type RouteAssistantSettings = {
  isAutoTravelEnabled: boolean;
  isPartyAllMembersUnlockedOnly: boolean;
  isPartySummonAllowed: boolean;
  isAutoBaitEnabled: boolean;
  isAutoCheckInEnabled: boolean;
  statAllocationAutomation: { isEnabled: boolean; stat: string };
  isAutoWorldBossRegistrationEnabled: boolean;
  isAutoArcaneSacrificeEnabled: boolean;
  arcaneSacrificeTargetByResource: Record<string, unknown>;
  arcaneSacrificeFishRarities: string[];
  experienceBuffAutomation: {
    relic?: { isEnabled?: boolean; productId?: string; purchaseMode?: string; minimumBalance?: number };
    fragment?: { isEnabled?: boolean; purchaseMode?: string; minimumBalance?: number };
    guild?: { isEnabled?: boolean; activationMode?: string; minimumTreasuryGold?: number };
    [key: string]: unknown;
  };
  priorities: string[];
  baitByScene: Record<string, unknown>;
  specifiedBiomeId?: string | null;
};

const defaultRouteAssistantSettings: RouteAssistantSettings = {
  isAutoTravelEnabled: true,
  isPartyAllMembersUnlockedOnly: true,
  isPartySummonAllowed: true,
  isAutoBaitEnabled: true,
  isAutoCheckInEnabled: true,
  statAllocationAutomation: { isEnabled: false, stat: 'strength' },
  isAutoWorldBossRegistrationEnabled: true,
  isAutoArcaneSacrificeEnabled: false,
  arcaneSacrificeTargetByResource: { fish: 100, gold: 100, relic: 100 },
  arcaneSacrificeFishRarities: ['common', 'uncommon', 'fine', 'rare'],
  experienceBuffAutomation: {
    relic: { isEnabled: false, productId: 'relic-xp-i', purchaseMode: 'always', minimumBalance: 0 },
    fragment: { isEnabled: false, purchaseMode: 'always', minimumBalance: 0 },
    guild: { isEnabled: false, activationMode: 'always', minimumTreasuryGold: 0 },
  },
  priorities: ['competition', 'golden', 'experience'],
  baitByScene: { personalCompetition: null, guildCompetition: null, golden: null, arcaneSurge: null, normal: null },
};

async function loadRouteSettings(playerId: string): Promise<RouteAssistantSettings> {
  const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `routeAssistantSettings:${playerId}`)))[0];
  return { ...defaultRouteAssistantSettings, ...(row?.value && typeof row.value === 'object' ? row.value as Partial<RouteAssistantSettings> : {}) };
}

async function upsertSetting(key: string, value: unknown) {
  await db.insert(schema.globalSettings).values({ key, value }).onConflictDoUpdate({ target: schema.globalSettings.key, set: { value, updatedAt: new Date() } });
}

async function convenienceState(playerId: string) {
  const now = new Date();
  const [entitlements, enabledRow, settings, playerRows, partyMemberRows, lighthouseLitUntil] = await Promise.all([
    db.select().from(schema.convenienceEntitlements).where(eq(schema.convenienceEntitlements.playerId, playerId)),
    db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `routeAssistant:${playerId}`)),
    loadRouteSettings(playerId),
    db.select().from(schema.players).where(eq(schema.players.id, playerId)),
    db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.playerId, playerId)),
    loadLighthouseLitUntil(),
  ]);
  const lighthouseLit = !!lighthouseLitUntil && lighthouseLitUntil > now;
  const entMap = new Map(entitlements.map((item) => [item.productId, item]));
  const products = [
    { id: 'unlimited-online-fishing', name: '在线畅钓', description: '在线结算的每一杆不再消耗当前批次钓鱼次数。灯塔点亮期间全服免费，已购时长暂停消耗。', purchaseOptions: [{ durationDays: 1, durationSeconds: 86400, price: 100 }, { durationDays: 30, durationSeconds: 2592000, price: 1000 }] },
    { id: 'route-assistant', name: '航线助手', description: '在网页保持在线时自动处理航线、鱼饵、签到和已开启的世界事件。', purchaseOptions: [{ durationDays: 1, durationSeconds: 86400, price: 100 }, { durationDays: 30, durationSeconds: 2592000, price: 1000 }] },
  ];
  const routeEntitlement = entMap.get('route-assistant');
  const routeOwned = (!!routeEntitlement?.isActive && !!routeEntitlement.endsAt && routeEntitlement.endsAt > now) || lighthouseLit;
  const isEnabled = routeOwned && enabledRow[0]?.value === true;

  const partyMember = partyMemberRows[0] ?? null;
  let occupancy: {
    scope: 'personal' | 'party';
    canControlPartyTravel: boolean;
    occupant: { publicId: number; nickname: string } | null;
    isCurrentPlayer: boolean;
    nextRefreshAt: string | null;
  } = { scope: 'personal', canControlPartyTravel: false, occupant: null, isCurrentPlayer: false, nextRefreshAt: null };
  let allPartyMembersUnlockedBiomeIds: string[] | null = null;

  if (partyMember) {
    const canControlPartyTravel = partyMember.role === 'captain' || partyMember.role === 'helm';
    const crewRows = await db.select().from(schema.partyBoatMembers).where(eq(schema.partyBoatMembers.boatId, partyMember.boatId));
    const crewIds = crewRows.map((m) => m.playerId);
    const crewBiomes = crewIds.length > 0
      ? await db.select().from(schema.playerBiomes).where(inArray(schema.playerBiomes.playerId, crewIds))
      : [];
    const byPlayer = new Map<string, Set<string>>();
    for (const cid of crewIds) byPlayer.set(cid, new Set(['b_001']));
    for (const row of crewBiomes) {
      if (row.isUnlocked) byPlayer.get(row.playerId)?.add(row.biomeId);
    }
    const common = new Set<string>(['b_001']);
    const firstSet = byPlayer.get(crewIds[0]) ?? new Set(['b_001']);
    for (const bid of firstSet) {
      if (crewIds.every((cid) => byPlayer.get(cid)?.has(bid))) common.add(bid);
    }
    allPartyMembersUnlockedBiomeIds = [...common];

    const controllers = crewRows.filter((m) => m.role === 'captain' || m.role === 'helm');
    let occupant: { publicId: number; nickname: string } | null = null;
    let isCurrentPlayer = false;
    for (const ctrl of controllers) {
      const [cEnt, cEn, cPlayer] = await Promise.all([
        db.select().from(schema.convenienceEntitlements).where(and(
          eq(schema.convenienceEntitlements.playerId, ctrl.playerId),
          eq(schema.convenienceEntitlements.productId, 'route-assistant'),
        )),
        db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `routeAssistant:${ctrl.playerId}`)),
        db.select().from(schema.players).where(eq(schema.players.id, ctrl.playerId)),
      ]);
      const active = ((!!cEnt[0]?.isActive && !!cEnt[0]?.endsAt && cEnt[0].endsAt > now) || lighthouseLit) && cEn[0]?.value === true;
      if (active && cPlayer[0]) {
        occupant = { publicId: cPlayer[0].publicId, nickname: cPlayer[0].nickname };
        isCurrentPlayer = ctrl.playerId === playerId;
        if (isCurrentPlayer) break;
      }
    }
    occupancy = {
      scope: 'party',
      canControlPartyTravel,
      occupant,
      isCurrentPlayer,
      nextRefreshAt: null,
    };
  }

  return {
    products,
    entitlements: Object.fromEntries(products.map((product) => [
      product.id,
      resolveConvenienceEntitlementStatus({
        productId: product.id,
        entitlement: entMap.get(product.id),
        lighthouseLitUntil,
        now,
      }),
    ])),
    routeAssistant: {
      isEnabled,
      isOperational: routeOwned && isEnabled,
      settings,
      occupancy,
      allPartyMembersUnlockedBiomeIds,
      dailyCheckInPlan: { chinaDate: chinaDate(), scheduledAt: now.toISOString() },
    },
    balances: {
      gold: playerRows[0]?.gold ?? 0,
      relics: playerRows[0]?.relics ?? 0,
      fragments: playerRows[0]?.fragments ?? 0,
    },
    serverTime: now.toISOString(),
  };
}

async function balancesOf(playerId: string, conn: any = db) {
  const p = (await conn.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  return { gold: p.gold, relics: p.relics, fragments: p.fragments };
}

async function dailyCheckInState(playerId: string) {
  const today = chinaDate();
  const rows = await db.select().from(schema.dailyCheckIns).where(eq(schema.dailyCheckIns.playerId, playerId)).orderBy(desc(schema.dailyCheckIns.claimedAt));
  const last = rows[0];
  const checkedToday = !!last && last.date === today;
  let cycleIndex = 1;
  let rewardDay = 1;
  if (last) {
    const lastDate = new Date(`${last.date}T00:00:00+08:00`);
    const todayDate = new Date(`${today}T00:00:00+08:00`);
    const diffDays = Math.round((todayDate.getTime() - lastDate.getTime()) / 86400000);
    if (diffDays <= 1 && !checkedToday) {
      cycleIndex = last.cycleIndex % 7 + 1;
      rewardDay = (last.rewardDay % 7) + 1;
    } else if (diffDays === 1 && checkedToday) {
      cycleIndex = last.cycleIndex + 1;
    }
  }
  const rewards = [
    { dayIndex: 1, gold: 100000, relics: 50, fragments: 0, chest: null },
    { dayIndex: 2, gold: 100000, relics: 0, fragments: 10, chest: null },
    { dayIndex: 3, gold: 0, relics: 0, fragments: 0, chest: { definitionId: 'magic_gear_chest', name: '魔法宝箱', quantity: 1 } },
    { dayIndex: 4, gold: 0, relics: 200, fragments: 0, chest: null },
    { dayIndex: 5, gold: 0, relics: 0, fragments: 0, chest: { definitionId: 'mysterious_gear_chest', name: '神话宝箱', quantity: 1 } },
    { dayIndex: 6, gold: 0, relics: 0, fragments: 25, chest: null },
    { dayIndex: 7, gold: 0, relics: 0, fragments: 0, chest: { definitionId: 'arcane_gear_chest', name: '奥术宝箱', quantity: 1 } },
  ].map((reward) => ({ ...reward, status: checkedToday && reward.dayIndex === rewardDay ? 'claimed' : last && reward.dayIndex <= last.rewardDay ? 'claimed' : 'locked' }));
  return {
    currentStreak: checkedToday ? cycleIndex : last ? last.cycleIndex : 0,
    longestStreak: rows.length,
    totalCheckIns: rows.length,
    progressInCycle: checkedToday ? cycleIndex : 0,
    nextRewardDay: rewardDay,
    checkedInToday: checkedToday,
    canClaim: !checkedToday,
    rewards,
    chinaDate: today,
    nextResetAt: nextChinaMidnight().toISOString(),
    serverTime: new Date().toISOString(),
  };
}

function buffPublic(b: any, catalog: (typeof schema.shopBuffs.$inferSelect)[] = []) {
  const isPersonalShop = b.source === 'personal_shop' || b.source === 'player_shop';
  const matched = catalog.find((item) => !item.isGlobal && item.buffCategory === b.buffType && item.bonusBasisPoints === b.bonusBasisPoints);
  const shop = matched?.shop ?? (isPersonalShop ? 'relic' : null);
  return {
    id: b.id,
    source: isPersonalShop ? 'personal_shop' : (b.source ?? 'player_shop'),
    shop,
    category: b.buffType,
    buffType: b.buffType,
    productId: matched?.id ?? null,
    productName: matched?.name ?? (b.buffType === 'experience' ? '经验加成' : b.buffType === 'gold' ? '金币加成' : `${b.buffType}加成`),
    displayTag: matched?.name ?? (b.buffType === 'experience' ? '经验加成' : b.buffType === 'gold' ? '金币加成' : `${b.buffType}加成`),
    displayDescription: isPersonalShop ? (shop === 'relic' ? '遗物商店个人增益' : '奥秘碎片商店个人增益') : '',
    bonusBasisPoints: b.bonusBasisPoints,
    startsAt: b.startsAt?.toISOString() ?? null,
    endsAt: b.endsAt?.toISOString() ?? null,
    status: b.endsAt && b.endsAt > new Date() ? 'active' : 'queued',
    purchaser: null,
  };
}

function nextChinaMidnight(): Date {
  const now = new Date();
  const china = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const midnight = new Date(Date.UTC(china.getUTCFullYear(), china.getUTCMonth(), china.getUTCDate() + 1, 0, 0, 0));
  return new Date(midnight.getTime() - 8 * 60 * 60 * 1000);
}

async function debitShopBalance(tx: any, playerId: string, currency: 'gold' | 'relics' | 'fragments', amount: number) {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new AppError('INVALID_PRICE', '商品价格无效。');
  const column = schema.players[currency];
  const [deducted] = await tx.update(schema.players)
    .set({ [currency]: sql`${column} - ${amount}` })
    .where(and(eq(schema.players.id, playerId), sql`${column} >= ${amount}`))
    .returning({ id: schema.players.id });
  if (!deducted) throw new AppError('INSUFFICIENT_FUNDS', '余额不足。');
}
