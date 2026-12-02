export type DailyCheckInLeaderboardType = 'today' | 'streak';

export type DailyCheckInLeaderboardRow = {
  playerId: string;
  date: string;
  claimedAt: Date;
};

export type DailyCheckInLeaderboardEntry = {
  playerId: string;
  rank: number;
  position: number;
  currentStreak: number;
  streakDays: number;
  checkedInAt: string;
  isCurrentPlayer: boolean;
};

const DAY_MS = 86_400_000;

function calendarDay(date: string): number {
  return Date.parse(`${date}T00:00:00.000Z`) / DAY_MS;
}

/** Rank calendar dates in China independently of reward cycles and the host timezone. */
export function buildDailyCheckInLeaderboard({
  rows,
  type,
  today,
  currentPlayerId,
  limit,
}: {
  rows: readonly DailyCheckInLeaderboardRow[];
  type: DailyCheckInLeaderboardType;
  today: string;
  currentPlayerId: string;
  limit: number;
}): { entries: DailyCheckInLeaderboardEntry[]; currentPlayer: DailyCheckInLeaderboardEntry | null } {
  const todayDay = calendarDay(today);
  const byPlayer = new Map<string, Map<number, DailyCheckInLeaderboardRow>>();
  for (const row of rows) {
    const day = calendarDay(row.date);
    if (!Number.isFinite(day) || day > todayDay || !Number.isFinite(row.claimedAt.getTime())) continue;
    let days = byPlayer.get(row.playerId);
    if (!days) {
      days = new Map();
      byPlayer.set(row.playerId, days);
    }
    const existing = days.get(day);
    if (!existing || row.claimedAt.getTime() < existing.claimedAt.getTime()) days.set(day, row);
  }

  const candidates: Array<{ playerId: string; currentStreak: number; checkedInAtMs: number }> = [];
  for (const [playerId, days] of byPlayer) {
    let latestDay = Number.NEGATIVE_INFINITY;
    for (const day of days.keys()) latestDay = Math.max(latestDay, day);
    if (type === 'today' ? latestDay !== todayDay : latestDay < todayDay - 1) continue;
    let currentStreak = 0;
    for (let day = latestDay; days.has(day); day -= 1) currentStreak += 1;
    candidates.push({ playerId, currentStreak, checkedInAtMs: days.get(latestDay)!.claimedAt.getTime() });
  }

  candidates.sort((a, b) => (
    (type === 'streak' ? b.currentStreak - a.currentStreak : 0)
    || a.checkedInAtMs - b.checkedInAtMs
    || (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0)
  ));

  // Equal streak lengths (or equal check-in times for today's board) share a rank;
  // position remains unique so the client can show a player outside the visible limit.
  let rank = 0;
  let previousValue: number | undefined;
  const ranked = candidates.map((candidate, index): DailyCheckInLeaderboardEntry => {
    const value = type === 'streak' ? candidate.currentStreak : candidate.checkedInAtMs;
    if (value !== previousValue) rank = index + 1;
    previousValue = value;
    return {
      playerId: candidate.playerId,
      rank,
      position: index + 1,
      currentStreak: candidate.currentStreak,
      streakDays: candidate.currentStreak,
      checkedInAt: new Date(candidate.checkedInAtMs).toISOString(),
      isCurrentPlayer: candidate.playerId === currentPlayerId,
    };
  });
  return {
    entries: ranked.slice(0, limit),
    currentPlayer: ranked.find((entry) => entry.isCurrentPlayer) ?? null,
  };
}
