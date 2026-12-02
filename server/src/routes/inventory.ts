import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { computeCurrentStageMasteryFishIds } from '../services/mastery.js';
import { isDismantlableGearRarity, dismantleGearReward } from '../services/gearDismantle.js';
import { eq, and, sql, desc, asc, inArray } from 'drizzle-orm';
import { requireAuth } from '../services/auth.js';
import { withPlayerLock } from '../services/playerLock.js';
import { buildSession } from './auth.js';
import { AppError } from '../util/errors.js';
import { parseOffsetCursor, finalizePage } from '../util/pagination.js';
import { ARCANE_CHEST_HARD_PITY, RARITY_ORDER } from '../constants.js';
import { randomUUID } from 'node:crypto';
import { gearSellValue, gearStatsAtLevel, gearUpgradeCost, gearStatBudget, qualityStarsFor, rollGearStats } from '../services/gearGeneration.js';
import { reincarnationTalentEffects } from '../services/reincarnationTalents.js';
import { reconcileTitanTiers, planTitanSale, isTitanRarity } from '../services/titanFish.js';
import {
  MAGIC_STONE_ASCEND_MIN_LB,
  MAGIC_STONE_ASCEND_RULES,
  MAGIC_STONE_MAX_AFFIXES,
  MAGIC_STONE_OPEN_SLOT_COSTS,
  MAGIC_STONE_REROLL_CARBON_COSTS,
  MAGIC_STONE_REROLL_GOLD,
  MagicStoneAffix,
  rollMagicStoneAffix,
} from '../services/magicStone.js';

