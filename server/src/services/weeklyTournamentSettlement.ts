import { eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { lockPlayersTx } from './playerLock.js';
import { currentWeeklyCycleSequence } from './tournamentScoring.js';
import {
  buildWeeklyRewardPlan, WEEKLY_MEDAL_DEFINITIONS, weeklyRewardTotals,
  type WeeklyRewardGrant,
} from './weeklyTournamentRewards.js';

export async function loadEndedWeeklyRewardPlan(now = new Date()): Promise<WeeklyRewardGrant[]> {
  const currentCycle = currentWeeklyCycleSequence(now);
  // Group assignments are small; settled weeks never rescan millions of catch events.
  const pending = await db.execute(sql`
    SELECT DISTINCT g.cycle_sequence
    FROM weekly_tournament_groups g
    WHERE g.cycle_sequence < ${currentCycle}
      AND NOT EXISTS (
        SELECT 1 FROM global_settings s
        WHERE s.key = 'weekly-settled:' || g.cycle_sequence::text
      )
    ORDER BY g.cycle_sequence
  `);
  const cycles = pending.rows.map((row) => Number(row.cycle_sequence));
  if (!cycles.length) return [];
  const result = await db.execute(sql`
    SELECT e.cycle_sequence, e.group_public_id, e.player_id,
           SUM(e.points)::bigint AS score, MAX(e.caught_at) AS reached_score_at
    FROM weekly_tournament_catch_events e
    WHERE e.cycle_sequence IN (${sql.join(cycles.map((cycle) => sql`${cycle}`), sql`, `)})
    GROUP BY e.cycle_sequence, e.group_public_id, e.player_id
  `);
  return buildWeeklyRewardPlan(result.rows.map((row) => ({
    cycleSequence: Number(row.cycle_sequence),
    groupPublicId: Number(row.group_public_id),
    playerId: String(row.player_id),
    score: Number(row.score),
    reachedScoreAt: row.reached_score_at instanceof Date
      ? row.reached_score_at.toISOString() : new Date(String(row.reached_score_at)).toISOString(),
  })));
}

export async function finalizeEndedWeeklyTournaments(now = new Date()) {
  const grants = await loadEndedWeeklyRewardPlan(now);
  const cycles = [...new Set(grants.map((grant) => grant.cycleSequence))];
  const completed = [];
  for (const cycleSequence of cycles) {
    const plan = grants.filter((grant) => grant.cycleSequence === cycleSequence);
    const summary = {
      cycleSequence,
      groups: new Set(plan.map((grant) => grant.groupPublicId)).size,
      ...weeklyRewardTotals(plan),
    };
    const applied = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '120s'`);
      const claimed = await tx.insert(schema.globalSettings).values({
        key: 'weekly-settled:' + cycleSequence,
        value: { settledAt: new Date().toISOString(), ruleVersion: 'weekly-2026-11', ...summary },
      }).onConflictDoNothing().returning({ key: schema.globalSettings.key });
      if (!claimed.length) return false;

      // A different medal ID is not covered by the legacy primary key.
      // Fail closed on partial historical payouts instead of double-crediting them.
      const existing = await tx.select({ playerId: schema.playerWeeklyMedals.playerId })
        .from(schema.playerWeeklyMedals)
        .where(eq(schema.playerWeeklyMedals.cycleSequence, cycleSequence)).limit(1);
      if (existing.length) throw new Error('Weekly cycle has existing medals without settlement marker: ' + cycleSequence);

      await tx.insert(schema.weeklyTournamentMedals).values(WEEKLY_MEDAL_DEFINITIONS).onConflictDoNothing();
      // Use the same ordered player locks as inventory, trading and fishing.
      await lockPlayersTx(tx, plan.map((grant) => grant.playerId));
      const medals = await tx.insert(schema.playerWeeklyMedals).values(plan.map((grant) => ({
        playerId: grant.playerId, medalId: grant.reward.medalId, cycleSequence, rank: grant.rank,
      }))).returning({ playerId: schema.playerWeeklyMedals.playerId });
      if (medals.length !== plan.length) throw new Error('Weekly medal count mismatch');

      const values = sql.join(plan.map((grant) =>
        sql`(${grant.playerId}::uuid, ${grant.reward.fragments}::bigint)`), sql`, `);
      const credited = await tx.execute(sql`
        UPDATE players AS p SET fragments = p.fragments + v.fragments
        FROM (VALUES ${values}) AS v(player_id, fragments)
        WHERE p.id = v.player_id
        RETURNING p.id, v.fragments AS credited, p.fragments - v.fragments AS before, p.fragments AS after
      `);
      if (credited.rows.length !== plan.length) throw new Error('Weekly fragment credit count mismatch');
      const chestRows = plan.flatMap((grant) => [
        { playerId: grant.playerId, chestId: 'arcane_gear_chest', quantity: grant.reward.arcaneChestQuantity },
        { playerId: grant.playerId, chestId: 'mysterious_gear_chest', quantity: grant.reward.mythicChestQuantity },
      ]).filter((row) => row.quantity > 0);
      let chestCredits: Array<{ playerId: string; chestId: string; quantity: number }> = [];
      if (chestRows.length) {
        chestCredits = await tx.insert(schema.playerChests).values(chestRows).onConflictDoUpdate({
          target: [schema.playerChests.playerId, schema.playerChests.chestId],
          set: { quantity: sql`${schema.playerChests.quantity} + excluded.quantity` },
        }).returning({ playerId: schema.playerChests.playerId, chestId: schema.playerChests.chestId, quantity: schema.playerChests.quantity });
      }
      return { fragments: credited.rows, chests: chestCredits.map((credit) => {
        const amount = chestRows.find((row) => row.playerId === credit.playerId && row.chestId === credit.chestId)!.quantity;
        return { ...credit, credited: amount, before: credit.quantity - amount };
      }) };
    });
    if (applied) {
      completed.push({ ...summary, receipt: applied });
      console.log('[job] weekly tournament finalized:', JSON.stringify(summary));
    }
  }
  return completed;
}
