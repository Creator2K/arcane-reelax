import { createWorldBossRewardPlan, type WorldBossRewardPlan } from '../services/worldBossRewards.js';
import { lockPlayersTx, withPlayerLock } from '../services/playerLock.js';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { requireAuth } from '../services/auth.js';
import { AppError } from '../util/errors.js';
import { loadPlayerContext, FullPlayerContext } from '../services/playerState.js';
import { collapsePlayerBuffs } from '../services/buffs.js';

const ATTACK_COST_GOLD = 5000;
const ATTACK_COOLDOWN_MS = 30_000;
// 对齐官服（v0.19.0 公告）：每天北京时间 11:00 和 19:00 开放报名，12:00 和 20:00 正式开战。
const WORLD_BOSS_PREPARE_HOURS = [11, 19];
const CHINA_TZ_OFFSET_MS = 8 * 3600_000;
const PREPARE_DURATION_MS = 60 * 60_000;
const BATTLE_DURATION_MS = 30 * 60_000;
const DISPLAY_AFTER_END_MS = 5 * 60_000;
const AUTO_ATTACK_INTERVAL_MS = 3_000;

type StatKey = 'strength' | 'intelligence' | 'luck' | 'endurance';

const BOSS_ROSTER: Array<{
  id: string;
  name: string;
  epithet: string;
  description: string;
  imagePath: string;
  weaknessStat: StatKey;
  defenseStat: StatKey;
  maxHealth: number;
}> = [
  {
    id: 'junhai',
    name: '潮渊吞舟兽',
    epithet: '潮渊巨影',
    description: '从深渊暗流浮上的古老巨兽，正沿着沉钟古港的潮汐逼近水面。',
    imagePath: '/world-boss/bosses/junhai.webp',
    weaknessStat: 'strength',
    defenseStat: 'endurance',
    maxHealth: 50_000_000,
  },
  {
    id: 'miguang',
    name: '迷光水母王',
    epithet: '星海幻影',
    description: '散发出致幻星辉的深海灵体，只有敏锐的智慧能识破其核心。',
    imagePath: '/world-boss/bosses/miguang.webp',
    weaknessStat: 'intelligence',
    defenseStat: 'strength',
    maxHealth: 50_000_000,
  },
  {
    id: 'sereia',
    name: '塞壬潮歌者',
    epithet: '雾海妖灵',
    description: '以诡谲潮音扰乱钓线的海妖，凭运气可抓住其破绽。',
    imagePath: '/world-boss/bosses/sereia.webp',
    weaknessStat: 'luck',
    defenseStat: 'intelligence',
    maxHealth: 50_000_000,
  },
  {
    id: 'wumo',
    name: '无末玄龟',
    epithet: '磐石古灵',
    description: '身覆万载玄岩的远古海龟，唯有持久的耐力方能撼动其甲壳。',
    imagePath: '/world-boss/bosses/wumo.webp',
    weaknessStat: 'endurance',
    defenseStat: 'luck',
    maxHealth: 50_000_000,
  },
];

interface ParticipantState {
  selectedStat: StatKey;
  statValue: number;
  damage: number;
  recentDamage: number;
  lastTickMs: number;
  rewarded: boolean;
  goldReward?: number;
  fragmentReward?: number;
}

interface StoredWorldBossSession {
  id: string;
  slotIndex: number;
  bossIndex: number;
  weaknessStat?: StatKey;
  status: 'preparing' | 'active' | 'defeated' | 'escaped' | 'canceled';
  maxHealth: number;
  currentHealth: number;
  prepareAt: string;
  battleAt: string;
  escapeAt: string;
  endedAt: string | null;
  participants: Record<string, ParticipantState>;
  rewardPlan?: WorldBossRewardPlan;
  collectibleSettled?: boolean;
  collectibleDrop?: WorldBossCollectible | null;
  collectibleWinnerId?: string | null;
}
const WORLD_BOSS_STATS: StatKey[] = ['strength', 'intelligence', 'luck', 'endurance'];

function chooseSessionWeakness(defenseStat: StatKey, previousWeakness?: StatKey): StatKey {
  const candidates = WORLD_BOSS_STATS.filter((stat) => stat !== defenseStat && stat !== previousWeakness);
  const fallback = WORLD_BOSS_STATS.filter((stat) => stat !== defenseStat);
  const pool = candidates.length > 0 ? candidates : fallback;
  return pool[Math.floor(Math.random() * pool.length)] ?? 'strength';
}

function bossForSession(session: StoredWorldBossSession) {
  const boss = BOSS_ROSTER[session.bossIndex] ?? BOSS_ROSTER[0]!;
  return session.weaknessStat ? { ...boss, weaknessStat: session.weaknessStat } : boss;
}

type WorldBossCollectible = {
  id: string;
  name: string;
  description: string;
  imagePath: string;
  position: number;
};

type WorldBossTitleDef = {
  id: string;
  name: string;
  description: string;
  imagePath: string;
  style: {
    textColor: string;
    borderColor: string;
    borderEffect: string;
    backgroundColor: string;
  };
};