export async function registerInventoryRoutes(app: FastifyInstance) {
  app.get('/api/inventory/fish', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return { ...await fishInventory(player.id), serverTime: new Date().toISOString() };
  });

  app.post('/api/inventory/fish/sell', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const parsed = z.object({
      items: z.array(z.object({ fishId: z.string().min(1), quantity: z.number().int().positive().max(2_147_483_647) })).min(1).max(1000),
    }).parse(req.body as any);
    const requested = parsed.items;

    const quantities = new Map<string, number>();
    for (const item of requested) {
      const quantity = (quantities.get(item.fishId) ?? 0) + item.quantity;
      if (!Number.isSafeInteger(quantity) || quantity > 2_147_483_647) throw new AppError('INVALID_QUANTITY', '出售数量超出限制。');
      quantities.set(item.fishId, quantity);
    }

    const { goldEarned, soldQuantity, soldItems } = await withPlayerLock(player.id, async (tx: typeof db) => {
    const [inventoryRows, titanRows, fishDefs, masteryProtection, reincSettingRow] = await Promise.all([
      tx.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, player.id)),
      tx.select().from(schema.playerInventoryFishTitanValues).where(eq(schema.playerInventoryFishTitanValues.playerId, player.id)),
      tx.select().from(schema.fish),
      loadFishMasteryProtection(player.id, tx),
      tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `reincarnation:${player.id}`)),
    ]);
    const titanRowsByFish = new Map<string, Array<{ titanMultiplierUnits: number; quantity: number }>>();
    for (const row of titanRows) {
      const list = titanRowsByFish.get(row.fishId) ?? [];
      list.push({ titanMultiplierUnits: Number(row.titanMultiplierUnits), quantity: Number(row.quantity ?? 0) });
      titanRowsByFish.set(row.fishId, list);
    }
    const reincEffects = reincarnationTalentEffects(((reincSettingRow[0]?.value as any)?.ranks) ?? { origin: 1 });
    const npcFishPriceMult = 1 + Math.max(0, Number(reincEffects.npc_fish_price ?? 0)) / 100;
    const inventoryMap = new Map(inventoryRows.map((row) => [row.fishId, row]));
    const fishDefMap = new Map(fishDefs.map((fish) => [fish.id, fish]));
    let goldEarned = 0;
    let soldQuantity = 0;
    const soldItems: Array<{ fishId: string; name: string; quantity: number; gold: number }> = [];
    const titanUpdates: Array<{ fishId: string; hasRows: boolean; rarity: string; nextPersistedTiers: Array<{ titanMultiplierUnits: number; quantity: number }> }> = [];
    const skippedLockedNames: string[] = [];

    for (const [fishId, quantity] of quantities) {
      const inventory = inventoryMap.get(fishId);
      const fish = fishDefMap.get(fishId);
      if (!fish) throw new AppError('FISH_NOT_FOUND', '鱼种不存在。');
      const isMasteryLocked = masteryProtection.isMasteryLocked(fishId);
      if (inventory?.isLocked || isMasteryLocked) {
        if (quantities.size === 1) {
          throw new AppError('FISH_LOCKED', `${fish.name}已锁定，无法出售。`);
        }
        skippedLockedNames.push(fish.name);
        continue;
      }
      if (!inventory || inventory.quantity < quantity) throw new AppError('INSUFFICIENT_FISH', `${fish.name}数量不足。`);
      const existingTitanRows = titanRowsByFish.get(fishId) ?? [];
      const salePlan = planTitanSale(fish.rarity, inventory.quantity, existingTitanRows, fish.sellPrice, quantity);
      const gold = Math.round(salePlan.grossBaseGold * npcFishPriceMult);
      goldEarned += gold;
      soldQuantity += quantity;
      soldItems.push({ fishId, name: fish.name, quantity, gold });
      if (isTitanRarity(fish.rarity) || existingTitanRows.length > 0) {
        titanUpdates.push({
          fishId,
          hasRows: existingTitanRows.length > 0,
          rarity: fish.rarity,
          nextPersistedTiers: salePlan.nextPersistedTiers,
        });
      }
    }

    if (soldItems.length === 0) {
      if (skippedLockedNames.length > 0) {
        throw new AppError('FISH_LOCKED', `${skippedLockedNames[0]}已锁定，无法出售。`);
      }
      throw new AppError('INSUFFICIENT_FISH', '没有可出售的鱼获。');
    }

      for (const item of soldItems) {
        const [consumed] = await tx.update(schema.playerInventoryFish)
          .set({ quantity: sql`${schema.playerInventoryFish.quantity} - ${item.quantity}` })
          .where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, item.fishId),
            eq(schema.playerInventoryFish.isLocked, false), sql`${schema.playerInventoryFish.quantity} >= ${item.quantity}`))
          .returning({ fishId: schema.playerInventoryFish.fishId });
        if (!consumed) throw new AppError('INSUFFICIENT_FISH', '鱼获数量或锁定状态已变化，请刷新后重试。');
      }
      for (const tu of titanUpdates) {
        if (tu.hasRows || tu.nextPersistedTiers.length > 0) {
          await tx.delete(schema.playerInventoryFishTitanValues)
            .where(and(eq(schema.playerInventoryFishTitanValues.playerId, player.id), eq(schema.playerInventoryFishTitanValues.fishId, tu.fishId)));
          if (tu.nextPersistedTiers.length > 0) {
            await tx.insert(schema.playerInventoryFishTitanValues).values(
              tu.nextPersistedTiers.map((t) => ({
                playerId: player.id,
                fishId: tu.fishId,
                titanMultiplierUnits: t.titanMultiplierUnits,
                quantity: t.quantity,
              })),
            );
          }
        }
      }
      await tx.update(schema.players)
        .set({
          gold: sql`${schema.players.gold} + ${goldEarned}`,
          npcFishSoldQuantity: sql`${schema.players.npcFishSoldQuantity} + ${soldQuantity}`,
          npcFishSoldGold: sql`${schema.players.npcFishSoldGold} + ${goldEarned}`,
        })
        .where(eq(schema.players.id, player.id));
    return { goldEarned, soldQuantity, soldItems };
    });

    return {
      fish: (await fishInventory(player.id)).fish,
      player: await fullPlayer(player.id),
      goldEarned,
      soldQuantity,
      soldItems,
      serverTime: new Date().toISOString(),
    };
  });
  app.patch('/api/inventory/fish/:fishId/lock', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const fishId = String((req.params as any).fishId);
    const body = z.object({ isLocked: z.boolean(), source: z.enum(['manual', 'mastery']).optional() }).parse(req.body as any);

    if (body.source === 'mastery') {
      const settings = await loadFishInventorySettings(player.id);
      const unlocked = new Set(settings.masteryUnlockedFishIds);
      if (body.isLocked) unlocked.delete(fishId);
      else unlocked.add(fishId);
      await saveFishInventorySettings(player.id, {
        autoLockMasteryFish: settings.autoLockMasteryFish,
        masteryUnlockedFishIds: [...unlocked],
      });
      const inv = await fishInventory(player.id);
      const target = inv.fish.find((item) => item.fishId === fishId);
      return {
        success: true,
        isLocked: target?.isLocked ?? body.isLocked,
        isManuallyLocked: target?.isManuallyLocked ?? false,
        isMasteryLocked: target?.isMasteryLocked ?? body.isLocked,
        serverTime: new Date().toISOString(),
      };
    }

    const updated = (await db.update(schema.playerInventoryFish)
      .set({ isLocked: body.isLocked })
      .where(and(eq(schema.playerInventoryFish.playerId, player.id), eq(schema.playerInventoryFish.fishId, fishId)))
      .returning())[0];
    if (!updated) throw new AppError('FISH_NOT_FOUND', '鱼获不存在。');
    const masteryProtection = await loadFishMasteryProtection(player.id);
    const isMasteryLocked = masteryProtection.isMasteryLocked(fishId);
    return {
      success: true,
      isLocked: updated.isLocked || isMasteryLocked,
      isManuallyLocked: updated.isLocked,
      isMasteryLocked,
      serverTime: new Date().toISOString(),
    };
  });

  app.patch('/api/inventory/fish/settings', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ autoLockMasteryFish: z.boolean() }).parse(req.body as any);
    const prev = await loadFishInventorySettings(player.id);
    await saveFishInventorySettings(player.id, {
      autoLockMasteryFish: body.autoLockMasteryFish,
      masteryUnlockedFishIds: body.autoLockMasteryFish ? [] : prev.masteryUnlockedFishIds,
    });
    return { settings: { autoLockMasteryFish: body.autoLockMasteryFish }, serverTime: new Date().toISOString() };
  });

  app.get('/api/inventory/gear', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = req.query as any;
    const filters: any[] = [eq(schema.gearItems.ownerId, player.id)];
    if (q.equipped === 'true') filters.push(eq(schema.gearItems.isEquipped, true));
    if (q.equipped === 'false') filters.push(eq(schema.gearItems.isEquipped, false));
    if (q.marketListed === 'true') filters.push(eq(schema.gearItems.isMarketListed, true));
    if (q.marketListed === 'false') filters.push(eq(schema.gearItems.isMarketListed, false));
    if (q.locked === 'true') filters.push(eq(schema.gearItems.isLocked, true));
    if (q.locked === 'false') filters.push(eq(schema.gearItems.isLocked, false));
    if (q.slot) filters.push(eq(schema.gearItems.slot, String(q.slot)));
    if (q.search) filters.push(sql`${schema.gearItems.name} ilike ${'%' + String(q.search) + '%'}`);
    const rarityValues = String(q.rarities ?? q.rarity ?? '').split(',').map((value) => value.trim()).filter(Boolean);
    if (rarityValues.length > 0) filters.push(inArray(schema.gearItems.rarity, rarityValues));
    if (q.stat && ['strength', 'intelligence', 'luck', 'endurance'].includes(String(q.stat))) {
      filters.push(sql`coalesce((${schema.gearItems.baseStats}->>${String(q.stat)})::int, 0) > 0`);
    }

    const direction = q.direction === 'asc' ? 'asc' : 'desc';
    const rarityCase = sql.raw(`CASE ${schema.gearItems.rarity.name} ${RARITY_ORDER.map((rarity, index) => `WHEN '${rarity}' THEN ${index}`).join(' ')} ELSE -1 END`);
    const sortColumns: Record<string, any> = {
      acquiredAt: schema.gearItems.acquiredAt,
      rarity: rarityCase,
      quality: schema.gearItems.quality,
      upgradeLevel: schema.gearItems.upgradeLevel,
      strength: sql`coalesce((${schema.gearItems.baseStats}->>'strength')::int, 0)`,
      intelligence: sql`coalesce((${schema.gearItems.baseStats}->>'intelligence')::int, 0)`,
      luck: sql`coalesce((${schema.gearItems.baseStats}->>'luck')::int, 0)`,
      endurance: sql`coalesce((${schema.gearItems.baseStats}->>'endurance')::int, 0)`,
    };
    const sort = sortColumns[String(q.sort ?? 'rarity')] ?? sortColumns.rarity;
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 50)));
    const offset = parseOffsetCursor(q.cursor);
    const [rawRows, equippedRows, currentPlayer, itemCounts] = await Promise.all([
      db.select().from(schema.gearItems).where(and(...filters))
        .orderBy(direction === 'asc' ? asc(sort) : desc(sort), asc(schema.gearItems.id))
        .limit(limit + 1)
        .offset(offset),
      db.select().from(schema.gearItems).where(and(eq(schema.gearItems.ownerId, player.id), eq(schema.gearItems.isEquipped, true))),
      playerRow(player.id),
      loadItemCounts(player.id),
    ]);
    const { items: rows, nextCursor } = finalizePage(rawRows, offset, limit);
    const totalStats = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
    for (const gear of equippedRows) {
      const publicGear = gearPublic(gear);
      for (const key of ['strength', 'intelligence', 'luck', 'endurance'] as const) totalStats[key] += publicGear.effectiveStats[key] ?? 0;
    }
    return {
      gear: rows.map(gearPublic),
      nextCursor,
      totalStats,
      relics: currentPlayer.relics,
      gold: currentPlayer.gold,
      crystalBalances: {
        legendary: itemCounts.legendary_gear_crystal ?? 0,
        mythic: itemCounts.mythic_gear_crystal ?? 0,
        exotic: itemCounts.exotic_gear_crystal ?? 0,
      },
    };
  });

  app.post('/api/inventory/gear/:gearId/toggle-equipped', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const gearId = String((req.params as any).gearId);
    await withPlayerLock(player.id, async (tx: typeof db) => {
    const gear = (await tx.select().from(schema.gearItems).where(and(eq(schema.gearItems.id, gearId), eq(schema.gearItems.ownerId, player.id))).for('update'))[0];
    if (!gear) throw new AppError('GEAR_NOT_FOUND', '装备不存在。');
    if (gear.slot === 'magic_stone') throw new AppError('MAGIC_STONE_BOUND', '魔法石永久绑定，不能卸下、出售、分解或转移。');
    if (gear.isMarketListed) throw new AppError('GEAR_MARKET_LISTED', '上架中的装备无法穿戴。');

      if (!gear.isEquipped) {
        // unequip same-slot items
        if (gear.slot === 'ring') {
          const rings = await tx.select().from(schema.gearItems).where(and(
            eq(schema.gearItems.ownerId, player.id), eq(schema.gearItems.slot, 'ring'), eq(schema.gearItems.isEquipped, true),
          ));
          if (rings.length >= 2) {
            const oldest = rings.sort((a, b) => a.acquiredAt.getTime() - b.acquiredAt.getTime())[0];
            await tx.update(schema.gearItems).set({ isEquipped: false, equippedSlot: null }).where(eq(schema.gearItems.id, oldest.id));
          }
        } else {
          await tx.update(schema.gearItems).set({ isEquipped: false, equippedSlot: null })
            .where(and(eq(schema.gearItems.ownerId, player.id), eq(schema.gearItems.slot, gear.slot), eq(schema.gearItems.isEquipped, true)));
        }
        await tx.update(schema.gearItems).set({ isEquipped: true, equippedSlot: gear.slot === 'ring' ? 'ring_1' : gear.slot }).where(eq(schema.gearItems.id, gear.id));
      } else {
        await tx.update(schema.gearItems).set({ isEquipped: false, equippedSlot: null }).where(eq(schema.gearItems.id, gear.id));
      }
    });
    return { success: true };
  });

  app.post('/api/inventory/gear/sell', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ gearIds: z.array(z.string()).min(1).max(500) }).parse(req.body as any);
    const uniqueIds = [...new Set(body.gearIds)];
    let total = 0;
    const soldGearIds: string[] = [];
    await withPlayerLock(player.id, async (tx: typeof db) => {
      for (const id of uniqueIds) {
        const gear = (await tx.select().from(schema.gearItems).where(and(eq(schema.gearItems.id, id), eq(schema.gearItems.ownerId, player.id))).for('update'))[0];
        if (!gear || gear.slot === 'magic_stone' || gear.isEquipped || gear.isLocked || gear.isMarketListed) continue;
        const [removed] = await tx.delete(schema.gearItems).where(and(
          eq(schema.gearItems.id, gear.id), eq(schema.gearItems.ownerId, player.id),
          eq(schema.gearItems.isMarketListed, false), eq(schema.gearItems.isEquipped, false), eq(schema.gearItems.isLocked, false),
        )).returning({ id: schema.gearItems.id });
        if (!removed) throw new AppError('GEAR_UNAVAILABLE', '装备状态已变化，请刷新后重试。');
        const value = gearValue(gear);
        total += value;
        soldGearIds.push(gear.id);
      }
      if (total > 0) {
        await tx.update(schema.players).set({ gold: sql`${schema.players.gold} + ${total}` }).where(eq(schema.players.id, player.id));
      }
    });
    const updatedPlayer = await fullPlayer(player.id);
    return {
      player: updatedPlayer,
      soldGearIds,
      totalStats: updatedPlayer.stats.total,
      goldEarned: total,
      soldCount: soldGearIds.length,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/inventory/gear/sale-preview', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({
      gearIds: z.array(z.string()).optional(),
      rules: z.array(z.object({
        rarity: z.string(),
        maxQuality: z.coerce.number().int().min(0).max(100),
      })).optional(),
    }).parse(req.body as any);

    const rows = await db.select().from(schema.gearItems).where(eq(schema.gearItems.ownerId, player.id));

    if (body.rules && body.rules.length > 0) {
      const ruleMap = new Map(body.rules.map((r) => [r.rarity, r.maxQuality]));
      const matched = rows.filter((g) => {
        if (g.isEquipped || g.isLocked || g.isMarketListed) return false;
        const maxQ = ruleMap.get(g.rarity);
        if (maxQ === undefined) return false;
        return Number(g.quality ?? 0) <= maxQ;
      });
      const countByRarity = new Map<string, number>();
      for (const g of matched) {
        countByRarity.set(g.rarity, (countByRarity.get(g.rarity) ?? 0) + 1);
      }
      matched.sort((a, b) => {
        const ra = RARITY_ORDER.indexOf(a.rarity as any);
        const rb = RARITY_ORDER.indexOf(b.rarity as any);
        if (ra !== rb) return ra - rb;
        return Number(a.quality ?? 0) - Number(b.quality ?? 0);
      });
      const MAX_BATCH = 500;
      const selected = matched.slice(0, MAX_BATCH);
      const totalGold = selected.reduce((sum, g) => sum + gearValue(g), 0);
      return {
        rarities: body.rules.map((r) => ({ rarity: r.rarity, matchedCount: countByRarity.get(r.rarity) ?? 0 })),
        matchedCount: matched.length,
        saleCount: selected.length,
        isTruncated: matched.length > MAX_BATCH,
        gearIds: selected.map((g) => g.id),
        totalGold,
        serverTime: new Date().toISOString(),
      };
    }

    const ids = body.gearIds ?? [];
    const rowsById = new Map(rows.map((r) => [r.id, r]));
    let total = 0;
    const items = ids.map((id) => {
      const g = rowsById.get(id);
      if (!g || g.isEquipped || g.isLocked || g.isMarketListed) return null;
      const v = gearValue(g);
      total += v;
      return { gearId: g.id, name: g.name, rarity: g.rarity, slot: g.slot, price: v };
    }).filter(Boolean);
    return {
      items,
      total,
      totalGold: total,
      count: items.length,
      matchedCount: items.length,
      saleCount: items.length,
      isTruncated: false,
      gearIds: items.map((i: any) => i.gearId),
      rarities: [],
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/inventory/items', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const counts = await loadItemCounts(player.id);
    const rows = await playerRow(player.id);
    return {
      items: INVENTORY_ITEMS.map((item) => ({ ...item, sellerFeeBasisPoints: item.marketSellerFeeBasisPoints, quantity: counts[item.itemId] ?? 0 })),
      balances: { relics: rows.relics, fragments: rows.fragments },
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/inventory/items/:itemId/open', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const itemId = String((req.params as any).itemId);
    const item = INVENTORY_ITEMS.find((entry) => entry.itemId === itemId);
    if (!item) throw new AppError('ITEM_NOT_FOUND', '道具不存在。');
    if (!item.openReward) throw new AppError('ITEM_NOT_OPENABLE', '该道具无法开启。');
    const body = z.object({
      quantity: z.coerce.number().int().min(1).max(100).optional().default(1),
    }).parse((req.body ?? {}) as any);
    const quantity = body.quantity;
    const relicsGained = Number(item.openReward.relics ?? 0) * quantity;
    const fragmentsGained = Number(item.openReward.fragments ?? 0) * quantity;

    const counts = await withPlayerLock(player.id, async (tx) => {
      const current = { ...(await loadItemCounts(player.id, tx)) };
      const ownedQty = Math.floor(Number(current[itemId] ?? 0));
      if (ownedQty < quantity) throw new AppError('INSUFFICIENT_ITEMS', '道具数量不足。');
      current[itemId] = ownedQty - quantity;
      await saveItemCounts(player.id, current, tx);
      await tx.update(schema.players).set({
        relics: sql`${schema.players.relics} + ${relicsGained}`,
        fragments: sql`${schema.players.fragments} + ${fragmentsGained}`,
      }).where(eq(schema.players.id, player.id));
      return current;
    });
    const rows = await playerRow(player.id);
    const items = INVENTORY_ITEMS.map((entry) => ({
      ...entry,
      sellerFeeBasisPoints: entry.marketSellerFeeBasisPoints,
      quantity: Number(counts[entry.itemId] ?? 0),
    }));
    const updatedItem = items.find((entry) => entry.itemId === itemId)!;
    return {
      item: updatedItem,
      items,
      quantityOpened: quantity,
      rewards: { relics: relicsGained, fragments: fragmentsGained },
      reward: { relics: relicsGained, fragments: fragmentsGained },
      balances: { relics: rows.relics, fragments: rows.fragments },
      serverTime: new Date().toISOString(),
    };
  });

  app.get('/api/inventory/fish/:fishId/titan-values', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const fishId = String((req.params as any).fishId);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 50) || 50));
    const offset = parseOffsetCursor(q.cursor);
    const [invRows, fishRows, titanRows] = await Promise.all([
      db.select().from(schema.playerInventoryFish).where(and(
        eq(schema.playerInventoryFish.playerId, player.id),
        eq(schema.playerInventoryFish.fishId, fishId),
      )),
      db.select().from(schema.fish).where(eq(schema.fish.id, fishId)),
      db.select().from(schema.playerInventoryFishTitanValues).where(and(
        eq(schema.playerInventoryFishTitanValues.playerId, player.id),
        eq(schema.playerInventoryFishTitanValues.fishId, fishId),
      )),
    ]);
    const inv = invRows[0];
    const fishDef = fishRows[0];
    if (!inv || !fishDef || inv.quantity <= 0) {
      return { values: [], nextCursor: null, serverTime: new Date().toISOString() };
    }
    const { tiers } = reconcileTitanTiers(
      fishDef.rarity,
      inv.quantity,
      titanRows.map((r) => ({ titanMultiplierUnits: Number(r.titanMultiplierUnits), quantity: Number(r.quantity ?? 0) })),
      fishDef.sellPrice,
    );
    const values = tiers.slice(offset, offset + limit);
    const nextCursor = offset + limit < tiers.length ? String(offset + limit) : null;
    return { values, nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/inventory/chests', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return { ...await chestList(player.id), serverTime: new Date().toISOString() };
  });

  app.post('/api/inventory/gear/:gearId/upgrade', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const updated = await upgradeOwnedGear(player.id, String((req.params as any).gearId));
    return { gear: gearPublic(updated), success: true, player: await fullPlayer(player.id), serverTime: new Date().toISOString() };
  });

  app.put('/api/inventory/gear/:gearId/lock', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const gearId = String((req.params as any).gearId);
    const locked = Boolean((req.body as any)?.locked);
    await db.update(schema.gearItems).set({ isLocked: locked }).where(and(eq(schema.gearItems.id, gearId), eq(schema.gearItems.ownerId, player.id)));
    return { success: true };
  });

  app.get('/api/gear/loadouts', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return buildLoadouts(player.id);
  });

  app.put('/api/gear/loadouts/:slot', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const slot = String((req.params as any).slot);
    if (!LOADOUT_SLOTS.includes(Number(slot) as 1 | 2 | 3 | 4)) throw new AppError('INVALID_LOADOUT_SLOT', '配装槽位不存在。');
    const name = z.string().trim().min(1).max(24).parse((req.body as any)?.name);
    const [equipped, saved] = await Promise.all([
      db.select().from(schema.gearItems).where(and(eq(schema.gearItems.ownerId, player.id), eq(schema.gearItems.isEquipped, true))),
      loadLoadoutState(player.id),
    ]);
    const mapped = mapEquippedGear(equipped);
    const gearIds = equipped.map((item) => item.id);
    const equippedSlots = Object.fromEntries(equipped.map((item) => [item.id, item.equippedSlot ?? item.slot]));
    saved[slot] = { name, gearIds, equippedSlots };
    await saveLoadoutState(player.id, saved);
    return { ...(await buildLoadouts(player.id)), serverTime: new Date().toISOString() };
  });

  app.delete('/api/gear/loadouts/:slot', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const slot = String((req.params as any).slot);
    const saved = await loadLoadoutState(player.id);
    delete saved[slot];
    await saveLoadoutState(player.id, saved);
    return { ...(await buildLoadouts(player.id)), serverTime: new Date().toISOString() };
  });

  app.post('/api/gear/loadouts/:slot/load', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const slot = String((req.params as any).slot);
    const saved = await loadLoadoutState(player.id);
    const entry = saved[slot];
    if (!entry) throw new AppError('LOADOUT_NOT_FOUND', '该配装尚未保存。');
    const ids = entry.gearIds ?? [];
    await withPlayerLock(player.id, async (tx: typeof db) => {
      await tx.update(schema.gearItems).set({ isEquipped: false, equippedSlot: null, updatedAt: new Date() }).where(eq(schema.gearItems.ownerId, player.id));
      for (const id of ids) {
        const item = (await tx.select().from(schema.gearItems).where(and(eq(schema.gearItems.id, id), eq(schema.gearItems.ownerId, player.id))))[0];
        if (!item || item.isMarketListed || item.isLocked) continue;
        const targetSlot = entry.equippedSlots?.[id] ?? (item.slot === 'ring' ? 'ring_1' : item.slot);
        await tx.update(schema.gearItems).set({ isEquipped: true, equippedSlot: targetSlot, updatedAt: new Date() }).where(eq(schema.gearItems.id, id));
      }
    });
    return { ...(await buildLoadouts(player.id)), serverTime: new Date().toISOString() };
  });

  app.post('/api/gear/:gearId/equip', async (req, reply) => { const player = await requireAuth(req, reply); const requestedSlot = typeof (req.body as any)?.slot === 'string' ? String((req.body as any).slot) : undefined; return equipGear(player.id, String((req.params as any).gearId), requestedSlot); });
  app.post('/api/gear/:gearId/unequip', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const gearId = String((req.params as any).gearId);
    const gear = (await db.select().from(schema.gearItems).where(and(eq(schema.gearItems.id, gearId), eq(schema.gearItems.ownerId, player.id))))[0];
    if (!gear) throw new AppError('GEAR_NOT_FOUND', '装备不存在。');
    await db.update(schema.gearItems).set({ isEquipped: false, equippedSlot: null, updatedAt: new Date() }).where(and(eq(schema.gearItems.id, gear.id), eq(schema.gearItems.ownerId, player.id)));
    return { gear: gearPublic({ ...gear, isEquipped: false, equippedSlot: null }), player: await fullPlayer(player.id), serverTime: new Date().toISOString() };
  });
  app.patch('/api/gear/:gearId/lock', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const gearId = String((req.params as any).gearId);
    const isLocked = Boolean((req.body as any)?.isLocked);
    await db.update(schema.gearItems).set({ isLocked, updatedAt: new Date() }).where(and(eq(schema.gearItems.id, gearId), eq(schema.gearItems.ownerId, player.id)));
    return { success: true, isLocked };
  });
  app.post('/api/gear/:gearId/upgrade', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const updated = await upgradeOwnedGear(player.id, String((req.params as any).gearId));
    return { gear: gearPublic(updated), success: true, player: await fullPlayer(player.id), serverTime: new Date().toISOString() };
  });
  app.post('/api/gear/:gearId/reforge', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const gearId = String((req.params as any).gearId);
    const body = z.object({ kind: z.enum(['quality', 'affixes', 'slot']) }).parse(req.body ?? {});
    const { gear, updatedGear, before } = await withPlayerLock(player.id, async (tx: typeof db) => {
      const currentPlayer = (await tx.select().from(schema.players).where(eq(schema.players.id, player.id)).for('update'))[0];
      if (!currentPlayer) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
    const gear = (await tx.select().from(schema.gearItems).where(and(eq(schema.gearItems.id, gearId), eq(schema.gearItems.ownerId, player.id))).for('update'))[0];
    if (!gear) throw new AppError('GEAR_NOT_FOUND', '装备不存在。');
    if (gear.isMarketListed) throw new AppError('GEAR_MARKET_LISTED', '上架中的装备无法重铸。');
    if (body.kind === 'slot' && (gear.slot === 'magic_stone' || rerollSlotCost(gear) === null)) throw new AppError('SLOT_REROLL_UNAVAILABLE', '该装备不支持重随部位。');

    const before = gearPublic(gear);
    let updatedGear = gear;
    if (body.kind === 'slot') {
      const templates = (await tx.select().from(schema.gearTemplates)).filter((template) => template.slot !== gear.slot && template.slot !== 'magic_stone');
      const template = templates[Math.floor(Math.random() * templates.length)];
      if (!template) throw new AppError('GEAR_TEMPLATE_MISSING', '没有可用的装备部位。');
      const quality = Math.floor(Math.random() * 101);
      const baseStats = rollGearStats(template.id, quality, gear.rarity);
      const cost = rerollSlotCost(gear) ?? 0;
      if (currentPlayer.fragments < cost) throw new AppError('INSUFFICIENT_FRAGMENTS', '奥秘碎片不足。');
      await tx.transaction(async (tx) => {
        await tx.update(schema.players).set({ fragments: sql`${schema.players.fragments} - ${cost}` }).where(eq(schema.players.id, player.id));
        updatedGear = (await tx.update(schema.gearItems).set({
          templateId: template.id, name: template.name, slot: template.slot, quality,
          qualityStars: qualityStarsFor(quality), baseStats, isEquipped: false, equippedSlot: null, updatedAt: new Date(),
        }).where(eq(schema.gearItems.id, gear.id)).returning())[0];
      });
    } else {
      const cost = rerollCost(gear);
      if (currentPlayer.relics < cost) throw new AppError('INSUFFICIENT_RELICS', '遗物不足。');
      const quality = body.kind === 'quality' ? Math.floor(Math.random() * 101) : gear.quality;
      const template = (await tx.select().from(schema.gearTemplates).where(eq(schema.gearTemplates.id, gear.templateId)))[0];
      // 品质重铸固定属性词条；模板重铸保持原有的完全随机行为
      const baseStats = body.kind === 'quality' ? rerollQualityStats(gear, quality) : (template ? rollGearStats(template.id, quality, gear.rarity) : gear.baseStats);
      await tx.transaction(async (tx) => {
        await tx.update(schema.players).set({ relics: sql`${schema.players.relics} - ${cost}` }).where(eq(schema.players.id, player.id));
        updatedGear = (await tx.update(schema.gearItems).set({
          baseStats, quality, qualityStars: qualityStarsFor(quality), updatedAt: new Date(),
        }).where(eq(schema.gearItems.id, gear.id)).returning())[0];
      });
    }
      return { gear, updatedGear, before };
    });
    return { gear: gearPublic(updatedGear), before, player: await fullPlayer(player.id), affectedLoadoutSlots: gear.isEquipped ? [gear.equippedSlot ?? gear.slot] : [], serverTime: new Date().toISOString() };
  });

  app.post('/api/gear/:gearId/limit-break', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const gearId = String((req.params as any).gearId);
    const { gear, updated } = await withPlayerLock(player.id, async (tx: typeof db) => {
      const currentPlayer = (await tx.select().from(schema.players).where(eq(schema.players.id, player.id)).for('update'))[0];
      if (!currentPlayer) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
    const gear = (await tx.select().from(schema.gearItems).where(and(eq(schema.gearItems.id, gearId), eq(schema.gearItems.ownerId, player.id))).for('update'))[0];
    if (!gear) throw new AppError('GEAR_NOT_FOUND', '装备不存在。');
    if (gear.isMarketListed) throw new AppError('GEAR_MARKET_LISTED', '上架中的装备无法破限。');
    const canLimitBreak = ['exotic', 'arcane'].includes(gear.rarity) || (gear.slot === 'magic_stone' && gear.rarity === 'mythic');
    if (!canLimitBreak) throw new AppError('LIMIT_BREAK_UNAVAILABLE', '该稀有度尚不能破限。');
    // 对齐官服 0.21.0：破限需要装备强化至 +3 及以上
    if (gear.upgradeLevel < 3) throw new AppError('GEAR_LIMIT_BREAK_UPGRADE_REQUIRED', '破限需要先将装备强化至 +3 及以上。');
    if (gear.limitBreakPercent >= 20) throw new AppError('GEAR_LIMIT_BREAK_MAX', '破限已达到 20% 上限。');
    const cost = { gold: 5_000_000, legendary: 2, mythic: 1, exotic: 0 };
    if (currentPlayer.gold < cost.gold) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
    const updated = (await tx.transaction(async (tx) => {
      const counts = await loadItemCounts(player.id, tx);
      if ((counts.legendary_gear_crystal ?? 0) < cost.legendary || (counts.mythic_gear_crystal ?? 0) < cost.mythic) throw new AppError('INSUFFICIENT_CRYSTALS', '结晶不足。');
      counts.legendary_gear_crystal -= cost.legendary;
      counts.mythic_gear_crystal -= cost.mythic;
      await tx.update(schema.players).set({ gold: sql`${schema.players.gold} - ${cost.gold}` }).where(eq(schema.players.id, player.id));
      await saveItemCounts(player.id, counts, tx);
      return tx.update(schema.gearItems).set({ limitBreakPercent: gear.limitBreakPercent + 1, updatedAt: new Date() }).where(eq(schema.gearItems.id, gear.id)).returning();
    }))[0];
      return { gear, updated };
    });
    return { gear: gearPublic(updated), player: await fullPlayer(player.id), affectedLoadoutSlots: gear.isEquipped ? [gear.equippedSlot ?? gear.slot] : [], serverTime: new Date().toISOString() };
  });

  app.post('/api/gear/:gearId/magic-stone', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const gearId = String((req.params as any).gearId);
    const body = z.discriminatedUnion('action', [
      z.object({ action: z.literal('open_slot'), revision: z.number().int().nonnegative() }),
      z.object({ action: z.literal('ascend'), revision: z.number().int().nonnegative() }),
      z.object({ action: z.literal('reroll'), position: z.number().int().min(0).max(2), revision: z.number().int().nonnegative() }),
    ]).parse(req.body ?? {});

    const { gear, updatedGear, before } = await withPlayerLock(player.id, async (tx: typeof db) => {
      const currentPlayer = (await tx.select().from(schema.players).where(eq(schema.players.id, player.id)).for('update'))[0];
      if (!currentPlayer) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
    const gear = (await tx.select().from(schema.gearItems).where(and(eq(schema.gearItems.id, gearId), eq(schema.gearItems.ownerId, player.id))).for('update'))[0];
    if (!gear) throw new AppError('GEAR_NOT_FOUND', '装备不存在。');
    if (gear.slot !== 'magic_stone') throw new AppError('MAGIC_STONE_CULTIVATION_UNAVAILABLE', '只有魔法石可以进行培养操作。');
    if (gear.isLocked) throw new AppError('GEAR_LOCKED', '该装备已锁定，请先解锁。');
    if (gear.isMarketListed) throw new AppError('GEAR_MARKET_LISTED', '上架中的装备无法培养。');
    const currentRevision = Number((gear as any).cultivationRevision ?? 0);
    if (body.revision !== currentRevision) {
      throw new AppError('MAGIC_STONE_STATE_CHANGED', '魔法石状态已变化，请刷新后重新确认。');
    }

    const before = gearPublic(gear);
    const existingAffixes: MagicStoneAffix[] = Array.isArray((gear as any).specialAffixes)
      ? [...((gear as any).specialAffixes as MagicStoneAffix[])]
      : [];
    const maxAffixes = MAGIC_STONE_MAX_AFFIXES[gear.rarity] ?? 0;
    let updatedGear = gear;

    if (body.action === 'open_slot') {
      if (existingAffixes.length >= maxAffixes) {
        throw new AppError('MAGIC_STONE_CULTIVATION_UNAVAILABLE', '当前稀有度已解锁全部词条槽。');
      }
      const exoticCost = MAGIC_STONE_OPEN_SLOT_COSTS[existingAffixes.length];
      const nextAffixes = [...existingAffixes, rollMagicStoneAffix()];
      updatedGear = (await tx.transaction(async (tx) => {
        const counts = await loadItemCounts(player.id, tx);
        if ((counts.exotic_gear_crystal ?? 0) < exoticCost) {
          throw new AppError('INSUFFICIENT_CRYSTALS', '奇异结晶不足。');
        }
        counts.exotic_gear_crystal = Number(counts.exotic_gear_crystal ?? 0) - exoticCost;
        await saveItemCounts(player.id, counts, tx);
        return tx.update(schema.gearItems).set({
          specialAffixes: nextAffixes,
          cultivationRevision: currentRevision + 1,
          updatedAt: new Date(),
        }).where(eq(schema.gearItems.id, gear.id)).returning();
      }))[0];
    } else if (body.action === 'reroll') {
      if (body.position < 0 || body.position >= existingAffixes.length) {
        throw new AppError('MAGIC_STONE_CULTIVATION_UNAVAILABLE', '该词条槽尚未解锁。');
      }
      const carbonCost = MAGIC_STONE_REROLL_CARBON_COSTS[body.position];
      if (currentPlayer.gold < MAGIC_STONE_REROLL_GOLD) {
        throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      }
      const nextAffixes = [...existingAffixes];
      nextAffixes[body.position] = rollMagicStoneAffix();
      updatedGear = (await tx.transaction(async (tx) => {
        const counts = await loadItemCounts(player.id, tx);
        if ((counts.furnace_carbon ?? 0) < carbonCost) {
          throw new AppError('INSUFFICIENT_ITEMS', '炉岩碳不足。');
        }
        if ((counts.mythic_gear_crystal ?? 0) < 1) {
          throw new AppError('INSUFFICIENT_CRYSTALS', '神话结晶不足。');
        }
        counts.furnace_carbon = Number(counts.furnace_carbon ?? 0) - carbonCost;
        counts.mythic_gear_crystal = Number(counts.mythic_gear_crystal ?? 0) - 1;
        await tx.update(schema.players).set({ gold: sql`${schema.players.gold} - ${MAGIC_STONE_REROLL_GOLD}` }).where(eq(schema.players.id, player.id));
        await saveItemCounts(player.id, counts, tx);
        return tx.update(schema.gearItems).set({
          specialAffixes: nextAffixes,
          cultivationRevision: currentRevision + 1,
          updatedAt: new Date(),
        }).where(eq(schema.gearItems.id, gear.id)).returning();
      }))[0];
    } else {
      const rule = MAGIC_STONE_ASCEND_RULES[gear.rarity];
      if (!rule) throw new AppError('MAGIC_STONE_CULTIVATION_UNAVAILABLE', '当前魔法石已达到最高稀有度。');
      if (gear.upgradeLevel < 10 || (gear.limitBreakPercent ?? 0) < MAGIC_STONE_ASCEND_MIN_LB) {
        throw new AppError('MAGIC_STONE_CULTIVATION_UNAVAILABLE', `升阶需要强化 +10 且破限至少 ${MAGIC_STONE_ASCEND_MIN_LB}%。`);
      }
      const baseStats = rollGearStats(gear.templateId, gear.quality, rule.rarity);
      updatedGear = (await tx.transaction(async (tx) => {
        const counts = await loadItemCounts(player.id, tx);
        if ((counts.furnace_carbon ?? 0) < rule.carbon) {
          throw new AppError('INSUFFICIENT_ITEMS', '炉岩碳不足。');
        }
        counts.furnace_carbon = Number(counts.furnace_carbon ?? 0) - rule.carbon;
        await saveItemCounts(player.id, counts, tx);
        return tx.update(schema.gearItems).set({
          rarity: rule.rarity,
          baseStats,
          upgradeLevel: 0,
          limitBreakPercent: 0,
          cultivationRevision: currentRevision + 1,
          updatedAt: new Date(),
        }).where(eq(schema.gearItems.id, gear.id)).returning();
      }))[0];
    }

      return { gear, updatedGear, before };
    });
    const freshCounts = await loadItemCounts(player.id);
    return {
      gear: gearPublic(updatedGear),
      before,
      player: await fullPlayer(player.id),
      furnaceCarbon: Number(freshCounts.furnace_carbon ?? 0),
      crystals: {
        legendary: Number(freshCounts.legendary_gear_crystal ?? 0),
        mythic: Number(freshCounts.mythic_gear_crystal ?? 0),
        exotic: Number(freshCounts.exotic_gear_crystal ?? 0),
      },
      affectedLoadoutSlots: ['magic_stone'],
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/inventory/gear/dismantle', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const body = z.object({ gearIds: z.array(z.string().uuid()).min(1).max(500) }).parse(req.body as any);
    const uniqueIds = [...new Set(body.gearIds)];
    const relicsGained = 0;
    const dismantledGearIds: string[] = [];
    const crystalsGained = { legendary: 0, mythic: 0, exotic: 0 };
    await withPlayerLock(player.id, async (tx: typeof db) => {
      for (const id of uniqueIds) {
        const gear = (await tx.select().from(schema.gearItems).where(and(eq(schema.gearItems.id, id), eq(schema.gearItems.ownerId, player.id))).for('update'))[0];
        if (!gear || gear.slot === 'magic_stone' || gear.isEquipped || gear.isLocked || gear.isMarketListed) continue;
        // 对齐官服：只有传说、神话或奇异装备可以分解，且仅产出对应结晶、不产出遗物
        if (!isDismantlableGearRarity(gear.rarity)) {
          throw new AppError('GEAR_DISMANTLE_RARITY_UNAVAILABLE', '只能分解传说、神话或奇异装备。');
        }
        const [removed] = await tx.delete(schema.gearItems).where(and(
          eq(schema.gearItems.id, gear.id), eq(schema.gearItems.ownerId, player.id),
          eq(schema.gearItems.isMarketListed, false), eq(schema.gearItems.isEquipped, false), eq(schema.gearItems.isLocked, false),
        )).returning({ id: schema.gearItems.id });
        if (!removed) throw new AppError('GEAR_UNAVAILABLE', '装备状态已变化，请刷新后重试。');
        const reward = dismantleGearReward(gear.rarity);
        if (reward.crystalItemId === 'legendary_gear_crystal') crystalsGained.legendary += 1;
        else if (reward.crystalItemId === 'mythic_gear_crystal') crystalsGained.mythic += 1;
        else if (reward.crystalItemId === 'exotic_gear_crystal') crystalsGained.exotic += 1;
        dismantledGearIds.push(gear.id);
      }
      if (crystalsGained.legendary > 0 || crystalsGained.mythic > 0 || crystalsGained.exotic > 0) {
        const itemKey = `player-items:${player.id}`;
        const row = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, itemKey)))[0];
        const counts = row?.value && typeof row.value === 'object' ? { ...(row.value as Record<string, number>) } : {};
        if (crystalsGained.legendary > 0) counts.legendary_gear_crystal = Number(counts.legendary_gear_crystal ?? 0) + crystalsGained.legendary;
        if (crystalsGained.mythic > 0) counts.mythic_gear_crystal = Number(counts.mythic_gear_crystal ?? 0) + crystalsGained.mythic;
        if (crystalsGained.exotic > 0) counts.exotic_gear_crystal = Number(counts.exotic_gear_crystal ?? 0) + crystalsGained.exotic;
        await tx.insert(schema.globalSettings).values({ key: itemKey, value: counts })
          .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: counts, updatedAt: new Date() } });
      }
    });
    const [updatedPlayer, itemCounts] = await Promise.all([
      fullPlayer(player.id),
      loadItemCounts(player.id),
    ]);
    return {
      relicsGained,
      crystalsGained,
      dismantledCount: dismantledGearIds.length,
      dismantledGearIds,
      totalStats: updatedPlayer.stats.total,
      crystalBalances: {
        legendary: Number(itemCounts.legendary_gear_crystal ?? 0),
        mythic: Number(itemCounts.mythic_gear_crystal ?? 0),
        exotic: Number(itemCounts.exotic_gear_crystal ?? 0),
      },
      player: updatedPlayer,
      serverTime: new Date().toISOString(),
    };
  });

  app.post('/api/chests/:chestId/open', async (req, reply) => { const player = await requireAuth(req, reply); return openChestAlias(player, String((req.params as any).chestId), req); });
  app.post('/api/chests/:chestId/purchase', async (req, reply) => { const player = await requireAuth(req, reply); return purchaseChestAlias(player, String((req.params as any).chestId), req); });
}

