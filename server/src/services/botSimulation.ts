import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { LEVEL_EXP_FORMULA, RARITY_ORDER } from '../constants.js';
import { rollFishingCategory, rollFishingRarity, rollFishQuantity, ensurePlayerProbabilityOverrides } from '../config/fishingProbability.js';
import { ONLINE_GEAR_TEMPLATES, qualityStarsFor, rollGearStats } from './gearGeneration.js';
import { levelMultiplier } from './playerState.js';
import { GUILD_TOP_MEMBERS_CAP, PERSONAL_UPPER_GROUP_IDS, personalGroupForPlayer, recordWeeklyTournamentScoresTx, resolveGroupConfigs } from './tournamentScoring.js';
import { getWeatherForBiome } from './weather.js';
import { listBotCaughtFishOnMarket } from './botFishMarket.js';

const MAX_PLAYER_LEVEL = 20_000;
const BOT_EMAIL_DOMAIN = '@bot.reelax.local';
const SYSTEM_EMAIL_DOMAIN = '@system.reelax.local';
const BOT_TICK_INTERVAL_MS = 60_000;
const BOT_GROWTH_SYNC_INTERVAL_MS = 10 * 60_000;
const BOTS_PER_NORMAL_TICK = 80; // 400 bots / 80 = 5-min full cycle -> 50 casts per bot per cycle = 10 casts/min (6s/cast)
const CASTS_PER_NORMAL_CYCLE = 50;
const CASTS_PER_TOURNAMENT_TICK = 10;

type BuildProfile = 'balanced' | 'intelligence' | 'luck' | 'strength' | 'endurance';

interface BotGuildSpec {
  key: string;
  name: string;
  tag: string;
  description: string;
  announcement: string;
}

interface BotProfileSpec {
  code: string;
  nickname: string;
  guildKey: string;
  role: 'leader' | 'officer' | 'member';
  tierFactor: number;
  build: BuildProfile;
  activityRate: number;
}

const BOT_GUILDS: BotGuildSpec[] = [
  { key: 'star_sea', name: '星海垂钓社', tag: '星海', description: '沉醉星海与深潮的钓手同好会，专注冲榜与公会赛。', announcement: '每日个人赛与晚间公会赛准时集合！' },
  { key: 'abyss_rod', name: '深渊执竿团', tag: '深渊', description: '向深海与高阶海域进发的硬核垂钓团，欢迎交流配装。', announcement: '全员保持在线挂机，世界首领刷新第一时间集火！' },
  { key: 'chill_fish', name: '悠闲摸鱼会', tag: '摸鱼', description: '慢节奏钓鱼养老公会，随缘出货，快乐摸鱼。', announcement: '佛系钓鱼，周赛与公会赛量力而行~' },
  { key: 'tide_watch', name: '潮汐守望者', tag: '潮汐', description: '追踪每一次奥秘潮涌与金风天气的资深钓队。', announcement: '金风和奥秘潮记得切好高运配装。' },
  { key: 'coral_court', name: '绯红珊瑚庭', tag: '珊瑚', description: '专注收藏品与高阶装备养成的温暖公会。', announcement: '公会图腾已拉满，欢迎大家一起冲级！' },
  { key: 'mist_harbor', name: '雾港渔歌', tag: '雾港', description: '从月落溪谷一路航行到星渊圣海的老牌渔会。', announcement: '每晚八点公会赛准时开船。' },
  { key: 'thunder_bay', name: '雷痕破浪社', tag: '雷痕', description: '追求极限爆率与满强化神装的竞技型公会。', announcement: '全员周赛冲前十，冲冲冲！' },
  { key: 'moon_lake', name: '月影垂纶阁', tag: '月影', description: '安静挂机、偶尔闲聊的夜猫子垂钓小窝。', announcement: '夜钓党集合，挂满一整晚。' },
  { key: 'whale_song', name: '鲸落听涛盟', tag: '鲸落', description: '以天穹鲸海为目标的远洋垂钓联盟。', announcement: '图腾和地图增益按需开启。' },
  { key: 'ember_reef', name: '永烬熔礁会', tag: '熔礁', description: '深耕永烬炉海与炉岩碳刷本的高阶团体。', announcement: '记得留好奥秘宝箱保底进度。' },
  { key: 'frost_sail', name: '极昼冰帆', tag: '冰帆', description: '来自极昼冰湾的稳健派钓手集结地。', announcement: '稳扎稳打，每日任务别忘领。' },
  { key: 'jade_tide', name: '翡翠洪流', tag: '翡翠', description: '活跃度极高的综合休闲竞技公会。', announcement: '组队船满员发车，优先经验图！' },
  { key: 'arcane_lamp', name: '奥术灯塔社', tag: '灯塔', description: '热衷点亮灯塔与神器收集的探索者公会。', announcement: '灯塔加成记得续上。' },
  { key: 'golden_wind', name: '金风顺水帮', tag: '金风', description: '专注直接金币收益与市场套利的商钓公会。', announcement: '金风天气全员切高智高耐装。' },
  { key: 'cloud_pier', name: '云汐长堤', tag: '云汐', description: '轻松友好的上班族挂机摸鱼联盟。', announcement: '上班摸鱼两不误，快乐垂钓。' },
  { key: 'mirror_sea', name: '时镜回廊', tag: '时镜', description: '研究概率公式与转生天赋的硬核数据党。', announcement: '新赛季周赛全员冲刺！' },
  { key: 'night_float', name: '夜泊浮标', tag: '夜泊', description: '三五好友组建的温馨垂钓俱乐部。', announcement: '不卷不肝，开心就好。' },
  { key: 'crimson_fin', name: '赤鳞战旗', tag: '赤鳞', description: '主打公会赛排名的热血竞技公会。', announcement: '今晚公会赛目标前三！' },
  { key: 'silent_bell', name: '沉钟古港团', tag: '沉钟', description: '扎根沉钟古港的老练渔夫们。', announcement: '世界 Boss 准点集合别掉队。' },
  { key: 'dream_angler', name: '梦泽钓叟会', tag: '梦泽', description: '追求全图鉴满专精的成就党公会。', announcement: '今天也要出奥秘鱼！' },
];

// Deterministic realistic name generator: 400 unique, natural-looking player nicknames
const PRESET_NICKNAMES: string[] = [
  '雾凇钓客', '汐月浮标', '沧澜老渔', '星屑沉竿', '清流听风', '晚潮归舟',
  '渊潮行者', '赤鲸破浪', '暗礁守夜', '惊涛钓影', '寒渊孤舟', '霜鳞猎手',
  '摸鱼小能手', '河畔打盹', '半日闲钓', '清茶一竿', '云端甩线', '竹影浮沉',
];

const CN_PREFIX = [
  '清风', '落日', '星河', '南风', '北辰', '沧海', '浮光', '浅夏', '微凉', '初雪',
  '青衫', '白鹭', '孤帆', '暮雪', '晨曦', '月下', '松间', '竹溪', '烟雨', '流云',
  '霜华', '赤潮', '玄霜', '碧波', '银鳞', '金风', '翠微', '明月', '长河', '归鸿',
  '拾光', '听海', '观澜', '临渊', '踏浪', '逐月', '望舒', '凌波', '破晓', '沉星',
  '阿泽', '阿宇', '小满', '芒种', '白露', '霜降', '谷雨', '惊蛰', '立夏', '秋分',
  '林深', '江晚', '陆沉', '苏白', '叶落', '花影', '山岚', '水墨', '风吟', '雪霁',
];

const CN_SUFFIX = [
  '钓手', '渔夫', '散人', '游侠', '居士', '先生', '少年', '大叔', '小鱼', '锦鲤',
  '浮标', '长竿', '轻舟', '归客', '过客', '行舟', '听涛', '看海', '摸鱼', '甩竿',
  '不空军', '必出货', '想睡觉', '爱喝茶', '慢慢来', '随缘钓', '冲榜中', '挂机佬', '欧皇', '非酋',
];