function mkCollectible(bossId: string, position: number, name: string, description: string): WorldBossCollectible {
  const num = String(position).padStart(2, '0');
  return {
    id: `world_boss_${bossId}_${num}`,
    name,
    description,
    imagePath: `/world-boss/collectibles/${bossId}-${num}.webp`,
    position,
  };
}

const WORLD_BOSS_COLLECTIBLES: Record<string, WorldBossCollectible[]> = {
  sereia: [
    mkCollectible('sereia', 1, '绯潮王冠碎片', '仍带着女王体温的血珊瑚冠片，中央珍珠封存着王庭潮声。'),
    mkCollectible('sereia', 2, '静默歌鳞', '离开歌喉后仍会随潮声轻颤，贴近耳畔便能听见沉船者的梦。'),
    mkCollectible('sereia', 3, '女王的潮红耳坠', '一滴凝固的绯潮，被瑟芮雅佩戴时会随歌声明灭。'),
    mkCollectible('sereia', 4, '断弦海琴', '王庭海琴在围猎中折断，残弦仍会自行奏响魅惑前奏。'),
    mkCollectible('sereia', 5, '女王贝甲', '以月白巨贝与王庭金饰制成的女王战甲，残留着绯潮魔力。'),
    mkCollectible('sereia', 6, '赤浪披纱', '遇水不会浸湿，展开时会化作一段环绕持有者的赤色浪潮。'),
    mkCollectible('sereia', 7, '潮誓指环', '内圈刻着已经无人能够读懂的人鱼王庭古誓。'),
    mkCollectible('sereia', 8, '绯歌心晶', '凝固在最后一个音节里的心形潮晶，依然按照女王的心跳搏动。'),
  ],
  junhai: [
    mkCollectible('junhai', 1, '铁脊断棘', '从鳄皇背脊脱落的沉重钢骨。'),
    mkCollectible('junhai', 2, '古舰铆钉', '早已锈蚀，却依然牢牢咬合的巨大铆钉。'),
    mkCollectible('junhai', 3, '鳄皇裂齿', '齿面留有咬碎深海岩层的磨痕。'),
    mkCollectible('junhai', 4, '沉舵残轮', '曾被钧海拖入海底的舰船舵轮残片。'),
    mkCollectible('junhai', 5, '黑潮甲片', '正面坚不可摧，内侧却布满精密潮纹。'),
    mkCollectible('junhai', 6, '锈海军章', '名字已不可辨认的旧舰队军章。'),
    mkCollectible('junhai', 7, '重渊锁环', '锁住过海兽，也锁住过一整艘战舰。'),
    mkCollectible('junhai', 8, '钧海核骨', '鳄皇脊柱深处用于传导力量的暗金骨核。'),
  ],
  miguang: [
    mkCollectible('miguang', 1, '镜冠棱晶', '破裂于弥光星冠的棱晶，每个切面都收着一颗倒悬星辰。'),
    mkCollectible('miguang', 2, '蜇衣薄膜', '从镜海蜇衣边缘脱落的虹光薄膜，展开时仍保持女神披风的弧度。'),
    mkCollectible('miguang', 3, '星誓触须结', '一缕触须自然盘成的四芒誓结，中心珍珠会回应持有者的倒影。'),
    mkCollectible('miguang', 4, '逆光星砂', '只有背对光源时才会发亮的细砂。'),
    mkCollectible('miguang', 5, '幻身浮囊', '轻摇便会映出弥光短暂存在的幻身，合拢手掌后便消散。'),
    mkCollectible('miguang', 6, '弥光虹片', '颜色永远比观察者的视线慢半拍。'),
    mkCollectible('miguang', 7, '镜海泪滴', '一滴不会蒸发、也不会融入海水的清液。'),
    mkCollectible('miguang', 8, '万象星核', '弥光收束万千倒影的主星核，熄灭后仍映照不存在的天空。'),
  ],
  wumo: [
    mkCollectible('wumo', 1, '垂天鳞', '一片便能覆住小舟的玄蓝巨鳞，边缘映着云海微光。'),
    mkCollectible('wumo', 2, '云海鳍骨', '支撑巨鲲长鳍的轻质骨节，离水后仍悬浮不落。'),
    mkCollectible('wumo', 3, '星潮须羽', '从鲲须末端脱落的羽状薄片，会指向夜空最深处。'),
    mkCollectible('wumo', 4, '北冥浮砂', '随巨鲲一同升上海面的深海砂，静置时会缓慢上浮。'),
    mkCollectible('wumo', 5, '沧溟玄珠', '封存北冥潮声的玄色宝珠，贴近耳畔可听见撼天长鸣。'),
    mkCollectible('wumo', 6, '吞潮鸣囊', '巨鲲长鸣时震动的潮囊残片，轻触便令水面泛起环波。'),
    mkCollectible('wumo', 7, '天海鳍图', '半透明鳍膜上的脉络，恰似贯通天空与深海的古图。'),
    mkCollectible('wumo', 8, '鲲元心核', '远古巨鲲巡游北冥的力量结晶，内部仍有潮汐般的搏动。'),
  ],
};

const ALL_WORLD_BOSS_COLLECTIBLES = new Map<string, WorldBossCollectible>(
  Object.values(WORLD_BOSS_COLLECTIBLES).flat().map((item) => [item.id, item]),
);

