import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../util/errors.js';

export const ADMIN_GEAR_RARITIES = ['common', 'uncommon', 'fine', 'rare', 'epic', 'legendary', 'mythic', 'exotic', 'arcane'] as const;
export const ADMIN_GEAR_SLOTS = ['head', 'chest', 'legs', 'boots', 'gloves', 'ring_1', 'ring_2', 'amulet', 'charm', 'magic_stone'] as const;
export const statValuesInput = z.object({
  strength: z.number().int().min(0).max(1_000_000_000),
  intelligence: z.number().int().min(0).max(1_000_000_000),
  luck: z.number().int().min(0).max(1_000_000_000),
  endurance: z.number().int().min(0).max(1_000_000_000),
}).strict();
const editMeta = {
  version: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().trim().min(1).max(120),
};
export const adminAttributesInput = z.object({
  ...editMeta,
  values: statValuesInput.extend({ statPoints: z.number().int().min(0).max(1_000_000_000) }).strict(),
}).strict();
export const adminGearInput = z.object({
  ...editMeta,
  changes: z.object({
    name: z.string().trim().min(1).max(64).optional(),
    rarity: z.enum(ADMIN_GEAR_RARITIES).optional(),
    quality: z.number().int().min(0).max(100).optional(),
    baseStats: statValuesInput.optional(),
    upgradeLevel: z.number().int().min(0).max(10).optional(),
    limitBreakPercent: z.number().int().min(0).max(20).optional(),
    isLocked: z.boolean().optional(),
    isEquipped: z.boolean().optional(),
    equippedSlot: z.enum(ADMIN_GEAR_SLOTS).nullable().optional(),
  }).strict().refine((value) => Object.keys(value).length > 0, '请至少修改一项装备字段。'),
}).strict();

function canonical(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

export function inspectorVersion(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export function attributeValues(player: { baseStrength: number; baseIntelligence: number; baseLuck: number; baseEndurance: number; unspentStatPoints: number }) {
  return { strength: player.baseStrength, intelligence: player.baseIntelligence, luck: player.baseLuck, endurance: player.baseEndurance, statPoints: player.unspentStatPoints };
}

export function assertInspectorVersion(actual: unknown, expected: string): void {
  if (inspectorVersion(actual) !== expected) {
    throw new AppError('ADMIN_EDIT_CONFLICT', '数据已被其他操作修改，请刷新详情后重新编辑。', 409);
  }
}

// Resolve old rows without an explicit ring slot deterministically, as in the
// player inventory. Explicit ring_1/ring_2 assignments always take precedence.
export function equippedSlots(items: Array<{ id: string; slot: string; isEquipped: boolean; equippedSlot: string | null }>) {
  const result = new Map<string, string>();
  const rings = items.filter((item) => item.isEquipped && item.slot === 'ring');
  const used = new Set(rings.map((item) => item.equippedSlot).filter((slot) => slot === 'ring_1' || slot === 'ring_2'));
  for (const item of items.filter((item) => item.isEquipped)) {
    if (item.slot !== 'ring') result.set(item.id, item.equippedSlot ?? item.slot);
    else if (item.equippedSlot === 'ring_1' || item.equippedSlot === 'ring_2') result.set(item.id, item.equippedSlot);
    else {
      const slot = !used.has('ring_1') ? 'ring_1' : 'ring_2';
      used.add(slot); result.set(item.id, slot);
    }
  }
  return result;
}

export function normalizeGearChanges(
  gear: { slot: string; rarity: string; upgradeLevel: number; limitBreakPercent: number; isEquipped: boolean; equippedSlot: string | null },
  changes: z.infer<typeof adminGearInput>['changes'],
) {
  const next = { ...changes };
  const rarity = next.rarity ?? gear.rarity;
  const limitBreak = next.limitBreakPercent ?? gear.limitBreakPercent;
  if (limitBreak > 0 && (next.upgradeLevel ?? gear.upgradeLevel) < 3) {
    throw new AppError('INVALID_LIMIT_BREAK', '装备强化达到 +3 后才可破限。');
  }
  if (limitBreak > 0 && !['exotic', 'arcane'].includes(rarity) && !(gear.slot === 'magic_stone' && rarity === 'mythic')) {
    throw new AppError('INVALID_LIMIT_BREAK', '该品质装备不支持破限，请先将破限调整为 0。');
  }
  if (gear.slot === 'magic_stone') {
    if (!['mythic', 'exotic', 'arcane'].includes(rarity)) throw new AppError('INVALID_MAGIC_STONE_RARITY', '魔法石品质必须为神话、奇异或奥秘。');
    if (next.isEquipped === false || (next.equippedSlot !== undefined && next.equippedSlot !== 'magic_stone')) {
      throw new AppError('MAGIC_STONE_BOUND', '魔法石永久绑定，不能卸下或更换槽位。');
    }
    next.isEquipped = true; next.equippedSlot = 'magic_stone';
  } else {
    const isEquipped = next.isEquipped ?? gear.isEquipped;
    if (!isEquipped) {
      if (next.equippedSlot != null) throw new AppError('INVALID_GEAR_SLOT', '未穿戴装备不能指定穿戴槽位。');
      // Do not rewrite equipment flags for unrelated edits.
      if (next.isEquipped === false || next.equippedSlot === null) next.equippedSlot = null;
    } else {
      const target = next.equippedSlot ?? gear.equippedSlot ?? (gear.slot === 'ring' ? 'ring_1' : gear.slot);
      const valid = gear.slot === 'ring' ? ['ring_1', 'ring_2'].includes(target) : target === gear.slot;
      if (!valid || next.equippedSlot === null) throw new AppError('INVALID_GEAR_SLOT', '装备部位与穿戴槽位不匹配。');
      if (next.isEquipped !== undefined || next.equippedSlot !== undefined) next.equippedSlot = target as typeof ADMIN_GEAR_SLOTS[number];
    }
  }
  return next;
}
