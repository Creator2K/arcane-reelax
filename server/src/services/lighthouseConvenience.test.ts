import { describe, it, expect } from 'vitest';
import {
  computeLighthouseExtensionDeltaMs,
  computePurchasedConvenienceWindow,
  resolveConvenienceEntitlementStatus,
} from './lighthouseConvenience.js';

describe('lighthouseConvenience', () => {
  it('computes lighthouse extension delta from unlit and already-lit states', () => {
    const now = new Date('2026-12-02T00:00:00.000Z');
    const next1 = new Date('2026-12-02T00:30:00.000Z');
    const r1 = computeLighthouseExtensionDeltaMs(null, next1, now);
    expect(r1.deltaMs).toBe(30 * 60_000);

    const next2 = new Date('2026-12-02T01:00:00.000Z');
    const r2 = computeLighthouseExtensionDeltaMs(next1, next2, now);
    expect(r2.deltaMs).toBe(30 * 60_000);

    const noop = computeLighthouseExtensionDeltaMs(next2, next1, now);
    expect(noop.deltaMs).toBe(0);
  });

  it('starts purchased convenience time after lighthouse litUntil when lit', () => {
    const now = new Date('2026-12-02T00:00:00.000Z');
    const lit = new Date('2026-12-02T02:00:00.000Z');
    const w1 = computePurchasedConvenienceWindow({
      now,
      existingEndsAt: null,
      lighthouseLitUntil: lit,
      durationSeconds: 86400,
    });
    expect(w1.startsAt.toISOString()).toBe(lit.toISOString());
    expect(w1.endsAt.toISOString()).toBe('2026-12-03T02:00:00.000Z');

    const w2 = computePurchasedConvenienceWindow({
      now,
      existingEndsAt: new Date('2026-12-03T02:00:00.000Z'),
      lighthouseLitUntil: lit,
      durationSeconds: 86400,
    });
    expect(w2.startsAt.toISOString()).toBe('2026-12-03T02:00:00.000Z');
    expect(w2.endsAt.toISOString()).toBe('2026-12-04T02:00:00.000Z');

    const w3 = computePurchasedConvenienceWindow({
      now,
      existingEndsAt: null,
      lighthouseLitUntil: null,
      durationSeconds: 86400,
    });
    expect(w3.startsAt.toISOString()).toBe(now.toISOString());
    expect(w3.endsAt.toISOString()).toBe('2026-12-03T00:00:00.000Z');
  });

  it('freezes pausedRemainingSeconds while lighthouse is lit and marks unpurchased players as lighthouse free', () => {
    const lit = new Date('2026-12-02T02:00:00.000Z');
    const endsAt = new Date('2026-12-03T02:00:00.000Z'); // 86400s beyond lit

    const t1 = resolveConvenienceEntitlementStatus({
      productId: 'route-assistant',
      entitlement: { isActive: true, endsAt },
      lighthouseLitUntil: lit,
      now: new Date('2026-12-02T00:00:00.000Z'),
    });
    const t2 = resolveConvenienceEntitlementStatus({
      productId: 'route-assistant',
      entitlement: { isActive: true, endsAt },
      lighthouseLitUntil: lit,
      now: new Date('2026-12-02T01:00:00.000Z'),
    });

    expect(t1.isActive).toBe(true);
    expect(t1.isPausedByLighthouse).toBe(true);
    expect(t1.isLighthouseFree).toBe(false);
    expect(t1.pausedRemainingSeconds).toBe(86400);
    expect(t2.pausedRemainingSeconds).toBe(86400);

    const free = resolveConvenienceEntitlementStatus({
      productId: 'unlimited-online-fishing',
      entitlement: undefined,
      lighthouseLitUntil: lit,
      now: new Date('2026-12-02T00:00:00.000Z'),
    });
    expect(free.isActive).toBe(true);
    expect(free.isPausedByLighthouse).toBe(false);
    expect(free.isLighthouseFree).toBe(true);
    expect(free.endsAt).toBe(lit.toISOString());
    expect(free.pausedRemainingSeconds).toBeNull();

    const expiredUnlit = resolveConvenienceEntitlementStatus({
      productId: 'route-assistant',
      entitlement: { isActive: true, endsAt: new Date('2026-12-01T00:00:00.000Z') },
      lighthouseLitUntil: null,
      now: new Date('2026-12-02T00:00:00.000Z'),
    });
    expect(expiredUnlit.isActive).toBe(false);
    expect(expiredUnlit.isPausedByLighthouse).toBe(false);
    expect(expiredUnlit.isLighthouseFree).toBe(false);
  });
});