const WORLD_BOSS_TITLES: Record<string, WorldBossTitleDef> = {
  sereia: {
    id: 'sereia_tidebreaker',
    name: '绯潮君临',
    description: '完整登记美人鱼女王瑟芮雅的八件遗珍，获授绯潮王庭的无上冠冕。',
    imagePath: '/titles/world-boss-sereia.svg',
    style: { textColor: '#7A1C38', borderColor: '#E16C8F', borderEffect: 'wave', backgroundColor: '#FFF1F5' },
  },
  junhai: {
    id: 'junhai_scholar',
    name: '铁脊镇渊',
    description: '完整登记铁脊鳄皇钧海的八件遗珍，让铁脊皇威为你镇守深渊。',
    imagePath: '/titles/world-boss-junhai.svg',
    style: { textColor: '#355A78', borderColor: '#78ACCF', borderEffect: 'wave', backgroundColor: '#EDF6FC' },
  },
  miguang: {
    id: 'miguang_stargazer',
    name: '镜海万象',
    description: '完整登记镜海蜇姬弥光的八件遗珍，于万千倒影中执掌唯一真星。',
    imagePath: '/titles/world-boss-miguang.svg',
    style: { textColor: '#4E317A', borderColor: '#A983E6', borderEffect: 'wave', backgroundColor: '#F5F0FF' },
  },
  wumo: {
    id: 'wumo_watchkeeper',
    name: '北冥垂天',
    description: '完整登记垂天之影鲲的八件遗珍，与远古巨影一同巡游天海。',
    imagePath: '/titles/world-boss-wumo.svg',
    style: { textColor: '#1E4A5C', borderColor: '#5DA6C2', borderEffect: 'wave', backgroundColor: '#ECF8FC' },
  },
};

function pickWeightedWinner(candidates: Array<{ playerId: string; weight: number }>): string | null {
  const totalWeight = candidates.reduce((sum, c) => sum + Math.max(0, c.weight), 0);
  if (totalWeight <= 0) return candidates[0]?.playerId ?? null;
  let roll = Math.random() * totalWeight;
  for (const c of candidates) {
    roll -= Math.max(0, c.weight);
    if (roll < 0) return c.playerId;
  }
  return candidates[candidates.length - 1]?.playerId ?? null;
}

async function grantWorldBossCollectibleToPlayer(tx: any, playerId: string, itemId: string) {
  const itemKey = `player-items:${playerId}`;
  await tx.insert(schema.globalSettings).values({ key: itemKey, value: { [itemId]: 1 } })
    .onConflictDoUpdate({
      target: schema.globalSettings.key,
      set: {
        value: sql`jsonb_set(COALESCE(${schema.globalSettings.value}, '{}'::jsonb),
          ARRAY[${itemId}]::text[],
          to_jsonb(COALESCE((${schema.globalSettings.value}->>${itemId})::bigint, 0) + 1), true)`,
        updatedAt: new Date(),
      },
    });
}


export async function registerWorldBossCollectible(playerId: string, itemId: string) {
  const def = ALL_WORLD_BOSS_COLLECTIBLES.get(itemId);
  if (!def) throw new AppError('COLLECTIBLE_NOT_FOUND', '无效的收藏品 ' + itemId, 404);
  return withPlayerLock(playerId, async (tx) => {
    const itemKey = `player-items:${playerId}`;
    const regKey = `wb-collections:${playerId}`;
    const itemsRow = await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, itemKey));
    const regRow = await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, regKey));
    const counts = itemsRow[0]?.value && typeof itemsRow[0].value === 'object' ? { ...(itemsRow[0].value as Record<string, number>) } : {};
    const registeredList = Array.isArray(regRow[0]?.value) ? [...(regRow[0]!.value as string[])] : [];
    const registeredSet = new Set(registeredList);
    if (registeredSet.has(itemId)) {
      throw new AppError('COLLECTIBLE_ALREADY_REGISTERED', `收藏品 ${def.name} 已登记。`, 409);
    }
    const owned = Number(counts[itemId] ?? 0);
    if (owned < 1) {
      throw new AppError('COLLECTIBLE_NOT_OWNED', `尚未持有收藏品 ${def.name}，无法登记。`, 409);
    }
    if (owned - 1 > 0) {
      counts[itemId] = owned - 1;
    } else {
      delete counts[itemId];
    }
    registeredSet.add(itemId);
    const nextRegistered = [...registeredSet];
    await tx.insert(schema.globalSettings).values({ key: itemKey, value: counts })
        .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: counts, updatedAt: new Date() } });
    await tx.insert(schema.globalSettings).values({ key: regKey, value: nextRegistered })
        .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: nextRegistered, updatedAt: new Date() } });

    const bossId = itemId.split('_')[2] ?? '';
    const bossItems = WORLD_BOSS_COLLECTIBLES[bossId] ?? [];
    const registeredCount = bossItems.filter((c) => registeredSet.has(c.id)).length;
    return {
      ok: true,
      itemId,
      registeredCount,
      isTitleUnlocked: registeredCount >= 8,
    };
  });
}

