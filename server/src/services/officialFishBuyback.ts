import { MARKET_CONFIG } from '../constants.js';

export const SYSTEM_ACCOUNT_EMAIL_DOMAIN = '@system.reelax.local';
export const OFFICIAL_BUYBACK_EMAIL = `official-buyback${SYSTEM_ACCOUNT_EMAIL_DOMAIN}`;
export const OFFICIAL_BUYBACK_NICKNAME = '官方收购';
export const OFFICIAL_BUYBACK_PUBLIC_ID = 1;
export const OFFICIAL_BUYBACK_RARITIES = new Set(['exotic', 'arcane']);
export const OFFICIAL_BUYBACK_PRICE_MULTIPLIER = 3;
export const OFFICIAL_BUYBACK_DISPLAY_QUANTITY = MARKET_CONFIG.maxFishOrderQuantity;

export interface FishOrderBookLevel {
  unitPrice: number;
  quantity: number;
  orderCount: number;
  myOrderIds?: string[];
  isOfficialBuyback?: boolean;
}

export function isOfficialBuybackRarity(rarity: string): boolean {
  return OFFICIAL_BUYBACK_RARITIES.has(rarity);
}

/**
 * Returns the 3x standard price official buyback bid for exotic and arcane fish,
 * or null if the fish is ineligible or has a non-positive standard price.
 */
export function getOfficialFishBuybackPrice(
  fish: { rarity: string; sellPrice: number } | null | undefined,
): number | null {
  if (!fish || !isOfficialBuybackRarity(fish.rarity)) return null;
  if (!Number.isFinite(fish.sellPrice) || fish.sellPrice <= 0) return null;
  return Math.round(fish.sellPrice * OFFICIAL_BUYBACK_PRICE_MULTIPLIER);
}

/**
 * Merges the virtual official buyback bid into a fish buy-level list,
 * deduplicating by unitPrice (since the frontend keys rows by unitPrice)
 * and sorting descending by unitPrice.
 */
export function mergeOfficialBuybackIntoLevels<T extends FishOrderBookLevel>(
  fish: { rarity: string; sellPrice: number } | null | undefined,
  levels: readonly T[],
  options: { limit?: number; includeMyOrderIds?: boolean } = {},
): FishOrderBookLevel[] {
  const byPrice = new Map<number, FishOrderBookLevel>();

  for (const level of levels) {
    const existing = byPrice.get(level.unitPrice);
    if (existing) {
      existing.quantity += level.quantity;
      existing.orderCount += level.orderCount;
      if (options.includeMyOrderIds && level.myOrderIds?.length) {
        existing.myOrderIds = [...(existing.myOrderIds ?? []), ...level.myOrderIds];
      }
      if (level.isOfficialBuyback) existing.isOfficialBuyback = true;
    } else {
      byPrice.set(level.unitPrice, {
        unitPrice: level.unitPrice,
        quantity: level.quantity,
        orderCount: level.orderCount,
        ...(options.includeMyOrderIds ? { myOrderIds: [...(level.myOrderIds ?? [])] } : {}),
        ...(level.isOfficialBuyback ? { isOfficialBuyback: true } : {}),
      });
    }
  }

  const officialPrice = getOfficialFishBuybackPrice(fish);
  if (officialPrice !== null) {
    const existing = byPrice.get(officialPrice);
    if (existing) {
      existing.quantity += OFFICIAL_BUYBACK_DISPLAY_QUANTITY;
      existing.orderCount += 1;
      existing.isOfficialBuyback = true;
    } else {
      byPrice.set(officialPrice, {
        unitPrice: officialPrice,
        quantity: OFFICIAL_BUYBACK_DISPLAY_QUANTITY,
        orderCount: 1,
        ...(options.includeMyOrderIds ? { myOrderIds: [] } : {}),
        isOfficialBuyback: true,
      });
    }
  }

  const sorted = [...byPrice.values()].sort((a, b) => b.unitPrice - a.unitPrice);
  if (options.limit !== undefined && options.limit >= 0) {
    return sorted.slice(0, options.limit);
  }
  return sorted;
}

/**
 * Resolves P2P fish order trade price using maker/resting-order priority:
 * whichever order was placed earlier sets the execution price.
 */
export function resolveFishOrderExecutionPrice(params: {
  buyPrice: number;
  sellPrice: number;
  buyCreatedAt: Date;
  sellCreatedAt: Date;
}): number {
  if (params.buyCreatedAt.getTime() <= params.sellCreatedAt.getTime()) {
    return params.buyPrice;
  }
  return params.sellPrice;
}

let cachedOfficialBuyerPlayerId: string | null = null;
let officialBuyerInflight: Promise<string> | null = null;

/**
 * Lazily ensures the system buyer account and player exist for Official Buyback trades
 * so market_trades.buyer_id satisfies the players FK and displays "官方收购".
 */
export async function ensureOfficialBuybackPlayerId(): Promise<string> {
  if (cachedOfficialBuyerPlayerId) return cachedOfficialBuyerPlayerId;
  if (officialBuyerInflight) return officialBuyerInflight;

  officialBuyerInflight = (async () => {
    const [{ db }, schema, { eq, gte, lte, and }] = await Promise.all([
      import('../db/client.js'),
      import('../db/schema.js'),
      import('drizzle-orm'),
    ]);

    let account = (
      await db.select().from(schema.accounts).where(eq(schema.accounts.email, OFFICIAL_BUYBACK_EMAIL))
    )[0];

    if (!account) {
      await db
        .insert(schema.accounts)
        .values({ email: OFFICIAL_BUYBACK_EMAIL, passwordHash: '!system-disabled!' })
        .onConflictDoNothing();
      account = (
        await db.select().from(schema.accounts).where(eq(schema.accounts.email, OFFICIAL_BUYBACK_EMAIL))
      )[0];
    }

    if (!account) {
      throw new Error('Failed to resolve official buyback system account');
    }

    let player = (
      await db.select().from(schema.players).where(eq(schema.players.accountId, account.id))
    )[0];

    if (!player) {
      const takenRows = await db
        .select({ publicId: schema.players.publicId })
        .from(schema.players)
        .where(and(gte(schema.players.publicId, OFFICIAL_BUYBACK_PUBLIC_ID), lte(schema.players.publicId, 9999)));
      const takenSet = new Set(takenRows.map((row) => row.publicId));
      let chosenPublicId = OFFICIAL_BUYBACK_PUBLIC_ID;
      while (takenSet.has(chosenPublicId) && chosenPublicId <= 9999) {
        chosenPublicId += 1;
      }
      if (chosenPublicId > 9999) {
        const maxRow = await db
          .select({ publicId: schema.players.publicId })
          .from(schema.players);
        chosenPublicId = maxRow.reduce((m, r) => Math.max(m, r.publicId), 10000) + 1;
      }

      await db
        .insert(schema.players)
        .values({
          accountId: account.id,
          publicId: chosenPublicId,
          nickname: OFFICIAL_BUYBACK_NICKNAME,
          level: 1,
          experience: 0,
          gold: 0,
          relics: 0,
          fragments: 0,
          baseEndurance: 100,
          marketAccessStatus: 'enabled',
        })
        .onConflictDoNothing();

      player = (
        await db.select().from(schema.players).where(eq(schema.players.accountId, account.id))
      )[0];
    }

    if (!player) {
      throw new Error('Failed to resolve official buyback system player');
    }

    cachedOfficialBuyerPlayerId = player.id;
    return player.id;
  })().finally(() => {
    officialBuyerInflight = null;
  });

  return officialBuyerInflight;
}