export async function openChest(tx: any, playerId: string, def: typeof schema.chests.$inferSelect, forcedRarity?: string): Promise<any> {
  const chances = def.rarityChances as Array<{ rarity: string; chancePermille: number }>;
  if (!chances.length) throw new AppError('CHEST_CONFIG_INVALID', '宝箱掉落配置无效。', 500);
  const total = chances.reduce((sum, entry) => sum + entry.chancePermille, 0);
  let roll = Math.floor(Math.random() * total);
  let rarity = forcedRarity ?? chances[0].rarity;
  if (!forcedRarity) {
    for (const entry of chances) {
      if (roll < entry.chancePermille) { rarity = entry.rarity; break; }
      roll -= entry.chancePermille;
    }
  }

  const allTemplates = (await tx.select().from(schema.gearTemplates)).filter((t: any) => t.slot !== 'magic_stone');
  const rarityIdx = RARITY_ORDER.indexOf(rarity as any);
  const templates = allTemplates.filter((t: any) => t.minRarityIndex <= rarityIdx && t.maxRarityIndex >= rarityIdx);
  const template = templates[Math.floor(Math.random() * templates.length)] ?? allTemplates[0];
  if (!template) throw new AppError('GEAR_TEMPLATE_MISSING', '装备模板不存在。', 500);

  const rarityIndex = RARITY_ORDER.indexOf(rarity as any);
  const quality = Math.floor(Math.random() * 101);
  const baseStats = rollGearStats(template.id, quality, rarity);

  const gear = (await tx.insert(schema.gearItems).values({
    ownerId: playerId,
    templateId: template.id,
    name: template.name,
    slot: template.slot,
    rarity,
    quality,
    qualityStars: qualityStarsFor(quality),
    baseStats,
    upgradeLevel: 0,
    sourceBiomeId: null,
  }).returning())[0];
  return gearPublic(gear);
}

