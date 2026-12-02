import { describe, expect, it } from 'vitest';
import {
  adminAttributesInput, adminGearInput, assertInspectorVersion, equippedSlots,
  inspectorVersion, normalizeGearChanges,
} from './adminPlayerInspectorRules.js';

const version = 'a'.repeat(64);
const values = { strength: 0, intelligence: 10, luck: 20, endurance: 100, statPoints: 5 };
const gear = { slot: 'ring', rarity: 'arcane', upgradeLevel: 3, limitBreakPercent: 3, isEquipped: false, equippedSlot: null };

describe('admin player edit validation', () => {
  it('requires complete nonnegative integer attributes and a reason', () => {
    expect(adminAttributesInput.parse({ version, values, reason: ' 修正属性 ' }).reason).toBe('修正属性');
    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1_000_000_001]) {
      expect(adminAttributesInput.safeParse({ version, values: { ...values, strength: invalid }, reason: '修正' }).success).toBe(false);
    }
    expect(adminAttributesInput.safeParse({ version, values: { strength: 1 }, reason: '修正' }).success).toBe(false);
    expect(adminAttributesInput.safeParse({ version, values, reason: ' ' }).success).toBe(false);
  });

  it('rejects arbitrary ownership, template, slot and affix changes', () => {
    for (const changes of [{ ownerId: 'other' }, { templateId: 'new' }, { slot: 'magic_stone' }, { specialAffixes: [] }, {}]) {
      expect(adminGearInput.safeParse({ version, changes, reason: '修正' }).success).toBe(false);
    }
    for (const changes of [{ rarity: 'unknown' }, { quality: 101 }, { upgradeLevel: 11 }, { limitBreakPercent: 21 }, { baseStats: { ...values, mystery: 1 } }]) {
      expect(adminGearInput.safeParse({ version, changes, reason: '修正' }).success).toBe(false);
    }
  });

  it('detects changed data even when timestamps are unchanged', () => {
    const original = { quality: 50, isLocked: false, updatedAt: new Date('2026-11-30T00:00:00Z') };
    const token = inspectorVersion(original);
    expect(() => assertInspectorVersion({ ...original, isLocked: true }, token)).toThrow('数据已被其他操作修改');
    expect(inspectorVersion({ luck: 2, strength: 1 })).toBe(inspectorVersion({ strength: 1, luck: 2 }));
  });

  it('keeps ring slots separate and resolves legacy null slots', () => {
    const items = [
      { id: 'a', slot: 'ring', isEquipped: true, equippedSlot: null },
      { id: 'b', slot: 'ring', isEquipped: true, equippedSlot: 'ring_1' },
    ];
    expect(equippedSlots(items).get('a')).toBe('ring_2');
    expect(equippedSlots(items).get('b')).toBe('ring_1');
    expect(equippedSlots([{ ...items[0], equippedSlot: 'ring' }, items[1]]).get('a')).toBe('ring_2');
    expect(normalizeGearChanges(gear, { isEquipped: true, equippedSlot: 'ring_2' }).equippedSlot).toBe('ring_2');
    expect(() => normalizeGearChanges(gear, { isEquipped: true, equippedSlot: 'head' })).toThrow('部位与穿戴槽位不匹配');
  });

  it('rejects invalid limit breaks and permits an explicit reset with downgrade', () => {
    expect(() => normalizeGearChanges(gear, { rarity: 'rare' })).toThrow('不支持破限');
    expect(() => normalizeGearChanges(gear, { upgradeLevel: 2 })).toThrow('强化达到 +3');
    expect(normalizeGearChanges(gear, { rarity: 'rare', limitBreakPercent: 0 }).rarity).toBe('rare');
  });

  it('preserves permanent magic stone binding and its allowed rarities', () => {
    const stone = { ...gear, slot: 'magic_stone', rarity: 'mythic', isEquipped: true, equippedSlot: 'magic_stone' };
    expect(() => normalizeGearChanges(stone, { isEquipped: false })).toThrow('魔法石永久绑定');
    expect(() => normalizeGearChanges(stone, { equippedSlot: null })).toThrow('魔法石永久绑定');
    expect(() => normalizeGearChanges(stone, { rarity: 'common', limitBreakPercent: 0 })).toThrow('魔法石品质必须');
    expect(normalizeGearChanges(stone, { quality: 100 })).toMatchObject({ isEquipped: true, equippedSlot: 'magic_stone' });
  });
});
