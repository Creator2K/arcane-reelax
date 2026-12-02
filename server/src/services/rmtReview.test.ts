import { describe, expect, it } from 'vitest';
import { evaluateTradeRef } from './rmtReview.js';
import { createGearTradeSnapshot } from './marketTradeSnapshot.js';

describe('RMT historical gear identity', () => {
  const gear = { id: 'gear-1', name: '潮声戒指', rarity: 'mythic', quality: 96, upgradeLevel: 2, slot: 'ring' };
  const trade = { assetType: 'gear', quantity: 1, unitPrice: 10000000, sellerOrderId: 'order-1',
    assetSnapshot: createGearTradeSnapshot(gear) } as any;
  const orders = new Map([['order-1', { gearId: 'gear-1' } as any]]);

  it('retains name, rarity, quality, upgrades and reference after disposal', () => {
    const result = evaluateTradeRef(trade, new Map(), orders, new Map());
    expect(result).toMatchObject({ assetName: '潮声戒指 +2', assetRarity: 'mythic', assetQuality: 96,
      assetUpgradeLevel: 2, assetUnavailable: true, referenceReliable: true, refUnitValue: trade.assetSnapshot.gear.refUnitValue });
  });

  it('ignores subsequent changes to the physical equipment', () => {
    const before = evaluateTradeRef(trade, new Map(), orders, new Map([['gear-1', gear as any]]));
    const after = evaluateTradeRef(trade, new Map(), orders, new Map([['gear-1', { ...gear, name: '新名字',
      rarity: 'common', quality: 1, upgradeLevel: 10 } as any]]));
    expect(after).toEqual(before);
    expect(after.assetUnavailable).toBe(false);
  });

  it('does not invent a rarity or quality for unrecoverable legacy gear', () => {
    const result = evaluateTradeRef({ ...trade, assetSnapshot: null }, new Map(), orders, new Map());
    expect(result).toMatchObject({ assetRarity: 'unknown', assetQuality: null, assetUpgradeLevel: null,
      assetUnavailable: true, referenceReliable: false });
  });

  it('shows recovered identity without treating backup upgrade values as execution evidence', () => {
    const recovered = { ...trade, assetSnapshot: { ...trade.assetSnapshot, snapshotSource: 'recovered:backup' } };
    expect(evaluateTradeRef(recovered, new Map(), orders, new Map())).toMatchObject({
      assetName: '潮声戒指', assetRarity: 'mythic', assetQuality: 96, assetUpgradeLevel: null,
      assetHistoryEstimated: true, referenceReliable: false,
      refUnitValue: trade.assetSnapshot.gear.refUnitValue });
    const partial = { ...trade, assetSnapshot: { ...trade.assetSnapshot,
      gear: { ...trade.assetSnapshot.gear, upgradeLevel: null, refUnitValue: null } } };
    expect(evaluateTradeRef(partial, new Map(), orders, new Map()).referenceReliable).toBe(false);
  });

  it('preserves an execution level of zero instead of replacing it with a later upgrade', () => {
    const zero = { ...trade, assetSnapshot: createGearTradeSnapshot({ ...gear, upgradeLevel: 0 }) };
    expect(evaluateTradeRef(zero, new Map(), orders, new Map([['gear-1', { ...gear, upgradeLevel: 10 } as any]])))
      .toMatchObject({ assetName: gear.name, assetUpgradeLevel: 0 });
  });

  it('does not borrow the current upgrade level when a historical snapshot is missing', () => {
    const current = { ...gear, upgradeLevel: 10 };
    const live = new Map([['gear-1', current as any]]);
    const legacy = evaluateTradeRef({ ...trade, assetSnapshot: null }, new Map(), orders, live);
    const sameValuation = evaluateTradeRef({ ...trade, assetSnapshot: createGearTradeSnapshot(current) }, new Map(), orders, live);
    expect(legacy).toMatchObject({ assetName: gear.name, assetUpgradeLevel: null, assetUnavailable: false });
    for (const field of ['refUnitValue', 'refTotalValue', 'gross', 'excessGold', 'priceRatio'] as const) {
      expect(legacy[field]).toBe(sameValuation[field]);
    }
  });

  it.each([undefined, 'unknown', 'recovered:backup', 'recovered:live-recovery',
    'recovered:admin-audit-before', 'recovered:admin-audit-after'])(
    'does not present %s levels as execution evidence or change the reference calculation', snapshotSource => {
      const snapshot = { ...trade.assetSnapshot, snapshotSource };
      const result = evaluateTradeRef({ ...trade, assetSnapshot: snapshot }, new Map(), orders, new Map());
      const execution = evaluateTradeRef(trade, new Map(), orders, new Map());
      expect(result).toMatchObject({ assetName: gear.name, assetUpgradeLevel: null });
      for (const field of ['refUnitValue', 'refTotalValue', 'gross', 'excessGold', 'priceRatio'] as const) {
        expect(result[field]).toBe(execution[field]);
      }
    });

  it.each([null, undefined, -1, 1.5, '2', 11, NaN])('rejects malformed execution level %s', upgradeLevel => {
    const snapshot = { ...trade.assetSnapshot, gear: { ...trade.assetSnapshot.gear, upgradeLevel } };
    expect(evaluateTradeRef({ ...trade, assetSnapshot: snapshot }, new Map(), orders, new Map()))
      .toMatchObject({ assetName: gear.name, assetUpgradeLevel: null });
  });

  it('retains each sale level when the same equipment is traded again', () => {
    const live = new Map([['gear-1', { ...gear, upgradeLevel: 10 } as any]]);
    const second = { ...trade, assetSnapshot: createGearTradeSnapshot({ ...gear, upgradeLevel: 5 }) };
    expect(evaluateTradeRef(trade, new Map(), orders, live).assetUpgradeLevel).toBe(2);
    expect(evaluateTradeRef(second, new Map(), orders, live).assetUpgradeLevel).toBe(5);
    expect(evaluateTradeRef(trade, new Map(), new Map(), new Map()).assetUpgradeLevel).toBe(2);
  });

  it('keeps fish and item reference results unchanged', () => {
    const fish = evaluateTradeRef({ ...trade, assetType: 'fish', fishId: 'fish-1', quantity: 2, unitPrice: 1000 } as any,
      new Map([['fish-1', { name: '测试鱼', rarity: 'rare', sellPrice: 100 } as any]]), orders, new Map());
    expect(fish).toMatchObject({ assetName: '测试鱼', assetUpgradeLevel: null, refUnitValue: 100,
      refTotalValue: 200, gross: 2000, excessGold: 1800, priceRatio: 10 });
    const item = evaluateTradeRef({ ...trade, assetType: 'item', quantity: 2, unitPrice: 15000 } as any,
      new Map(), new Map([['order-1', { itemType: 'relic' } as any]]), new Map());
    expect(item).toMatchObject({ assetName: '遗物', assetUpgradeLevel: null, refUnitValue: 7500,
      refTotalValue: 15000, gross: 30000, excessGold: 15000, priceRatio: 2 });
  });
});
