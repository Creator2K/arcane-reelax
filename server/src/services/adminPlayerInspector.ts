import { and, asc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { AppError } from '../util/errors.js';
import { gearStatsAtLevel, qualityStarsFor } from './gearGeneration.js';
import { loadPlayerContext } from './playerState.js';
import { lockPlayerTx } from './playerLock.js';
import {
  ADMIN_GEAR_RARITIES, ADMIN_GEAR_SLOTS, adminAttributesInput, adminGearInput,
  assertInspectorVersion, attributeValues, equippedSlots, inspectorVersion, normalizeGearChanges,
} from './adminPlayerInspectorRules.js';

const gearSelection = { ...getTableColumns(schema.gearItems), rowVersion: sql<string>`${schema.gearItems}.xmin::text` };

export async function getAdminPlayerInspector(playerId: string) {
  return db.transaction(async (tx) => {
    const player = (await tx.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
    if (!player) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
    const items = await tx.select(gearSelection).from(schema.gearItems)
      .where(eq(schema.gearItems.ownerId, playerId)).orderBy(asc(schema.gearItems.acquiredAt), asc(schema.gearItems.id));
    const listed = items.length ? await tx.select({ gearId: schema.marketOrders.gearId }).from(schema.marketOrders)
      .where(and(inArray(schema.marketOrders.gearId, items.map((item) => item.id)), eq(schema.marketOrders.status, 'active'))) : [];
    const listedIds = new Set(listed.map((order) => order.gearId));
    const slots = equippedSlots(items);
    const context = await loadPlayerContext(playerId, tx);
    const values = attributeValues(player);
    return {
      player: { id: player.id, publicId: player.publicId, nickname: player.nickname, level: player.level },
      attributes: { version: inspectorVersion(values), values, effective: context.stats.total, breakdown: context.stats },
      gear: {
        slots: ADMIN_GEAR_SLOTS, rarities: ADMIN_GEAR_RARITIES,
        items: items.map((item) => {
          const { rowVersion: _rowVersion, ...publicItem } = item;
          return {
            ...publicItem, equippedSlot: slots.get(item.id) ?? null,
            version: inspectorVersion(item), effectiveStats: gearStatsAtLevel(item.baseStats, item.upgradeLevel, item.limitBreakPercent),
            blockedReason: item.isMarketListed || listedIds.has(item.id) ? '装备已上架交易，请先下架后修改。' : null,
          };
        }),
      },
    };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

export async function updateAdminPlayerAttributes(playerId: string, input: unknown, actor: string) {
  const body = adminAttributesInput.parse(input);
  return db.transaction(async (tx) => {
    await lockPlayerTx(tx, playerId);
    const player = (await tx.select().from(schema.players).where(eq(schema.players.id, playerId)).for('update'))[0];
    if (!player) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
    const before = attributeValues(player);
    assertInspectorVersion(before, body.version);
    const after = body.values;
    const [updated] = await tx.update(schema.players).set({
      baseStrength: after.strength, baseIntelligence: after.intelligence, baseLuck: after.luck,
      baseEndurance: after.endurance, unspentStatPoints: after.statPoints,
    }).where(and(
      eq(schema.players.id, playerId), eq(schema.players.baseStrength, before.strength),
      eq(schema.players.baseIntelligence, before.intelligence), eq(schema.players.baseLuck, before.luck),
      eq(schema.players.baseEndurance, before.endurance), eq(schema.players.unspentStatPoints, before.statPoints),
    )).returning({ id: schema.players.id });
    if (!updated) throw new AppError('ADMIN_EDIT_CONFLICT', '玩家属性已变化，请刷新后重试。', 409);
    await tx.insert(schema.adminAuditLogs).values({
      actor, action: 'player.update_attributes', targetType: 'player', targetId: playerId,
      details: { reason: body.reason, before, after },
    });
    return { success: true };
  });
}

export async function updateAdminPlayerGear(playerId: string, gearId: string, input: unknown, actor: string) {
  const body = adminGearInput.parse(input);
  return db.transaction(async (tx) => {
    await lockPlayerTx(tx, playerId);
    const player = (await tx.select({ id: schema.players.id }).from(schema.players).where(eq(schema.players.id, playerId)).for('update'))[0];
    if (!player) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
    // Existing inventory routes do not all participate in the advisory lock.
    // Lock the actual rows too, and recheck ownership and xmin before writing.
    const items = await tx.select(gearSelection).from(schema.gearItems)
      .where(eq(schema.gearItems.ownerId, playerId)).orderBy(asc(schema.gearItems.id)).for('update');
    const gear = items.find((item) => item.id === gearId);
    if (!gear) throw new AppError('GEAR_NOT_FOUND', '玩家未持有该装备。', 404);
    assertInspectorVersion(gear, body.version);
    const listed = (await tx.select({ id: schema.marketOrders.id }).from(schema.marketOrders)
      .where(and(eq(schema.marketOrders.gearId, gearId), eq(schema.marketOrders.status, 'active'))).limit(1))[0];
    if (gear.isMarketListed || listed) throw new AppError('GEAR_UNAVAILABLE', '装备已上架交易，请先下架后修改。', 409);
    const slotMap = equippedSlots(items);
    const changes = normalizeGearChanges({ ...gear, equippedSlot: slotMap.get(gearId) ?? gear.equippedSlot }, body.changes);
    const isEquipped = changes.isEquipped ?? gear.isEquipped;
    const targetSlot = changes.equippedSlot ?? equippedSlots(items).get(gearId) ?? null;
    if ((body.changes.isEquipped === true || body.changes.equippedSlot != null) && isEquipped && targetSlot
      && items.some((item) => item.id !== gearId && slotMap.get(item.id) === targetSlot)) {
      throw new AppError('GEAR_SLOT_OCCUPIED', '该槽位已有装备，请先卸下原装备。', 409);
    }
    const update = { ...changes, ...(changes.quality !== undefined ? { qualityStars: qualityStarsFor(changes.quality) } : {}), updatedAt: new Date() };
    const [after] = await tx.update(schema.gearItems).set(update).where(and(
      eq(schema.gearItems.id, gearId), eq(schema.gearItems.ownerId, playerId), eq(schema.gearItems.isMarketListed, false),
      sql`${schema.gearItems}.xmin::text = ${gear.rowVersion}`,
    )).returning();
    if (!after) throw new AppError('ADMIN_EDIT_CONFLICT', '装备已变化，请刷新后重试。', 409);
    const { rowVersion: _rowVersion, ...before } = gear;
    await tx.insert(schema.adminAuditLogs).values({
      actor, action: 'player.update_gear', targetType: 'gear', targetId: gearId,
      details: { playerId, reason: body.reason, before, after },
    });
    return { success: true };
  });
}
