import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq, and, or, sql, desc, asc, gt, lt, lte, inArray } from 'drizzle-orm';
import { requireAuth, requireAuthOrNull } from '../services/auth.js';
import { assertPlayerAllowedForMarket, isPlayerAllowedForMarket } from '../services/qqWhitelist.js';
import { AppError } from '../util/errors.js';
import { parseOffsetCursor, finalizePage } from '../util/pagination.js';
import { MARKET_CONFIG, RARITY_ORDER } from '../constants.js';
import { gearPublic, gearValue } from './inventory.js';
import { gearCumulativeUpgradeCost, gearSellValue } from '../services/gearGeneration.js';
import { nextLevelExp } from './auth.js';
import { loadPlayerContext } from '../services/playerState.js';
import { withPlayerLock } from '../services/playerLock.js';
import { createGearTradeSnapshot, tradeSnapshotGearPublic } from '../services/marketTradeSnapshot.js';
import { closeMarketOrder, closedGearPublic, createOrderGearSnapshot, legacyOrderGearSnapshot, settleExpiredGearOrders } from '../services/marketOrderLifecycle.js';
import {
  OFFICIAL_BUYBACK_DISPLAY_QUANTITY,
  ensureOfficialBuybackPlayerId,
  getOfficialFishBuybackPrice,
  mergeOfficialBuybackIntoLevels,
  resolveFishOrderExecutionPrice,
} from '../services/officialFishBuyback.js';

const FEE_BP = MARKET_CONFIG.sellerFeeBasisPoints;

