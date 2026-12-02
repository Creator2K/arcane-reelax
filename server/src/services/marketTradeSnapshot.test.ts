import { describe, expect, it } from 'vitest';
import { createGearTradeSnapshot, tradeSnapshotGearPublic } from './marketTradeSnapshot.js';
import { gearCumulativeUpgradeCost, gearSellValue } from './gearGeneration.js';

describe('market gear history snapshots', () => {
  it('freezes execution metadata independently of later gear changes', () => {
    const gear = { id: 'gear-1', name: '奥术钓竿', rarity: 'arcane', quality: 87, upgradeLevel: 3, slot: 'head' };
    const snapshot = createGearTradeSnapshot(gear, new Date('2026-11-30T12:00:00Z'));
    gear.name = '改名后的装备';
    gear.rarity = 'common';
    gear.quality = 1;
    gear.upgradeLevel = 0;
    expect(snapshot).toEqual({
      type: 'gear', snapshotSource: 'trade', capturedAt: '2026-11-30T12:00:00.000Z',
      gear: { id: 'gear-1', name: '奥术钓竿', rarity: 'arcane', quality: 87, upgradeLevel: 3, slot: 'head',
        refUnitValue: Math.max(1000, gearSellValue('arcane')) + Math.floor(gearCumulativeUpgradeCost('arcane', 3) * 0.5),
        specialAffixes: [] },
    });
  });

  it('keeps unavailable historical fields unknown and exposes only the display allowlist', () => {
    const raw = {
      type: 'gear' as const, snapshotSource: 'backup', capturedAt: '2026-11-30T12:00:00Z', secret: 'private',
      gear: { id: 'gear-2', name: '历史装备', rarity: 'mythic', slot: 'ring', quality: null, upgradeLevel: null,
        ownerId: 'current-owner', email: 'private@example.com', refUnitValue: null },
    };
    expect(tradeSnapshotGearPublic(raw)).toEqual({
      id: 'gear-2', name: '历史装备', rarity: 'mythic', slot: 'ring', quality: null, upgradeLevel: null, specialAffixes: [],
    });
    expect(tradeSnapshotGearPublic(null)).toBeNull();
  });

  it('freezes magic stone affixes and removes all fields outside the public allowlist', () => {
    const specialAffixes = [
      { kind: 'flat', stat: 'luck', value: 500, ownerId: 'private', nodeId: 'unrelated' },
      { kind: 'percent', stat: 'intelligence', value: 4, email: 'private@example.com' },
      { kind: 'talent', nodeId: 'strength_1', value: 2, stat: 'private', details: { password: 'secret' } },
    ];
    const gear = { id: 'stone-1', name: '魔法石', rarity: 'arcane', quality: 90, upgradeLevel: 3,
      slot: 'magic_stone', specialAffixes };
    const snapshot = createGearTradeSnapshot(gear);
    const expected = [
      { kind: 'flat', stat: 'luck', value: 500 },
      { kind: 'percent', stat: 'intelligence', value: 4 },
      { kind: 'talent', nodeId: 'strength_1', value: 2 },
    ];
    specialAffixes[0].value = 1000;
    specialAffixes[1].stat = 'strength';
    specialAffixes.push({ kind: 'flat', stat: 'strength', value: 500 });
    expect(snapshot.gear.specialAffixes).toEqual(expected);
    const publicGear = tradeSnapshotGearPublic(snapshot)!;
    expect(publicGear.specialAffixes).toEqual(expected);
    publicGear.specialAffixes[0].value = 1;
    expect(snapshot.gear.specialAffixes).toEqual(expected);
    expect(JSON.stringify(snapshot)).not.toContain('private');
    expect(JSON.stringify(publicGear)).not.toContain('secret');
  });

  it('handles nullable and legacy affixes and discards malformed persisted entries', () => {
    const gear = { id: 'stone-2', name: '魔法石', rarity: 'mythic', quality: 90, upgradeLevel: 0, slot: 'magic_stone' };
    const legacy = createGearTradeSnapshot(gear);
    delete legacy.gear.specialAffixes;
    const nullable = createGearTradeSnapshot({ ...gear, specialAffixes: null });
    expect(tradeSnapshotGearPublic(legacy)?.specialAffixes).toEqual([]);
    expect(tradeSnapshotGearPublic(nullable)?.specialAffixes).toEqual([]);
    const raw = { ...legacy, gear: { ...legacy.gear, specialAffixes: [
      null, 'not-an-affix', { kind: 'flat', stat: 'secret', value: 500 },
      { kind: 'flat', stat: 'luck', value: Infinity }, { kind: 'percent', stat: 'luck', value: '5' },
      { kind: 'talent', nodeId: '', value: 2 }, { kind: 'unknown', value: 1 },
      { kind: 'talent', nodeId: 'luck_1', value: 3, ownerId: 'private' },
    ] } } as any;
    expect(tradeSnapshotGearPublic(raw)?.specialAffixes).toEqual([{ kind: 'talent', nodeId: 'luck_1', value: 3 }]);
  });
});
