import { z } from 'zod';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { AppError } from '../util/errors.js';
import { lockPlayerTx } from './playerLock.js';
import { isTitanRarity, reconcileTitanTiers, TITAN_MULTIPLIER_SCALE } from './titanFish.js';

export const adminFishGrantInput = z.object({
  fishId: z.string().trim().min(1).max(64),
  quantity: z.number().int().min(1).max(100_000),
  reason: z.string().trim().max(120).optional().default(''),
  requestId: z.string().uuid(),
});

type GrantInput = z.infer<typeof adminFishGrantInput>;

export async function grantFishToPlayer(playerId: string, body: GrantInput, actor: string) {
  const reason = body.reason || '管理员发放';
  return db.transaction(async (tx) => {
    // Serialize retries, including accidental reuse against a different player.
    // The two-key advisory namespace is separate from the existing player lock.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('admin-fish-grant'), hashtext(${body.requestId}))`);
    await lockPlayerTx(tx, playerId);
    const previous = (await tx.select().from(schema.adminAuditLogs)
      .where(eq(schema.adminAuditLogs.id, body.requestId)).limit(1))[0];
    if (previous) {
      const details = previous.details;
      if (previous.actor !== actor || previous.action !== 'player.grant_fish'
        || previous.targetId !== playerId || previous.targetType !== 'player'
        || details.fishId !== body.fishId || details.quantity !== body.quantity || details.reason !== reason) {
        throw new AppError('IDEMPOTENCY_CONFLICT', '该请求编号已用于其他发放操作，请重新确认后提交。', 409);
      }
      return {
        success: true,
        fish: { id: body.fishId, name: String(details.fishName) },
        quantity: body.quantity,
        inventoryQuantity: Number(details.inventoryQuantity),
      };
    }

    const player = (await tx.select({ id: schema.players.id }).from(schema.players)
      .where(eq(schema.players.id, playerId)).limit(1))[0];
    if (!player) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
    const fish = (await tx.select({ id: schema.fish.id, name: schema.fish.name, rarity: schema.fish.rarity, sellPrice: schema.fish.sellPrice }).from(schema.fish)
      .where(eq(schema.fish.id, body.fishId)).limit(1))[0];
    if (!fish) throw new AppError('FISH_NOT_FOUND', '鱼种不存在，请刷新鱼种列表。', 404);

    if (isTitanRarity(fish.rarity)) {
      const existing = (await tx.select({ quantity: schema.playerInventoryFish.quantity }).from(schema.playerInventoryFish)
        .where(and(eq(schema.playerInventoryFish.playerId, playerId), eq(schema.playerInventoryFish.fishId, fish.id)))
        .for('update'))[0];
      const tiers = await tx.select().from(schema.playerInventoryFishTitanValues).where(and(
        eq(schema.playerInventoryFishTitanValues.playerId, playerId), eq(schema.playerInventoryFishTitanValues.fishId, fish.id),
      ));
      // Previous external transfers may have left more tracked tiers than fish.
      // Reconcile against the pre-grant quantity so grants cannot revive them.
      const { tiers: normalized } = reconcileTitanTiers(fish.rarity, existing?.quantity ?? 0, tiers, fish.sellPrice);
      await tx.delete(schema.playerInventoryFishTitanValues).where(and(
        eq(schema.playerInventoryFishTitanValues.playerId, playerId), eq(schema.playerInventoryFishTitanValues.fishId, fish.id),
      ));
      const boosted = normalized.filter((tier) => tier.titanMultiplierUnits > TITAN_MULTIPLIER_SCALE);
      if (boosted.length) {
        await tx.insert(schema.playerInventoryFishTitanValues).values(boosted.map((tier) => ({
          playerId, fishId: fish.id, titanMultiplierUnits: tier.titanMultiplierUnits, quantity: tier.quantity,
        })));
      }
    }

    // Grants are inventory transfers, not catches: preserve catch history,
    // fishpedia/competition progress, locks and existing Titan multiplier tiers.
    // Titan inventory without a persisted tier is valued at the base multiplier.
    const [inventory] = await tx.insert(schema.playerInventoryFish)
      .values({ playerId, fishId: fish.id, quantity: body.quantity, totalCaught: 0 })
      .onConflictDoUpdate({
        target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId],
        set: { quantity: sql`${schema.playerInventoryFish.quantity} + ${body.quantity}` },
      }).returning({ quantity: schema.playerInventoryFish.quantity });
    if (!inventory || !Number.isSafeInteger(inventory.quantity)) {
      throw new AppError('INVENTORY_LIMIT', '该鱼种背包数量已超过安全上限。');
    }

    // Use the request UUID as the existing audit primary key so deduplication
    // and the inventory update commit or roll back together, without a migration.
    await tx.insert(schema.adminAuditLogs).values({
      id: body.requestId,
      actor,
      action: 'player.grant_fish',
      targetType: 'player',
      targetId: playerId,
      details: { fishId: fish.id, fishName: fish.name, quantity: body.quantity, reason, inventoryQuantity: inventory.quantity },
    });
    return { success: true, fish: { id: fish.id, name: fish.name }, quantity: body.quantity, inventoryQuantity: inventory.quantity };
  });
}
