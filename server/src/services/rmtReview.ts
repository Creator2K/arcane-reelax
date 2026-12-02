import { eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { gearSellValue, gearCumulativeUpgradeCost } from './gearGeneration.js';
import { AppError } from '../util/errors.js';

export function computeRmtFineAmount(base: number, multiplier: number): number {
  const amount = Math.round(base * multiplier);
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new AppError('RMT_FINE_TOO_LARGE', '罚款金额超出安全范围，请调整罚款规则。');
  }
  return amount;
}

// The admin review map is one JSON value: every writer must take this lock first.
export async function lockRmtReviewsTx(tx: any) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('reelax:rmt-review-map')::bigint)`);
}

export const RMT_REVIEWS_KEY = 'admin-rmt-reviews';
const ITEM_REF_VALUES: Record<string, { name: string; unitValue: number }> = {
  relic: { name: '遗物', unitValue: 7500 },
  fragment: { name: '奥秘碎片', unitValue: 70000 },
  relic_fragment_gift_box: { name: '遗物碎片礼盒', unitValue: 12000000 },
  furnace_carbon: { name: '炉岩碳', unitValue: 500000 },
};

export async function loadRmtReviews(conn: any = db): Promise<Record<string, any>> {
  const row = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, RMT_REVIEWS_KEY)))[0];
  return row?.value && typeof row.value === 'object' ? { ...(row.value as Record<string, any>) } : {};
}

export async function saveRmtReviews(map: Record<string, any>, conn: any = db) {
  await conn.insert(schema.globalSettings).values({ key: RMT_REVIEWS_KEY, value: map })
    .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: map, updatedAt: new Date() } });
}

export function evaluateTradeRef(
  trade: typeof schema.marketTrades.$inferSelect,
  fishMap: Map<string, typeof schema.fish.$inferSelect>,
  orderMap: Map<string, typeof schema.marketOrders.$inferSelect>,
  gearMap: Map<string, typeof schema.gearItems.$inferSelect>,
) {
  const qty = Math.max(1, Number(trade.quantity ?? 1));
  const unitPrice = Math.max(0, Number(trade.unitPrice ?? 0));
  const gross = unitPrice * qty;
  const order = (trade.sellerOrderId ? orderMap.get(trade.sellerOrderId) : null)
    ?? (trade.buyerOrderId ? orderMap.get(trade.buyerOrderId) : null);

  let assetName = trade.fishId ?? trade.assetType;
  let assetRarity = 'common';
  let assetQuality: number | null = null;
  let assetUpgradeLevel: number | null = null;
  let assetUnavailable = false;
  let assetHistoryEstimated = false;
  let referenceReliable = true;
  let refUnitValue = 1000;

  if (trade.assetType === 'fish') {
    const f = trade.fishId ? fishMap.get(trade.fishId) : null;
    assetName = f?.name ?? trade.fishId ?? '未知鱼获';
    assetRarity = f?.rarity ?? 'common';
    refUnitValue = Math.max(1, Number(f?.sellPrice ?? 25));
  } else if (trade.assetType === 'gear') {
    const stored = trade.assetSnapshot?.type === 'gear' ? trade.assetSnapshot.gear : null;
    const current = order?.gearId ? gearMap.get(order.gearId) : null;
    // A completed trade describes what was sold, even after later upgrades or disposal.
    const g = stored ?? current;
    assetUnavailable = !current;
    assetHistoryEstimated = !!stored && !!trade.assetSnapshot?.snapshotSource?.startsWith('recovered:');
    if (g) {
      // Only execution snapshots prove the level at completion. Restored or
      // current gear may still support the existing reference estimate, but
      // their level must never be presented as the level that was traded.
      const executionUpgrade = trade.assetSnapshot?.snapshotSource === 'trade' ? stored?.upgradeLevel : null;
      assetUpgradeLevel = typeof executionUpgrade === 'number' && Number.isInteger(executionUpgrade)
        && executionUpgrade >= 0 && executionUpgrade <= 10 ? executionUpgrade : null;
      assetQuality = g.quality ?? null;
      assetName = `${g.name}${assetUpgradeLevel != null && assetUpgradeLevel > 0 ? ` +${assetUpgradeLevel}` : ''}`;
      assetRarity = g.rarity;
      const baseVal = Math.max(1000, gearSellValue(g.rarity));
      const upgVal = Math.floor(gearCumulativeUpgradeCost(g.rarity, Number(g.upgradeLevel ?? 0)) * 0.5);
      refUnitValue = stored?.refUnitValue != null && stored.refUnitValue > 0
        ? stored.refUnitValue : Math.max(1000, baseVal + upgVal);
      // Keep estimated historical references labelled separately from execution
      // snapshots.
      referenceReliable = !assetHistoryEstimated && (!stored ||
        (Number.isFinite(stored.refUnitValue) && Number(stored.refUnitValue) > 0 &&
          Number.isInteger(stored.upgradeLevel) && Number(stored.upgradeLevel) >= 0));
    } else {
      assetName = '历史装备（原始资料缺失）';
      assetRarity = 'unknown';
      referenceReliable = false;
      refUnitValue = 50000;
    }
  } else if (trade.assetType === 'item') {
    const itemId = order?.itemType ?? 'relic_fragment_gift_box';
    const meta = ITEM_REF_VALUES[itemId];
    assetName = meta?.name ?? itemId;
    assetRarity = 'rare';
    refUnitValue = meta?.unitValue ?? 1000000;
  }

  const refTotalValue = Math.max(1, refUnitValue * qty);
  const excessGold = Math.max(0, gross - refTotalValue);
  const priceRatio = Number((gross / refTotalValue).toFixed(2));
  return { assetName, assetRarity, assetQuality, assetUpgradeLevel, assetUnavailable, assetHistoryEstimated, referenceReliable,
    refUnitValue, refTotalValue, gross, excessGold, priceRatio };
}

