import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { AppError } from '../util/errors.js';

export const QQ_WHITELIST_SETTING_KEY = 'security.qqWhitelist';

export type QqWhitelistConfig = {
  enabled: boolean;
  qqNumbers: string[];
  updatedAt: string | null;
};

const QQ_EMAIL_RE = /^([1-9]\d{4,11})@qq\.com$/i;
const QQ_NUMBER_RE = /^[1-9]\d{4,11}$/;

let cache: { value: QqWhitelistConfig; at: number } | null = null;
const CACHE_TTL_MS = 5_000;

export function extractQqFromEmail(email: string): string | null {
  const match = String(email ?? '').trim().match(QQ_EMAIL_RE);
  return match ? match[1] : null;
}

export function parseQqNumbers(input: string | string[]): string[] {
  const tokens = Array.isArray(input)
    ? input.map((item) => String(item ?? ''))
    : String(input ?? '').split(/[\s,;\r\n，；、|]+/);
  const set = new Set<string>();
  for (const raw of tokens) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const fromEmail = extractQqFromEmail(trimmed);
    if (fromEmail) {
      set.add(fromEmail);
      continue;
    }
    const digits = trimmed.replace(/^qq[:：]?\s*/i, '');
    if (QQ_NUMBER_RE.test(digits)) {
      set.add(digits);
    }
  }
  return [...set].sort((a, b) => (a.length !== b.length ? a.length - b.length : a.localeCompare(b)));
}

export async function loadQqWhitelist(): Promise<QqWhitelistConfig> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) {
    return cache.value;
  }
  const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, QQ_WHITELIST_SETTING_KEY)))[0];
  const raw = row?.value as Partial<QqWhitelistConfig> | undefined;
  const value: QqWhitelistConfig = {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : true,
    qqNumbers: Array.isArray(raw?.qqNumbers) ? parseQqNumbers(raw.qqNumbers) : [],
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : row?.updatedAt?.toISOString() ?? null,
  };
  cache = { value, at: Date.now() };
  return value;
}

export async function saveQqWhitelist(input: {
  enabled?: boolean;
  qqNumbers?: string[];
  rawText?: string;
  mode?: 'replace' | 'append' | 'remove';
}): Promise<QqWhitelistConfig> {
  const current = await loadQqWhitelist();
  const enabled = typeof input.enabled === 'boolean' ? input.enabled : current.enabled;
  const mode = input.mode ?? 'replace';

  let nextNumbers = current.qqNumbers;
  if (input.qqNumbers !== undefined || input.rawText !== undefined) {
    const incoming = parseQqNumbers(input.qqNumbers ?? input.rawText ?? '');
    if (mode === 'append') {
      nextNumbers = parseQqNumbers([...current.qqNumbers, ...incoming]);
    } else if (mode === 'remove') {
      const removeSet = new Set(incoming);
      nextNumbers = current.qqNumbers.filter((q) => !removeSet.has(q));
    } else {
      nextNumbers = incoming;
    }
  }

  const next: QqWhitelistConfig = {
    enabled,
    qqNumbers: nextNumbers,
    updatedAt: new Date().toISOString(),
  };

  await db.insert(schema.globalSettings)
    .values({ key: QQ_WHITELIST_SETTING_KEY, value: next })
    .onConflictDoUpdate({
      target: [schema.globalSettings.key],
      set: { value: next, updatedAt: new Date() },
    });

  cache = { value: next, at: Date.now() };
  return next;
}

export async function checkEmailQqWhitelist(email: string): Promise<{ allowed: boolean; qq: string | null; enabled: boolean }> {
  const cfg = await loadQqWhitelist();
  const qq = extractQqFromEmail(email);
  if (!cfg.enabled) {
    return { allowed: true, qq, enabled: false };
  }
  if (!qq) {
    return { allowed: false, qq: null, enabled: true };
  }
  return { allowed: cfg.qqNumbers.includes(qq), qq, enabled: true };
}

export async function assertEmailAllowedByQqWhitelist(email: string, scene: 'register' | 'market'): Promise<{ qq: string | null; enabled: boolean }> {
  const result = await checkEmailQqWhitelist(email);
  if (!result.allowed) {
    const actionLabel = scene === 'register' ? '注册' : '使用交易功能';
    if (!result.qq) {
      throw new AppError('QQ_EMAIL_REQUIRED', `仅支持白名单内的 QQ 邮箱（QQ号@qq.com）${actionLabel}。`, 403);
    }
    throw new AppError('QQ_NOT_WHITELISTED', `该 QQ 号（${result.qq}）不在白名单内，无法${actionLabel}，请联系管理员添加。`, 403);
  }
  return { qq: result.qq, enabled: result.enabled };
}

export async function assertPlayerAllowedForMarket(playerId: string): Promise<void> {
  const player = (await db.select().from(schema.players).where(eq(schema.players.id, playerId)))[0];
  if (!player) throw new AppError('PLAYER_NOT_FOUND', '玩家不存在。', 404);
  const account = (await db.select().from(schema.accounts).where(eq(schema.accounts.id, player.accountId)))[0];
  if (!account) throw new AppError('ACCOUNT_NOT_FOUND', '账号不存在。', 404);
  await assertEmailAllowedByQqWhitelist(account.email, 'market');
}

export async function isPlayerAllowedForMarket(accountId: string): Promise<boolean> {
  const account = (await db.select().from(schema.accounts).where(eq(schema.accounts.id, accountId)))[0];
  if (!account) return false;
  const res = await checkEmailQqWhitelist(account.email);
  return res.allowed;
}