export function gearValue(g: typeof schema.gearItems.$inferSelect): number {
  return gearSellValue(g.rarity);
}

export function upgradeCost(g: typeof schema.gearItems.$inferSelect): { gold: number; relics: number } {
  return { gold: gearUpgradeCost(g.rarity, g.upgradeLevel), relics: 0 };
}

// 品质重铸：保留装备原有属性词条及其相对比例，仅按新品质的总预算重新分配数值。
function rerollQualityStats(gear: typeof schema.gearItems.$inferSelect, newQuality: number): Record<string, number> {
  const current = (gear.baseStats ?? {}) as Record<string, number>;
  const keys = (['strength', 'intelligence', 'luck', 'endurance'] as const).filter((stat) => Number(current[stat] ?? 0) > 0);
  const stats: Record<string, number> = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  if (!keys.length) return rollGearStats(gear.templateId, newQuality, gear.rarity);
  const total = gearStatBudget(RARITY_ORDER.indexOf(gear.rarity as any), newQuality);
  const currentSum = keys.reduce((sum, stat) => sum + Number(current[stat]), 0) || 1;
  const remaining = Math.max(0, total - keys.length);
  const exact = keys.map((stat) => 1 + remaining * Number(current[stat]) / currentSum);
  const allocated = exact.map(Math.floor);
  let remainder = total - allocated.reduce((sum, value) => sum + value, 0);
  const order = exact
    .map((value, index) => ({ index, fraction: value - allocated[index] }))
    .sort((left, right) => right.fraction - left.fraction);
  for (let index = 0; index < remainder; index += 1) allocated[order[index % order.length].index] += 1;
  keys.forEach((stat, index) => { stats[stat] = allocated[index]; });
  return stats;
}