function currentSlotInfo(nowMs = Date.now()) {
  const chinaMs = nowMs + CHINA_TZ_OFFSET_MS;
  const dayIndex = Math.floor(chinaMs / 86_400_000);
  const slotsForDay = (d: number) => WORLD_BOSS_PREPARE_HOURS.map((h) => d * 86_400_000 + h * 3_600_000);
  const allSlots = [...slotsForDay(dayIndex - 1), ...slotsForDay(dayIndex), ...slotsForDay(dayIndex + 1)];
  let currentSlotMs = allSlots[0]!;
  for (const slot of allSlots) {
    if (chinaMs >= slot) currentSlotMs = slot;
  }
  const nextSlotMs = allSlots.find((slot) => slot > chinaMs) ?? (dayIndex + 2) * 86_400_000 + WORLD_BOSS_PREPARE_HOURS[0]! * 3_600_000;
  const slotIndex = Math.floor(currentSlotMs / 3_600_000);
  const prepareAtMs = currentSlotMs - CHINA_TZ_OFFSET_MS;
  const battleAtMs = prepareAtMs + PREPARE_DURATION_MS;
  const escapeAtMs = battleAtMs + BATTLE_DURATION_MS;
  const hideAtMs = escapeAtMs + DISPLAY_AFTER_END_MS;
  const nextPrepareAtMs = nextSlotMs - CHINA_TZ_OFFSET_MS;
  return { slotIndex, prepareAtMs, battleAtMs, escapeAtMs, hideAtMs, nextPrepareAtMs };
}

function nextWorldBossPrepareAt(nowMs = Date.now()): string {
  const { nextPrepareAtMs } = currentSlotInfo(nowMs);
  return new Date(nextPrepareAtMs).toISOString();
}

function sessionKey(slotIndex: number) {
  return `wb-session:${slotIndex}`;
}