export async function registerMarketRoutes(app: FastifyInstance) {
  app.get('/api/market/config', async (req, reply) => {
    const player = await requireAuthOrNull(req, reply);
    await settleExpiredGearOrders();
    let activeOrderCount = 0;
    if (player) {
      const [marketActive, barterActive] = await Promise.all([
        db.select({ count: sql<number>`count(*)::int` }).from(schema.marketOrders).where(and(
          eq(schema.marketOrders.ownerId, player.id),
          eq(schema.marketOrders.status, 'active'),
        )),
        db.select({ count: sql<number>`count(*)::int` }).from(schema.barterOffers).where(and(
          eq(schema.barterOffers.ownerId, player.id),
          eq(schema.barterOffers.status, 'active'),
        )),
      ]);
      activeOrderCount = Number(marketActive[0]?.count ?? 0) + Number(barterActive[0]?.count ?? 0);
    }
    const minimums = [
      ['common', 7500], ['uncommon', 15000], ['fine', 25000], ['rare', 50000], ['epic', 100000],
      ['legendary', 200000], ['mythic', 400000], ['exotic', 10000000], ['arcane', 300000000],
    ] as const;
    const prices = minimums.map(([rarity, minimum]) => {
      const cumulativeUpgradeCosts: number[] = [];
      for (let level = 0; level <= 10; level += 1) {
        cumulativeUpgradeCosts.push(gearCumulativeUpgradeCost(rarity, level));
      }
      return {
        rarity,
        configuredBaseMinimumUnitPrice: ['mythic', 'exotic', 'arcane'].includes(rarity) ? minimum : null,
        effectiveBaseMinimumUnitPrice: minimum,
        cumulativeUpgradeCosts,
      };
    });
    return {
      ...MARKET_CONFIG,
      updatedAt: '2026-07-24T16:55:03.353Z',
      fishMinimumPrices: [],
      gearMinimumPrices: prices,
      magicStoneMinimumPrices: prices,
      activeOrderCount,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/market/reference-prices', async (req, reply) => {
    await requireAuth(req, reply);
    const fishRows = await db.select().from(schema.fish);
    const highRarities = new Set(['mythic', 'exotic', 'arcane']);
    const gearRefRarities = ['common', 'uncommon', 'fine', 'rare', 'epic', 'legendary', 'mythic', 'exotic', 'arcane'] as const;
    return {
      fish: fishRows.map((fish) => ({ fishId: fish.id, groupType: 'global', referenceUnitPrice: fish.sellPrice, sampleCount: 0 })),
      gear: gearRefRarities.map((rarity) => ({
        rarity,
        qualityBand: highRarities.has(rarity) ? null : { minimum: 0, maximum: 100 },
        normalizedReferenceUnitPrice: gearSellValue(rarity),
        sampleCount: 0,
      })),
      statistics: { windowDays: 14, maximumSamplesPerGroup: 100, minimumSamples: 3, trimBasisPointsPerSide: 1000 },
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/market/fish/overview', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const [fishDefs, inv, activeOrders, latestTrades] = await Promise.all([
      db.select().from(schema.fish),
      db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, player.id)),
      db.select({
        fishId: schema.marketOrders.fishId,
        side: schema.marketOrders.side,
        remainingQuantity: schema.marketOrders.remainingQuantity,
      }).from(schema.marketOrders).where(and(
        eq(schema.marketOrders.assetType, 'fish'),
        eq(schema.marketOrders.status, 'active'),
      )),
      db.select().from(schema.marketTrades).where(gt(schema.marketTrades.createdAt, new Date(Date.now() - 24 * 3600 * 1000))),
    ]);
    const invMap = new Map(inv.map((i) => [i.fishId, i]));
    const orderMap = new Map<string, { sell: number; buy: number }>();
    for (const o of activeOrders) {
      if (!o.fishId) continue;
      const entry = orderMap.get(o.fishId) ?? { sell: 0, buy: 0 };
      if (o.side === 'sell') entry.sell += o.remainingQuantity;
      else entry.buy += o.remainingQuantity;
      orderMap.set(o.fishId, entry);
    }
    const tradeMap = new Map<string, { price: number; count: number; prev: number }>();
    for (const t of latestTrades) {
      if (!t.fishId) continue;
      const entry = tradeMap.get(t.fishId) ?? { price: 0, count: 0, prev: 0 };
      entry.price = t.unitPrice;
      entry.count += t.quantity;
      tradeMap.set(t.fishId, entry);
    }
    return {
      fish: fishDefs.map((f) => {
        const orders = orderMap.get(f.id);
        const trade = tradeMap.get(f.id);
        const holding = invMap.get(f.id);
        const officialBuybackUnitPrice = getOfficialFishBuybackPrice(f);
        const officialBuyQty = officialBuybackUnitPrice !== null ? OFFICIAL_BUYBACK_DISPLAY_QUANTITY : 0;
        return {
          fishId: f.id,
          name: f.name,
          rarity: f.rarity,
          biomeId: f.biomeId,
          latestTradeUnitPrice: trade?.price ?? null,
          priceChange24hBasisPoints: 0,
          sellOrderQuantity: orders?.sell ?? 0,
          buyOrderQuantity: (orders?.buy ?? 0) + officialBuyQty,
          officialBuybackUnitPrice,
          heldQuantity: holding?.quantity ?? 0,
          heldValue: (holding?.quantity ?? 0) * (trade?.price ?? f.sellPrice),
        };
      }).filter((f) => f.sellOrderQuantity > 0 || f.buyOrderQuantity > 0 || (f.heldQuantity ?? 0) > 0),
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/market/fish/:fishId/order-book', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const fishId = String((req.params as any).fishId);
    const limit = Math.min(50, Math.max(1, Number((req.query as any).limit ?? 20)));
    const orderFetchLimit = Math.max(limit * 4, 200);
    const [fish, sells, buys, holding] = await Promise.all([
      db.select().from(schema.fish).where(eq(schema.fish.id, fishId)),
      db.select().from(schema.marketOrders).where(and(eq(schema.marketOrders.fishId, fishId), eq(schema.marketOrders.side, 'sell'), eq(schema.marketOrders.status, 'active'))).orderBy(asc(schema.marketOrders.limitUnitPrice)).limit(orderFetchLimit),
      db.select().from(schema.marketOrders).where(and(eq(schema.marketOrders.fishId, fishId), eq(schema.marketOrders.side, 'buy'), eq(schema.marketOrders.status, 'active'))).orderBy(desc(schema.marketOrders.limitUnitPrice)).limit(orderFetchLimit),
      db.select().from(schema.playerInventoryFish).where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, fishId))),
    ]);
    if (!fish[0]) throw new AppError('FISH_NOT_FOUND', '鱼种不存在。', 404);
    const levels = (orders: typeof sells) => {
      const grouped = new Map<number, { unitPrice: number; quantity: number; orderCount: number; myOrderIds: string[] }>();
      for (const order of orders) {
        const row = grouped.get(order.limitUnitPrice) ?? { unitPrice: order.limitUnitPrice, quantity: 0, orderCount: 0, myOrderIds: [] };
        row.quantity += order.remainingQuantity;
        row.orderCount += 1;
        if (order.ownerId === player.id) row.myOrderIds.push(order.id);
        grouped.set(order.limitUnitPrice, row);
      }
      return [...grouped.values()];
    };
    const buyLevels = mergeOfficialBuybackIntoLevels(fish[0], levels(buys), { limit, includeMyOrderIds: true });
    const sellLevels = levels(sells).slice(0, limit);
    return {
      version: Date.now(),
      fish: fish[0],
      holdingQuantity: holding[0]?.quantity ?? 0,
      officialBuybackUnitPrice: getOfficialFishBuybackPrice(fish[0]),
      buyLevels,
      sellLevels,
      nextBuyCursor: null,
      nextSellCursor: null,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/market/orders', async (req, reply) => {
    const player = await requireAuth(req, reply);
    await settleExpiredGearOrders();
    const body = z.object({
      assetType: z.enum(['fish', 'gear', 'item']),
      side: z.enum(['sell', 'buy']),
      fishId: z.string().optional(),
      gearId: z.string().optional(),
      itemType: z.string().optional(),
      itemId: z.string().optional(),
      quantity: z.coerce.number().int().min(1).max(1_000_000).optional().default(1),
      limitUnitPrice: z.coerce.number().int().min(1),
    }).parse(req.body as any);

    if (player.marketAccessStatus !== 'enabled') throw new AppError('MARKET_BANNED', '市场功能已被限制。');
    await assertPlayerAllowedForMarket(player.id);
    const activeCount = await db.select({ count: sql<number>`count(*)::int` }).from(schema.marketOrders).where(and(
      eq(schema.marketOrders.ownerId, player.id), eq(schema.marketOrders.status, 'active'),
    ));
    if (Number(activeCount[0]?.count ?? 0) >= MARKET_CONFIG.maxActiveOrdersPerPlayer) {
      throw new AppError('ORDER_LIMIT', '在售订单数量已达上限。');
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + MARKET_CONFIG.orderDurationSeconds * 1000);

    // Prevent self-crossing orders on fish/item books
    if (body.assetType === 'fish' && body.fishId) {
      const oppositeSide = body.side === 'buy' ? 'sell' : 'buy';
      const ownOpposite = await db.select().from(schema.marketOrders).where(and(
        eq(schema.marketOrders.ownerId, player.id),
        eq(schema.marketOrders.assetType, 'fish'),
        eq(schema.marketOrders.fishId, body.fishId),
        eq(schema.marketOrders.side, oppositeSide),
        eq(schema.marketOrders.status, 'active'),
      ));
      const wouldCross = ownOpposite.some((o) =>
        body.side === 'buy' ? o.limitUnitPrice <= body.limitUnitPrice : o.limitUnitPrice >= body.limitUnitPrice,
      );
      if (wouldCross) {
        throw new AppError('SELF_TRADE', '该价格会与你自己的挂单成交，请调整价格或先撤销原订单。');
      }
    } else if (body.assetType === 'item') {
      const itemType = body.itemId ?? body.itemType;
      if (itemType) {
        const oppositeSide = body.side === 'buy' ? 'sell' : 'buy';
        const ownOpposite = await db.select().from(schema.marketOrders).where(and(
          eq(schema.marketOrders.ownerId, player.id),
          eq(schema.marketOrders.assetType, 'item'),
          eq(schema.marketOrders.itemType, itemType),
          eq(schema.marketOrders.side, oppositeSide),
          eq(schema.marketOrders.status, 'active'),
        ));
        const wouldCross = ownOpposite.some((o) =>
          body.side === 'buy' ? o.limitUnitPrice <= body.limitUnitPrice : o.limitUnitPrice >= body.limitUnitPrice,
        );
        if (wouldCross) {
          throw new AppError('SELF_TRADE', '该价格会与你自己的挂单成交，请调整价格或先撤销原订单。');
        }
      }
    }

    // For sell orders: escrow asset
    let createdOrderId: string | null = null;
    if (body.side === 'sell') {
      if (body.assetType === 'fish') {
        if (!body.fishId) throw new AppError('VALIDATION_ERROR', '缺少鱼种。');
        if (body.quantity > MARKET_CONFIG.maxFishOrderQuantity) {
          throw new AppError('VALIDATION_ERROR', `单笔鱼类委托数量不能超过 ${MARKET_CONFIG.maxFishOrderQuantity}。`);
        }
        const fishId = body.fishId;
        const fishDef = (await db.select().from(schema.fish).where(eq(schema.fish.id, fishId)))[0];
        if (!fishDef) throw new AppError('FISH_NOT_FOUND', '鱼种不存在。', 404);
        createdOrderId = await withPlayerLock(player.id, async (tx) => {
          const inv = (await tx.select().from(schema.playerInventoryFish).where(and(
            eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, fishId),
          )))[0];
          if (!inv || inv.quantity < body.quantity) throw new AppError('INSUFFICIENT_FISH', '鱼获数量不足。');
          if (inv.isLocked) throw new AppError('FISH_LOCKED', '已锁定的鱼无法上架。');
          const [deducted] = await tx.update(schema.playerInventoryFish)
            .set({ quantity: sql`${schema.playerInventoryFish.quantity} - ${body.quantity}` })
            .where(and(
              eq(schema.playerInventoryFish.playerId, player.id),
              eq(schema.playerInventoryFish.fishId, fishId),
              eq(schema.playerInventoryFish.isLocked, false),
              sql`${schema.playerInventoryFish.quantity} >= ${body.quantity}`,
            ))
            .returning({ fishId: schema.playerInventoryFish.fishId });
          if (!deducted) throw new AppError('INSUFFICIENT_FISH', '鱼获数量不足或已锁定。');
          const [inserted] = await tx.insert(schema.marketOrders).values({
            ownerId: player.id, assetType: 'fish', side: 'sell', status: 'active',
            limitUnitPrice: body.limitUnitPrice, initialQuantity: body.quantity, remainingQuantity: body.quantity,
            feeBasisPoints: FEE_BP, fishId, createdAt: now, updatedAt: now, expiresAt,
          }).returning({ id: schema.marketOrders.id });
          return inserted.id;
        });
      } else if (body.assetType === 'gear') {
        if (!body.gearId) throw new AppError('VALIDATION_ERROR', '缺少装备。');
        const gear = (await db.select().from(schema.gearItems).where(and(eq(schema.gearItems.id, body.gearId), eq(schema.gearItems.ownerId, player.id))))[0];
        if (!gear) throw new AppError('GEAR_NOT_FOUND', '装备不存在。');
        if (gear.isEquipped) throw new AppError('GEAR_EQUIPPED', '请先卸下装备。');
        if (gear.isMarketListed) throw new AppError('GEAR_LISTED', '装备已上架。');
        createdOrderId = await db.transaction(async (tx) => {
          await tx.update(schema.gearItems).set({ isMarketListed: true }).where(eq(schema.gearItems.id, gear.id));
          const [inserted] = await tx.insert(schema.marketOrders).values({
            ownerId: player.id, assetType: 'gear', side: 'sell', status: 'active',
            limitUnitPrice: body.limitUnitPrice, initialQuantity: 1, remainingQuantity: 1,
            feeBasisPoints: FEE_BP, gearId: gear.id, createdAt: now, updatedAt: now, expiresAt,
          }).returning({ id: schema.marketOrders.id });
          return inserted.id;
        });
      } else if (body.assetType === 'item') {
        const itemType = body.itemId ?? body.itemType;
        if (!itemType) throw new AppError('VALIDATION_ERROR', '缺少道具类型。');
        const feeBp = ITEM_DEFINITIONS[itemType]?.marketSellerFeeBasisPoints ?? FEE_BP;
        if (itemType === 'relic' || itemType === 'fragment') {
          // 安全修复：余额校验与扣款必须在同一事务内带条件执行，防止并发挂单把余额扣成负数。
          createdOrderId = await db.transaction(async (tx) => {
            const balanceCol = itemType === 'relic' ? schema.players.relics : schema.players.fragments;
            const [deducted] = await tx.update(schema.players)
              .set({ [itemType]: sql`${balanceCol} - ${body.quantity}` } as any)
              .where(and(eq(schema.players.id, player.id), sql`${balanceCol} >= ${body.quantity}`))
              .returning({ id: schema.players.id });
            if (!deducted) throw new AppError('INSUFFICIENT_ITEM', '道具数量不足。');
            const [inserted] = await tx.insert(schema.marketOrders).values({
              ownerId: player.id, assetType: 'item', side: 'sell', status: 'active',
              limitUnitPrice: body.limitUnitPrice, initialQuantity: body.quantity, remainingQuantity: body.quantity,
              feeBasisPoints: feeBp, itemType, createdAt: now, updatedAt: now, expiresAt,
            }).returning({ id: schema.marketOrders.id });
            return inserted.id;
          });
        } else {
          createdOrderId = await db.transaction(async (tx) => {
            const counts = await loadMarketItemCounts(player.id, tx);
            if ((counts[itemType] ?? 0) < body.quantity) throw new AppError('INSUFFICIENT_ITEM', '道具数量不足。');
            counts[itemType] = (counts[itemType] ?? 0) - body.quantity;
            await saveMarketItemCounts(player.id, counts, tx);
            const [inserted] = await tx.insert(schema.marketOrders).values({
              ownerId: player.id, assetType: 'item', side: 'sell', status: 'active',
              limitUnitPrice: body.limitUnitPrice, initialQuantity: body.quantity, remainingQuantity: body.quantity,
              feeBasisPoints: feeBp, itemType, createdAt: now, updatedAt: now, expiresAt,
            }).returning({ id: schema.marketOrders.id });
            return inserted.id;
          });
        }
      }
    } else {
      // buy order: escrow gold
      const escrow = body.limitUnitPrice * body.quantity;
      if (body.assetType === 'fish') {
        if (!body.fishId) throw new AppError('VALIDATION_ERROR', '缺少鱼种。');
        if (body.quantity > MARKET_CONFIG.maxFishOrderQuantity) {
          throw new AppError('VALIDATION_ERROR', `单笔鱼类委托数量不能超过 ${MARKET_CONFIG.maxFishOrderQuantity}。`);
        }
        const fishDef = (await db.select().from(schema.fish).where(eq(schema.fish.id, body.fishId)))[0];
        if (!fishDef) throw new AppError('FISH_NOT_FOUND', '鱼种不存在。', 404);
      }
      createdOrderId = await withPlayerLock(player.id, async (tx) => {
        const [debited] = await tx.update(schema.players)
          .set({ gold: sql`${schema.players.gold} - ${escrow}` })
          .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${escrow}`))
          .returning({ id: schema.players.id });
        if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
        const [inserted] = await tx.insert(schema.marketOrders).values({
          ownerId: player.id, assetType: body.assetType, side: 'buy', status: 'active',
          limitUnitPrice: body.limitUnitPrice, initialQuantity: body.quantity, remainingQuantity: body.quantity,
          feeBasisPoints: 0, fishId: body.fishId, gearId: null, itemType: body.itemId ?? body.itemType ?? null,
          escrowGold: escrow, createdAt: now, updatedAt: now, expiresAt,
        }).returning({ id: schema.marketOrders.id });
        return inserted.id;
      });
    }

    const matchedTrades = await tryMatch(body.assetType, body.fishId);
    const latestOrder = createdOrderId
      ? (await db.select().from(schema.marketOrders).where(eq(schema.marketOrders.id, createdOrderId)))[0]
      : (await db.select().from(schema.marketOrders).where(eq(schema.marketOrders.ownerId, player.id)).orderBy(desc(schema.marketOrders.createdAt)).limit(1))[0];
    const orderPub = latestOrder ? (await orderPublicMany([latestOrder], player.id))[0] : null;
    const orderTrades = createdOrderId
      ? matchedTrades.filter((t) => t.sellerOrderId === createdOrderId || t.buyerOrderId === createdOrderId)
      : [];
    const tradesPub = await tradePublicMany(orderTrades, player.id);
    return { success: true, order: orderPub, trades: tradesPub, player: await marketPlayer(player.id), serverTime: new Date().toISOString() };
  });

  app.post('/api/market/orders/:orderId/cancel', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return cancelMarketOrder(String((req.params as any).orderId), player.id);
  });

  app.get('/api/market/orders', async (req, reply) => {
    const player = await requireAuth(req, reply);
    await settleExpiredGearOrders();
    const q = req.query as any;
    const assetType = String(q.assetType ?? 'fish');
    const side = String(q.side ?? 'sell');
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 24)));
    const offset = parseOffsetCursor(q.cursor);
    const excludeOwn = q.excludeOwn === 'true';
    const conds: any[] = [eq(schema.marketOrders.assetType, assetType), eq(schema.marketOrders.side, side), eq(schema.marketOrders.status, 'active')];
    if (q.fishId) conds.push(eq(schema.marketOrders.fishId, String(q.fishId)));
    if (q.itemId) conds.push(eq(schema.marketOrders.itemType, String(q.itemId)));
    if (excludeOwn) conds.push(sql`${schema.marketOrders.ownerId} != ${player.id}`);
    if (assetType === 'gear') {
      if (q.rarities) {
        const rarityList = String(q.rarities).split(',').map((item: string) => item.trim()).filter(Boolean);
        if (rarityList.length) conds.push(sql`${schema.marketOrders.gearId} in (select id from gear_items where rarity in (${sql.join(rarityList.map((item: string) => sql`${item}`), sql`, `)}))`);
      }
      if (q.slot) conds.push(sql`${schema.marketOrders.gearId} in (select id from gear_items where slot = ${String(q.slot)})`);
      if (q.stat) conds.push(sql`${schema.marketOrders.gearId} in (select id from gear_items where coalesce((base_stats->>${String(q.stat)})::int, 0) > 0)`);
      const minPrice = Number(q.minPrice);
      if (Number.isFinite(minPrice) && minPrice > 0) conds.push(sql`${schema.marketOrders.limitUnitPrice} >= ${Math.floor(minPrice)}`);
      const maxPrice = Number(q.maxPrice);
      if (Number.isFinite(maxPrice) && maxPrice > 0) conds.push(sql`${schema.marketOrders.limitUnitPrice} <= ${Math.floor(maxPrice)}`);
      const minQuality = Number(q.minQuality);
      if (Number.isFinite(minQuality)) conds.push(sql`${schema.marketOrders.gearId} in (select id from gear_items where quality >= ${Math.floor(minQuality)})`);
      const minUpgrade = Number(q.minUpgrade);
      if (Number.isFinite(minUpgrade)) conds.push(sql`${schema.marketOrders.gearId} in (select id from gear_items where upgrade_level >= ${Math.floor(minUpgrade)})`);
    }
    let sort: any = side === 'buy' ? desc(schema.marketOrders.limitUnitPrice) : asc(schema.marketOrders.limitUnitPrice);
    if (assetType === 'gear' && String(q.sort ?? '') === 'rarity') {
      const rarityIndex = sql`case (select rarity from gear_items gi where gi.id = ${schema.marketOrders.gearId}) ${sql.join(RARITY_ORDER.map((item: string, index: number) => sql`when ${item} then ${index}`), sql` `)} else -1 end`;
      sort = q.direction === 'asc' ? sql`${rarityIndex} asc, ${schema.marketOrders.limitUnitPrice} asc` : sql`${rarityIndex} desc, ${schema.marketOrders.limitUnitPrice} asc`;
    } else if (String(q.sort ?? '') === 'createdAt' && (q.direction === 'asc' || q.direction === 'desc')) {
      sort = q.direction === 'desc' ? desc(schema.marketOrders.createdAt) : asc(schema.marketOrders.createdAt);
    } else if (String(q.sort ?? '') === 'price' && (q.direction === 'asc' || q.direction === 'desc')) {
      sort = q.direction === 'desc' ? desc(schema.marketOrders.limitUnitPrice) : asc(schema.marketOrders.limitUnitPrice);
    } else if (assetType === 'gear' && (q.direction === 'asc' || q.direction === 'desc')) {
      const gearSortKey = String(q.sort ?? '');
      const gearField = gearSortKey === 'quality' ? sql`(select quality from gear_items gi where gi.id = ${schema.marketOrders.gearId})`
        : gearSortKey === 'upgradeLevel' ? sql`(select upgrade_level from gear_items gi where gi.id = ${schema.marketOrders.gearId})`
        : ['strength', 'intelligence', 'luck', 'endurance'].includes(gearSortKey) ? sql`coalesce((select (base_stats->>${gearSortKey})::int from gear_items gi where gi.id = ${schema.marketOrders.gearId}), 0)`
        : null;
      if (gearField) sort = q.direction === 'asc' ? sql`${gearField} asc, ${schema.marketOrders.limitUnitPrice} asc` : sql`${gearField} desc, ${schema.marketOrders.limitUnitPrice} asc`;
    }
    const rawOrders = await db.select().from(schema.marketOrders).where(and(...conds)).orderBy(sort, asc(schema.marketOrders.id)).limit(limit + 1).offset(offset);
    const { items: orders, nextCursor } = finalizePage(rawOrders, offset, limit);
    return { orders: await orderPublicMany(orders, player.id), nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/market/me/orders', async (req, reply) => {
    const player = await requireAuth(req, reply);
    await settleExpiredGearOrders();
    const q = (req.query ?? {}) as any;
    const status = z.enum(['active', 'closed', 'filled', 'cancelled', 'expired']).default('active').parse(q.status);
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    const conds: any[] = [
      eq(schema.marketOrders.ownerId, player.id),
      status === 'closed'
        ? inArray(schema.marketOrders.status, ['filled', 'completed', 'cancelled', 'expired'])
        : status === 'filled'
          ? inArray(schema.marketOrders.status, ['filled', 'completed'])
          : eq(schema.marketOrders.status, status),
    ];
    if (q.assetType && ['fish', 'gear', 'item'].includes(String(q.assetType))) {
      conds.push(eq(schema.marketOrders.assetType, String(q.assetType)));
    }
    if (q.side && ['buy', 'sell'].includes(String(q.side))) {
      conds.push(eq(schema.marketOrders.side, String(q.side)));
    }
    const rawRows = await db.select().from(schema.marketOrders).where(and(...conds)).orderBy(desc(schema.marketOrders.createdAt), asc(schema.marketOrders.id)).limit(limit + 1).offset(offset);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    return { orders: await orderPublicMany(rows, player.id), nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/market/me/trades', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const offset = parseOffsetCursor(q.cursor);
    const conds: any[] = [];
    if (q.assetType && ['fish', 'gear', 'item'].includes(String(q.assetType))) {
      conds.push(eq(schema.marketTrades.assetType, String(q.assetType)));
    }
    const onlyMine = q.onlyMine === '1' || q.onlyMine === 'true' || q.onlyMine === true;
    if (onlyMine) {
      conds.push(or(eq(schema.marketTrades.buyerId, player.id), eq(schema.marketTrades.sellerId, player.id)));
    }
    const rawRows = await db.select().from(schema.marketTrades)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(schema.marketTrades.createdAt), asc(schema.marketTrades.id))
      .limit(limit + 1)
      .offset(offset);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    return { trades: await tradePublicMany(rows, player.id), nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/market/me/state', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const orders = await db.select().from(schema.marketOrders).where(eq(schema.marketOrders.ownerId, player.id));
    return {
      fishRevision: orders.filter((o) => o.assetType === 'fish').length,
      gearRevision: orders.filter((o) => o.assetType === 'gear').length,
      itemRevision: orders.filter((o) => o.assetType === 'item').length,
      latestMarketFishTradeAt: null,
      latestMarketGearTradeAt: null,
      latestMarketItemTradeAt: null,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/market/me/fish-holdings', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const rows = await db.select().from(schema.playerInventoryFish).where(and(eq(schema.playerInventoryFish.playerId, player.id), gt(schema.playerInventoryFish.quantity, 0)));
    return { fish: rows.map((row) => ({ fishId: row.fishId, quantity: row.quantity })), serverTime: new Date().toISOString() };
  });

  app.delete('/api/market/orders/:orderId', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return cancelMarketOrder(String((req.params as any).orderId), player.id);
  });

  app.post('/api/market/orders/:orderId/purchase', async (req, reply) => {
    const player = await requireAuth(req, reply);
    await assertPlayerAllowedForMarket(player.id);
    await settleExpiredGearOrders();
    const orderId = String((req.params as any).orderId);
    const order = (await db.select().from(schema.marketOrders).where(eq(schema.marketOrders.id, orderId)))[0];
    if (!order || order.status !== 'active' || order.side !== 'sell') throw new AppError('ORDER_NOT_FOUND', '订单不存在或不可购买。');
    if (order.ownerId === player.id) throw new AppError('OWN_ORDER', '不能购买自己的订单。');
    const requested = Math.max(1, Math.floor(Number((req.body as any)?.quantity ?? order.remainingQuantity)));
    if (!Number.isSafeInteger(requested) || requested < 1) throw new AppError('INVALID_QUANTITY', '购买数量无效。');
    const seller = (await db.select().from(schema.players).where(eq(schema.players.id, order.ownerId)))[0];
    if (!seller) throw new AppError('SELLER_NOT_FOUND', '卖家不存在。');

    await db.transaction(async (tx) => {
      // 安全修复：事务内行锁 + 状态/余量条件扣减 + 买家余额守卫，
      // 防止并发购买同一订单造成重复交付（鱼/道具被复制）或重复收款。
      const locked = (await tx.select().from(schema.marketOrders).where(eq(schema.marketOrders.id, orderId)).for('update'))[0];
      if (!locked || locked.status !== 'active' || locked.side !== 'sell') throw new AppError('ORDER_NOT_FOUND', '订单不存在或不可购买。');
      if (locked.assetType === 'gear' && locked.expiresAt.getTime() <= Date.now()) throw new AppError('ORDER_EXPIRED', '订单已到期，请刷新后重试。', 409);
      if (locked.ownerId === player.id) throw new AppError('OWN_ORDER', '不能购买自己的订单。');
      const executionAt = new Date();
      let assetSnapshot: schema.MarketTradeAssetSnapshot | null = null;
      if (locked.assetType === 'gear' && !locked.gearId) throw new AppError('GEAR_NOT_FOUND', '订单装备不存在。', 409);
      const quantity = Math.max(1, Math.min(locked.remainingQuantity, requested));
      const total = locked.limitUnitPrice * quantity;
      const fee = Math.floor(total * locked.feeBasisPoints / 10000);

      const [debitedBuyer] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${total}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${total}`))
        .returning({ id: schema.players.id });
      if (!debitedBuyer) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');

      const [decremented] = await tx.update(schema.marketOrders)
        .set({
          remainingQuantity: sql`${schema.marketOrders.remainingQuantity} - ${quantity}`,
          grossFilled: sql`${schema.marketOrders.grossFilled} + ${total}`,
          feeCharged: sql`${schema.marketOrders.feeCharged} + ${fee}`,
          updatedAt: executionAt,
        })
        .where(and(
          eq(schema.marketOrders.id, locked.id),
          eq(schema.marketOrders.status, 'active'),
          sql`${schema.marketOrders.remainingQuantity} >= ${quantity}`,
        ))
        .returning();
      if (!decremented) throw new AppError('ORDER_NOT_FOUND', '订单不存在或已售罄。');
      if (decremented.remainingQuantity <= 0) {
        await tx.update(schema.marketOrders).set({ status: 'filled', filledAt: executionAt, updatedAt: executionAt }).where(eq(schema.marketOrders.id, locked.id));
      }

      await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${total - fee}` }).where(eq(schema.players.id, seller.id));
      if (locked.assetType === 'gear' && locked.gearId) {
        const [transferred] = await tx.update(schema.gearItems)
          .set({ ownerId: player.id, isMarketListed: false, isEquipped: false, equippedSlot: null })
          .where(and(eq(schema.gearItems.id, locked.gearId), eq(schema.gearItems.ownerId, locked.ownerId), eq(schema.gearItems.isMarketListed, true)))
          .returning();
        if (!transferred) throw new AppError('GEAR_UNAVAILABLE', '订单装备已变化，请刷新后重试。', 409);
        // UPDATE RETURNING locks and freezes the exact transferred row without
        // changing the existing player-before-gear lock order in this transaction.
        assetSnapshot = createGearTradeSnapshot(transferred, executionAt);
        // Freeze every public field atomically with the transfer, before the
        // buyer can strengthen, rename, relist or destroy this equipment.
        await tx.update(schema.marketOrders).set({
          assetSnapshot: createOrderGearSnapshot(transferred, executionAt),
        }).where(eq(schema.marketOrders.id, locked.id));
      } else if (locked.assetType === 'fish' && locked.fishId) {
        await tx.insert(schema.playerInventoryFish).values({ playerId: player.id, fishId: locked.fishId, quantity, totalCaught: 0, lastCaughtAt: new Date() })
          .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${quantity}` } });
      } else if (locked.assetType === 'item' && locked.itemType) {
        if (locked.itemType === 'relic' || locked.itemType === 'fragment') {
          await tx.update(schema.players).set({
            relics: locked.itemType === 'relic' ? sql`${schema.players.relics} + ${quantity}` : schema.players.relics,
            fragments: locked.itemType === 'fragment' ? sql`${schema.players.fragments} + ${quantity}` : schema.players.fragments,
          }).where(eq(schema.players.id, player.id));
        } else {
          const counts = await loadMarketItemCounts(player.id, tx);
          counts[locked.itemType] = (counts[locked.itemType] ?? 0) + quantity;
          await saveMarketItemCounts(player.id, counts, tx);
        }
      }
      await tx.insert(schema.marketTrades).values({ assetType: locked.assetType, fishId: locked.fishId, buyerId: player.id, sellerId: seller.id, quantity, unitPrice: locked.limitUnitPrice, sellerOrderId: locked.id, assetSnapshot, createdAt: executionAt });
    });
    const updatedOrder = (await db.select().from(schema.marketOrders).where(eq(schema.marketOrders.id, order.id)))[0] ?? order;
    const orderPub = (await orderPublicMany([updatedOrder], player.id))[0];
    return { success: true, order: orderPub, trades: [], player: await marketPlayer(player.id), serverTime: new Date().toISOString() };
  });

  app.post('/api/market/orders/:orderId/captcha-challenge', async (req, reply) => {
    await requireAuth(req, reply);
    return { required: false, provider: null, appId: null, aidEncrypted: null, aidEncryptedType: null, serverTime: new Date().toISOString() };
  });

  app.get('/api/market/fish/events', async (req, reply) => {
    const fishId = String((req.query as any)?.fishId ?? '').trim();
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const nowIso = new Date().toISOString();
    reply.raw.write(`event: ready\ndata: ${JSON.stringify({ type: 'ready', assetType: 'fish', serverTime: nowIso })}\n\n`);

    const fishRow = fishId
      ? (await db.select().from(schema.fish).where(eq(schema.fish.id, fishId)))[0] ?? null
      : null;

    let closed = false;
    let lastSig = '';
    const pushOrderBook = async (force = false) => {
      if (closed || !fishId) return;
      try {
        const [sells, buys, sideTotals, latestTrades] = await Promise.all([
          db.select().from(schema.marketOrders)
            .where(and(eq(schema.marketOrders.fishId, fishId), eq(schema.marketOrders.side, 'sell'), eq(schema.marketOrders.status, 'active')))
            .orderBy(asc(schema.marketOrders.limitUnitPrice)).limit(200),
          db.select().from(schema.marketOrders)
            .where(and(eq(schema.marketOrders.fishId, fishId), eq(schema.marketOrders.side, 'buy'), eq(schema.marketOrders.status, 'active')))
            .orderBy(desc(schema.marketOrders.limitUnitPrice)).limit(200),
          db.select({
            side: schema.marketOrders.side,
            totalQty: sql<string>`COALESCE(SUM(${schema.marketOrders.remainingQuantity}), 0)::bigint`,
          })
            .from(schema.marketOrders)
            .where(and(eq(schema.marketOrders.assetType, 'fish'), eq(schema.marketOrders.fishId, fishId), eq(schema.marketOrders.status, 'active')))
            .groupBy(schema.marketOrders.side),
          db.select({ unitPrice: schema.marketTrades.unitPrice })
            .from(schema.marketTrades)
            .where(and(
              eq(schema.marketTrades.assetType, 'fish'),
              eq(schema.marketTrades.fishId, fishId),
              gt(schema.marketTrades.createdAt, new Date(Date.now() - 24 * 3600 * 1000)),
            ))
            .orderBy(desc(schema.marketTrades.createdAt))
            .limit(1),
        ]);
        const groupLevels = (orders: typeof sells) => {
          const grouped = new Map<number, { unitPrice: number; quantity: number; orderCount: number }>();
          for (const order of orders) {
            const row = grouped.get(order.limitUnitPrice) ?? { unitPrice: order.limitUnitPrice, quantity: 0, orderCount: 0 };
            row.quantity += order.remainingQuantity;
            row.orderCount += 1;
            grouped.set(order.limitUnitPrice, row);
          }
          return [...grouped.values()];
        };
        const buyLevels = mergeOfficialBuybackIntoLevels(fishRow, groupLevels(buys), { limit: 50, includeMyOrderIds: false });
        const sellLevels = groupLevels(sells).slice(0, 50);
        let totalSellQty = 0;
        let totalBuyQty = 0;
        for (const row of sideTotals) {
          if (row.side === 'sell') totalSellQty = Number(row.totalQty ?? 0);
          else if (row.side === 'buy') totalBuyQty = Number(row.totalQty ?? 0);
        }
        const officialBuybackUnitPrice = getOfficialFishBuybackPrice(fishRow);
        const officialBuyQty = officialBuybackUnitPrice !== null ? OFFICIAL_BUYBACK_DISPLAY_QUANTITY : 0;
        const buyOrderQuantity = totalBuyQty + officialBuyQty;
        const overview = fishRow && (totalSellQty > 0 || buyOrderQuantity > 0)
          ? {
              fishId: fishRow.id,
              name: fishRow.name,
              rarity: fishRow.rarity,
              biomeId: fishRow.biomeId,
              latestTradeUnitPrice: latestTrades[0]?.unitPrice ?? null,
              priceChange24hBasisPoints: 0,
              sellOrderQuantity: totalSellQty,
              buyOrderQuantity,
              officialBuybackUnitPrice,
            }
          : null;
        const sig = JSON.stringify([buyLevels, sellLevels, overview]);
        if (!force && sig === lastSig) return;
        lastSig = sig;
        if (closed) return;
        const payload = {
          type: 'order-book-updated',
          assetType: 'fish',
          fishId,
          version: Date.now(),
          buyLevels,
          sellLevels,
          nextBuyCursor: null,
          nextSellCursor: null,
          ...(overview ? { overview } : {}),
          occurredAt: new Date().toISOString(),
        };
        reply.raw.write(`event: order-book-updated\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        // ignore transient query errors while SSE is open
      }
    };

    await pushOrderBook(true);
    const pollTimer = setInterval(() => { void pushOrderBook(false); }, 5_000);
    const pingTimer = setInterval(() => { if (!closed) reply.raw.write(': keep-alive\n\n'); }, 20_000);
    req.raw.on('close', () => {
      closed = true;
      clearInterval(pollTimer);
      clearInterval(pingTimer);
    });
  });

  app.get('/api/barter/orders', async (req, reply) => {
    const player = await requireAuth(req, reply);
    await settleExpiredBarterOrders();
    const q = req.query as any;
    const limit = Math.min(30, Math.max(1, Number(q.limit ?? 20)));
    const offset = q.cursor ? parseOffsetCursor(q.cursor) : 0;
    const conds: any[] = [
      eq(schema.barterOffers.status, 'active'),
      sql`${schema.barterOffers.ownerId} != ${player.id}`,
      sql`${schema.barterOffers.expiresAt} > now()`,
    ];
    if (q.rarity) conds.push(eq(schema.barterOffers.rarity, String(q.rarity)));
    let rawRows = await db.select().from(schema.barterOffers).where(and(...conds))
      .orderBy(desc(schema.barterOffers.createdAt), asc(schema.barterOffers.id));

    if (q.canFulfill === 'true' || q.offersMastery === 'true' || q.targetFishId) {
      const orderIds = rawRows.map((o: any) => o.id);
      const items = orderIds.length
        ? await db.select().from(schema.barterItems).where(inArray(schema.barterItems.barterOfferId, orderIds))
        : [];
      const itemsByOrder = new Map<string, any[]>();
      for (const item of items) {
        const list = itemsByOrder.get(item.barterOfferId) ?? [];
        list.push(item);
        itemsByOrder.set(item.barterOfferId, list);
      }
      if (q.canFulfill === 'true') {
        const inv = await db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, player.id));
        const held = new Set(inv.filter((i: any) => i.quantity > 0).map((i: any) => i.fishId));
        rawRows = rawRows.filter((o: any) => (itemsByOrder.get(o.id) ?? []).some(
          (item: any) => item.kind === 'request' && item.remainingQuantity > 0 && held.has(item.fishId),
        ));
      }
      if (q.offersMastery === 'true') {
        const needed = await incompleteMasteryFishIds(player.id);
        rawRows = rawRows.filter((o: any) => (itemsByOrder.get(o.id) ?? []).some(
          (item: any) => item.kind === 'offer' && item.remainingQuantity > 0 && needed.has(item.fishId),
        ));
      }
      if (q.targetFishId) {
        const target = String(q.targetFishId);
        rawRows = rawRows.filter((o: any) => (itemsByOrder.get(o.id) ?? []).some(
          (item: any) => item.kind === 'offer' && item.fishId === target,
        ));
      }
    }

    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    const orders = await barterOrdersPublic(rows);
    return { orders, items: orders, nextCursor, serverTime: new Date().toISOString() };
  });

  app.post('/api/barter/orders', async (req, reply) => {
    const player = await requireAuth(req, reply);
    await assertPlayerAllowedForMarket(player.id);
    const body = z.object({
      requests: z.array(z.object({ fishId: z.string(), quantity: z.number().int().min(1).max(10000) })).min(1).max(5),
      offers: z.array(z.object({ fishId: z.string(), quantity: z.number().int().min(1).max(10000) })).min(1).max(5),
    }).parse(req.body as any);

    const requestIds = body.requests.map((r: any) => r.fishId);
    const offerIds = body.offers.map((r: any) => r.fishId);
    if (new Set(requestIds).size !== requestIds.length) throw new AppError('BARTER_DUPLICATE', '需求鱼种不能重复。');
    if (new Set(offerIds).size !== offerIds.length) throw new AppError('BARTER_DUPLICATE', '提供鱼种不能重复。');
    if (offerIds.some((id: string) => requestIds.includes(id))) throw new AppError('BARTER_DUPLICATE', '需求鱼和提供鱼不能重复。');

    const allIds = [...requestIds, ...offerIds];
    const fishRows = await db.select().from(schema.fish).where(inArray(schema.fish.id, allIds));
    const fishMap = new Map(fishRows.map((f: any) => [f.id, f]));
    for (const id of allIds) {
      if (!fishMap.get(id)) throw new AppError('FISH_NOT_FOUND', '鱼种不存在。');
    }
    for (const id of allIds) {
      const idx = ['common', 'uncommon', 'fine', 'rare', 'epic', 'legendary', 'mythic', 'exotic', 'arcane'].indexOf(fishMap.get(id)!.rarity);
      if (idx < 6) throw new AppError('RARITY_REQUIRED', '仅限神话、奇异、奥秘鱼进行交换。');
    }
    const rarities = new Set(allIds.map((id: string) => fishMap.get(id)!.rarity));
    if (rarities.size !== 1) throw new AppError('RARITY_MISMATCH', '一个交换单只能包含同一种品质的鱼。');
    const rarity = [...rarities][0];

    const inv = await db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, player.id));
    const invMap = new Map(inv.map((i: any) => [i.fishId, i]));
    for (const offer of body.offers) {
      const held = Number(invMap.get(offer.fishId)?.quantity ?? 0);
      if (held < offer.quantity) throw new AppError('INSUFFICIENT_FISH', '鱼获数量不足。');
    }

    const order = await db.transaction(async (tx) => {
      for (const offer of body.offers) {
        await tx.update(schema.playerInventoryFish).set({ quantity: sql`${schema.playerInventoryFish.quantity} - ${offer.quantity}` })
          .where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, offer.fishId)));
      }
      const [created] = await tx.insert(schema.barterOffers).values({
        ownerId: player.id, status: 'active', rarity,
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      }).returning();
      await tx.insert(schema.barterItems).values([
        ...body.requests.map((r: any) => ({ barterOfferId: created.id, kind: 'request', fishId: r.fishId, quantity: r.quantity, remainingQuantity: r.quantity })),
        ...body.offers.map((r: any) => ({ barterOfferId: created.id, kind: 'offer', fishId: r.fishId, quantity: r.quantity, remainingQuantity: r.quantity })),
      ]);
      return created;
    });
    const [orderPublic] = await barterOrdersPublic([order]);
    return { success: true, order: orderPublic, player: await marketPlayer(player.id), serverTime: new Date().toISOString() };
  });

  app.post('/api/barter/orders/:offerId/fill', async (req, reply) => {
    const player = await requireAuth(req, reply);
    await assertPlayerAllowedForMarket(player.id);
    const offerId = String((req.params as any).offerId);
    const body = z.object({
      requestFishId: z.string(),
      offerFishId: z.string(),
    }).parse(req.body as any);
    if (body.requestFishId === body.offerFishId) throw new AppError('BARTER_INVALID', '付出和获得的鱼不能相同。');

    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${offerId})::bigint)`);
      const offer = (await tx.select().from(schema.barterOffers).where(eq(schema.barterOffers.id, offerId)))[0];
      if (!offer || offer.status !== 'active') throw new AppError('OFFER_NOT_FOUND', '交换单不存在或已关闭。');
      if (offer.expiresAt.getTime() <= Date.now()) {
        await returnBarterEscrow(tx, offer);
        await tx.update(schema.barterOffers).set({ status: 'expired', updatedAt: new Date() })
          .where(and(eq(schema.barterOffers.id, offer.id), eq(schema.barterOffers.status, 'active')));
        throw new AppError('OFFER_EXPIRED', '交换单已过期。');
      }
      if (offer.ownerId === player.id) throw new AppError('SELF_TRADE', '不能交换自己的订单。');

      const items = await tx.select().from(schema.barterItems).where(eq(schema.barterItems.barterOfferId, offer.id));
      const reqItem = items.find((i: any) => i.kind === 'request' && i.fishId === body.requestFishId && i.remainingQuantity > 0);
      const offItem = items.find((i: any) => i.kind === 'offer' && i.fishId === body.offerFishId && i.remainingQuantity > 0);
      if (!reqItem || !offItem) throw new AppError('OFFER_NOT_FOUND', '该交换选项不存在或已完成。');

      const inventory = (await tx.select().from(schema.playerInventoryFish).where(and(
        eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, body.requestFishId),
      )))[0];
      const held = Number(inventory?.quantity ?? 0);
      if (held <= 0) throw new AppError('INSUFFICIENT_FISH', '你的鱼获数量不足。');
      const quantity = Math.min(reqItem.remainingQuantity, offItem.remainingQuantity, held);

      await tx.update(schema.playerInventoryFish).set({ quantity: sql`${schema.playerInventoryFish.quantity} - ${quantity}` })
        .where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, body.requestFishId)));
      await tx.insert(schema.playerInventoryFish).values({ playerId: player.id, fishId: body.offerFishId, quantity })
        .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${quantity}` } });
      await tx.insert(schema.playerInventoryFish).values({ playerId: offer.ownerId, fishId: body.requestFishId, quantity })
        .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${quantity}` } });

      await tx.update(schema.barterItems).set({ remainingQuantity: reqItem.remainingQuantity - quantity }).where(eq(schema.barterItems.id, reqItem.id));
      await tx.update(schema.barterItems).set({ remainingQuantity: offItem.remainingQuantity - quantity }).where(eq(schema.barterItems.id, offItem.id));

      const nextItems = await tx.select().from(schema.barterItems).where(eq(schema.barterItems.barterOfferId, offer.id));
      const requestsLeft = nextItems.filter((i: any) => i.kind === 'request').reduce((s: number, i: any) => s + i.remainingQuantity, 0);
      const offersLeft = nextItems.filter((i: any) => i.kind === 'offer').reduce((s: number, i: any) => s + i.remainingQuantity, 0);
      let status: string | null = null;
      let completionReason: string | null = null;
      if (requestsLeft <= 0) { status = 'filled'; completionReason = 'requests_fulfilled'; }
      else if (offersLeft <= 0) { status = 'filled'; completionReason = 'offers_exhausted'; }
      if (status) {
        await tx.update(schema.barterOffers).set({ status, completionReason, updatedAt: new Date(), acceptedAt: new Date() }).where(eq(schema.barterOffers.id, offer.id));
      } else {
        await tx.update(schema.barterOffers).set({ updatedAt: new Date() }).where(eq(schema.barterOffers.id, offer.id));
      }

      await tx.insert(schema.barterTrades).values({
        offerId: offer.id, giverId: offer.ownerId, receiverId: player.id,
        giveFishId: body.offerFishId, wantFishId: body.requestFishId, quantity,
      });

      return { offer: { ...offer, status: status ?? offer.status, completionReason: completionReason ?? offer.completionReason }, quantity };
    });

    const [orderPublic] = await barterOrdersPublic([outcome.offer]);
    const [reqDef] = await db.select().from(schema.fish).where(eq(schema.fish.id, body.requestFishId));
    const [offDef] = await db.select().from(schema.fish).where(eq(schema.fish.id, body.offerFishId));
    const fishPublic = (f: any) => f ? { fishId: f.id, name: f.name, rarity: f.rarity, biomeId: f.biomeId, imagePath: f.imagePath } : null;
    return {
      success: true,
      order: orderPublic,
      trade: {
        requestFishId: body.requestFishId,
        offerFishId: body.offerFishId,
        quantity: outcome.quantity,
        requestedFish: fishPublic(reqDef),
        offeredFish: fishPublic(offDef),
      },
      player: await marketPlayer(player.id),
      serverTime: new Date().toISOString(),
    };
  });

  app.delete('/api/barter/orders/:offerId', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const offerId = String((req.params as any).offerId);
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${offerId})::bigint)`);
      const offer = (await tx.select().from(schema.barterOffers).where(and(eq(schema.barterOffers.id, offerId), eq(schema.barterOffers.ownerId, player.id))))[0];
      if (!offer || offer.status !== 'active') throw new AppError('OFFER_NOT_FOUND', '交换单不存在或已关闭。');
      await returnBarterEscrow(tx, offer);
      await tx.update(schema.barterOffers).set({ status: 'cancelled', cancelledAt: new Date(), updatedAt: new Date() })
        .where(and(eq(schema.barterOffers.id, offer.id), eq(schema.barterOffers.status, 'active')));
    });
    return { success: true, player: await marketPlayer(player.id), serverTime: new Date().toISOString() };
  });

  app.get('/api/market/items/:itemId/order-book', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const itemId = String((req.params as any).itemId);
    const [rows, counts] = await Promise.all([
      db.select().from(schema.marketOrders).where(and(eq(schema.marketOrders.assetType, 'item'), eq(schema.marketOrders.itemType, itemId), eq(schema.marketOrders.status, 'active'))),
      itemId === 'relic' || itemId === 'fragment' ? Promise.resolve(null) : loadMarketItemCounts(player.id),
    ]);
    const holdingQuantity = itemId === 'relic'
      ? Math.max(0, Math.floor(Number(player.relics ?? 0)))
      : itemId === 'fragment'
        ? Math.max(0, Math.floor(Number(player.fragments ?? 0)))
        : Math.max(0, Math.floor(Number(counts?.[itemId] ?? 0)));
    const levels = (side: 'buy' | 'sell') => {
      const grouped = new Map<number, { unitPrice: number; quantity: number }>();
      for (const row of rows.filter((item) => item.side === side)) {
        const level = grouped.get(row.limitUnitPrice) ?? { unitPrice: row.limitUnitPrice, quantity: 0 };
        level.quantity += row.remainingQuantity;
        grouped.set(row.limitUnitPrice, level);
      }
      return [...grouped.values()].sort((a, b) => side === 'buy' ? b.unitPrice - a.unitPrice : a.unitPrice - b.unitPrice);
    };
    return {
      version: Date.now(),
      item: itemDefinition(itemId),
      holdingQuantity,
      buyLevels: levels('buy'),
      sellLevels: levels('sell'),
      nextBuyCursor: null,
      nextSellCursor: null,
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/barter/me/orders', async (req, reply) => {
    const player = await requireAuth(req, reply);
    await settleExpiredBarterOrders();
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 24)));
    const offset = parseOffsetCursor(q.cursor);
    const statusCond = q.status === 'closed'
      ? inArray(schema.barterOffers.status, ['filled', 'cancelled', 'expired'])
      : eq(schema.barterOffers.status, 'active');
    const rawRows = await db.select().from(schema.barterOffers).where(and(
      eq(schema.barterOffers.ownerId, player.id),
      statusCond,
    )).orderBy(desc(schema.barterOffers.createdAt), asc(schema.barterOffers.id)).limit(limit + 1).offset(offset);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    const orders = await barterOrdersPublic(rows);
    return { orders, items: orders, nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/barter/me/trades', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 30)));
    const offset = parseOffsetCursor(q.cursor);
    const rawRows = await db.select().from(schema.barterTrades).where(and(
      sql`(${schema.barterTrades.giverId} = ${player.id} OR ${schema.barterTrades.receiverId} = ${player.id})`,
    )).orderBy(desc(schema.barterTrades.createdAt), asc(schema.barterTrades.id)).limit(limit + 1).offset(offset);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    const fishIds = [...new Set(rows.flatMap((t: any) => [t.giveFishId, t.wantFishId]))];
    const fishRows = fishIds.length ? await db.select().from(schema.fish).where(inArray(schema.fish.id, fishIds)) : [];
    const fishMap = new Map(fishRows.map((f: any) => [f.id, f]));
    const fishPublic = (id: string) => {
      const f = fishMap.get(id);
      return f ? { fishId: f.id, name: f.name, rarity: f.rarity, biomeId: f.biomeId, imagePath: f.imagePath } : { fishId: id, name: id, rarity: 'mythic', biomeId: 'b_001', imagePath: '' };
    };
    const mapped = rows.map((t: any) => ({
      id: t.id,
      role: t.giverId === player.id ? 'owner' : 'fulfiller',
      quantity: t.quantity,
      requestedFish: fishPublic(t.wantFishId),
      offeredFish: fishPublic(t.giveFishId),
      createdAt: t.createdAt.toISOString(),
    }));
    return { trades: mapped, items: mapped, nextCursor, serverTime: new Date().toISOString() };
  });

  if (process.env.NODE_ENV !== 'test') {
    setTimeout(() => {
      sweepOfficialFishBuyback().catch((err) => {
        console.error('[market] initial official buyback sweep failed', err);
      });
    }, 3000);
  }
}

const ITEM_DEFINITIONS: Record<string, { itemId: string; name: string; description: string; imagePath: string; marketSellerFeeBasisPoints: number; category: string }> = {
  furnace_carbon: { itemId: 'furnace_carbon', name: '炉岩碳', description: '用于魔法石升阶与单槽重随。永烬炉海与回环岁海的神器掉落事件分别产出 10 / 12 份，可在道具市场交易。', imagePath: '/items/furnace-carbon.webp', marketSellerFeeBasisPoints: 1500, category: 'material' },
  legendary_gear_crystal: { itemId: 'legendary_gear_crystal', name: '传说结晶', description: '分解同档装备获得，用于装备破限与魔法石培养，可在道具市场交易。', imagePath: '/items/legendary-gear-crystal.webp', marketSellerFeeBasisPoints: 1500, category: 'material' },
  mythic_gear_crystal: { itemId: 'mythic_gear_crystal', name: '神话结晶', description: '分解同档装备获得，用于装备破限与魔法石培养，可在道具市场交易。', imagePath: '/items/mythic-gear-crystal.webp', marketSellerFeeBasisPoints: 1500, category: 'material' },
  exotic_gear_crystal: { itemId: 'exotic_gear_crystal', name: '奇异结晶', description: '分解同档装备获得，用于装备破限与魔法石培养，可在道具市场交易。', imagePath: '/items/exotic-gear-crystal.webp', marketSellerFeeBasisPoints: 1500, category: 'material' },
  relic_fragment_gift_box: { itemId: 'relic_fragment_gift_box', name: '遗物碎片礼盒', description: '开启后固定获得 800 遗物和 80 奥秘碎片。', imagePath: '/items/relic-fragment-gift-box.webp', marketSellerFeeBasisPoints: 1800, category: 'consumable' },
};

async function loadMarketItemCounts(playerId: string, conn: any = db): Promise<Record<string, number>> {
  const row = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `player-items:${playerId}`)))[0];
  return row?.value && typeof row.value === 'object' ? { ...(row.value as Record<string, number>) } : {};
}

async function saveMarketItemCounts(playerId: string, value: Record<string, number>, conn: any = db) {
  const key = `player-items:${playerId}`;
  await conn.insert(schema.globalSettings).values({ key, value }).onConflictDoUpdate({ target: schema.globalSettings.key, set: { value, updatedAt: new Date() } });
}

function itemDefinition(itemId: string) {
  return ITEM_DEFINITIONS[itemId] ?? { itemId, name: itemId, description: '', imagePath: '/fish/b_001_common_01.webp', marketSellerFeeBasisPoints: 1000, category: 'material' };
}

async function orderPublicMany(rows: (typeof schema.marketOrders.$inferSelect)[], currentPlayerId?: string) {
  const fishIds = [...new Set(rows.map((row) => row.fishId).filter((id): id is string => !!id))];
  const gearIds = [...new Set(rows.map((row) => row.gearId).filter((id): id is string => !!id))];
  const ownerIds = [...new Set(rows.map((row) => row.ownerId))];
  const gearOrderIds = rows.filter((row) => row.assetType === 'gear' && row.status !== 'active').map((row) => row.id);
  const [fishRows, gearRows, owners, gearTrades] = await Promise.all([
    fishIds.length ? db.select().from(schema.fish).where(inArray(schema.fish.id, fishIds)) : Promise.resolve([]),
    gearIds.length ? db.select().from(schema.gearItems).where(inArray(schema.gearItems.id, gearIds)) : Promise.resolve([]),
    ownerIds.length ? db.select().from(schema.players).where(inArray(schema.players.id, ownerIds)) : Promise.resolve([]),
    gearOrderIds.length ? db.select({ orderId: schema.marketTrades.sellerOrderId, snapshot: schema.marketTrades.assetSnapshot })
      .from(schema.marketTrades).where(and(
        inArray(schema.marketTrades.sellerOrderId, gearOrderIds),
        eq(schema.marketTrades.assetType, 'gear'),
        sql`${schema.marketTrades.assetSnapshot} is not null`,
      )).orderBy(desc(schema.marketTrades.createdAt), asc(schema.marketTrades.id)) : Promise.resolve([]),
  ]);
  const fishMap = new Map(fishRows.map((fish) => [fish.id, fish]));
  const gearMap = new Map(gearRows.map((gear) => [gear.id, gear]));
  const ownerMap = new Map(owners.map((owner) => [owner.id, owner]));
  const snapshotMap = new Map<string, schema.MarketTradeAssetSnapshot>();
  for (const trade of gearTrades) {
    if (trade.orderId && trade.snapshot && !snapshotMap.has(trade.orderId)) snapshotMap.set(trade.orderId, trade.snapshot);
  }
  return rows.map((order) => {
    const fish = order.fishId ? fishMap.get(order.fishId) : null;
    const gear = order.gearId ? gearMap.get(order.gearId) : null;
    const item = order.itemType ? itemDefinition(order.itemType) : null;
    return {
      id: order.id,
      ownerNickname: ownerMap.get(order.ownerId)?.nickname ?? '未知玩家',
      isOwnOrder: order.ownerId === currentPlayerId,
      assetType: order.assetType,
      side: order.side,
      // Direct purchases historically persisted "completed"; the player UI uses "filled".
      status: order.status === 'completed' ? 'filled' : order.status,
      limitUnitPrice: order.limitUnitPrice,
      initialQuantity: order.initialQuantity,
      remainingQuantity: order.remainingQuantity,
      grossFilled: order.grossFilled,
      feeCharged: order.feeCharged,
      feeBasisPoints: order.feeBasisPoints,
      escrow: {
        fishQuantity: order.side === 'sell' && order.assetType === 'fish' ? order.remainingQuantity : 0,
        itemQuantity: order.side === 'sell' && order.assetType === 'item' ? order.remainingQuantity : 0,
        gold: order.escrowGold,
        isGearLocked: order.assetType === 'gear' && order.status === 'active',
      },
      asset: order.assetType === 'gear'
        ? { type: 'gear', gear: order.status === 'active'
          ? marketHistoryGearPublic(gear, null, order.gearId ?? order.id)
          : closedGearPublic(order.assetSnapshot ?? legacyOrderGearSnapshot(order, gear, snapshotMap.get(order.id))) }
        : fish ? { type: 'fish', fish: { ...fish, fishId: fish.id } } : item ? { type: 'item', item } : null,
      createdAt: order.createdAt.toISOString(),
      updatedAt: order.updatedAt.toISOString(),
      expiresAt: order.expiresAt.toISOString(),
      filledAt: ['filled', 'completed'].includes(order.status) ? (order.filledAt ?? order.updatedAt).toISOString() : null,
      cancelledAt: order.status === 'cancelled' ? (order.cancelledAt ?? order.updatedAt).toISOString() : null,
      expiredAt: order.status === 'expired' ? order.expiresAt.toISOString() : null,
    };
  });
}

async function marketPlayer(playerId: string) {
  const player = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  const [context, qqAllowed] = await Promise.all([
    loadPlayerContext(playerId),
    isPlayerAllowedForMarket(player.accountId),
  ]);
  const title = player.equippedTitleId ? (await db.select().from(schema.titles).where(eq(schema.titles.id, player.equippedTitleId)))[0] : null;
  return {
    id: player.id,
    nickname: player.nickname,
    level: player.level,
    experience: player.experience,
    experienceToNextLevel: nextLevelExp(player.level),
    gold: player.gold,
    goldPenaltyTotal: player.goldPenaltyTotal,
    acknowledgedGoldPenaltyTotal: player.acknowledgedGoldPenaltyTotal,
    relics: player.relics,
    fragments: player.fragments,
    unspentStatPoints: player.unspentStatPoints,
    freeRodResetCredits: player.freeRodResetCredits,
    marketAccessStatus: player.marketAccessStatus,
    canAccessMarket: player.marketAccessStatus === 'enabled' && qqAllowed,
    currentBiomeId: player.currentBiomeId,
    equippedRodId: player.equippedRodId,
    selectedBaitId: player.selectedBaitId,
    equippedTitle: title ? {
      id: title.id,
      name: title.name,
      description: title.description,
      imagePath: title.imagePath,
      style: title.textColor ? { textColor: title.textColor, backgroundColor: title.backgroundColor, borderColor: title.borderColor, borderEffect: title.borderEffect } : undefined,
    } : null,
    stats: context.stats,
    reincarnation: {
      round: context.reincarnation.round,
      points: {
        strength: context.reincarnation.strengthPoints,
        intelligence: context.reincarnation.intelligencePoints,
        luck: context.reincarnation.luckPoints,
        endurance: context.reincarnation.endurancePoints,
      },
    },
  };
}

async function cancelMarketOrder(orderId: string, playerId: string) {
  const cancelledOrder = await closeMarketOrder(orderId, { playerId });

  const orderPub = (await orderPublicMany([cancelledOrder], playerId))[0];
  return { success: true, order: orderPub, trades: [], player: await marketPlayer(playerId), serverTime: new Date().toISOString() };
}

async function tryMatch(assetType: string, targetFishId?: string): Promise<(typeof schema.marketTrades.$inferSelect)[]> {
  if (assetType === 'fish') {
    if (targetFishId) {
      return matchFishBook(targetFishId);
    }
    const books = await db.select({ fishId: schema.marketOrders.fishId })
      .from(schema.marketOrders)
      .where(and(eq(schema.marketOrders.assetType, 'fish'), eq(schema.marketOrders.status, 'active'), sql`${schema.marketOrders.fishId} is not null`))
      .groupBy(schema.marketOrders.fishId);
    const allTrades: (typeof schema.marketTrades.$inferSelect)[] = [];
    for (const b of books) {
      if (!b.fishId) continue;
      const trades = await matchFishBook(b.fishId);
      allTrades.push(...trades);
    }
    return allTrades;
  } else if (assetType === 'item') {
    const books = await db.select({ itemType: schema.marketOrders.itemType })
      .from(schema.marketOrders)
      .where(and(eq(schema.marketOrders.assetType, 'item'), eq(schema.marketOrders.status, 'active'), sql`${schema.marketOrders.itemType} is not null`))
      .groupBy(schema.marketOrders.itemType)
      .limit(20);
    for (const b of books) {
      if (!b.itemType) continue;
      await matchItemBook(b.itemType);
    }
  }
  return [];
}

async function matchItemBook(itemType: string) {
  for (let i = 0; i < 50; i++) {
    const [buys, sells] = await Promise.all([
      db.select().from(schema.marketOrders).where(and(
        eq(schema.marketOrders.assetType, 'item'), eq(schema.marketOrders.itemType, itemType), eq(schema.marketOrders.side, 'buy'), eq(schema.marketOrders.status, 'active'),
      )).orderBy(desc(schema.marketOrders.limitUnitPrice), asc(schema.marketOrders.createdAt)).limit(50),
      db.select().from(schema.marketOrders).where(and(
        eq(schema.marketOrders.assetType, 'item'), eq(schema.marketOrders.itemType, itemType), eq(schema.marketOrders.side, 'sell'), eq(schema.marketOrders.status, 'active'),
      )).orderBy(asc(schema.marketOrders.limitUnitPrice), asc(schema.marketOrders.createdAt)).limit(50),
    ]);
    let buy: typeof buys[number] | undefined;
    let sell: typeof sells[number] | undefined;
    for (const b of buys) {
      const s = sells.find((candidate) => candidate.ownerId !== b.ownerId && candidate.limitUnitPrice <= b.limitUnitPrice);
      if (s) {
        buy = b;
        sell = s;
        break;
      }
    }
    if (!buy || !sell) break;

    const matched = await db.transaction(async (tx) => {
      // 安全修复：行锁 + 状态/余量条件更新，防止并发撮合把同一订单双重交付/双重收款
      const [buyRow] = await tx.select().from(schema.marketOrders).where(eq(schema.marketOrders.id, buy!.id)).for('update');
      const [sellRow] = await tx.select().from(schema.marketOrders).where(eq(schema.marketOrders.id, sell!.id)).for('update');
      if (!buyRow || !sellRow || buyRow.status !== 'active' || sellRow.status !== 'active' || buyRow.remainingQuantity <= 0 || sellRow.remainingQuantity <= 0) {
        return false;
      }
      const price = sellRow.createdAt <= buyRow.createdAt ? sellRow.limitUnitPrice : buyRow.limitUnitPrice;
      const qty = Math.min(buyRow.remainingQuantity, sellRow.remainingQuantity);
      const gross = qty * price;
      const buyRefund = Math.max(0, (buyRow.limitUnitPrice - price) * qty);
      const feeBp = sellRow.feeBasisPoints ?? ITEM_DEFINITIONS[itemType]?.marketSellerFeeBasisPoints ?? FEE_BP;
      const fee = Math.floor((gross * feeBp) / 10_000);
      const sellerNet = Math.max(0, gross - fee);

      const [sellFilled] = await tx.update(schema.marketOrders).set({
        remainingQuantity: sql`${schema.marketOrders.remainingQuantity} - ${qty}`,
        grossFilled: sellRow.grossFilled + gross,
        feeCharged: sellRow.feeCharged + fee,
        status: sellRow.remainingQuantity - qty <= 0 ? 'filled' : 'active',
        filledAt: sellRow.remainingQuantity - qty <= 0 ? new Date() : undefined,
        updatedAt: new Date(),
      }).where(and(
        eq(schema.marketOrders.id, sellRow.id),
        eq(schema.marketOrders.status, 'active'),
        sql`${schema.marketOrders.remainingQuantity} >= ${qty}`,
      )).returning();
      if (!sellFilled) return false;
      const [buyFilled] = await tx.update(schema.marketOrders).set({
        remainingQuantity: sql`${schema.marketOrders.remainingQuantity} - ${qty}`,
        grossFilled: buyRow.grossFilled + gross,
        status: buyRow.remainingQuantity - qty <= 0 ? 'filled' : 'active',
        filledAt: buyRow.remainingQuantity - qty <= 0 ? new Date() : undefined,
        updatedAt: new Date(),
      }).where(and(
        eq(schema.marketOrders.id, buyRow.id),
        eq(schema.marketOrders.status, 'active'),
        sql`${schema.marketOrders.remainingQuantity} >= ${qty}`,
      )).returning();
      if (!buyFilled) return false;

      await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${sellerNet}` }).where(eq(schema.players.id, sellRow.ownerId));
      if (buyRefund > 0) {
        await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${buyRefund}` }).where(eq(schema.players.id, buyRow.ownerId));
      }
      if (itemType === 'relic' || itemType === 'fragment') {
        await tx.update(schema.players).set({
          relics: itemType === 'relic' ? sql`${schema.players.relics} + ${qty}` : schema.players.relics,
          fragments: itemType === 'fragment' ? sql`${schema.players.fragments} + ${qty}` : schema.players.fragments,
        }).where(eq(schema.players.id, buyRow.ownerId));
      } else {
        const counts = await loadMarketItemCounts(buyRow.ownerId, tx);
        counts[itemType] = (counts[itemType] ?? 0) + qty;
        await saveMarketItemCounts(buyRow.ownerId, counts, tx);
      }
      await tx.insert(schema.marketTrades).values({
        assetType: 'item', fishId: null, unitPrice: price, quantity: qty,
        sellerId: sellRow.ownerId, buyerId: buyRow.ownerId,
        sellerOrderId: sellRow.id, buyerOrderId: buyRow.id,
      });
      return true;
    });
    if (!matched) break;
  }
}

export async function matchFishBook(fishId: string): Promise<(typeof schema.marketTrades.$inferSelect)[]> {
  const fishRow = (await db.select().from(schema.fish).where(eq(schema.fish.id, fishId)))[0];
  if (!fishRow) return [];

  const officialPrice = getOfficialFishBuybackPrice(fishRow);
  const officialBuyerId = officialPrice !== null ? await ensureOfficialBuybackPlayerId() : null;

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'market:fish:' + fishId})::bigint)`);
    const executedTrades: (typeof schema.marketTrades.$inferSelect)[] = [];
    const now = new Date();

    // Phase 1: P2P matching (if official buyback exists, only player bids >= officialPrice outbid it)
    for (let i = 0; i < 50; i++) {
      const [buys, sells] = await Promise.all([
        tx.select().from(schema.marketOrders).where(and(
          eq(schema.marketOrders.assetType, 'fish'),
          eq(schema.marketOrders.fishId, fishId),
          eq(schema.marketOrders.side, 'buy'),
          eq(schema.marketOrders.status, 'active'),
        )).orderBy(desc(schema.marketOrders.limitUnitPrice), asc(schema.marketOrders.createdAt)).limit(50),
        tx.select().from(schema.marketOrders).where(and(
          eq(schema.marketOrders.assetType, 'fish'),
          eq(schema.marketOrders.fishId, fishId),
          eq(schema.marketOrders.side, 'sell'),
          eq(schema.marketOrders.status, 'active'),
        )).orderBy(asc(schema.marketOrders.limitUnitPrice), asc(schema.marketOrders.createdAt)).limit(50),
      ]);

      let buy: typeof buys[number] | undefined;
      let sell: typeof sells[number] | undefined;
      for (const b of buys) {
        if (officialPrice !== null && b.limitUnitPrice < officialPrice) break;
        const s = sells.find((candidate) => candidate.ownerId !== b.ownerId && candidate.limitUnitPrice <= b.limitUnitPrice);
        if (s) {
          buy = b;
          sell = s;
          break;
        }
      }
      if (!buy || !sell) break;

      const price = resolveFishOrderExecutionPrice({
        buyPrice: buy.limitUnitPrice,
        sellPrice: sell.limitUnitPrice,
        buyCreatedAt: buy.createdAt,
        sellCreatedAt: sell.createdAt,
      });
      const qty = Math.min(buy.remainingQuantity, sell.remainingQuantity);
      const gross = qty * price;
      const buyRefund = Math.max(0, (buy.limitUnitPrice - price) * qty);
      const fee = Math.floor(gross * (sell.feeBasisPoints ?? FEE_BP) / 10000);
      const sellerNet = gross - fee;

      await tx.update(schema.marketOrders).set({
        remainingQuantity: sell.remainingQuantity - qty,
        grossFilled: sell.grossFilled + gross,
        feeCharged: sell.feeCharged + fee,
        status: sell.remainingQuantity - qty <= 0 ? 'filled' : 'active',
        filledAt: sell.remainingQuantity - qty <= 0 ? now : undefined,
        updatedAt: now,
      }).where(eq(schema.marketOrders.id, sell.id));
      await tx.update(schema.marketOrders).set({
        remainingQuantity: buy.remainingQuantity - qty,
        grossFilled: buy.grossFilled + gross,
        status: buy.remainingQuantity - qty <= 0 ? 'filled' : 'active',
        filledAt: buy.remainingQuantity - qty <= 0 ? now : undefined,
        updatedAt: now,
      }).where(eq(schema.marketOrders.id, buy.id));

      await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${sellerNet}` }).where(eq(schema.players.id, sell.ownerId));
      if (buyRefund > 0) {
        await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${buyRefund}` }).where(eq(schema.players.id, buy.ownerId));
      }
      const [tradeRow] = await tx.insert(schema.marketTrades).values({
        assetType: 'fish', fishId, unitPrice: price, quantity: qty,
        sellerId: sell.ownerId, buyerId: buy.ownerId,
        sellerOrderId: sell.id, buyerOrderId: buy.id,
      }).returning();
      if (tradeRow) executedTrades.push(tradeRow);

      await tx.insert(schema.playerInventoryFish).values({ playerId: buy.ownerId, fishId, quantity: qty })
        .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${qty}` } });
    }

    // Phase 2: Official Buyback settles remaining qualifying sell orders at 3x standard price
    if (officialPrice !== null && officialBuyerId) {
      const qualifyingSells = (await tx
        .select({ order: schema.marketOrders })
        .from(schema.marketOrders)
        .innerJoin(schema.players, eq(schema.marketOrders.ownerId, schema.players.id))
        .innerJoin(schema.accounts, eq(schema.players.accountId, schema.accounts.id))
        .where(and(
          eq(schema.marketOrders.assetType, 'fish'),
          eq(schema.marketOrders.fishId, fishId),
          eq(schema.marketOrders.side, 'sell'),
          eq(schema.marketOrders.status, 'active'),
          lte(schema.marketOrders.limitUnitPrice, officialPrice),
          sql`LOWER(${schema.accounts.email}) NOT LIKE '%@bot.reelax.local'`,
        ))
        .orderBy(asc(schema.marketOrders.limitUnitPrice), asc(schema.marketOrders.createdAt)))
        .map((row) => row.order);

      for (const sell of qualifyingSells) {
        if (sell.ownerId === officialBuyerId) continue;
        const qty = sell.remainingQuantity;
        if (qty <= 0) continue;
        const gross = qty * officialPrice;
        const fee = Math.floor(gross * (sell.feeBasisPoints ?? FEE_BP) / 10000);
        const sellerNet = gross - fee;

        await tx.update(schema.marketOrders).set({
          remainingQuantity: 0,
          grossFilled: sell.grossFilled + gross,
          feeCharged: sell.feeCharged + fee,
          status: 'filled',
          filledAt: now,
          updatedAt: now,
        }).where(eq(schema.marketOrders.id, sell.id));

        await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${sellerNet}` }).where(eq(schema.players.id, sell.ownerId));

        const [tradeRow] = await tx.insert(schema.marketTrades).values({
          assetType: 'fish',
          fishId,
          unitPrice: officialPrice,
          quantity: qty,
          sellerId: sell.ownerId,
          buyerId: officialBuyerId,
          sellerOrderId: sell.id,
          buyerOrderId: null,
        }).returning();
        if (tradeRow) executedTrades.push(tradeRow);
      }
    }

    return executedTrades;
  });
}