export function rerollCost(g: typeof schema.gearItems.$inferSelect): number {
  const index = Math.max(0, RARITY_ORDER.indexOf(g.rarity as any));
  return 50 + Math.floor(index / 3) * 25;
}

export function rerollSlotCost(g: typeof schema.gearItems.$inferSelect): number | null {
  const index = Math.max(0, RARITY_ORDER.indexOf(g.rarity as any));
  if (index < 6) return null;
  return 100 + (index - 6) * 400;
}

export function salvageRelics(g: typeof schema.gearItems.$inferSelect): number {
  const rarityBase: Record<string, number> = { common: 5, uncommon: 10, fine: 20, rare: 40, epic: 80, legendary: 160, mythic: 320, exotic: 640, arcane: 1280 };
  return Math.floor((rarityBase[g.rarity] ?? 5) * (1 + g.upgradeLevel * 0.5));
}

const INVENTORY_ITEMS = [
  { itemId: 'furnace_carbon', name: '炉岩碳', description: '用于魔法石升阶与单槽重随。永烬炉海与回环岁海的神器掉落事件分别产出 10 / 12 份，可在道具市场交易。', definitionVersion: 'v2', imagePath: '/items/furnace-carbon.webp', category: 'material', marketSellerFeeBasisPoints: 1500, openReward: null },
  { itemId: 'legendary_gear_crystal', name: '传说结晶', description: '分解同档装备获得，用于装备破限与魔法石培养，可在道具市场交易。', definitionVersion: 'v1', imagePath: '/items/legendary-gear-crystal.webp', category: 'material', marketSellerFeeBasisPoints: 1500, openReward: null },
  { itemId: 'mythic_gear_crystal', name: '神话结晶', description: '分解同档装备获得，用于装备破限与魔法石培养，可在道具市场交易。', definitionVersion: 'v1', imagePath: '/items/mythic-gear-crystal.webp', category: 'material', marketSellerFeeBasisPoints: 1500, openReward: null },
  { itemId: 'exotic_gear_crystal', name: '奇异结晶', description: '分解同档装备获得，用于装备破限与魔法石培养，可在道具市场交易。', definitionVersion: 'v1', imagePath: '/items/exotic-gear-crystal.webp', category: 'material', marketSellerFeeBasisPoints: 1500, openReward: null },
  { itemId: 'relic_fragment_gift_box', name: '遗物碎片礼盒', description: '开启后固定获得 800 遗物和 80 奥秘碎片。', definitionVersion: 'v2', imagePath: '/items/relic-fragment-gift-box.webp', category: 'consumable', marketSellerFeeBasisPoints: 1800, openReward: { relics: 800, fragments: 80 } },
];