export async function loadOrCreateSession(nowMs = Date.now(), mutate?: (session: StoredWorldBossSession) => boolean): Promise<{ session: StoredWorldBossSession | null; nextPrepareAt: string }> {
  const info = currentSlotInfo(nowMs);
  const nextPrepareAt = new Date(info.nextPrepareAtMs).toISOString();
  if (nowMs < info.prepareAtMs || nowMs >= info.hideAtMs) {
    return { session: null, nextPrepareAt };
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '60s'`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('world-boss-session'), ${info.slotIndex})`);
    const key = sessionKey(info.slotIndex);
    const row = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, key)))[0];
    const bossIndex = Math.abs(info.slotIndex) % BOSS_ROSTER.length;
    const bossTemplate = BOSS_ROSTER[bossIndex]!;

    let dirty = false;
    let state: StoredWorldBossSession;
    if (row?.value && typeof row.value === 'object') {
      state = row.value as StoredWorldBossSession;
    } else {
      const previousKey = sessionKey(info.slotIndex - BOSS_ROSTER.length);
      const previousRow = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, previousKey)))[0];
      const previousState = previousRow?.value && typeof previousRow.value === 'object'
        ? (previousRow.value as StoredWorldBossSession)
        : null;
      const previousBoss = previousState ? BOSS_ROSTER[previousState.bossIndex] : undefined;
      const previousWeakness = previousState?.bossIndex === bossIndex
        ? previousState.weaknessStat ?? previousBoss?.weaknessStat ?? bossTemplate.weaknessStat
        : bossTemplate.weaknessStat;
      const initialState: StoredWorldBossSession = {
        id: `wb-${info.slotIndex}`,
        slotIndex: info.slotIndex,
        bossIndex,
        weaknessStat: chooseSessionWeakness(bossTemplate.defenseStat, previousWeakness),
        status: nowMs < info.battleAtMs ? 'preparing' : 'active',
        maxHealth: bossTemplate.maxHealth,
        currentHealth: bossTemplate.maxHealth,
        prepareAt: new Date(info.prepareAtMs).toISOString(),
        battleAt: new Date(info.battleAtMs).toISOString(),
        escapeAt: new Date(info.escapeAtMs).toISOString(),
        endedAt: null,
        participants: {},
      };
      const inserted = await tx.insert(schema.globalSettings).values({ key, value: initialState })
        .onConflictDoNothing().returning({ key: schema.globalSettings.key });
      if (inserted.length > 0) {
        state = initialState;
      } else {
        const concurrentRow = (await tx.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, key)))[0];
        if (concurrentRow?.value && typeof concurrentRow.value === 'object') {
          state = concurrentRow.value as StoredWorldBossSession;
        } else {
          state = initialState;
          dirty = true;
        }
      }
    }
    const boss = bossForSession(state);

    // Advance status and simulate 3-second auto-attack ticks
    if (state.status === 'preparing' && nowMs >= info.battleAtMs) {
      state.status = 'active';
      dirty = true;
    }

    if (state.status === 'active') {
      const effectiveNow = Math.min(nowMs, info.escapeAtMs);
      const pending: Array<{ p: ParticipantState; perTick: number; rawDealt: number; nextTickMs: number }> = [];
      for (const [, p] of Object.entries(state.participants)) {
        const startTick = Math.max(info.battleAtMs, p.lastTickMs || info.battleAtMs);
        const ticks = Math.floor((effectiveNow - startTick) / AUTO_ATTACK_INTERVAL_MS);
        if (ticks > 0 && state.currentHealth > 0) {
          const mult = p.selectedStat === boss.weaknessStat ? 2.0 : p.selectedStat === boss.defenseStat ? 0.5 : 1.0;
          const perTick = Math.max(100, Math.round((p.statValue * 12 + 500) * mult));
          pending.push({
            p,
            perTick,
            rawDealt: perTick * ticks,
            nextTickMs: startTick + ticks * AUTO_ATTACK_INTERVAL_MS,
          });
        }
      }
      const totalRawDealt = pending.reduce((sum, item) => sum + item.rawDealt, 0);
      if (totalRawDealt > 0 && state.currentHealth > 0) {
        const initialHp = state.currentHealth;
        const scale = totalRawDealt > initialHp ? initialHp / totalRawDealt : 1;
        let remainingHp = initialHp;
        for (const item of pending) {
          if (remainingHp <= 0) break;
          const scaled = scale < 1 ? Math.max(1, Math.floor(item.rawDealt * scale)) : item.rawDealt;
          const dealt = Math.min(remainingHp, scaled);
          item.p.damage += dealt;
          item.p.recentDamage = item.perTick;
          item.p.lastTickMs = item.nextTickMs;
          remainingHp -= dealt;
        }
        state.currentHealth = totalRawDealt >= initialHp ? 0 : remainingHp;
        dirty = true;
      }

      if (state.currentHealth <= 0) {
        state.status = 'defeated';
        state.endedAt = new Date(Math.min(nowMs, info.escapeAtMs)).toISOString();
        dirty = true;
      } else if (nowMs >= info.escapeAtMs) {
        state.status = 'escaped';
        state.endedAt = new Date(info.escapeAtMs).toISOString();
        dirty = true;
      }
    }

    // Distribute rewards and collectibles once when session ends
    if (state.status === 'defeated' || state.status === 'escaped') {
      const entries = Object.entries(state.participants).filter(([, p]) => !p.rewarded && p.damage > 0);
      if (entries.length > 0 || !state.collectibleSettled) {
        await lockPlayersTx(tx, Object.entries(state.participants).filter(([, p]) => p.damage > 0).map(([pid]) => pid));
      }
      if (entries.length > 0) {
        if (!state.rewardPlan) {
          state.rewardPlan = createWorldBossRewardPlan(state.participants, new Date(nowMs).toISOString());
          dirty = true;
        }
        for (const [pid, p] of entries) {
          const reward = state.rewardPlan.rewards[pid];
          if (!reward || !Number.isSafeInteger(reward.goldReward) || !Number.isSafeInteger(reward.fragmentReward) ||
              reward.goldReward < 125_000 || reward.goldReward > 500_000 ||
              reward.fragmentReward < 8 || reward.fragmentReward > 30) {
            throw new Error('Invalid frozen world boss reward for player ' + pid);
          }
          const { goldReward, fragmentReward } = reward;
          const credited = await tx.update(schema.players).set({
            gold: sql`${schema.players.gold} + ${goldReward}`,
            fragments: sql`${schema.players.fragments} + ${fragmentReward}`,
          }).where(eq(schema.players.id, pid)).returning({ id: schema.players.id });
          if (credited.length !== 1) throw new Error('World boss reward player not found: ' + pid);
          p.rewarded = true;
          p.goldReward = goldReward;
          p.fragmentReward = fragmentReward;
          dirty = true;
        }
      }

      if (!state.collectibleSettled) {
        if (state.status === 'defeated') {
          const candidates = Object.entries(state.participants)
            .filter(([, p]) => p.damage > 0)
            .map(([pid, p]) => ({ playerId: pid, weight: Math.max(1, Math.round(p.damage / 100_000)) }));
          const pool = WORLD_BOSS_COLLECTIBLES[boss.id] ?? [];
          const winnerId = candidates.length > 0 ? pickWeightedWinner(candidates) : null;
          const drop = pool.length > 0 && winnerId ? pool[Math.floor(Math.random() * pool.length)]! : null;
          if (winnerId && drop) {
            await grantWorldBossCollectibleToPlayer(tx, winnerId, drop.id);
            state.collectibleDrop = drop;
            state.collectibleWinnerId = winnerId;
          } else {
            state.collectibleDrop = null;
            state.collectibleWinnerId = null;
          }
        } else {
          state.collectibleDrop = null;
          state.collectibleWinnerId = null;
        }
        state.collectibleSettled = true;
        dirty = true;
      }
    }

    if (mutate?.(state)) dirty = true;

    if (dirty) {
      await tx.insert(schema.globalSettings).values({ key, value: state })
        .onConflictDoUpdate({ target: schema.globalSettings.key, set: { value: state, updatedAt: new Date() } });
    }

    return { session: state, nextPrepareAt };
  }, { isolationLevel: 'read committed' });
}

