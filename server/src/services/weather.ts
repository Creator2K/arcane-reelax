import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { desc, eq, gt } from 'drizzle-orm';

export const WEATHER_CYCLE_MS = 2 * 60 * 60 * 1000;

type WeatherDef = typeof schema.weather.$inferSelect;

export function cycleStartTime(): Date {
  return new Date(Math.floor(Date.now() / WEATHER_CYCLE_MS) * WEATHER_CYCLE_MS);
}

export function nextCycleStart(): Date {
  return new Date((Math.floor(Date.now() / WEATHER_CYCLE_MS) + 1) * WEATHER_CYCLE_MS);
}

let weatherCache: Map<string, WeatherDef> | null = null;
let weatherCacheAt = 0;

async function loadWeather(): Promise<Map<string, WeatherDef>> {
  if (!weatherCache || Date.now() - weatherCacheAt > 60_000) {
    const rows = await db.select().from(schema.weather).orderBy(schema.weather.orderIndex);
    weatherCache = new Map(rows.map((r) => [r.id, r]));
    weatherCacheAt = Date.now();
  }
  return weatherCache;
}

async function loadOverride(biomeId: string | null): Promise<string | null> {
  const key = biomeId ? `weatherOverride:${biomeId}` : 'weatherOverride:all';
  const row = (await db.select().from(schema.globalSettings).where(eq(schema.globalSettings.key, key)))[0];
  if (!row) return null;
  const value = row.value as { weatherId: string; setAt?: string };
  if (value.setAt && Date.now() - new Date(value.setAt).getTime() > 24 * 3600 * 1000) {
    // override expires after 24h
    await db.delete(schema.globalSettings).where(eq(schema.globalSettings.key, key));
    return null;
  }
  return value.weatherId ?? null;
}

const UINT32_RANGE = 2 ** 32;

function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mix32(value: number): number {
  let n = value >>> 0;
  n ^= n >>> 16;
  n = Math.imul(n, 2146121005);
  n ^= n >>> 15;
  n = Math.imul(n, 2221713035);
  n ^= n >>> 16;
  return n >>> 0;
}

function firstPrngRoll(seedStr: string): number {
  const seed = hashSeed(seedStr);
  return mix32(seed ^ Math.imul(1, 2654435761)) / UINT32_RANGE;
}


let surgeCache: { checkedAt: number; startedAt: Date; endsAt: Date } | { checkedAt: number; endsAt: null } | null = null;

export function invalidateArcaneSurgeWeatherCache() {
  surgeCache = null;
}

async function getActiveArcaneSurge(): Promise<{ startedAt: Date; endsAt: Date } | null> {
  const nowMs = Date.now();
  if (surgeCache && nowMs - surgeCache.checkedAt < 5_000) {
    if (surgeCache.endsAt && surgeCache.endsAt.getTime() > nowMs) {
      return { startedAt: surgeCache.startedAt, endsAt: surgeCache.endsAt };
    }
    return null;
  }
  const now = new Date(nowMs);
  const rows = await db
    .select({
      completedAt: schema.arcaneSacrificeRounds.completedAt,
      effectEndsAt: schema.arcaneSacrificeRounds.effectEndsAt,
    })
    .from(schema.arcaneSacrificeRounds)
    .where(gt(schema.arcaneSacrificeRounds.effectEndsAt, now))
    .orderBy(desc(schema.arcaneSacrificeRounds.effectEndsAt))
    .limit(1);
  const active = rows[0];
  if (active?.effectEndsAt && active.effectEndsAt.getTime() > nowMs) {
    const startedAt = active.completedAt ?? cycleStartTime();
    surgeCache = { checkedAt: nowMs, startedAt, endsAt: active.effectEndsAt };
    return { startedAt, endsAt: active.effectEndsAt };
  }
  surgeCache = { checkedAt: nowMs, endsAt: null };
  return null;
}

export async function getWeatherForBiome(biomeId: string): Promise<{ weather: WeatherDef; startedAt: Date; endsAt: Date }> {
  const defs = await loadWeather();
  const cycle = cycleStartTime();
  const cycleIndex = Math.floor(cycle.getTime() / WEATHER_CYCLE_MS);
  const endsAt = nextCycleStart();

  // admin override (all or per-biome) takes precedence
  const override = (await loadOverride(biomeId)) ?? (await loadOverride(null));
  if (override && defs.has(override)) {
    return { weather: defs.get(override)!, startedAt: cycle, endsAt };
  }

  // active Arcane Surge overrides all biome weather globally until effectEndsAt
  const activeSurge = await getActiveArcaneSurge();
  if (activeSurge && defs.has('arcane_surge')) {
    return { weather: defs.get('arcane_surge')!, startedAt: activeSurge.startedAt, endsAt: activeSurge.endsAt };
  }

  // Must match frontend Wg() / C9 / iM deterministic weather roll
  const candidates: WeatherDef[] = [];
  for (const w of defs.values()) {
    if (w.refreshWeight <= 0) continue;
    if ((w.excludedBiomeIds ?? []).includes(biomeId)) continue;
    candidates.push(w);
  }
  if (candidates.length === 0) {
    const clear = defs.get('clear')!;
    return { weather: clear, startedAt: cycle, endsAt };
  }
  const totalWeight = candidates.reduce((s, w) => s + Math.max(0, w.refreshWeight), 0);
  let roll = firstPrngRoll(`weather:${biomeId}:${String(cycleIndex)}`) * totalWeight;
  let chosen: WeatherDef = candidates[candidates.length - 1];
  for (const w of candidates) {
    roll -= Math.max(0, w.refreshWeight);
    if (roll < 0) {
      chosen = w;
      break;
    }
  }
  return { weather: chosen, startedAt: cycle, endsAt };
}
