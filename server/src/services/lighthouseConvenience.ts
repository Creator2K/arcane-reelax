import { and, eq, gt, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';

export const LIGHTHOUSE_LOTTERY_SETTING_KEY = 'lighthouse-lottery-state';

export function parseLighthouseLitUntil(value: unknown): Date | null {
  if (!value || typeof value !== 'object') return null;
  const raw = (value as any).litUntil;
  if (typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

export async function loadLighthouseLitUntil(conn: any = db): Promise<Date | null> {
  const row = (await conn.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, LIGHTHOUSE_LOTTERY_SETTING_KEY)))[0];
  return parseLighthouseLitUntil(row?.value);
}

/**
 * Computes how much additional lit time was added starting from the effective prior end
 * (max(now, prevLitUntil)), so active convenience entitlements pause cleanly during lit windows.
 */
export function computeLighthouseExtensionDeltaMs(
  prevLitUntil: Date | null,
  nextLitUntil: Date | null,
  now = new Date(),
): { prevEnd: Date; deltaMs: number } {
  const nowMs = now.getTime();
  const prevMs = prevLitUntil && Number.isFinite(prevLitUntil.getTime())
    ? Math.max(nowMs, prevLitUntil.getTime())
    : nowMs;
  const nextMs = nextLitUntil && Number.isFinite(nextLitUntil.getTime())
    ? nextLitUntil.getTime()
    : Number.NaN;
  const deltaMs = Number.isFinite(nextMs) ? Math.max(0, nextMs - prevMs) : 0;
  return { prevEnd: new Date(prevMs), deltaMs };
}

export async function extendConvenienceEntitlementsForLighthouseTx(
  tx: any,
  prevLitUntil: Date | null,
  nextLitUntil: Date | null,
  now = new Date(),
): Promise<number> {
  const { prevEnd, deltaMs } = computeLighthouseExtensionDeltaMs(prevLitUntil, nextLitUntil, now);
  if (deltaMs <= 0) return 0;
  const updated = await tx.update(schema.convenienceEntitlements)
    .set({
      endsAt: sql`${schema.convenienceEntitlements.endsAt} + (${deltaMs}::double precision * interval '1 millisecond')`,
    })
    .where(and(
      eq(schema.convenienceEntitlements.isActive, true),
      gt(schema.convenienceEntitlements.endsAt, prevEnd),
    ))
    .returning({ playerId: schema.convenienceEntitlements.playerId });
  return updated.length;
}

/**
 * Computes the start and end timestamps when purchasing convenience time.
 * If the lighthouse is currently lit beyond now/existingEndsAt, purchased time begins after litUntil.
 */
export function computePurchasedConvenienceWindow(params: {
  now: Date;
  existingEndsAt: Date | null | undefined;
  lighthouseLitUntil: Date | null;
  durationSeconds: number;
}): { startsAt: Date; endsAt: Date } {
  const nowMs = params.now.getTime();
  const existingMs = params.existingEndsAt && Number.isFinite(params.existingEndsAt.getTime())
    ? params.existingEndsAt.getTime()
    : 0;
  const litMs = params.lighthouseLitUntil && Number.isFinite(params.lighthouseLitUntil.getTime()) && params.lighthouseLitUntil.getTime() > nowMs
    ? params.lighthouseLitUntil.getTime()
    : 0;
  const baseMs = Math.max(nowMs, existingMs, litMs);
  return {
    startsAt: new Date(baseMs),
    endsAt: new Date(baseMs + params.durationSeconds * 1000),
  };
}

export function resolveConvenienceEntitlementStatus(params: {
  productId: string;
  entitlement: { isActive: boolean; endsAt: Date | null } | undefined;
  lighthouseLitUntil: Date | null;
  now: Date;
}) {
  const nowMs = params.now.getTime();
  const litMs = params.lighthouseLitUntil && Number.isFinite(params.lighthouseLitUntil.getTime())
    ? params.lighthouseLitUntil.getTime()
    : 0;
  const lighthouseLit = litMs > nowMs;
  const rawEndsAt = params.entitlement?.endsAt ?? null;
  const rawEndsMs = rawEndsAt && Number.isFinite(rawEndsAt.getTime()) ? rawEndsAt.getTime() : 0;
  const hasPurchased = !!params.entitlement?.isActive && rawEndsMs > nowMs;
  const isActive = hasPurchased || lighthouseLit;

  let pausedRemainingSeconds: number | null = null;
  if (lighthouseLit && hasPurchased && rawEndsAt) {
    pausedRemainingSeconds = rawEndsMs > litMs
      ? Math.max(0, Math.round((rawEndsMs - litMs) / 1000))
      : Math.max(0, Math.round((rawEndsMs - nowMs) / 1000));
  }

  return {
    productId: params.productId,
    isActive,
    endsAt: hasPurchased ? rawEndsAt!.toISOString() : lighthouseLit ? params.lighthouseLitUntil!.toISOString() : null,
    isPausedByLighthouse: lighthouseLit && hasPurchased,
    isLighthouseFree: lighthouseLit && !hasPurchased,
    pausedRemainingSeconds,
    lighthouseLitUntil: lighthouseLit ? params.lighthouseLitUntil!.toISOString() : null,
  };
}