export async function sweepOfficialFishBuyback(): Promise<number> {
  const candidates = await db
    .select({ fishId: schema.marketOrders.fishId })
    .from(schema.marketOrders)
    .innerJoin(schema.fish, eq(schema.marketOrders.fishId, schema.fish.id))
    .innerJoin(schema.players, eq(schema.marketOrders.ownerId, schema.players.id))
    .innerJoin(schema.accounts, eq(schema.players.accountId, schema.accounts.id))
    .where(and(
      eq(schema.marketOrders.assetType, 'fish'),
      eq(schema.marketOrders.side, 'sell'),
      eq(schema.marketOrders.status, 'active'),
      inArray(schema.fish.rarity, ['exotic', 'arcane']),
      sql`${schema.marketOrders.limitUnitPrice} <= ${schema.fish.sellPrice} * 3`,
      sql`LOWER(${schema.accounts.email}) NOT LIKE '%@bot.reelax.local'`,
    ));

  const fishIds = [...new Set(candidates.map((c) => c.fishId).filter((id): id is string => Boolean(id)))];
  let settledCount = 0;
  for (const fishId of fishIds) {
    const trades = await matchFishBook(fishId);
    settledCount += trades.length;
  }
  return settledCount;
}

function orderPublic(o: typeof schema.marketOrders.$inferSelect) {
  return {
    id: o.id,
    ownerNickname: '',
    isOwnOrder: false,
    assetType: o.assetType,
    side: o.side,
    status: o.status,
    limitUnitPrice: o.limitUnitPrice,
    initialQuantity: o.initialQuantity,
    remainingQuantity: o.remainingQuantity,
    grossFilled: o.grossFilled,
    feeCharged: o.feeCharged,
    feeBasisPoints: o.feeBasisPoints,
    escrow: { fishQuantity: 0, itemQuantity: 0, gold: o.escrowGold, isGearLocked: o.assetType === 'gear' },
    asset: null,
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
    expiresAt: o.expiresAt.toISOString(),
    filledAt: o.filledAt?.toISOString() ?? null,
    cancelledAt: o.cancelledAt?.toISOString() ?? null,
    expiredAt: null,
  };
}