async function loadItemCounts(playerId: string, conn: any = db): Promise<Record<string, number>> {
  const row = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `player-items:${playerId}`)))[0];
  return row?.value && typeof row.value === 'object' ? row.value as Record<string, number> : {};
}

async function saveItemCounts(playerId: string, value: Record<string, number>, tx: any = db) {
  const key = `player-items:${playerId}`;
  await tx.insert(schema.globalSettings).values({ key, value }).onConflictDoUpdate({ target: schema.globalSettings.key, set: { value, updatedAt: new Date() } });
}

const LOADOUT_SLOTS = [1, 2, 3, 4] as const;
type SavedLoadout = { name: string; gearIds: string[]; equippedSlots?: Record<string, string> };
type LoadoutState = Record<string, SavedLoadout>;

async function loadLoadoutState(playerId: string): Promise<LoadoutState> {
  const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `gear-loadouts:${playerId}`)))[0];
  return row?.value && typeof row.value === 'object' ? row.value as LoadoutState : {};
}

async function saveLoadoutState(playerId: string, state: LoadoutState) {
  await db.insert(schema.globalSettings).values({ key: `gear-loadouts:${playerId}`, value: state })
    .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: state, updatedAt: new Date() } });
}

function mapEquippedGear(items: (typeof schema.gearItems.$inferSelect)[]) {
  const mapped: Record<string, typeof schema.gearItems.$inferSelect[]> = {};
  let ringIndex = 0;
  for (const item of [...items].sort((a, b) => a.acquiredAt.getTime() - b.acquiredAt.getTime())) {
    const slot = item.equippedSlot ?? (item.slot === 'ring' ? (ringIndex++ === 0 ? 'ring_1' : 'ring_2') : item.slot);
    (mapped[slot] ??= []).push(item);
  }
  return mapped;
}

function loadoutStats(items: (typeof schema.gearItems.$inferSelect)[]) {
  const stats = { strength: 0, intelligence: 0, luck: 0, endurance: 0 };
  for (const item of items) {
    const pub = gearPublic(item);
    for (const stat of Object.keys(stats) as Array<keyof typeof stats>) stats[stat] += Number(pub.effectiveStats[stat] ?? 0);
  }
  return stats;
}

async function buildLoadouts(playerId: string) {
  const [saved, equipped, owned, player] = await Promise.all([
    loadLoadoutState(playerId),
    db.select().from(schema.gearItems).where(and(eq(schema.gearItems.ownerId, playerId), eq(schema.gearItems.isEquipped, true))),
    db.select().from(schema.gearItems).where(eq(schema.gearItems.ownerId, playerId)),
    db.select().from(schema.players).where(eq(schema.players.id, playerId)),
  ]);
  const current = mapEquippedGear(equipped);
  const ownedMap = new Map(owned.map((item) => [item.id, item]));
  const loadouts = LOADOUT_SLOTS.map((slot) => {
    const entry = saved[String(slot)];
    const source = entry ? entry.gearIds.map((id) => ownedMap.get(id)).filter(Boolean) as (typeof schema.gearItems.$inferSelect)[] : equipped;
    const sourceBySlot = entry ? mapEquippedGear(source) : current;
    const gear: Record<string, any> = {};
    for (const [gearSlot, items] of Object.entries(sourceBySlot)) {
      const item = items[0];
      if (item) gear[gearSlot] = { ...gearPublic(item), specialAffixes: [] };
    }
    return {
      slot,
      name: entry?.name ?? null,
      gear,
      stats: loadoutStats(source),
      missingSlots: entry ? Object.entries(sourceBySlot).length === 0 ? [] : [] : [],
    };
  });
  const totalStats = loadoutStats(equipped);
  return {
    loadouts,
    totalStats,
    relics: player[0]?.relics ?? 0,
    gold: player[0]?.gold ?? 0,
  };
}

async function upgradeOwnedGear(playerId: string, gearId: string) {
  return withPlayerLock(playerId, async (tx: typeof db) => {
    const gear = (await tx.select().from(schema.gearItems).where(and(eq(schema.gearItems.id, gearId), eq(schema.gearItems.ownerId, playerId))).for('update'))[0];
    if (!gear) throw new AppError('GEAR_NOT_FOUND', '装备不存在。');
    if (gear.isMarketListed) throw new AppError('GEAR_MARKET_LISTED', '上架中的装备无法强化。');
    if (gear.upgradeLevel >= 10) throw new AppError('GEAR_MAX_UPGRADE', '该装备已达到最高强化等级。');
    const cost = upgradeCost(gear);
    const [paid] = await tx.update(schema.players).set({
      gold: sql`${schema.players.gold} - ${cost.gold}`,
      totalGearUpgrades: sql`${schema.players.totalGearUpgrades} + 1`,
    }).where(and(eq(schema.players.id, playerId), sql`${schema.players.gold} >= ${cost.gold}`)).returning({ id: schema.players.id });
    if (!paid) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
    return (await tx.update(schema.gearItems).set({ upgradeLevel: gear.upgradeLevel + 1, updatedAt: new Date() })
      .where(and(eq(schema.gearItems.id, gear.id), eq(schema.gearItems.ownerId, playerId), eq(schema.gearItems.isMarketListed, false))).returning())[0];
  });
}