function worldBossEffectiveStats(ctx: FullPlayerContext, now = new Date()) {
  const livePersonal = collapsePlayerBuffs(ctx.playerBuffs.filter((b) => !!b.endsAt && new Date(b.endsAt) > now));
  const liveGlobal = ctx.globalBuffs.filter((b) => !!b.endsAt && new Date(b.endsAt) > now);
  const allBuffs = [...livePersonal, ...liveGlobal];
  const strengthBuffBp = allBuffs
    .filter((b) => b.buffType === 'strength')
    .reduce((sum, b) => sum + Number(b.bonusBasisPoints ?? 0), 0);
  const luckBuffBp = allBuffs
    .filter((b) => b.buffType === 'luck')
    .reduce((sum, b) => sum + Number(b.bonusBasisPoints ?? 0), 0);
  return {
    strength: Math.floor(Math.max(0, Number(ctx.stats.total.strength ?? 0)) * (10_000 + Math.max(0, strengthBuffBp)) / 10_000),
    intelligence: Number(ctx.stats.total.intelligence ?? 0),
    luck: Math.floor(Math.max(0, Number(ctx.stats.total.luck ?? 0)) * (10_000 + Math.max(0, luckBuffBp)) / 10_000),
    endurance: Number(ctx.stats.total.endurance ?? 0),
  };
}

async function formatWorldBossOverview(playerId: string, nowMs = Date.now()) {
  const [{ session, nextPrepareAt }, playerCtx] = await Promise.all([
    loadOrCreateSession(nowMs),
    loadPlayerContext(playerId),
  ]);
  const effectiveStats = worldBossEffectiveStats(playerCtx, new Date(nowMs));
  const serverTime = new Date(nowMs).toISOString();
  if (!session) {
    return { session: null, nextPrepareAt, serverTime };
  }

  const boss = bossForSession(session);
  const participantIds = Object.keys(session.participants);
  const players = participantIds.length ? await db.select().from(schema.players) : [];
  const pMap = new Map(players.map((p) => [p.id, p]));

  const sorted = Object.entries(session.participants).sort((a, b) => b[1].damage - a[1].damage);
  const totalDamage = sorted.reduce((sum, [, p]) => sum + p.damage, 0);

  const topLeaderboard = sorted.slice(0, 10).map(([pid, p], idx) => {
    const row = pMap.get(pid);
    return {
      rank: idx + 1,
      identity: {
        publicId: row?.publicId ?? 0,
        nickname: row?.nickname ?? '匿名钓手',
        guildTag: null,
        level: row?.level ?? 1,
        avatar: { id: row?.avatarId ?? 'default', name: row?.avatarId ?? 'default', imagePath: `/api/avatars/${row?.avatarId ?? 'default'}/image`, isActive: true },
        equippedTitle: null,
        nameStyle: { mode: row?.nameStyleMode ?? 'default', colors: row?.nameStyleColors ?? [], angle: row?.nameStyleAngle ?? undefined },
      },
      damage: p.damage,
      damageShare: totalDamage > 0 ? p.damage / totalDamage : 0,
      selectedStat: p.selectedStat,
      isCurrentPlayer: pid === playerId,
      isMe: pid === playerId,
    };
  });

  const me = session.participants[playerId];
  const myRankIdx = sorted.findIndex(([pid]) => pid === playerId);
  const multiplierBasisPoints = me
    ? (me.selectedStat === boss.weaknessStat ? 20_000 : me.selectedStat === boss.defenseStat ? 5_000 : 10_000)
    : 10_000;
  return {
    session: {
      id: session.id,
      status: session.status,
      prepareAt: session.prepareAt,
      battleAt: session.battleAt,
      escapeAt: session.escapeAt,
      endedAt: session.endedAt,
      reminderAt: session.prepareAt,
      maxHealth: session.maxHealth,
      currentHealth: session.currentHealth,
      participantCount: participantIds.length,
      boss,
      player: {
        selectedStat: me?.selectedStat ?? null,
        multiplierBasisPoints,
        isLocked: session.status !== 'preparing' && session.status !== 'active',
        stats: effectiveStats,
        damage: me?.damage ?? 0,
        damageShare: me && totalDamage > 0 ? me.damage / totalDamage : 0,
        rank: myRankIdx >= 0 ? myRankIdx + 1 : null,
        recentDamage: me?.recentDamage ?? 0,
        dropWeight: me && me.damage > 0 ? Math.max(1, Math.round(me.damage / 100_000)) : null,
        settlement: me?.rewarded ? {
          rewardStatus: 'paid',
          goldReward: me.goldReward ?? 0,
          fragmentReward: me.fragmentReward ?? 0,
          collectible: session.collectibleWinnerId === playerId && session.collectibleDrop ? session.collectibleDrop : null,
        } : null,
      },
      topLeaderboard,
      nearbyLeaderboard: [],
    },
    nextPrepareAt,
    serverTime,
  };
}

export async function joinWorldBossAsBot(
  playerId: string,
  preferredStats: Record<StatKey, number>,
  preferWeakness = true,
  nowMs = Date.now(),
): Promise<boolean> {
  let joined = false;
  await loadOrCreateSession(nowMs, (session) => {
    if ((session.status !== 'preparing' && session.status !== 'active') || session.participants[playerId]) return false;
    const boss = bossForSession(session);
    let stat: StatKey = boss.weaknessStat;
    if (!preferWeakness) {
      const ordered = (['strength', 'intelligence', 'luck', 'endurance'] as StatKey[])
        .filter((key) => key !== boss.defenseStat)
        .sort((a, b) => (preferredStats[b] ?? 0) - (preferredStats[a] ?? 0));
      stat = ordered[0] ?? boss.weaknessStat;
    }
    session.participants[playerId] = {
      selectedStat: stat,
      statValue: Math.max(100, Number(preferredStats[stat] ?? 100)),
      damage: 0, recentDamage: 0,
      lastTickMs: Math.max(Date.parse(session.battleAt), nowMs),
      rewarded: false,
    };
    joined = true;
    return true;
  });
  return joined;
}