function marketHistoryGearPublic(
  gear: typeof schema.gearItems.$inferSelect | null | undefined,
  snapshot: schema.MarketTradeAssetSnapshot | null | undefined,
  fallbackId: string,
) {
  const emptyStats = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  const currentPublicGear = gear ? gearPublic(gear) : {
    id: fallbackId,
    name: '历史装备（原始资料缺失）', rarity: 'unknown', slot: 'head', quality: null, upgradeLevel: null,
    equippedSlot: null, isLocked: false, limitBreakPercent: 0, qualityStars: 0,
    baseStats: { ...emptyStats }, effectiveStats: { ...emptyStats }, stats: { ...emptyStats },
    nextUpgradeStats: null, nextLimitBreakStats: null, upgradeCost: null, limitBreakCost: null,
    reforgeCost: null, slotRerollCost: null, specialAffixes: [], sellValue: 0,
    acquiredAt: null, marketOrderId: null,
  };
  const historicalGear = tradeSnapshotGearPublic(snapshot);
  // Old restored snapshots can lack affixes; new executions freeze an explicit array.
  if (historicalGear && snapshot?.gear.specialAffixes == null) {
    historicalGear.specialAffixes = currentPublicGear.specialAffixes;
  }
  return { ...currentPublicGear, ...(historicalGear ?? {}) };
}