const EN_HANDLES = [
  'Kaito', 'Sora', 'Momo', 'Luka', 'Neko', 'Zero', 'Nova', 'Aoi', 'Riku', 'Yuki',
  'Vesper', 'Orion', 'Ciel', 'Ren', 'Haru', 'Taro', 'Kuro', 'Shiro', 'Mina', 'Eren',
  'Alex', 'Chris', 'Kevin', 'Jason', 'Leo', 'Max', 'Ryan', 'Eric', 'Sam', 'Tom',
  'Faye', 'Luna', 'Iris', 'Aria', 'Chloe', 'Zoe', 'Nora', 'Ruby', 'Jade', 'Echo',
  'Drift', 'Tide', 'Wave', 'Reef', 'Kelp', 'Coral', 'Abyss', 'Gale', 'Frost', 'Spark',
  'Lin', 'Chen', 'Zhou', 'Tang', 'Shen', 'Qin', 'Song', 'Han', 'Wei', 'Zhao',
];

const EN_TAGS = ['', '77', '99', '07', '23', '66', '88', '_gg', '_fish', 'Pro', 'Jr', 'X', 'Ace', 'Go', 'Max', 'Sky'];

function buildBotProfiles(): BotProfileSpec[] {
  const profiles: BotProfileSpec[] = [];
  const usedNames = new Set<string>();
  const builds: BuildProfile[] = ['intelligence', 'luck', 'strength', 'balanced', 'endurance'];

  const pickUniqueName = (index: number): string => {
    if (index < PRESET_NICKNAMES.length) {
      const name = PRESET_NICKNAMES[index]!;
      usedNames.add(name);
      return name;
    }
    // Mix ~65% natural Chinese nicknames and ~35% English/mixed nicknames
    let attempt = index;
    for (let tries = 0; tries < 200; tries++) {
      let candidate = '';
      if ((attempt + tries) % 3 === 0) {
        const base = EN_HANDLES[(attempt * 7 + tries * 3) % EN_HANDLES.length]!;
        const tag = EN_TAGS[(Math.floor(attempt / 5) + tries) % EN_TAGS.length]!;
        candidate = `${base}${tag}`;
      } else {
        const pre = CN_PREFIX[(attempt * 11 + tries * 5) % CN_PREFIX.length]!;
        const suf = CN_SUFFIX[(attempt * 13 + tries * 7) % CN_SUFFIX.length]!;
        candidate = `${pre}${suf}`;
      }
      if (candidate.length <= 20 && !usedNames.has(candidate)) {
        usedNames.add(candidate);
        return candidate;
      }
      attempt += 1;
    }
    const fallback = `钓友${1000 + index}`;
    usedNames.add(fallback);
    return fallback;
  };

  // 20 guilds * 20 members = 400 bots
  // Preserve bot01..bot18 codes & guilds for seamless upgrade from the initial 18 bots
  const initialGuildOrder = ['star_sea', 'abyss_rod', 'chill_fish'];
  for (let i = 0; i < 400; i++) {
    let guildKey: string;
    let memberSlot: number;
    if (i < 18) {
      guildKey = initialGuildOrder[Math.floor(i / 6)]!;
      memberSlot = i % 6;
    } else {
      // Distribute remaining 382 bots so every guild reaches exactly 20 members
      // Guilds 0..2 need 14 more each (42 bots: i=18..59), guilds 3..19 need 20 each (340 bots: i=60..399)
      if (i < 60) {
        const rem = i - 18;
        guildKey = initialGuildOrder[Math.floor(rem / 14)]!;
        memberSlot = 6 + (rem % 14);
      } else {
        const rem = i - 60;
        const gIdx = 3 + Math.floor(rem / 20);
        guildKey = BOT_GUILDS[gIdx]!.key;
        memberSlot = rem % 20;
      }
    }

    const role: 'leader' | 'officer' | 'member' = memberSlot === 0 ? 'leader' : memberSlot <= 2 ? 'officer' : 'member';
    // Natural tier curve across each guild's 20 members (top 2 competitive, mid bulk, some newcomers for rookie/wave groups)
    const tierCurve = [
      0.88, 0.84, 0.80, 0.76, 0.72,
      0.68, 0.64, 0.60, 0.56, 0.52,
      0.48, 0.44, 0.40, 0.35, 0.30,
      0.25, 0.20, 0.15, 0.10, 0.05,
    ];
    const guildVariance = 0.95 + ((BOT_GUILDS.findIndex((g) => g.key === guildKey) * 17) % 8) * 0.01; // 0.95..1.02
    const tierFactor = Number(Math.max(0.03, Math.min(0.90, (tierCurve[memberSlot] ?? 0.5) * guildVariance)).toFixed(3));
    const code = i < 99 ? `bot${String(i + 1).padStart(2, '0')}` : `bot${i + 1}`;
    const build = builds[(i * 3 + memberSlot) % builds.length]!;
    const activityRate = Math.max(0.55, Math.min(0.95, 0.6 + tierFactor * 0.32));

    profiles.push({
      code,
      nickname: pickUniqueName(i),
      guildKey,
      role,
      tierFactor,
      build,
      activityRate,
    });
  }
  return profiles;
}

const BOT_PROFILES: BotProfileSpec[] = buildBotProfiles();

const BUILD_RATIOS: Record<BuildProfile, { strength: number; intelligence: number; luck: number; endurance: number }> = {
  balanced: { strength: 0.25, intelligence: 0.35, luck: 0.30, endurance: 0.10 },
  intelligence: { strength: 0.12, intelligence: 0.58, luck: 0.22, endurance: 0.08 },
  luck: { strength: 0.15, intelligence: 0.25, luck: 0.52, endurance: 0.08 },
  strength: { strength: 0.50, intelligence: 0.22, luck: 0.20, endurance: 0.08 },
  endurance: { strength: 0.18, intelligence: 0.30, luck: 0.22, endurance: 0.30 },
};

function chinaDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const china = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${china.getUTCFullYear()}-${p(china.getUTCMonth() + 1)}-${p(china.getUTCDate())}`;
}

function groupForLevel(level: number): string {
  if (level < 50) return 'rookie';
  if (level < 500) return 'wave';
  return 'tide';
}

function rarityExpMult(rarity: string): number {
  const map: Record<string, number> = {
    common: 1.05, uncommon: 1.15, fine: 1.3, rare: 1.5, epic: 1.8,
    legendary: 2.2, mythic: 2.8, exotic: 3.6, arcane: 5.0,
  };
  return map[rarity] ?? 1.05;
}

function allocateBaseStats(level: number, build: BuildProfile) {
  const totalPoints = Math.floor(Math.max(0, (Math.max(1, Math.floor(level)) - 1) * 3) * 0.82);
  const ratio = BUILD_RATIOS[build];
  const strength = Math.floor(totalPoints * ratio.strength);
  const intelligence = Math.floor(totalPoints * ratio.intelligence);
  const luck = Math.floor(totalPoints * ratio.luck);
  const used = strength + intelligence + luck;
  const endurance = 100 + Math.max(0, totalPoints - used);
  return { strength, intelligence, luck, endurance };
}

function gearRarityForLevel(level: number): string {
  if (level >= 4000) return 'mythic';
  if (level >= 2500) return 'legendary';
  if (level >= 1500) return 'epic';
  if (level >= 700) return 'rare';
  if (level >= 250) return 'fine';
  return 'uncommon';
}

function gearUpgradeForLevel(level: number): number {
  if (level >= 4000) return 6;
  if (level >= 2500) return 5;
  if (level >= 1500) return 4;
  if (level >= 700) return 2;
  return 1;
}

function pickBaitForLevel(level: number, allBaits: (typeof schema.baits.$inferSelect)[]): typeof schema.baits.$inferSelect | null {
  const sorted = [...allBaits].sort((a, b) => a.orderIndex - b.orderIndex);
  if (!sorted.length) return null;
  if (level >= 1500) return sorted[Math.min(sorted.length - 1, 5)] ?? sorted[sorted.length - 1];
  if (level >= 800) return sorted[Math.min(sorted.length - 1, 4)] ?? sorted[sorted.length - 1];
  if (level >= 350) return sorted[Math.min(sorted.length - 1, 3)] ?? sorted[sorted.length - 1];
  if (level >= 120) return sorted[Math.min(sorted.length - 1, 2)] ?? sorted[sorted.length - 1];
  return sorted[Math.min(sorted.length - 1, 1)] ?? sorted[0];
}

function pickRodForLevel(level: number, build: BuildProfile, allRods: (typeof schema.rods.$inferSelect)[]) {
  const eligible = allRods.filter((r) => r.requiredLevel <= level);
  if (!eligible.length) return allRods[0] ?? null;
  const preferredStat = build === 'balanced' ? 'intelligence' : build;
  const matching = eligible
    .filter((r) => Number((r.statPerLevel as Record<string, number> | null)?.[preferredStat] ?? 0) > 0)
    .sort((a, b) => b.requiredLevel - a.requiredLevel || b.orderIndex - a.orderIndex);
  if (matching[0]) return matching[0];
  return eligible.sort((a, b) => b.requiredLevel - a.requiredLevel)[0] ?? null;
}

async function computeMainstreamBenchmark(): Promise<{ anchorLevel: number; medianLevel: number; topLevel: number; maxBotLevel: number }> {
  const rows = await db.select({
    level: schema.players.level,
    totalCasts: schema.players.totalCasts,
    email: schema.accounts.email,
  })
    .from(schema.players)
    .innerJoin(schema.accounts, eq(schema.players.accountId, schema.accounts.id));

  const realLevels = rows
    .filter((r) => !r.email.endsWith(BOT_EMAIL_DOMAIN) && !r.email.endsWith(SYSTEM_EMAIL_DOMAIN) && Number(r.totalCasts ?? 0) > 0 && Number(r.level ?? 1) < 50_000)
    .map((r) => Number(r.level ?? 1))
    .sort((a, b) => a - b);

  if (!realLevels.length) {
    return { anchorLevel: 1, medianLevel: 1, topLevel: 1, maxBotLevel: 1 };
  }
  const pct = (p: number) => realLevels[Math.min(realLevels.length - 1, Math.floor((realLevels.length - 1) * p))]!;
  const medianLevel = pct(0.5);
  const p75 = pct(0.75);
  const topLevel = realLevels[realLevels.length - 1]!;
  const maxBotLevel = Math.max(1, Math.floor(topLevel * 0.85));
  const anchorLevel = Math.max(1, Math.min(maxBotLevel, Math.round(medianLevel * 0.50 + p75 * 0.50)));
  return { anchorLevel, medianLevel, topLevel, maxBotLevel };
}

interface BotRuntimeEntry {
  playerId: string;
  spec: BotProfileSpec;
  guildId: string | null;
  targetLevel: number;
  approxStats: { strength: number; intelligence: number; luck: number; endurance: number };
}

async function syncBotPopulation(initialBootstrap = false): Promise<Map<string, BotRuntimeEntry>> {
  const [benchmark, allAvatars, allBiomes, allRods, allBaits, allTemplates, existingAccounts, existingPlayers, existingGuilds, realUnlockedRows] = await Promise.all([
    computeMainstreamBenchmark(),
    db.select().from(schema.avatars).orderBy(asc(schema.avatars.orderIndex)),
    db.select().from(schema.biomes).orderBy(asc(schema.biomes.orderIndex)),
    db.select().from(schema.rods).orderBy(asc(schema.rods.orderIndex)),
    db.select().from(schema.baits).orderBy(asc(schema.baits.orderIndex)),
    db.select().from(schema.gearTemplates),
    db.select().from(schema.accounts).where(sql`${schema.accounts.email} LIKE ${'%' + BOT_EMAIL_DOMAIN}`),
    db.select().from(schema.players),
    db.select().from(schema.guilds),
    db.select({ biomeId: schema.playerBiomes.biomeId })
      .from(schema.playerBiomes)
      .innerJoin(schema.players, eq(schema.players.id, schema.playerBiomes.playerId))
      .innerJoin(schema.accounts, eq(schema.accounts.id, schema.players.accountId))
      .where(and(
        eq(schema.playerBiomes.isUnlocked, true),
        sql`${schema.accounts.email} NOT LIKE ${'%' + BOT_EMAIL_DOMAIN}`,
        sql`${schema.accounts.email} NOT LIKE ${'%' + SYSTEM_EMAIL_DOMAIN}`,
      )),
  ]);

  const realUnlockedBiomeIds = new Set<string>(['b_001', ...realUnlockedRows.map((r) => r.biomeId)]);
  const realUnlockedBiomes = allBiomes.filter((b) => realUnlockedBiomeIds.has(b.id));

  const avatarIds = allAvatars.length ? allAvatars.map((a) => a.id) : ['moonfall-scout'];
  const accountByEmail = new Map(existingAccounts.map((a) => [a.email, a]));
  const playerByAccount = new Map(existingPlayers.map((p) => [p.accountId, p]));
  let nextPublicId = existingPlayers.reduce((max, p) => Math.max(max, Number(p.publicId ?? 10000)), 10000);

  const botMap = new Map<string, BotRuntimeEntry>();
  const newBotIds: string[] = [];

  // 1. Create missing accounts in batch
  const missingEmails = BOT_PROFILES
    .map((s) => `${s.code}${BOT_EMAIL_DOMAIN}`)
    .filter((email) => !accountByEmail.has(email));
  if (missingEmails.length > 0) {
    for (let i = 0; i < missingEmails.length; i += 100) {
      const chunk = missingEmails.slice(i, i + 100);
      const inserted = await db.insert(schema.accounts).values(
        chunk.map((email) => ({ email, passwordHash: '!bot-disabled!' })),
      ).onConflictDoNothing().returning();
      for (const acc of inserted) accountByEmail.set(acc.email, acc);
    }
  }

  // 2. Create or update all 400 bot players
  const playersToInsert: Array<typeof schema.players.$inferInsert> = [];
  const playerStatsToInsert: Array<{ playerId: string; onlineCasts: number; offlineCasts: number }> = [];
  const pendingPlayers: Array<{ idx: number; spec: BotProfileSpec; accountId: string; targetLevel: number }> = [];

  for (let idx = 0; idx < BOT_PROFILES.length; idx++) {
    const spec = BOT_PROFILES[idx]!;
    const email = `${spec.code}${BOT_EMAIL_DOMAIN}`;
    const account = accountByEmail.get(email);
    if (!account) continue;

    const targetLevel = Math.min(MAX_PLAYER_LEVEL, benchmark.maxBotLevel, Math.max(1, Math.round(benchmark.anchorLevel * spec.tierFactor)));
    const maxBiomeCount = Math.max(1, Math.min(realUnlockedBiomes.length, Math.ceil(realUnlockedBiomes.length * Math.min(1, spec.tierFactor / 0.85))));
    const allowedBiomes = realUnlockedBiomes.slice(0, maxBiomeCount).filter((b) => b.id === 'b_001' || b.requiredLevel <= targetLevel);
    const existing = playerByAccount.get(account.id);
    if (!existing) {
      nextPublicId += 1;
      const baseStats = allocateBaseStats(targetLevel, spec.build);
      const unlockedBiomes = allowedBiomes;
      const topBiome = unlockedBiomes[unlockedBiomes.length - 1] ?? allBiomes[0];
      const rod = pickRodForLevel(targetLevel, spec.build, allRods);
      const bait = pickBaitForLevel(targetLevel, allBaits);
      const initialCasts = Math.max(300, Math.round(targetLevel * (40 + Math.random() * 35)));
      const initialFish = Math.round(initialCasts * (1.2 + Math.random() * 0.5));
      const initialGold = Math.round(targetLevel * (750 + Math.random() * 600));
      const initialRelics = Math.round(targetLevel * (1.4 + Math.random() * 1.4));

      playersToInsert.push({
        accountId: account.id,
        publicId: nextPublicId,
        nickname: spec.nickname,
        level: targetLevel,
        experience: 0,
        gold: initialGold,
        relics: initialRelics,
        fragments: Math.round(targetLevel * 0.08),
        unspentStatPoints: 0,
        currentBiomeId: topBiome?.id ?? 'b_001',
        equippedRodId: rod?.id ?? 'novice_rod',
        selectedBaitId: bait?.id ?? 'bait_basic',
        avatarId: avatarIds[(idx * 3 + 2) % avatarIds.length] ?? 'moonfall-scout',
        baseStrength: baseStats.strength,
        baseIntelligence: baseStats.intelligence,
        baseLuck: baseStats.luck,
        baseEndurance: baseStats.endurance,
        totalCasts: initialCasts,
        totalFishCaught: initialFish,
        npcFishSoldQuantity: Math.round(initialFish * 0.7),
        npcFishSoldGold: Math.round(initialGold * 1.8),
      });
      pendingPlayers.push({ idx, spec, accountId: account.id, targetLevel });
    } else {
      let nextLevel = existing.level;
      if (existing.level > targetLevel) {
        nextLevel = targetLevel;
      } else if (targetLevel > existing.level) {
        const delta = targetLevel - existing.level;
        const step = initialBootstrap ? delta : Math.max(3, Math.ceil(delta * 0.35));
        nextLevel = Math.min(targetLevel, existing.level + step);
      }
      const baseStats = allocateBaseStats(nextLevel, spec.build);
      const rod = pickRodForLevel(nextLevel, spec.build, allRods);
      const bait = pickBaitForLevel(nextLevel, allBaits);
      const minGold = nextLevel <= 1 ? 0 : Math.round(nextLevel * 600);
      const statsOutOfSync =
        existing.baseStrength !== baseStats.strength ||
        existing.baseIntelligence !== baseStats.intelligence ||
        existing.baseLuck !== baseStats.luck ||
        existing.baseEndurance !== baseStats.endurance;
      const existingAllowedBiomes = realUnlockedBiomes
        .slice(0, maxBiomeCount)
        .filter((b) => b.id === 'b_001' || b.requiredLevel <= nextLevel);
      const allowedBiomeSet = new Set(existingAllowedBiomes.map((b) => b.id));
      const safeBiomeId = allowedBiomeSet.has(existing.currentBiomeId)
        ? existing.currentBiomeId
        : (existingAllowedBiomes[existingAllowedBiomes.length - 1]?.id ?? 'b_001');
      if (
        nextLevel !== existing.level ||
        statsOutOfSync ||
        existing.equippedRodId !== (rod?.id ?? existing.equippedRodId) ||
        existing.currentBiomeId !== safeBiomeId ||
        Number(existing.gold) < minGold
      ) {
        await db.update(schema.players).set({
          level: nextLevel,
          experience: nextLevel < existing.level ? 0 : existing.experience,
          currentBiomeId: safeBiomeId,
          baseStrength: baseStats.strength,
          baseIntelligence: baseStats.intelligence,
          baseLuck: baseStats.luck,
          baseEndurance: baseStats.endurance,
          equippedRodId: rod?.id ?? existing.equippedRodId,
          selectedBaitId: bait?.id ?? existing.selectedBaitId,
          gold: Math.max(Number(existing.gold), minGold),
        }).where(eq(schema.players.id, existing.id));
      }
      const approxBoost = Math.round(nextLevel * 0.25);
      botMap.set(spec.code, {
        playerId: existing.id,
        spec,
        guildId: null,
        targetLevel,
        approxStats: {
          strength: baseStats.strength + approxBoost,
          intelligence: baseStats.intelligence + approxBoost,
          luck: baseStats.luck + approxBoost,
          endurance: baseStats.endurance + approxBoost,
        },
      });
    }
  }

  // Batch insert new players
  if (playersToInsert.length > 0) {
    for (let i = 0; i < playersToInsert.length; i += 100) {
      const chunk = playersToInsert.slice(i, i + 100);
      const inserted = await db.insert(schema.players).values(chunk).onConflictDoNothing().returning();
      for (const p of inserted) {
        playerByAccount.set(p.accountId, p);
        newBotIds.push(p.id);
        playerStatsToInsert.push({
          playerId: p.id,
          onlineCasts: Math.round(Number(p.totalCasts) * 0.75),
          offlineCasts: Math.round(Number(p.totalCasts) * 0.25),
        });
      }
    }
    if (playerStatsToInsert.length > 0) {
      for (let i = 0; i < playerStatsToInsert.length; i += 100) {
        await db.insert(schema.playerStats).values(playerStatsToInsert.slice(i, i + 100)).onConflictDoNothing();
      }
    }
    for (const item of pendingPlayers) {
      const p = playerByAccount.get(item.accountId);
      if (!p) continue;
      const baseStats = allocateBaseStats(p.level, item.spec.build);
      const approxBoost = Math.round(p.level * 0.25);
      botMap.set(item.spec.code, {
        playerId: p.id,
        spec: item.spec,
        guildId: null,
        targetLevel: item.targetLevel,
        approxStats: {
          strength: baseStats.strength + approxBoost,
          intelligence: baseStats.intelligence + approxBoost,
          luck: baseStats.luck + approxBoost,
          endurance: baseStats.endurance + approxBoost,
        },
      });
    }
  }

  // 3. Batch unlock biomes & rods & starter gear for all bots
  const allBotPlayerIds = [...botMap.values()].map((b) => b.playerId);
  const botPlayerRows = allBotPlayerIds.length
    ? await db.select().from(schema.players).where(inArray(schema.players.id, allBotPlayerIds))
    : [];
  const botPlayerById = new Map(botPlayerRows.map((p) => [p.id, p]));

  const existingBotBiomes = allBotPlayerIds.length
    ? await db.select({
        playerId: schema.playerBiomes.playerId,
        biomeId: schema.playerBiomes.biomeId,
        isUnlocked: schema.playerBiomes.isUnlocked,
      }).from(schema.playerBiomes).where(inArray(schema.playerBiomes.playerId, allBotPlayerIds))
    : [];
  const existingUnlockedByBot = new Map<string, Set<string>>();
  for (const eb of existingBotBiomes) {
    if (!eb.isUnlocked) continue;
    let set = existingUnlockedByBot.get(eb.playerId);
    if (!set) {
      set = new Set<string>();
      existingUnlockedByBot.set(eb.playerId, set);
    }
    set.add(eb.biomeId);
  }

  const biomeInserts: Array<typeof schema.playerBiomes.$inferInsert> = [];
  const biomesToRelock: Array<{ playerId: string; biomeId: string }> = [];
  const rodInserts: Array<typeof schema.playerRods.$inferInsert> = [];
  for (const [, info] of botMap) {
    const p = botPlayerById.get(info.playerId);
    if (!p) continue;
    const maxBiomeCount = Math.max(1, Math.min(realUnlockedBiomes.length, Math.ceil(realUnlockedBiomes.length * Math.min(1, info.spec.tierFactor / 0.85))));
    const allowedBiomes = realUnlockedBiomes
      .slice(0, maxBiomeCount)
      .filter((b) => b.id === 'b_001' || b.requiredLevel <= p.level);
    const allowedIds = new Set(allowedBiomes.map((b) => b.id));
    allowedIds.add('b_001');
    const masteryLevel = Math.min(5, Math.floor(p.level / 500));
    const masteryBp = masteryLevel * 600;
    for (const b of allowedBiomes) {
      biomeInserts.push({
        playerId: p.id,
        biomeId: b.id,
        isUnlocked: true,
        masteryLevel,
        xpBonusBasisPoints: masteryBp,
        directGoldBonusBasisPoints: masteryBp,
      });
    }
    const prevUnlocked = existingUnlockedByBot.get(p.id);
    if (prevUnlocked) {
      for (const bid of prevUnlocked) {
        if (!allowedIds.has(bid)) {
          biomesToRelock.push({ playerId: p.id, biomeId: bid });
        }
      }
    }
    const rod = allRods.find((r) => r.id === p.equippedRodId) ?? allRods[0];
    if (rod) {
      rodInserts.push({
        playerId: p.id,
        rodId: rod.id,
        level: Math.max(1, Math.min(rod.maxLevel, Math.floor(p.level / 12))),
        isOwned: true,
      });
    }
  }
  for (let i = 0; i < biomeInserts.length; i += 250) {
    await db.insert(schema.playerBiomes).values(biomeInserts.slice(i, i + 250)).onConflictDoUpdate({
      target: [schema.playerBiomes.playerId, schema.playerBiomes.biomeId],
      set: {
        isUnlocked: sql`excluded.is_unlocked`,
        masteryLevel: sql`excluded.mastery_level`,
        xpBonusBasisPoints: sql`excluded.xp_bonus_basis_points`,
        directGoldBonusBasisPoints: sql`excluded.direct_gold_basis_points`,
      },
    });
  }
  for (const relock of biomesToRelock) {
    await db.update(schema.playerBiomes).set({ isUnlocked: false }).where(and(
      eq(schema.playerBiomes.playerId, relock.playerId),
      eq(schema.playerBiomes.biomeId, relock.biomeId),
    ));
  }
  for (let i = 0; i < rodInserts.length; i += 200) {
    await db.insert(schema.playerRods).values(rodInserts.slice(i, i + 200)).onConflictDoUpdate({
      target: [schema.playerRods.playerId, schema.playerRods.rodId],
      set: {
        level: sql`excluded.level`,
        isOwned: true,
      },
    });
  }

  // Cap existing equipped gear rarity/upgrade for rebalanced bots
  if (allBotPlayerIds.length > 0) {
    const existingBotGear = await db.select().from(schema.gearItems).where(and(
      inArray(schema.gearItems.ownerId, allBotPlayerIds),
      eq(schema.gearItems.isEquipped, true),
    ));
    for (const g of existingBotGear) {
      const bp = botPlayerById.get(g.ownerId);
      if (!bp) continue;
      const desiredRarity = gearRarityForLevel(bp.level);
      const desiredUpgrade = gearUpgradeForLevel(bp.level);
      const curRarIdx = RARITY_ORDER.indexOf(g.rarity as (typeof RARITY_ORDER)[number]);
      const desRarIdx = RARITY_ORDER.indexOf(desiredRarity as (typeof RARITY_ORDER)[number]);
      if (curRarIdx > desRarIdx) {
        await db.update(schema.gearItems).set({
          rarity: desiredRarity,
          baseStats: rollGearStats(g.templateId, g.quality, desiredRarity),
          upgradeLevel: desiredUpgrade,
        }).where(eq(schema.gearItems.id, g.id));
      } else if (g.upgradeLevel > desiredUpgrade) {
        await db.update(schema.gearItems).set({
          upgradeLevel: desiredUpgrade,
        }).where(eq(schema.gearItems.id, g.id));
      }
    }
  }

  // Batch create equipped gear for newly created bots
  if (newBotIds.length > 0) {
    const targetSlots = ['head', 'chest', 'legs', 'boots', 'gloves', 'ring', 'amulet', 'charm'];
    const gearInserts: Array<typeof schema.gearItems.$inferInsert> = [];
    for (const pid of newBotIds) {
      const p = botPlayerById.get(pid);
      if (!p) continue;
      const desiredRarity = gearRarityForLevel(p.level);
      const desiredUpgrade = gearUpgradeForLevel(p.level);
      for (const slot of targetSlots) {
        const tpl = allTemplates.find((t) => t.slot === slot) ?? ONLINE_GEAR_TEMPLATES.find((t) => t.slot === slot);
        if (!tpl) continue;
        const quality = 65 + Math.floor(Math.random() * 31);
        gearInserts.push({
          ownerId: pid,
          templateId: tpl.id,
          name: tpl.name,
          slot,
          rarity: desiredRarity,
          quality,
          qualityStars: qualityStarsFor(quality),
          baseStats: rollGearStats(tpl.id, quality, desiredRarity),
          upgradeLevel: desiredUpgrade,
          isEquipped: true,
          equippedSlot: slot === 'ring' ? 'ring_1' : slot,
        });
      }
    }
    for (let i = 0; i < gearInserts.length; i += 250) {
      await db.insert(schema.gearItems).values(gearInserts.slice(i, i + 250));
    }
  }

  // 4. Ensure all 20 bot guilds & memberships exist
  const guildByName = new Map(existingGuilds.map((g) => [g.name, g]));
  const guildIdByKey = new Map<string, string>();
  const targetGuildLevel = Math.max(1, Math.min(200, Math.floor(benchmark.anchorLevel / 20)));

  for (let gIdx = 0; gIdx < BOT_GUILDS.length; gIdx++) {
    const gSpec = BOT_GUILDS[gIdx]!;
    const leaderSpec = BOT_PROFILES.find((b) => b.guildKey === gSpec.key && b.role === 'leader')!;
    const leaderInfo = botMap.get(leaderSpec.code);
    if (!leaderInfo) continue;

    let guild = guildByName.get(gSpec.name);
    const guildLevel = Math.max(1, targetGuildLevel - (gIdx % 5) * 2);
    if (!guild) {
      [guild] = await db.insert(schema.guilds).values({
        name: gSpec.name,
        tag: gSpec.tag,
        publicDescription: gSpec.description,
        announcement: gSpec.announcement,
        level: guildLevel,
        experience: guildLevel * 1000,
        taxRatePercent: 5,
        recruitmentMode: 'closed',
        minimumApplicationLevel: 99999,
        treasuryGold: guildLevel * 500_000,
        leaderId: leaderInfo.playerId,
      }).returning();

      const totemLevel = Math.max(1, Math.min(50, Math.floor(guildLevel / 3)));
      for (const totemType of ['experience', 'strength', 'luck'] as const) {
        await db.insert(schema.guildTotems).values({
          guildId: guild.id,
          type: totemType,
          level: totemLevel,
        }).onConflictDoNothing();
      }
    } else if (guild.level < guildLevel) {
      await db.update(schema.guilds)
        .set({ level: guildLevel, experience: Math.max(Number(guild.experience), guildLevel * 1000) })
        .where(eq(schema.guilds.id, guild.id));
    }
    guildIdByKey.set(gSpec.key, guild.id);
  }

  const memberInserts: Array<typeof schema.guildMembers.$inferInsert> = [];
  for (const [, info] of botMap) {
    const guildId = guildIdByKey.get(info.spec.guildKey) ?? null;
    info.guildId = guildId;
    if (guildId) {
      memberInserts.push({
        guildId,
        playerId: info.playerId,
        role: info.spec.role,
        totalDonatedGold: Math.round(benchmark.anchorLevel * 500 * info.spec.tierFactor),
      });
    }
  }
  for (let i = 0; i < memberInserts.length; i += 200) {
    await db.insert(schema.guildMembers).values(memberInserts.slice(i, i + 200)).onConflictDoNothing();
  }

  return botMap;
}

async function registerBotsForCompetitions(botMap: Map<string, BotRuntimeEntry>) {
  const now = new Date();
  const botPlayerIds = [...botMap.values()].map((b) => b.playerId);
  if (!botPlayerIds.length) return;

  const [tournaments, botPlayers, botBiomes, botReincs] = await Promise.all([
    db.select().from(schema.tournaments).where(sql`${schema.tournaments.status} IN ('active', 'scheduled') AND ${schema.tournaments.endAt} > now()`),
    db.select({ id: schema.players.id, level: schema.players.level }).from(schema.players).where(inArray(schema.players.id, botPlayerIds)),
    db.select({ playerId: schema.playerBiomes.playerId, biomeId: schema.playerBiomes.biomeId, isUnlocked: schema.playerBiomes.isUnlocked })
      .from(schema.playerBiomes)
      .where(inArray(schema.playerBiomes.playerId, botPlayerIds)),
    db.select({ playerId: schema.playerReincarnations.playerId, round: schema.playerReincarnations.round })
      .from(schema.playerReincarnations)
      .where(inArray(schema.playerReincarnations.playerId, botPlayerIds)),
  ]);

  const levelMap = new Map(botPlayers.map((p) => [p.id, p.level]));
  const reincMap = new Map(botReincs.map((r) => [r.playerId, Number(r.round ?? 0)]));
  const unlockedByPlayer = new Map<string, Set<string>>();
  for (const pb of botBiomes) {
    if (!pb.isUnlocked) continue;
    let set = unlockedByPlayer.get(pb.playerId);
    if (!set) {
      set = new Set(['b_001']);
      unlockedByPlayer.set(pb.playerId, set);
    }
    set.add(pb.biomeId);
  }

  for (const t of tournaments) {
    const configs = resolveGroupConfigs(t as any);
    const existingRegs = await db.select({
      playerId: schema.tournamentRegistrations.playerId,
      guildId: schema.tournamentRegistrations.guildId,
      groupId: schema.tournamentRegistrations.groupId,
    }).from(schema.tournamentRegistrations).where(eq(schema.tournamentRegistrations.tournamentId, t.id));

    if (t.type === 'personal') {
      const registeredIds = new Set(existingRegs.map((r) => r.playerId));
      const upperGroups = PERSONAL_UPPER_GROUP_IDS.filter((id) => Boolean(configs[id]));
      const pool = upperGroups.length > 0 ? upperGroups : ['wave', 'tide'];
      const groupCounts: Record<string, number> = {};
      for (const g of pool) {
        groupCounts[g] = existingRegs.filter((r) => r.groupId === g).length;
      }
      const regInserts: Array<typeof schema.tournamentRegistrations.$inferInsert> = [];
      for (const [, info] of botMap) {
        if (registeredIds.has(info.playerId)) continue;
        const lv = levelMap.get(info.playerId);
        if (lv === undefined) continue;
        const groupId = personalGroupForPlayer(lv, reincMap.get(info.playerId) ?? 0, groupCounts, pool);
        const targetBiomeId = configs[groupId]?.biomeId ?? t.biomeId;
        const unlocked = unlockedByPlayer.get(info.playerId) ?? new Set(['b_001']);
        if (!unlocked.has(targetBiomeId)) continue;
        if (groupId in groupCounts) groupCounts[groupId] = (groupCounts[groupId] ?? 0) + 1;
        regInserts.push({
          tournamentId: t.id,
          playerId: info.playerId,
          groupId,
          score: 0,
        });
      }
      for (let i = 0; i < regInserts.length; i += 200) {
        await db.insert(schema.tournamentRegistrations).values(regInserts.slice(i, i + 200)).onConflictDoNothing();
      }
    } else if (t.type === 'guild') {
      const registeredGuilds = new Set(existingRegs.map((r) => r.guildId).filter(Boolean));
      const guildLeaders = new Map<string, string>();
      for (const [, info] of botMap) {
        if (info.guildId && info.spec.role === 'leader') guildLeaders.set(info.guildId, info.playerId);
      }
      const hasTwoBiomes = Boolean(configs['map-2-a']);
      let map1Cnt = existingRegs.filter((r) => r.groupId === 'map-1-a').length;
      let map2Cnt = existingRegs.filter((r) => r.groupId === 'map-2-a').length;
      const regInserts: Array<typeof schema.tournamentRegistrations.$inferInsert> = [];
      for (const [guildId, leaderId] of guildLeaders) {
        if (registeredGuilds.has(guildId)) continue;
        const slot = hasTwoBiomes && map2Cnt < map1Cnt ? 2 : 1;
        if (slot === 1) map1Cnt += 1;
        else map2Cnt += 1;
        const gA = `map-${slot}-a`;
        const gB = `map-${slot}-b`;
        regInserts.push({ tournamentId: t.id, playerId: leaderId, guildId, groupId: gA, score: 0 });
        if (configs[gB]) {
          regInserts.push({ tournamentId: t.id, playerId: leaderId, guildId, groupId: gB, score: 0 });
        }
      }
      if (regInserts.length > 0) {
        await db.insert(schema.tournamentRegistrations).values(regInserts).onConflictDoNothing();
      }
    }
  }
}

let rollingCursor = 0;

async function simulateBotFishingTick(botMap: Map<string, BotRuntimeEntry>) {
  const now = new Date();
  const today = chinaDate(now);
  const allBots = [...botMap.values()];
  if (!allBots.length) return;

  const [activeTournaments, allBiomes, allFish, allBaits] = await Promise.all([
    db.select().from(schema.tournaments).where(and(eq(schema.tournaments.status, 'active'), sql`${schema.tournaments.endAt} > now()`)),
    db.select().from(schema.biomes).orderBy(asc(schema.biomes.orderIndex)),
    db.select().from(schema.fish),
    db.select().from(schema.baits),
  ]);

  const activePersonal = activeTournaments.find((t) => t.type === 'personal') ?? null;
  const activeGuild = activeTournaments.find((t) => t.type === 'guild') ?? null;
  const isTournamentActive = Boolean(activePersonal || activeGuild);

  // Rolling batch of 80 bots per minute (or 120 during active tournaments) to keep DB load super light
  const batchSize = isTournamentActive ? Math.min(allBots.length, 120) : Math.min(allBots.length, BOTS_PER_NORMAL_TICK);
  const batch: BotRuntimeEntry[] = [];
  for (let i = 0; i < batchSize; i++) {
    batch.push(allBots[(rollingCursor + i) % allBots.length]!);
  }
  rollingCursor = (rollingCursor + batchSize) % allBots.length;

  const batchIds = batch.map((b) => b.playerId);
  const [playerRows, biomeRows, activeRunRows] = await Promise.all([
    db.select().from(schema.players).where(inArray(schema.players.id, batchIds)),
    db.select({ playerId: schema.playerBiomes.playerId, biomeId: schema.playerBiomes.biomeId, isUnlocked: schema.playerBiomes.isUnlocked })
      .from(schema.playerBiomes)
      .where(inArray(schema.playerBiomes.playerId, batchIds)),
    db.select({ id: schema.fishingRuns.id, playerId: schema.fishingRuns.playerId })
      .from(schema.fishingRuns)
      .where(and(inArray(schema.fishingRuns.playerId, batchIds), eq(schema.fishingRuns.status, 'running'))),
  ]);

  const playerMap = new Map(playerRows.map((p) => [p.id, p]));
  const unlockedByPlayer = new Map<string, Set<string>>();
  for (const pb of biomeRows) {
    if (!pb.isUnlocked) continue;
    let set = unlockedByPlayer.get(pb.playerId);
    if (!set) {
      set = new Set(['b_001']);
      unlockedByPlayer.set(pb.playerId, set);
    }
    set.add(pb.biomeId);
  }
  const activeRunByPlayer = new Map(activeRunRows.map((r) => [r.playerId, r.id]));

  const biomeMap = new Map(allBiomes.map((b) => [b.id, b]));
  const baitMap = new Map(allBaits.map((b) => [b.id, b]));
  const fishByBiomeRarity = new Map<string, (typeof schema.fish.$inferSelect)[]>();
  for (const f of allFish) {
    const key = `${f.biomeId}:${f.rarity}`;
    const list = fishByBiomeRarity.get(key) ?? [];
    list.push(f);
    fishByBiomeRarity.set(key, list);
  }

  const activeTournamentIds = activeTournaments.map((t) => t.id);
  const activeRegs = activeTournamentIds.length
    ? await db.select().from(schema.tournamentRegistrations).where(inArray(schema.tournamentRegistrations.tournamentId, activeTournamentIds))
    : [];
  const personalRegByKey = new Map<string, typeof schema.tournamentRegistrations.$inferSelect>();
  const guildRegsByKey = new Map<string, Array<typeof schema.tournamentRegistrations.$inferSelect>>();
  for (const r of activeRegs) {
    if (r.guildId) {
      const gk = `${r.tournamentId}:${r.guildId}`;
      const list = guildRegsByKey.get(gk) ?? [];
      list.push(r);
      guildRegsByKey.set(gk, list);
    } else {
      personalRegByKey.set(`${r.tournamentId}:${r.playerId}`, r);
    }
  }

  const fishById = new Map(allFish.map((f) => [f.id, f]));
  const tickFishToList = new Map<string, { quantity: number; sellerId: string }>();
  const weatherCache = new Map<string, any>();
  const castsToRoll = isTournamentActive ? CASTS_PER_TOURNAMENT_TICK : CASTS_PER_NORMAL_CYCLE;

  for (const info of batch) {
    if (!isTournamentActive && Math.random() > info.spec.activityRate) continue;
    const player = playerMap.get(info.playerId);
    if (!player) continue;

    try {
      const unlockedSet = unlockedByPlayer.get(info.playerId) ?? new Set(['b_001']);
      let targetBiomeId = player.currentBiomeId;
      const myGuildRegs = activeGuild && info.guildId ? (guildRegsByKey.get(`${activeGuild.id}:${info.guildId}`) ?? []) : [];
      const myGuildCfg = activeGuild && myGuildRegs[0]
        ? resolveGroupConfigs(activeGuild as any)[myGuildRegs[0].groupId ?? 'map-1-a']
        : null;
      const myPersonalReg = activePersonal ? personalRegByKey.get(`${activePersonal.id}:${info.playerId}`) : undefined;
      const myPersonalCfg = activePersonal && myPersonalReg
        ? resolveGroupConfigs(activePersonal as any)[myPersonalReg.groupId ?? 'rookie']
        : null;

      if (myGuildCfg && unlockedSet.has(myGuildCfg.biomeId)) {
        targetBiomeId = myGuildCfg.biomeId;
      } else if (myPersonalCfg && unlockedSet.has(myPersonalCfg.biomeId)) {
        targetBiomeId = myPersonalCfg.biomeId;
      } else {
        const unlockedBiomes = allBiomes.filter((b) => unlockedSet.has(b.id));
        const preferred = unlockedBiomes[unlockedBiomes.length - 1];
        if (preferred && (Math.random() < 0.25 || !unlockedSet.has(targetBiomeId))) {
          targetBiomeId = preferred.id;
        }
      }

      const biome = biomeMap.get(targetBiomeId) ?? allBiomes[0];
      if (!biome) continue;

      if (!weatherCache.has(biome.id)) {
        const { weather } = await getWeatherForBiome(biome.id);
        weatherCache.set(biome.id, weather);
      }
      const w = weatherCache.get(biome.id);
      const bait = baitMap.get(player.selectedBaitId) ?? baitMap.get('bait_basic');

      const results: any[] = [];
      let totalGold = 0;
      let totalExp = 0;
      let totalFishQty = 0;
      let totalRelicDrops = 0;
      let totalRelics = 0;
      const fishByRarity: Record<string, number> = {};
      const fishAgg = new Map<string, number>();
      const botProbability = await ensurePlayerProbabilityOverrides(info.playerId);

      for (let i = 0; i < castsToRoll; i++) {
        const category = rollFishingCategory({
          allowsRelic: Boolean(bait?.allowsRelic),
          allowsGear: false,
          allowsChest: false,
          gearRodMultiplier: 1,
          chestRodMultiplier: 1,
          weatherGearMultiplier: 1,
          weatherRelicMultiplier: w?.relicCategoryMultiplier ?? 1,
          adminMultipliers: botProbability.categoryMultipliers,
        });
        const rarity = rollFishingRarity({
          minRarityIndex: bait?.minRarityIndex ?? 0,
          maxRarityIndex: bait?.maxRarityIndex ?? 1,
          selectedLuck: info.approxStats.luck,
          baitLuck: Number(bait?.luck ?? 0),
          baitMultipliers: bait?.fishRarityMultipliers ?? {},
          weatherMultipliers: (w?.rarityMultipliers ?? {}) as Record<string, number>,
          adminMultipliers: botProbability.rarityMultipliers,
        });

        let fishRow: typeof schema.fish.$inferSelect | null = null;
        let quantity = 0;
        let relics = 0;
        if (category === 'relic') {
          relics = 6 + Math.floor(Math.random() * 7);
          totalRelicDrops += 1;
          totalRelics += relics;
        } else {
          const pool = fishByBiomeRarity.get(`${biome.id}:${rarity}`) ?? fishByBiomeRarity.get(`${biome.id}:common`) ?? [];
          fishRow = pool.length ? pool[Math.floor(Math.random() * pool.length)]! : null;
          if (fishRow) {
            quantity = rollFishQuantity(rarity, info.approxStats.strength);
            totalFishQty += quantity;
            fishByRarity[rarity] = (fishByRarity[rarity] ?? 0) + quantity;
            fishAgg.set(fishRow.id, (fishAgg.get(fishRow.id) ?? 0) + quantity);
          }
        }

        const directGoldMin = Math.floor(biome.directGoldMin * biome.valueMultiplier);
        const directGoldMax = Math.floor(biome.directGoldMax * biome.valueMultiplier);
        const gold = Math.floor(Math.random() * (Math.max(directGoldMin, directGoldMax) - directGoldMin + 1)) + directGoldMin;
        const intelMult = Math.min(11, 1 + info.approxStats.intelligence / 100);
        const exp = Math.floor(
          (6.5 + Math.random() * 0.5) *
          levelMultiplier(player.level) *
          rarityExpMult(rarity) *
          (w?.xpMultiplier ?? 1) *
          intelMult,
        );
        totalGold += gold;
        totalExp += exp;

        results.push({
          kind: fishRow ? 'fish' : 'relic',
          fishId: fishRow?.id ?? null,
          rarity,
          quantity,
          gold,
          experience: exp,
          relics,
          caughtAt: now.toISOString(),
        });
      }

      await db.transaction(async (tx) => {
        let newExp = Number(player.experience) + totalExp;
        let newLevel = Number(player.level);
        const levelCap = Math.min(MAX_PLAYER_LEVEL, Math.max(1, info.targetLevel));
        while (newLevel < levelCap && newExp >= LEVEL_EXP_FORMULA(newLevel)) {
          newExp -= LEVEL_EXP_FORMULA(newLevel);
          newLevel += 1;
        }
        if (newLevel >= levelCap) {
          newExp = 0;
        }
        const baseStats = newLevel > player.level ? allocateBaseStats(newLevel, info.spec.build) : null;

        await tx.update(schema.players).set({
          currentBiomeId: biome.id,
          gold: sql`${schema.players.gold} + ${totalGold}`,
          relics: sql`${schema.players.relics} + ${totalRelics}`,
          experience: newExp,
          level: newLevel,
          ...(baseStats ? {
            baseStrength: baseStats.strength,
            baseIntelligence: baseStats.intelligence,
            baseLuck: baseStats.luck,
            baseEndurance: baseStats.endurance,
          } : {}),
          totalCasts: sql`${schema.players.totalCasts} + ${castsToRoll}`,
          totalFishCaught: sql`${schema.players.totalFishCaught} + ${totalFishQty}`,
          totalRelicDrops: sql`${schema.players.totalRelicDrops} + ${totalRelicDrops}`,
          totalRelicQuantity: sql`${schema.players.totalRelicQuantity} + ${totalRelics}`,
        }).where(eq(schema.players.id, info.playerId));

        for (const [fishId, qty] of fishAgg) {
          await tx.insert(schema.playerInventoryFish).values({
            playerId: info.playerId,
            fishId,
            quantity: 0,
            totalCaught: qty,
            firstCaughtAt: now,
            lastCaughtAt: now,
          }).onConflictDoUpdate({
            target: [schema.playerInventoryFish.playerId, schema.playerInventoryFish.fishId],
            set: {
              totalCaught: sql`${schema.playerInventoryFish.totalCaught} + ${qty}`,
              lastCaughtAt: now,
            },
          });
        }

        await tx.insert(schema.playerStats).values({
          playerId: info.playerId,
          onlineCasts: castsToRoll,
        }).onConflictDoUpdate({
          target: [schema.playerStats.playerId],
          set: { onlineCasts: sql`${schema.playerStats.onlineCasts} + ${castsToRoll}` },
        });

        const existingHarvest = (await tx.select().from(schema.dailyHarvest).where(and(
          eq(schema.dailyHarvest.playerId, info.playerId),
          eq(schema.dailyHarvest.date, today),
        )))[0];
        if (existingHarvest) {
          const mergedRarity = { ...(existingHarvest.fishByRarity ?? {}) };
          for (const [rk, rv] of Object.entries(fishByRarity)) {
            mergedRarity[rk] = (mergedRarity[rk] ?? 0) + rv;
          }
          await tx.update(schema.dailyHarvest).set({
            casts: sql`${schema.dailyHarvest.casts} + ${castsToRoll}`,
            fishByRarity: mergedRarity,
            relics: sql`${schema.dailyHarvest.relics} + ${totalRelics}`,
            goldIncome: sql`${schema.dailyHarvest.goldIncome} + ${totalGold}`,
            netGold: sql`${schema.dailyHarvest.netGold} + ${totalGold}`,
          }).where(and(eq(schema.dailyHarvest.playerId, info.playerId), eq(schema.dailyHarvest.date, today)));
        } else {
          await tx.insert(schema.dailyHarvest).values({
            playerId: info.playerId,
            date: today,
            casts: castsToRoll,
            fishByRarity,
            gear: 0,
            chests: 0,
            relics: totalRelics,
            goldIncome: totalGold,
            baitCost: 0,
            netGold: totalGold,
          }).onConflictDoNothing();
        }

        const activeRunId = activeRunByPlayer.get(info.playerId);
        if (activeRunId) {
          await tx.update(schema.fishingRuns).set({
            biomeId: biome.id,
            mode: 'online',
            lastSyncAt: now,
            nextCastAt: new Date(now.getTime() + 6000),
            remainingCasts: 500,
          }).where(eq(schema.fishingRuns.id, activeRunId));
        } else {
          await tx.insert(schema.fishingRuns).values({
            playerId: info.playerId,
            status: 'running',
            mode: 'online',
            biomeId: biome.id,
            totalCasts: 500,
            remainingCasts: 500,
            cycleDurationMs: 6000,
            startedAt: now,
            lastSyncAt: now,
            nextCastAt: new Date(now.getTime() + 6000),
            snapshot: { biomeId: biome.id, stats: info.approxStats },
            snapshotKey: 'bot',
            results: [],
          }).onConflictDoNothing();
        }

        for (const t of activeTournaments) {
          const configs = resolveGroupConfigs(t as any);
          if (t.type === 'personal') {
            const reg = (await tx.select().from(schema.tournamentRegistrations).where(and(
              eq(schema.tournamentRegistrations.tournamentId, t.id),
              eq(schema.tournamentRegistrations.playerId, info.playerId),
            )))[0];
            if (!reg || !reg.groupId) continue;
            const cfg = configs[reg.groupId];
            if (!cfg || cfg.biomeId !== biome.id) continue;
            const targetMap = new Map(cfg.targets.map((tg) => [tg.fishId, tg]));
            const caughtHere = results.filter((r) => r.kind === 'fish' && r.fishId && targetMap.has(r.fishId));
            if (!caughtHere.length) continue;

            let totalPts = 0;
            for (const r of caughtHere) {
              const tg = targetMap.get(r.fishId)!;
              const pts = tg.pointsPerFish;
              totalPts += pts;
              await tx.insert(schema.tournamentCatchEvents).values({
                tournamentId: t.id,
                playerId: info.playerId,
                groupId: reg.groupId,
                fishId: r.fishId,
                points: pts,
                quantity: 1,
                caughtAt: now,
              });
            }
            if (totalPts > 0) {
              await tx.update(schema.tournamentRegistrations)
                .set({ score: sql`${schema.tournamentRegistrations.score} + ${totalPts}` })
                .where(eq(schema.tournamentRegistrations.id, reg.id));
            }
          } else if (t.type === 'guild' && info.guildId) {
            const regs = await tx.select().from(schema.tournamentRegistrations).where(and(
              eq(schema.tournamentRegistrations.tournamentId, t.id),
              eq(schema.tournamentRegistrations.guildId, info.guildId),
            ));
            for (const reg of regs) {
              const gKey = reg.groupId || 'map-1-a';
              const cfg = configs[gKey] ?? configs['map-1-a'] ?? Object.values(configs)[0];
              if (!cfg || cfg.biomeId !== biome.id) continue;
              const targetMap = new Map(cfg.targets.map((tg) => [tg.fishId, tg]));
              const caughtHere = results.filter((r) => r.kind === 'fish' && r.fishId && targetMap.has(r.fishId));
              if (!caughtHere.length) continue;

              for (const r of caughtHere) {
                const tg = targetMap.get(r.fishId)!;
                await tx.insert(schema.tournamentCatchEvents).values({
                  tournamentId: t.id,
                  playerId: info.playerId,
                  guildId: info.guildId,
                  groupId: reg.groupId ?? gKey,
                  fishId: r.fishId,
                  points: tg.pointsPerFish,
                  quantity: 1,
                  caughtAt: now,
                });
              }

              const sumRes = await tx.execute(sql`
                SELECT COALESCE(SUM(member_pts), 0)::bigint AS total
                FROM (
                  SELECT SUM(e.points)::bigint AS member_pts
                  FROM tournament_catch_events e
                  INNER JOIN guild_members gm ON gm.player_id = e.player_id AND gm.guild_id = ${info.guildId}
                  WHERE e.tournament_id = ${t.id} AND e.guild_id = ${info.guildId}
                    ${reg.groupId ? sql`AND (e.group_id = ${reg.groupId} OR e.group_id IS NULL)` : sql``}
                  GROUP BY e.player_id
                  ORDER BY member_pts DESC
                  LIMIT ${GUILD_TOP_MEMBERS_CAP}
                ) sub
              `);
              const topSum = Number((sumRes as any).rows?.[0]?.total ?? (Array.isArray(sumRes) ? (sumRes as any)[0]?.total : 0) ?? 0);
              await tx.update(schema.tournamentRegistrations)
                .set({ score: topSum })
                .where(eq(schema.tournamentRegistrations.id, reg.id));
            }
          }
        }

        await recordWeeklyTournamentScoresTx(tx, info.playerId, results);

        if (info.guildId && castsToRoll > 0) {
          const [gUpdated] = await tx.update(schema.guilds)
            .set({ experience: sql`${schema.guilds.experience} + ${castsToRoll}` })
            .where(eq(schema.guilds.id, info.guildId))
            .returning();
          if (gUpdated) {
            let gLevel = Number(gUpdated.level ?? 1);
            let gExp = Number(gUpdated.experience ?? 0);
            let gLeveled = false;
            while (gLevel < 200 && gExp >= Math.max(1000, gLevel * 1000)) {
              gExp -= Math.max(1000, gLevel * 1000);
              gLevel += 1;
              gLeveled = true;
            }
            if (gLeveled) {
              await tx.update(schema.guilds)
                .set({ level: gLevel, experience: gExp })
                .where(eq(schema.guilds.id, info.guildId));
            }
          }
        }
      });
      for (const [fishId, qty] of fishAgg) {
        if (qty <= 0) continue;
        const prev = tickFishToList.get(fishId);
        if (prev) {
          prev.quantity += qty;
        } else {
          tickFishToList.set(fishId, { quantity: qty, sellerId: info.playerId });
        }
      }
    } catch (err) {
      console.error('[bot] fishing tick error for', info.spec.code, err);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  if (tickFishToList.size > 0) {
    await listBotCaughtFishOnMarket(tickFishToList, fishById);
  }
}

let botStarted = false;
let botBusy = false;
let botEnabled = true;
let cachedBots = new Map<string, BotRuntimeEntry>();
let lastGrowthSyncMs = 0;
let lastTickAtIso: string | null = null;

async function loadBotConfigEnabled(): Promise<boolean> {
  const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, 'bot.config')))[0];
  if (row?.value && typeof row.value === 'object' && typeof (row.value as any).enabled === 'boolean') {
    botEnabled = Boolean((row.value as any).enabled);
  }
  return botEnabled;
}

export async function getBotSystemStatus() {
  const [enabled, benchmark] = await Promise.all([loadBotConfigEnabled(), computeMainstreamBenchmark()]);
  return {
    enabled,
    busy: botBusy,
    cachedBotCount: cachedBots.size,
    mainstreamAnchorLevel: benchmark.anchorLevel,
    mainstreamMedianLevel: benchmark.medianLevel,
    mainstreamTopLevel: benchmark.topLevel,
    lastTickAt: lastTickAtIso,
  };
}

export async function setBotSimulationEnabled(enabled: boolean) {
  botEnabled = Boolean(enabled);
  await db.insert(schema.globalSettings).values({
    key: 'bot.config',
    value: { enabled: botEnabled, updatedAt: new Date().toISOString() },
  }).onConflictDoUpdate({
    target: schema.globalSettings.key,
    set: { value: { enabled: botEnabled, updatedAt: new Date().toISOString() }, updatedAt: new Date() },
  });
  return { enabled: botEnabled };
}

export async function runBotBootstrapAndTick(forceGrowthSync = false) {
  if (botBusy) return;
  const enabled = await loadBotConfigEnabled();
  if (!enabled && !forceGrowthSync) return;
  botBusy = true;
  try {
    const nowMs = Date.now();
    const isInitial = cachedBots.size === 0;
    if (isInitial || forceGrowthSync || nowMs - lastGrowthSyncMs >= BOT_GROWTH_SYNC_INTERVAL_MS) {
      cachedBots = await syncBotPopulation(isInitial);
      lastGrowthSyncMs = nowMs;
    }
    if (enabled) {
      await registerBotsForCompetitions(cachedBots);
      await simulateBotFishingTick(cachedBots);
      lastTickAtIso = new Date().toISOString();
    }
  } catch (err) {
    console.error('[bot] tick failed', err);
  } finally {
    botBusy = false;
  }
}

export function startBotSimulation() {
  if (botStarted) return;
  botStarted = true;
  console.log('[bot] AI bot simulation started (20 guilds, 400 bots)');
  setTimeout(() => {
    runBotBootstrapAndTick().catch((err) => console.error('[bot] initial run error', err));
  }, 5_000);
  setInterval(() => {
    runBotBootstrapAndTick().catch((err) => console.error('[bot] interval error', err));
  }, BOT_TICK_INTERVAL_MS);
}