export async function registerWorldBossRoutes(app: FastifyInstance) {
  app.get('/api/events/world-boss', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return formatWorldBossOverview(player.id);
  });

  app.get('/api/events/world-boss/history', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const q = (req.query ?? {}) as any;
    const limit = Math.min(50, Math.max(1, Number(q.limit ?? 20)));
    const cursorSlot = q.cursor !== undefined && q.cursor !== '' && Number.isFinite(Number(q.cursor))
      ? Number(q.cursor)
      : null;

    const rows = await db.select().from(schema.globalSettings).where(sql`${schema.globalSettings.key} LIKE 'wb-session:%'`);
    const sessions = rows
      .map((row) => row.value as StoredWorldBossSession)
      .filter((s) => s && typeof s === 'object' && (s.status === 'defeated' || s.status === 'escaped' || s.status === 'canceled'))
      .filter((s) => cursorSlot === null || Number(s.slotIndex) < cursorSlot)
      .sort((a, b) => Number(b.slotIndex) - Number(a.slotIndex));

    const page = sessions.slice(0, limit);
    const hasMore = sessions.length > limit;
    const nextCursor = hasMore && page.length > 0 ? String(page[page.length - 1]!.slotIndex) : null;

    const winnerIds = [...new Set(page.map((sess) => sess.collectibleWinnerId).filter((id): id is string => typeof id === 'string' && id.length > 0))];
    const winnerRows = winnerIds.length > 0
      ? await db.select().from(schema.players).where(inArray(schema.players.id, winnerIds))
      : [];
    const winnerMap = new Map(winnerRows.map((p) => [p.id, p]));

    const items = page.map((session) => {
      const winnerPlayer = session.collectibleWinnerId ? winnerMap.get(session.collectibleWinnerId) : undefined;
      const collectibleWinner = winnerPlayer ? {
        publicId: winnerPlayer.publicId,
        nickname: winnerPlayer.nickname,
        guildTag: null,
        level: winnerPlayer.level,
        avatar: { id: winnerPlayer.avatarId ?? 'default', name: winnerPlayer.avatarId ?? 'default', imagePath: `/api/avatars/${winnerPlayer.avatarId ?? 'default'}/image`, isActive: true },
        equippedTitle: null,
        nameStyle: { mode: winnerPlayer.nameStyleMode ?? 'default', colors: winnerPlayer.nameStyleColors ?? [], angle: winnerPlayer.nameStyleAngle ?? undefined },
      } : null;
      const boss = BOSS_ROSTER[session.bossIndex] ?? BOSS_ROSTER[0]!;
      const participants = session.participants ?? {};
      const sorted = Object.entries(participants).sort((a, b) => b[1].damage - a[1].damage);
      const me = participants[player.id];
      const rankIdx = sorted.findIndex(([pid]) => pid === player.id);
      return {
        sessionId: session.id,
        status: session.status,
        battleAt: session.battleAt,
        endedAt: session.endedAt,
        boss: {
          id: boss.id,
          name: boss.name,
          epithet: boss.epithet,
          imagePath: boss.imagePath,
        },
        selectedStat: me?.selectedStat ?? null,
        finalRank: rankIdx >= 0 && (me?.damage ?? 0) > 0 ? rankIdx + 1 : null,
        finalDamage: Number(me?.damage ?? 0),
        goldReward: Number(me?.goldReward ?? 0),
        fragmentReward: Number(me?.fragmentReward ?? 0),
        dropWeight: me && me.damage > 0 ? Math.max(1, Math.round(me.damage / 100_000)) : 0,
        collectibleDrop: session.collectibleDrop ?? null,
        collectibleWinner,
      };
    });

    return { items, nextCursor, serverTime: new Date().toISOString() };
  });

  app.get('/api/events/world-boss/collections', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const [itemsRow, regRow] = await Promise.all([
      db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `player-items:${player.id}`)),
      db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, `wb-collections:${player.id}`)),
    ]);
    const itemCounts = (itemsRow[0]?.value && typeof itemsRow[0].value === 'object' ? itemsRow[0].value : {}) as Record<string, number>;
    const registeredIds = Array.isArray(regRow[0]?.value) ? (regRow[0]!.value as string[]) : [];
    const registeredSet = new Set(registeredIds);

    const sets = BOSS_ROSTER.map((boss) => {
      const collectibles = WORLD_BOSS_COLLECTIBLES[boss.id] ?? [];
      const items = collectibles.map((c) => ({
        ...c,
        ownedQuantity: Math.max(0, Number(itemCounts[c.id] ?? 0)),
        isRegistered: registeredSet.has(c.id),
      }));
      const registeredCount = items.filter((i) => i.isRegistered).length;
      const titleDef = WORLD_BOSS_TITLES[boss.id] ?? {
        id: `world_boss_collector_${boss.id}`,
        name: `${boss.name}收藏家`,
        description: `登记${boss.name}的全部 8 件遗珍。`,
        imagePath: `/titles/world-boss-${boss.id}.svg`,
        style: { textColor: '#355A78', borderColor: '#78ACCF', borderEffect: 'wave', backgroundColor: '#EDF6FC' },
      };
      return {
        boss: {
          id: boss.id,
          name: boss.name,
          epithet: boss.epithet,
          imagePath: boss.imagePath,
        },
        registeredCount,
        items,
        isTitleUnlocked: registeredCount >= 8,
        title: titleDef,
      };
    });
    return { sets, serverTime: new Date().toISOString() };
  });

  app.post('/api/events/world-boss/collections/register', async (req, reply) => {
    const player = await requireAuth(req, reply);
    return registerWorldBossCollectible(player.id, String((req.body as any)?.itemId ?? ''));
  });

  app.post('/api/events/world-boss/selection', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const stat = z.enum(['strength', 'intelligence', 'luck', 'endurance']).parse((req.body as any)?.stat ?? 'strength');
    const nowMs = Date.now();
    const ctx = await loadPlayerContext(player.id);
    const effectiveStats = worldBossEffectiveStats(ctx, new Date(nowMs));
    const { session } = await loadOrCreateSession(nowMs, (state) => {
      if ((state.status !== 'preparing' && state.status !== 'active') || state.participants[player.id]) return false;
      state.participants[player.id] = {
        selectedStat: stat,
        statValue: Number(effectiveStats[stat] ?? 100),
        damage: 0, recentDamage: 0,
        lastTickMs: Math.max(Date.parse(state.battleAt), nowMs),
        rewarded: false,
      };
      return true;
    });
    if (!session || (session.status !== 'preparing' && session.status !== 'active')) {
      throw new AppError('WORLD_BOSS_NOT_ACTIVE', '当前不在围猎报名或战斗阶段。');
    }
    return { overview: await formatWorldBossOverview(player.id, nowMs) };
  });

  app.post('/api/events/world-boss/attack', async (req, reply) => {
    const player = await requireAuth(req, reply);
    const boss = (await db.select().from(schema.worldBosses).where(eq(schema.worldBosses.status, 'active')).limit(1))[0];
    if (!boss) throw new AppError('WORLD_BOSS_NOT_ACTIVE', '当前没有进行中的世界首领。');
    if (boss.endsAt < new Date()) throw new AppError('WORLD_BOSS_ENDED', '世界首领已经离开。');
    if (boss.currentHp <= 0) throw new AppError('WORLD_BOSS_DEFEATED', '世界首领已被击退。');
    if (player.gold < ATTACK_COST_GOLD) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
    const existing = (await db.select().from(schema.worldBossDamage).where(and(eq(schema.worldBossDamage.bossId, boss.id), eq(schema.worldBossDamage.playerId, player.id))))[0];
    const remaining = existing ? ATTACK_COOLDOWN_MS - (Date.now() - existing.updatedAt.getTime()) : 0;
    if (remaining > 0) throw new AppError('WORLD_BOSS_COOLDOWN', `钓组仍在整备，请 ${Math.ceil(remaining / 1000)} 秒后再试。`);

    const context = await loadPlayerContext(player.id);
    const stats = worldBossEffectiveStats(context);
    const base = player.level * 45 + (stats.strength + stats.intelligence + stats.luck + stats.endurance) * 2.5;
    const damage = Math.max(100, Math.round(base * (0.8 + Math.random() * 0.45)));
    await db.transaction(async (tx) => {
      // 安全修复：事务内原子扣款，防止并发攻击把金币扣成负数
      const [debited] = await tx.update(schema.players)
        .set({ gold: sql`${schema.players.gold} - ${ATTACK_COST_GOLD}` })
        .where(and(eq(schema.players.id, player.id), sql`${schema.players.gold} >= ${ATTACK_COST_GOLD}`))
        .returning({ id: schema.players.id });
      if (!debited) throw new AppError('INSUFFICIENT_GOLD', '金币不足。');
      if (existing) {
        await tx.update(schema.worldBossDamage).set({
          damage: sql`${schema.worldBossDamage.damage} + ${damage}`,
          attacks: sql`${schema.worldBossDamage.attacks} + 1`,
          updatedAt: new Date(),
        }).where(and(eq(schema.worldBossDamage.bossId, boss.id), eq(schema.worldBossDamage.playerId, player.id)));
      } else {
        await tx.insert(schema.worldBossDamage).values({ bossId: boss.id, playerId: player.id, damage, attacks: 1 });
      }
      const newHp = Math.max(0, boss.currentHp - damage);
      await tx.update(schema.worldBosses).set({
        currentHp: newHp,
        status: newHp <= 0 ? 'completed' : 'active',
      }).where(eq(schema.worldBosses.id, boss.id));
    });
    return { success: true, damage, costGold: ATTACK_COST_GOLD, remainingHp: Math.max(0, boss.currentHp - damage), defeated: boss.currentHp - damage <= 0 };
  });
}