async function tradePublicMany(rows: (typeof schema.marketTrades.$inferSelect)[], currentPlayerId: string) {
  if (!rows.length) return [];
  const fishIds = [...new Set(rows.map((r) => r.fishId).filter((id): id is string => !!id))];
  const orderIds = [...new Set(rows.map((r) => r.sellerOrderId).filter((id): id is string => !!id))];
  const playerIds = [...new Set(rows.flatMap((r) => [r.buyerId, r.sellerId]).filter(Boolean))];

  const [fishRows, orderRows, playerRows] = await Promise.all([
    fishIds.length ? db.select().from(schema.fish).where(inArray(schema.fish.id, fishIds)) : Promise.resolve([]),
    orderIds.length ? db.select().from(schema.marketOrders).where(inArray(schema.marketOrders.id, orderIds)) : Promise.resolve([]),
    playerIds.length ? db.select().from(schema.players).where(inArray(schema.players.id, playerIds)) : Promise.resolve([]),
  ]);

  const gearIds = [...new Set(orderRows.map((o) => o.gearId).filter((id): id is string => !!id))];
  const gearRows = gearIds.length ? await db.select().from(schema.gearItems).where(inArray(schema.gearItems.id, gearIds)) : [];

  const fishMap = new Map(fishRows.map((f) => [f.id, f]));
  const orderMap = new Map(orderRows.map((o) => [o.id, o]));
  const gearMap = new Map(gearRows.map((g) => [g.id, g]));
  const playerMap = new Map(playerRows.map((p) => [p.id, p]));

  return rows.map((t) => {
    const order = t.sellerOrderId ? orderMap.get(t.sellerOrderId) : null;
    const seller = playerMap.get(t.sellerId);
    const buyer = playerMap.get(t.buyerId);
    const gross = Number(t.unitPrice) * Number(t.quantity);
    const feeBp = order?.feeBasisPoints ?? FEE_BP;
    const fee = Math.floor(gross * feeBp / 10000);
    const sellerProceeds = Math.max(0, gross - fee);
    const role: 'buyer' | 'seller' = t.buyerId === currentPlayerId ? 'buyer' : 'seller';

    let asset: any;
    if (t.assetType === 'gear') {
      const gear = order?.gearId ? gearMap.get(order.gearId) : null;
      asset = {
        type: 'gear',
        gear: marketHistoryGearPublic(gear, t.assetSnapshot, order?.gearId ?? t.id),
      };
    } else if (t.assetType === 'item') {
      const itemId = order?.itemType ?? 'relic';
      asset = { type: 'item', item: itemDefinition(itemId) };
    } else {
      const f = t.fishId ? fishMap.get(t.fishId) : null;
      asset = {
        type: 'fish',
        fish: f ?? { id: t.fishId ?? '', name: t.fishId ?? '未知鱼获', rarity: 'common', biomeId: 'b_001', sellPrice: 0, imagePath: '' },
      };
    }

    return {
      id: t.id,
      assetType: t.assetType,
      role,
      asset,
      fishId: t.fishId,
      unitPrice: Number(t.unitPrice),
      quantity: Number(t.quantity),
      gross,
      fee,
      sellerProceeds,
      sellerId: t.sellerId,
      buyerId: t.buyerId,
      isMine: t.buyerId === currentPlayerId || t.sellerId === currentPlayerId,
      seller: {
        publicId: seller?.publicId ?? 0,
        nickname: seller?.nickname ?? '未知玩家',
      },
      buyer: {
        publicId: buyer?.publicId ?? 0,
        nickname: buyer?.nickname ?? '未知玩家',
      },
      listedAt: (order?.createdAt ?? t.createdAt).toISOString(),
      createdAt: t.createdAt.toISOString(),
    };
  });
}

