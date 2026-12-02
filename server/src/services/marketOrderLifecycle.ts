import { and, asc, eq, lte, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { gearPublic } from '../routes/inventory.js';
import { AppError } from '../util/errors.js';
import { tradeSnapshotGearPublic } from './marketTradeSnapshot.js';

type MarketOrder = typeof schema.marketOrders.$inferSelect;
type Gear = typeof schema.gearItems.$inferSelect;
type OrderSnapshot = schema.MarketOrderAssetSnapshot;

// These are the inventory's public display fields, never a persisted gear row.
// Selecting explicitly also keeps restored historical JSON from exposing extras.
const PUBLIC_GEAR_FIELDS = [
  'id', 'templateId', 'name', 'sourceBiomeId', 'rarity', 'quality', 'slot',
  'equippedSlot', 'isLocked', 'upgradeLevel', 'limitBreakPercent', 'qualityStars',
  'baseStats', 'effectiveStats', 'nextUpgradeStats', 'nextLimitBreakStats', 'stats',
  'upgradeCost', 'limitBreakCost', 'reforgeCost', 'slotRerollCost', 'specialAffixes',
  'cultivationRevision', 'sellValue', 'generationVersion', 'contentVersion',
  'acquiredAt', 'marketOrderId', 'historyIncomplete',
] as const;

export function closedGearPublic(snapshot: OrderSnapshot | null | undefined): Record<string, any> | null {
  if (snapshot?.type !== 'gear' || !snapshot.gear || typeof snapshot.gear !== 'object') return null;
  const result: Record<string, any> = {};
  for (const key of PUBLIC_GEAR_FIELDS) {
    if (Object.hasOwn(snapshot.gear, key)) result[key] = snapshot.gear[key];
  }
  return JSON.parse(JSON.stringify(result));
}

export function createOrderGearSnapshot(
  gear: Gear,
  capturedAt = new Date(),
  snapshotSource = 'closed',
): OrderSnapshot {
  // Serialize the computed display values now, so later balance changes do not
  // recalculate attributes, cultivation costs or other details in old orders.
  return {
    type: 'gear',
    gear: JSON.parse(JSON.stringify(gearPublic(gear))),
    snapshotSource,
    capturedAt: capturedAt.toISOString(),
  };
}

function unknownHistoricalGear(id: string): Record<string, any> {
  const emptyStats = () => ({ strength: 0, intelligence: 0, luck: 0, endurance: 0 });
  return {
    id, name: '历史装备（原始资料缺失）', rarity: 'unknown', slot: 'head',
    quality: null, upgradeLevel: null, equippedSlot: null, isLocked: false,
    limitBreakPercent: 0, qualityStars: 0,
    baseStats: emptyStats(), effectiveStats: emptyStats(), stats: emptyStats(),
    nextUpgradeStats: null, nextLimitBreakStats: null, upgradeCost: null,
    limitBreakCost: null, reforgeCost: null, slotRerollCost: null,
    specialAffixes: [], sellValue: 0, acquiredAt: null, marketOrderId: null,
    historyIncomplete: true,
  };
}

export function legacyOrderGearSnapshot(
  order: MarketOrder,
  gear: Gear | null | undefined,
  tradeSnapshot: schema.MarketTradeAssetSnapshot | null | undefined,
): OrderSnapshot {
  const closedAt = order.status === 'expired' ? order.expiresAt
    : order.status === 'cancelled' ? (order.cancelledAt ?? order.updatedAt)
      : (order.filledAt ?? order.updatedAt);
  // A live row can only recover a complete cancellation/expiry snapshot while
  // there is no evidence of later mutation, transfer or relisting.
  if (['cancelled', 'expired'].includes(order.status) && gear
    && gear.updatedAt.getTime() <= closedAt.getTime()
    && gear.ownerId === order.ownerId && !gear.isMarketListed) {
    const snapshot = createOrderGearSnapshot(gear, closedAt, 'legacy:unchanged-attributes');
    // Older lock/equip operations did not always update updatedAt. Their
    // historical flags cannot be proven even when cultivation is unchanged.
    snapshot.gear.isLocked = false;
    snapshot.gear.equippedSlot = null;
    snapshot.gear.marketOrderId = null;
    snapshot.gear.historyIncomplete = true;
    return snapshot;
  }
  const historical = tradeSnapshotGearPublic(tradeSnapshot);
  const historicalGear = unknownHistoricalGear(order.gearId ?? order.id);
  if (historical) {
    // Old trade snapshots do not contain base attributes, stars or limit break.
    // Preserve the known fields without borrowing current attributes or affixes.
    historicalGear.id = historical.id;
    historicalGear.name = historical.name;
    historicalGear.rarity = historical.rarity;
    historicalGear.slot = historical.slot;
    historicalGear.quality = historical.quality;
    historicalGear.upgradeLevel = historical.upgradeLevel;
    historicalGear.specialAffixes = historical.specialAffixes;
  }
  return {
    type: 'gear', gear: historicalGear,
    snapshotSource: historical ? 'legacy:trade-partial' : 'legacy:missing',
    capturedAt: closedAt.toISOString(),
  };
}

export interface CloseMarketOrderOptions {
  playerId?: string;
  status?: 'cancelled' | 'expired';
}

/** End an active order once, preserving its final equipment and returning escrow. */
export async function closeMarketOrder(orderId: string, options: CloseMarketOrderOptions = {}): Promise<MarketOrder> {
  const initial = (await db.select().from(schema.marketOrders).where(and(
    eq(schema.marketOrders.id, orderId),
    options.playerId ? eq(schema.marketOrders.ownerId, options.playerId) : undefined,
  )))[0];
  if (!initial) throw new AppError('ORDER_NOT_FOUND', '订单不存在。', 404);
  return db.transaction(async (tx) => {
    // Fish matching takes its book lock before order rows; use the same order.
    if (initial.assetType === 'fish' && initial.fishId) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'market:fish:' + initial.fishId})::bigint)`);
    }
    const [order] = await tx.select().from(schema.marketOrders)
      .where(eq(schema.marketOrders.id, orderId)).for('update');
    if (!order || order.status !== 'active' || (options.playerId && order.ownerId !== options.playerId)) {
      throw new AppError('ORDER_NOT_FOUND', '订单不存在或已完成。', 409);
    }
    const now = new Date();
    const isExpired = order.expiresAt.getTime() <= now.getTime();
    if (options.status === 'expired' && !isExpired) {
      throw new AppError('ORDER_NOT_EXPIRED', '订单尚未到期。', 409);
    }
    const status = isExpired ? 'expired' : 'cancelled';
    const closedAt = isExpired ? order.expiresAt : now;
    let assetSnapshot: OrderSnapshot | null = null;

    if (order.side === 'buy') {
      const refund = Math.floor(order.escrowGold * (order.remainingQuantity / order.initialQuantity));
      if (refund > 0) await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} + ${refund}` })
        .where(eq(schema.players.id, order.ownerId));
    } else if (order.assetType === 'fish' && order.fishId) {
      await tx.insert(schema.playerInventoryFish).values({
        playerId: order.ownerId, fishId: order.fishId,
        quantity: order.remainingQuantity, totalCaught: 0, lastCaughtAt: now,
      }).onConflictDoUpdate({
        target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId],
        set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${order.remainingQuantity}` },
      });
    } else if (order.assetType === 'gear' && order.gearId) {
      // UPDATE RETURNING captures the exact unlock under the row lock. A later
      // upgrade or a new listing can only happen after this transaction commits.
      const [released] = await tx.update(schema.gearItems).set({ isMarketListed: false })
        .where(and(
          eq(schema.gearItems.id, order.gearId),
          eq(schema.gearItems.ownerId, order.ownerId),
          eq(schema.gearItems.isMarketListed, true),
        )).returning();
      assetSnapshot = released
        ? createOrderGearSnapshot(released, closedAt)
        : legacyOrderGearSnapshot({ ...order, status, updatedAt: closedAt, cancelledAt: status === 'cancelled' ? closedAt : null }, null, null);
    } else if (order.assetType === 'item' && order.itemType) {
      if (order.itemType === 'relic' || order.itemType === 'fragment') {
        await tx.update(schema.players).set({
          relics: order.itemType === 'relic' ? sql`${schema.players.relics} + ${order.remainingQuantity}` : schema.players.relics,
          fragments: order.itemType === 'fragment' ? sql`${schema.players.fragments} + ${order.remainingQuantity}` : schema.players.fragments,
        }).where(eq(schema.players.id, order.ownerId));
      } else {
        // Serialize concurrent escrow returns for this player's item balance.
        await tx.select({ id: schema.players.id }).from(schema.players)
          .where(eq(schema.players.id, order.ownerId)).for('update');
        const key = `player-items:${order.ownerId}`;
        const [row] = await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, key));
        const counts: Record<string, number> = row?.value && typeof row.value === 'object'
          ? { ...(row.value as Record<string, number>) } : {};
        counts[order.itemType] = (counts[order.itemType] ?? 0) + order.remainingQuantity;
        await tx.insert(schema.globalSettings).values({ key, value: counts })
          .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: counts, updatedAt: now } });
      }
    }
    if (order.assetType === 'gear' && !assetSnapshot) {
      assetSnapshot = legacyOrderGearSnapshot({ ...order, status, updatedAt: closedAt, cancelledAt: status === 'cancelled' ? closedAt : null }, null, null);
    }
    const [closed] = await tx.update(schema.marketOrders).set({
      status, cancelledAt: status === 'cancelled' ? closedAt : null,
      filledAt: null, updatedAt: closedAt,
      ...(order.assetType === 'gear' ? { assetSnapshot } : {}),
    }).where(and(eq(schema.marketOrders.id, orderId), eq(schema.marketOrders.status, 'active'))).returning();
    if (!closed) throw new AppError('ORDER_NOT_FOUND', '订单不存在或已完成。', 409);
    return closed;
  });
}

/** Expire only gear orders; other books retain their existing matching policy. */
export async function settleExpiredGearOrders(): Promise<number> {
  let settled = 0;
  while (true) {
    const rows = await db.select({ id: schema.marketOrders.id }).from(schema.marketOrders).where(and(
      eq(schema.marketOrders.assetType, 'gear'), eq(schema.marketOrders.status, 'active'),
      lte(schema.marketOrders.expiresAt, new Date()),
    )).orderBy(asc(schema.marketOrders.expiresAt), asc(schema.marketOrders.id)).limit(100);
    if (!rows.length) return settled;
    for (const row of rows) {
      try {
        await closeMarketOrder(row.id, { status: 'expired' });
        settled += 1;
      } catch (error) {
        if (!(error instanceof AppError) || !['ORDER_NOT_FOUND', 'ORDER_NOT_EXPIRED'].includes(error.code)) throw error;
      }
    }
  }
}
