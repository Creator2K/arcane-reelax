import { describe, expect, it } from 'vitest';
import {
  buildDailyCheckInLeaderboard,
  type DailyCheckInLeaderboardRow,
  type DailyCheckInLeaderboardType,
} from './dailyCheckInLeaderboard.js';

function row(playerId: string, date: string, time = '08:00:00'): DailyCheckInLeaderboardRow {
  return { playerId, date, claimedAt: new Date(`${date}T${time}+08:00`) };
}

function board(rows: readonly DailyCheckInLeaderboardRow[], type: DailyCheckInLeaderboardType, options: {
  today?: string; currentPlayerId?: string; limit?: number;
} = {}) {
  return buildDailyCheckInLeaderboard({
    rows, type, today: options.today ?? '2026-12-02', currentPlayerId: options.currentPlayerId ?? 'me', limit: options.limit ?? 50,
  });
}

describe('daily check-in leaderboards', () => {
  it('supplies the numeric fields rendered by both leaderboard tabs', () => {
    for (const type of ['today', 'streak'] as const) {
      const result = board([row('me', '2026-12-02')], type);
      expect(result.entries).toEqual([{
        playerId: 'me', rank: 1, position: 1, currentStreak: 1, streakDays: 1,
        checkedInAt: '2026-12-02T00:00:00.000Z', isCurrentPlayer: true,
      }]);
      const entry = result.entries[0];
      expect(() => entry.rank.toLocaleString('zh-CN')).not.toThrow();
      expect(() => entry.currentStreak.toLocaleString('zh-CN')).not.toThrow();
      expect(result.currentPlayer).toEqual(entry);
    }
  });

  it('limits today to the China calendar date and orders early sign-ins first', () => {
    const rows = [row('late', '2026-12-02', '23:59:59'), row('yesterday', '2026-12-01'),
      row('midnight', '2026-12-02', '00:00:01'), row('future', '2026-12-03'), row('middle', '2026-12-02', '12:00:00')];
    const result = board(rows, 'today');
    expect(result.entries.map((entry) => entry.playerId)).toEqual(['midnight', 'middle', 'late']);
    expect(result.entries[0].checkedInAt).toBe('2026-12-01T16:00:01.000Z');
    expect(result.currentPlayer).toBeNull();
  });

  it('counts consecutive dates through today or yesterday and resets after a missed day', () => {
    const rows = [row('today', '2026-12-02'), row('yesterday', '2026-12-01'), row('expired', '2026-11-30'),
      row('today', '2026-12-01'), row('yesterday', '2026-11-30'), row('expired', '2026-11-29'),
      row('gap', '2026-12-02'), row('gap', '2026-11-30'), row('gap', '2026-11-29')];
    expect(board(rows, 'streak').entries.map(({ playerId, currentStreak }) => ({ playerId, currentStreak }))).toEqual([
      { playerId: 'yesterday', currentStreak: 2 }, { playerId: 'today', currentStreak: 2 }, { playerId: 'gap', currentStreak: 1 },
    ]);
    expect(board(rows, 'today').entries.map((entry) => entry.playerId)).toEqual(['gap', 'today']);
    expect(board(rows, 'streak', { currentPlayerId: 'expired' }).currentPlayer).toBeNull();
  });

  it('keeps a full current-player result outside the visible limit', () => {
    const rows = [row('first', '2026-12-02', '00:00:00'), row('me', '2026-12-02', '02:00:00'),
      row('middle', '2026-12-02', '01:00:00')];
    for (const type of ['today', 'streak'] as const) {
      const result = board(rows, type, { limit: 1 });
      expect(result.entries.map((entry) => entry.playerId)).toEqual(['first']);
      expect(result.currentPlayer).toMatchObject({ playerId: 'me', position: 3, rank: type === 'streak' ? 1 : 3, isCurrentPlayer: true });
    }
  });

  it('counts more than seven days across a year boundary independently of reward cycles', () => {
    const dates = ['2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31',
      '2027-01-01', '2027-01-02', '2027-01-03'];
    const result = board(dates.reverse().map((date) => row('me', date)), 'streak', { today: '2027-01-03' });
    expect(result.entries[0]).toMatchObject({ currentStreak: 10, streakDays: 10, checkedInAt: '2027-01-03T00:00:00.000Z' });
  });

  it('treats leap-day and non-leap month boundaries as consecutive calendar days', () => {
    expect(board(['2024-02-28', '2024-02-29', '2024-03-01'].map((date) => row('me', date)), 'streak', {
      today: '2024-03-01',
    }).entries[0].currentStreak).toBe(3);
    expect(board(['2026-02-28', '2026-03-01'].map((date) => row('me', date)), 'streak', {
      today: '2026-03-01',
    }).entries[0].currentStreak).toBe(2);
  });

  it('shares ranks for equal streaks while keeping time and player-id tie breaks deterministic', () => {
    const rows = [row('b', '2026-12-02'), row('b', '2026-12-01'), row('short', '2026-12-02'),
      row('a', '2026-12-02'), row('a', '2026-12-01'), row('early', '2026-12-02', '00:01:00'), row('early', '2026-12-01')];
    expect(board(rows, 'streak').entries.map(({ playerId, rank, position }) => ({ playerId, rank, position }))).toEqual([
      { playerId: 'early', rank: 1, position: 1 }, { playerId: 'a', rank: 1, position: 2 },
      { playerId: 'b', rank: 1, position: 3 }, { playerId: 'short', rank: 4, position: 4 },
    ]);
    expect(board([row('b', '2026-12-02'), row('a', '2026-12-02')], 'today').entries.map(({ playerId, rank, position }) => ({ playerId, rank, position }))).toEqual([
      { playerId: 'a', rank: 1, position: 1 }, { playerId: 'b', rank: 1, position: 2 },
    ]);
  });

  it('emits one entry per player without sorting or mutating the input', () => {
    const rows = [row('me', '2026-12-01'), row('other', '2026-12-02'), row('me', '2026-12-02', '10:00:00'),
      row('me', '2026-12-02', '09:00:00'), row('me', '2026-11-30')];
    const before = rows.map((entry) => ({ ...entry, claimedAt: entry.claimedAt.toISOString() }));
    Object.freeze(rows);
    const result = board(rows, 'streak');
    expect(result.entries.filter((entry) => entry.playerId === 'me')).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ playerId: 'me', currentStreak: 3, checkedInAt: '2026-12-02T01:00:00.000Z' });
    expect(rows.map((entry) => ({ ...entry, claimedAt: entry.claimedAt.toISOString() }))).toEqual(before);
  });

  it('returns empty lists and no current player for empty or expired boards', () => {
    for (const type of ['today', 'streak'] as const) {
      expect(board([], type)).toEqual({ entries: [], currentPlayer: null });
      expect(board([row('me', '2026-11-30')], type)).toEqual({ entries: [], currentPlayer: null });
    }
  });
});