async function barterOrdersPublic(orders: any[]): Promise<any[]> {
  if (!orders.length) return [];
  const orderIds = orders.map((o) => o.id);
  const [items, fishRows, ownerRows] = await Promise.all([
    db.select().from(schema.barterItems).where(inArray(schema.barterItems.barterOfferId, orderIds)),
    db.select().from(schema.fish),
    db.select({ id: schema.players.id, nickname: schema.players.nickname }).from(schema.players)
      .where(inArray(schema.players.id, orders.map((o) => o.ownerId))),
  ]);
  const fishMap = new Map(fishRows.map((f: any) => [f.id, f]));
  const ownerMap = new Map(ownerRows.map((p: any) => [p.id, p.nickname]));
  const itemsByOrder = new Map<string, any[]>();
  for (const item of items) {
    const list = itemsByOrder.get(item.barterOfferId) ?? [];
    list.push(item);
    itemsByOrder.set(item.barterOfferId, list);
  }
  const fishPublic = (id: string) => {
    const f = fishMap.get(id);
    return f ? { fishId: f.id, name: f.name, rarity: f.rarity, biomeId: f.biomeId, imagePath: f.imagePath } : { fishId: id, name: id, rarity: 'mythic', biomeId: 'b_001', imagePath: '' };
  };
  return orders.map((o: any) => {
    const list = itemsByOrder.get(o.id) ?? [];
    const build = (kind: string) => list.filter((i: any) => i.kind === kind).map((i: any) => ({
      id: i.id,
      fish: fishPublic(i.fishId),
      quantity: i.quantity,
      initialQuantity: i.quantity,
      remainingQuantity: i.remainingQuantity,
    }));
    return {
      id: o.id,
      ownerId: o.ownerId,
      ownerNickname: ownerMap.get(o.ownerId) ?? '未知钓手',
      rarity: o.rarity ?? 'mythic',
      status: o.status,
      completionReason: o.completionReason ?? null,
      createdAt: o.createdAt.toISOString(),
      updatedAt: (o.updatedAt ?? o.createdAt).toISOString(),
      expiresAt: o.expiresAt.toISOString(),
      requests: build('request'),
      offers: build('offer'),
    };
  });
}