async function equipGear(playerId: string, gearId: string, requestedSlot?: string) {
  await withPlayerLock(playerId, async (tx: typeof db) => {
  const gear = (await tx.select().from(schema.gearItems).where(and(eq(schema.gearItems.id, gearId), eq(schema.gearItems.ownerId, playerId))).for('update'))[0];
  if (!gear) throw new AppError('GEAR_NOT_FOUND', '装备不存在。');
  if (gear.isMarketListed || gear.isLocked) throw new AppError('GEAR_UNAVAILABLE', '该装备当前无法穿戴。');

  let targetSlot = gear.slot;
  if (gear.slot === 'ring') {
    if (requestedSlot && !['ring_1', 'ring_2'].includes(requestedSlot)) throw new AppError('INVALID_GEAR_SLOT', '戒指槽位无效。');
    if (requestedSlot) {
      targetSlot = requestedSlot;
    } else {
      const rings = (await tx.select().from(schema.gearItems).where(and(
        eq(schema.gearItems.ownerId, playerId), eq(schema.gearItems.slot, 'ring'), eq(schema.gearItems.isEquipped, true),
      ))).filter((item) => item.id !== gear.id);
      targetSlot = rings.some((item) => item.equippedSlot === 'ring_1') ? (rings.some((item) => item.equippedSlot === 'ring_2') ? 'ring_1' : 'ring_2') : 'ring_1';
    }
  }

    await tx.update(schema.gearItems).set({ isEquipped: false, equippedSlot: null })
      .where(and(eq(schema.gearItems.ownerId, playerId), eq(schema.gearItems.isEquipped, true), eq(schema.gearItems.equippedSlot, targetSlot)));
    await tx.update(schema.gearItems).set({ isEquipped: true, equippedSlot: targetSlot, updatedAt: new Date() }).where(eq(schema.gearItems.id, gear.id));
  });
  const updated = (await db.select().from(schema.gearItems).where(and(eq(schema.gearItems.id, gearId), eq(schema.gearItems.ownerId, playerId))))[0];
  const equipped = await db.select().from(schema.gearItems).where(and(eq(schema.gearItems.ownerId, playerId), eq(schema.gearItems.isEquipped, true)));
  return { gear: gearPublic(updated), player: await fullPlayer(playerId), affectedLoadoutSlots: [...new Set(equipped.map((item) => item.equippedSlot ?? item.slot))], serverTime: new Date().toISOString() };
}

async function openChestAlias(player: any, chestId: string, req: any) {
  const body = z.object({ quantity: z.number().int().min(1).max(100).default(1) }).parse(req.body ?? {});
  const quantity = body.quantity;
  const opened: any[] = [];
  await withPlayerLock(player.id, async (tx: typeof db) => {
  const [def, pc] = await Promise.all([
    tx.select().from(schema.chests).where(eq(schema.chests.id, chestId)),
    tx.select().from(schema.playerChests).where(and(eq(schema.playerChests.playerId, player.id), eq(schema.playerChests.chestId, chestId))),
  ]);
  if (!def[0]) throw new AppError('CHEST_NOT_FOUND', '宝箱不存在。');
  if ((pc[0]?.quantity ?? 0) < quantity) throw new AppError('INSUFFICIENT_CHESTS', '宝箱数量不足。');

  let nextArcaneDry = pc[0]?.arcaneChestsSinceArcaneGear ?? 0;
    const [consumed] = await tx.update(schema.playerChests)
      .set({
        quantity: sql`${schema.playerChests.quantity} - ${quantity}`,
        openedCount: sql`${schema.playerChests.openedCount} + ${quantity}`,
      })
      .where(and(eq(schema.playerChests.playerId, player.id), eq(schema.playerChests.chestId, chestId), sql`${schema.playerChests.quantity} >= ${quantity}`))
      .returning({ chestId: schema.playerChests.chestId });
    if (!consumed) throw new AppError('INSUFFICIENT_CHESTS', '宝箱数量不足。');

    for (let index = 0; index < quantity; index += 1) {
      const forceArcane = chestId === 'arcane_gear_chest' && nextArcaneDry + 1 >= ARCANE_CHEST_HARD_PITY;
      const gear = await openChest(tx, player.id, def[0], forceArcane ? 'arcane' : undefined);
      opened.push(gear);
      if (chestId === 'arcane_gear_chest') nextArcaneDry = gear.rarity === 'arcane' ? 0 : nextArcaneDry + 1;
    }

    if (chestId === 'arcane_gear_chest') {
      await tx.update(schema.playerChests)
        .set({ arcaneChestsSinceArcaneGear: nextArcaneDry })
        .where(and(eq(schema.playerChests.playerId, player.id), eq(schema.playerChests.chestId, chestId)));
    }
    await tx.update(schema.players)
      .set({ totalChestsOpened: sql`${schema.players.totalChestsOpened} + ${quantity}` })
      .where(eq(schema.players.id, player.id));
  });

  const chest = await chestById(player.id, chestId);
  return {
    gear: opened,
    quantityOpened: quantity,
    chest,
    pity: chest?.pity ?? null,
    materials: [],
    player: await fullPlayer(player.id),
    serverTime: new Date().toISOString(),
  };
}

async function purchaseChestAlias(player: any, chestId: string, req: any) {
  const body = z.object({
    quantity: z.number().int().min(1).max(1000).default(1),
    paymentCurrency: z.enum(['gold', 'relic', 'fragment']),
  }).parse(req.body ?? {});
  const quantity = body.quantity;
  const currency = body.paymentCurrency;
  await withPlayerLock(player.id, async (tx: typeof db) => {
  const def = (await tx.select().from(schema.chests).where(eq(schema.chests.id, chestId)))[0];
  if (!def) throw new AppError('CHEST_NOT_FOUND', '宝箱不存在。');
  const option = def.paymentOptions?.find((entry: any) => entry.currency === currency);
  if (!option) throw new AppError('INVALID_CURRENCY', '该宝箱不支持此货币。');
  const cost = Number(option.unitPrice) * quantity;
  const today = chinaDate();
  const pc = (await tx.select().from(schema.playerChests).where(and(eq(schema.playerChests.playerId, player.id), eq(schema.playerChests.chestId, chestId))))[0];
  if (option.dailyLimit) {
    const todayCount = pc?.lastPurchaseDate === today ? pc.purchasedToday ?? 0 : 0;
    if (todayCount + quantity > option.dailyLimit) throw new AppError('DAILY_LIMIT', '今日购买次数已达上限。');
  }

    const current = (await tx.select().from(schema.players).where(eq(schema.players.id, player.id)))[0];
    if (currency === 'gold' && current.gold < cost) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
    if (currency === 'relic' && current.relics < cost) throw new AppError('INSUFFICIENT_RELICS', '遗物不足。');
    if (currency === 'fragment' && current.fragments < cost) throw new AppError('INSUFFICIENT_FRAGMENTS', '奥秘碎片不足。');
    if (!['gold', 'relic', 'fragment'].includes(currency)) throw new AppError('INVALID_CURRENCY', '不支持的支付货币。');

    const column = currency === 'gold' ? schema.players.gold : currency === 'relic' ? schema.players.relics : schema.players.fragments;
    const [debited] = await tx.update(schema.players)
      .set(currency === 'gold' ? { gold: sql`${column} - ${cost}` } : currency === 'relic' ? { relics: sql`${column} - ${cost}` } : { fragments: sql`${column} - ${cost}` })
      .where(and(eq(schema.players.id, player.id), sql`${column} >= ${cost}`)).returning({ id: schema.players.id });
    if (!debited) throw new AppError('INSUFFICIENT_BALANCE', '余额不足。');
    await tx.insert(schema.playerChests).values({
      playerId: player.id,
      chestId,
      quantity,
      lastPurchaseDate: today,
      purchasedToday: quantity,
    }).onConflictDoUpdate({
      target: [schema.playerChests.playerId, schema.playerChests.chestId],
      set: {
        quantity: sql`${schema.playerChests.quantity} + ${quantity}`,
        lastPurchaseDate: today,
        purchasedToday: option.dailyLimit
          ? sql`CASE WHEN ${schema.playerChests.lastPurchaseDate} = ${today} THEN ${schema.playerChests.purchasedToday} + ${quantity} ELSE ${quantity} END`
          : schema.playerChests.purchasedToday,
      },
    });
  });

  const chest = await chestById(player.id, chestId);
  return {
    chest,
    player: await fullPlayer(player.id),
    serverTime: new Date().toISOString(),
  };
}

