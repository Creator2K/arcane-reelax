import { readFile } from 'node:fs/promises';
import { and, eq, isNull, ne, desc, asc, inArray } from 'drizzle-orm';
import { db, pool } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { legacyOrderGearSnapshot } from '../src/services/marketOrderLifecycle.js';
import { createGearTradeSnapshot } from '../src/services/marketTradeSnapshot.js';

const apply = process.argv.includes('--apply');
const recoveryFile = process.argv.find(a => a.startsWith('--recovery='))?.slice('--recovery='.length);
const candidates: Record<string, any[]> = recoveryFile ? JSON.parse(await readFile(recoveryFile, 'utf8')) : {};
const counts: Record<string, number> = {};
try {
  const database = (await pool.query('select current_database() name')).rows[0].name;
  if (!['reelax', 'reelax_jury_test_20261130'].includes(database)) throw Error('Unexpected database');
  const orders = await db.select().from(schema.marketOrders).where(and(
    eq(schema.marketOrders.assetType, 'gear'), ne(schema.marketOrders.status, 'active'),
    isNull(schema.marketOrders.assetSnapshot),
  ));
  const ids = orders.map(o => o.id), gearIds = orders.flatMap(o => o.gearId ? [o.gearId] : []);
  const gears = gearIds.length ? await db.select().from(schema.gearItems).where(inArray(schema.gearItems.id, gearIds)) : [];
  const trades = ids.length ? await db.select().from(schema.marketTrades).where(inArray(schema.marketTrades.sellerOrderId, ids))
    .orderBy(desc(schema.marketTrades.createdAt), asc(schema.marketTrades.id)) : [];
  const gearMap = new Map(gears.map(g => [g.id, g]));
  const plans: { id: string; snapshot: schema.MarketOrderAssetSnapshot }[] = [];
  for (const order of orders) {
    let tradeSnapshot = trades.find(t => t.sellerOrderId === order.id && t.assetSnapshot)?.assetSnapshot;
    // Earlier backups can retain an identity after equipment has disappeared.
    // These are explicitly recovered partial records, never exact close-time stats.
    if (!tradeSnapshot && order.gearId) {
      const endedAt = order.status === 'expired' ? order.expiresAt : order.cancelledAt ?? order.filledAt ?? order.updatedAt;
      const options = (candidates[order.gearId] ?? []).filter(g => g.name && g.rarity && g.slot);
      const time = (g: any) => new Date(g.captured_at ?? g.updated_at ?? g.acquired_at ?? 0).getTime();
      options.sort((a, b) => Math.abs(time(a) - endedAt.getTime()) - Math.abs(time(b) - endedAt.getTime()));
      const raw = options[0];
      if (raw) {
        tradeSnapshot = createGearTradeSnapshot({ id: raw.id, name: raw.name, rarity: raw.rarity,
          slot: raw.slot, quality: raw.quality == null ? null : Number(raw.quality),
          upgradeLevel: raw.upgrade_level == null ? null : Number(raw.upgrade_level) } as any, endedAt);
        tradeSnapshot.snapshotSource = 'recovered:order-backup';
        // Missing historical affixes remain missing instead of copying today's ones.
        delete tradeSnapshot.gear.specialAffixes;
      }
    }
    const snapshot = legacyOrderGearSnapshot(order, order.gearId ? gearMap.get(order.gearId) : null, tradeSnapshot);
    counts[snapshot.snapshotSource] = (counts[snapshot.snapshotSource] ?? 0) + 1;
    plans.push({ id: order.id, snapshot });
  }
  let updated = 0;
  if (apply) await db.transaction(async tx => {
    for (const plan of plans) {
      const rows = await tx.update(schema.marketOrders).set({ assetSnapshot: plan.snapshot }).where(and(
        eq(schema.marketOrders.id, plan.id), ne(schema.marketOrders.status, 'active'), isNull(schema.marketOrders.assetSnapshot),
      )).returning({ id: schema.marketOrders.id });
      updated += rows.length;
    }
  });
  console.log(JSON.stringify({ mode: apply ? 'applied' : 'dry-run', total: orders.length, sources: counts, updated }));
} finally { await pool.end(); }