async function returnBarterEscrow(tx: any, order: any) {
  const items = await tx.select().from(schema.barterItems).where(eq(schema.barterItems.barterOfferId, order.id));
  for (const item of items) {
    if (item.kind !== 'offer' || item.remainingQuantity <= 0) continue;
    await tx.insert(schema.playerInventoryFish).values({ playerId: order.ownerId, fishId: item.fishId, quantity: item.remainingQuantity })
      .onConflictDoUpdate({ target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId], set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${item.remainingQuantity}` } });
  }
}

async function settleExpiredBarterOrders() {
  const expired = await db.select().from(schema.barterOffers).where(and(
    eq(schema.barterOffers.status, 'active'),
    sql`${schema.barterOffers.expiresAt} <= now()`,
  ));
  for (const order of expired) {
    await db.transaction(async (tx) => {
      await returnBarterEscrow(tx, order);
      await tx.update(schema.barterOffers).set({ status: 'expired', updatedAt: new Date() })
        .where(and(eq(schema.barterOffers.id, order.id), eq(schema.barterOffers.status, 'active')));
    });
  }
}

async function incompleteMasteryFishIds(playerId: string): Promise<Set<string>> {
  const [targets, progressRows] = await Promise.all([
    db.select().from(schema.masteryTargets),
    db.select().from(schema.playerMasteryProgress).where(eq(schema.playerMasteryProgress.playerId, playerId)),
  ]);
  const progressMap = new Map(progressRows.map((row: any) => [row.targetId, row]));
  const needed = new Set<string>();
  for (const target of targets) {
    const progress = progressMap.get(target.id);
    if ((progress?.completedLevel ?? 0) >= Number(target.maxLevel ?? 1)) continue;
    needed.add(target.fishId);
  }
  return needed;
}