export function gearPublic(g: any) {
  const baseStats: Record<string, number> = {};
  for (const key of ['strength', 'intelligence', 'luck', 'endurance']) baseStats[key] = g.baseStats?.[key] ?? 0;
  const effectiveStats = gearStatsAtLevel(baseStats, g.upgradeLevel ?? 0, g.limitBreakPercent ?? 0);
  const nextUpgradeStats = (g.upgradeLevel ?? 0) < 10 ? gearStatsAtLevel(baseStats, (g.upgradeLevel ?? 0) + 1, g.limitBreakPercent ?? 0) : null;
  const canLimitBreak = ['exotic', 'arcane'].includes(g.rarity) || (g.slot === 'magic_stone' && g.rarity === 'mythic');
  const nextLimitBreakStats = canLimitBreak && (g.limitBreakPercent ?? 0) < 20 ? gearStatsAtLevel(baseStats, g.upgradeLevel ?? 0, (g.limitBreakPercent ?? 0) + 1) : null;
  return {
    id: g.id,
    templateId: g.templateId,
    name: g.name,
    sourceBiomeId: g.sourceBiomeId,
    rarity: g.rarity,
    quality: g.quality,
    slot: g.slot,
    equippedSlot: g.isEquipped ? (g.equippedSlot ?? (g.slot === 'ring' ? 'ring_1' : g.slot)) : null,
    isLocked: g.isLocked,
    upgradeLevel: g.upgradeLevel,
    limitBreakPercent: g.limitBreakPercent ?? 0,
    qualityStars: g.qualityStars,
    baseStats,
    effectiveStats,
    nextUpgradeStats,
    nextLimitBreakStats,
    stats: effectiveStats,
    upgradeCost: (g.upgradeLevel ?? 0) < 10 ? upgradeCost(g).gold : null,
    limitBreakCost: canLimitBreak ? { gold: 5_000_000, legendary: 2, mythic: 1, exotic: 0 } : null,
    reforgeCost: rerollCost(g),
    slotRerollCost: g.slot === 'magic_stone' ? null : rerollSlotCost(g),
    specialAffixes: Array.isArray(g.specialAffixes) ? g.specialAffixes : [],
    cultivationRevision: g.slot === 'magic_stone' ? Number(g.cultivationRevision ?? 0) : undefined,
    sellValue: gearValue(g),
    generationVersion: g.generationVersion,
    contentVersion: g.contentVersion,
    acquiredAt: g.acquiredAt?.toISOString() ?? null,
    marketOrderId: g.isMarketListed ? g.id : null,
  };
}

interface FishInventorySettings {
  autoLockMasteryFish: boolean;
  masteryUnlockedFishIds: string[];
}

async function loadFishInventorySettings(playerId: string, conn: typeof db = db): Promise<FishInventorySettings> {
  const row = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `fish-inventory-settings:${playerId}`)))[0];
  const raw = row?.value && typeof row.value === 'object' ? (row.value as Record<string, unknown>) : null;
  return {
    autoLockMasteryFish: raw?.autoLockMasteryFish === true,
    masteryUnlockedFishIds: Array.isArray(raw?.masteryUnlockedFishIds)
      ? raw.masteryUnlockedFishIds.filter((id): id is string => typeof id === 'string')
      : [],
  };
}

async function saveFishInventorySettings(playerId: string, settings: FishInventorySettings) {
  const key = `fish-inventory-settings:${playerId}`;
  await db.insert(schema.globalSettings).values({ key, value: settings })
    .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: settings, updatedAt: new Date() } });
}

async function loadFishMasteryProtection(playerId: string, conn: typeof db = db) {
  const [settings, targets, progressRows, biomes, playerBiomes] = await Promise.all([
    loadFishInventorySettings(playerId, conn),
    conn.select().from(schema.masteryTargets).orderBy(asc(schema.masteryTargets.biomeId), asc(schema.masteryTargets.levelIndex)),
    conn.select().from(schema.playerMasteryProgress).where(eq(schema.playerMasteryProgress.playerId, playerId)),
    conn.select({ id: schema.biomes.id }).from(schema.biomes),
    conn.select().from(schema.playerBiomes).where(eq(schema.playerBiomes.playerId, playerId)),
  ]);
  const unlockedBiomeIds = new Set<string>();
  const pbMap = new Map(playerBiomes.map((row) => [row.biomeId, row]));
  for (const b of biomes) {
    if (b.id === 'b_001' || pbMap.get(b.id)?.isUnlocked) {
      unlockedBiomeIds.add(b.id);
    }
  }
  const completedTargetIds = new Set(
    progressRows.filter((row) => Number(row.completedLevel ?? 0) >= 1).map((row) => row.targetId),
  );
  const activeMasteryFishIds = computeCurrentStageMasteryFishIds({
    unlockedBiomeIds,
    targets,
    completedTargetIds,
  });
  const unlockedSet = new Set(settings.masteryUnlockedFishIds);
  return {
    settings,
    isMasteryLocked: (fishId: string) =>
      settings.autoLockMasteryFish && activeMasteryFishIds.has(fishId) && !unlockedSet.has(fishId),
  };
}

async function fishInventory(playerId: string) {
  const [rows, titanRows, fishDefs, masteryProtection] = await Promise.all([
    db.select().from(schema.playerInventoryFish).where(eq(schema.playerInventoryFish.playerId, playerId)),
    db.select().from(schema.playerInventoryFishTitanValues).where(eq(schema.playerInventoryFishTitanValues.playerId, playerId)),
    db.select().from(schema.fish),
    loadFishMasteryProtection(playerId),
  ]);
  const titanRowsByFish = new Map<string, Array<{ titanMultiplierUnits: number; quantity: number }>>();
  for (const row of titanRows) {
    const list = titanRowsByFish.get(row.fishId) ?? [];
    list.push({ titanMultiplierUnits: Number(row.titanMultiplierUnits), quantity: Number(row.quantity ?? 0) });
    titanRowsByFish.set(row.fishId, list);
  }
  const defMap = new Map(fishDefs.map((fish) => [fish.id, fish]));
  const fish = rows
    .filter((row) => row.quantity > 0)
    .map((row) => {
      const def = defMap.get(row.fishId);
      const sellPrice = def?.sellPrice ?? 0;
      const rarity = def?.rarity ?? 'common';
      const reconciled = reconcileTitanTiers(rarity, row.quantity, titanRowsByFish.get(row.fishId) ?? [], sellPrice);
      const isManuallyLocked = Boolean(row.isLocked);
      const isMasteryLocked = masteryProtection.isMasteryLocked(row.fishId);
      return {
        fishId: row.fishId,
        biomeId: def?.biomeId ?? null,
        name: def?.name ?? row.fishId,
        description: def?.description ?? '',
        rarity,
        imagePath: def?.imagePath ?? '',
        quantity: row.quantity,
        totalCaught: row.totalCaught,
        sellPrice,
        totalSellValue: reconciled.totalSellValue,
        titanValueSummary: reconciled.titanValueSummary,
        isLocked: isManuallyLocked || isMasteryLocked,
        isManuallyLocked,
        isMasteryLocked,
      };
    })
    .sort((a, b) => RARITY_ORDER.indexOf(a.rarity as any) - RARITY_ORDER.indexOf(b.rarity as any));
  return { fish, settings: { autoLockMasteryFish: masteryProtection.settings.autoLockMasteryFish } };
}

async function chestList(playerId: string) {
  const [chestDefs, playerChests] = await Promise.all([
    db.select().from(schema.chests).orderBy(schema.chests.orderIndex),
    db.select().from(schema.playerChests).where(eq(schema.playerChests.playerId, playerId)),
  ]);
  const ownedMap = new Map(playerChests.map((chest) => [chest.chestId, chest]));
  const today = chinaDate();
  return {
    chests: chestDefs.map((def) => {
      const owned = ownedMap.get(def.id);
      const hasDailyLimit = def.paymentOptions?.some((option: any) => option.dailyLimit);
      const purchasedToday = owned?.lastPurchaseDate === today ? owned.purchasedToday ?? 0 : 0;
      return {
        chestId: def.id,
        name: def.name,
        quantity: owned?.quantity ?? 0,
        price: def.price,
        pity: def.id === 'arcane_gear_chest'
          ? {
              currentDryOpens: owned?.arcaneChestsSinceArcaneGear ?? 0,
              hardPityOpens: ARCANE_CHEST_HARD_PITY,
              remainingOpens: Math.max(0, ARCANE_CHEST_HARD_PITY - (owned?.arcaneChestsSinceArcaneGear ?? 0)),
            }
          : null,
        paymentOptions: def.paymentOptions.map((option: any) => ({
          ...option,
          purchasedToday: hasDailyLimit ? purchasedToday : 0,
          remainingToday: option.dailyLimit === null || option.dailyLimit === undefined
            ? null
            : Math.max(0, option.dailyLimit - purchasedToday),
        })),
        purchaseLimitResetAt: hasDailyLimit ? nextChinaMidnightIso() : null,
        rarityChances: def.rarityChances,
      };
    }),
  };
}

async function chestById(playerId: string, chestId: string) {
  return (await chestList(playerId)).chests.find((chest) => chest.chestId === chestId) ?? null;
}

function nextChinaMidnightIso() {
  const chinaNow = new Date(Date.now() + 8 * 60 * 60 * 1000);
  const nextUtc = Date.UTC(chinaNow.getUTCFullYear(), chinaNow.getUTCMonth(), chinaNow.getUTCDate() + 1) - 8 * 60 * 60 * 1000;
  return new Date(nextUtc).toISOString();
}

async function playerRow(playerId: string) {
  return (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
}

async function fullPlayer(playerId: string) {
  const session = await buildSession(await playerRow(playerId));
  return session.player;
}

function chinaDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const china = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  return `${china.getUTCFullYear()}-${p(china.getUTCMonth() + 1)}-${p(china.getUTCDate())}`;
}
