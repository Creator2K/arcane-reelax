WITH ranked AS (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY player_id ORDER BY started_at DESC, id DESC) AS rn
  FROM "fishing_runs"
  WHERE status = 'running'
)
UPDATE "fishing_runs" fr
SET status = 'stale_duplicate',
    ended_at = COALESCE(fr.ended_at, now()),
    end_reason = COALESCE(fr.end_reason, 'stale_duplicate')
FROM ranked r
WHERE fr.id = r.id AND r.rn > 1;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "fishing_runs_one_running_per_player_idx"
  ON "fishing_runs" ("player_id")
  WHERE "status" = 'running';--> statement-breakpoint
WITH dup_cdk AS (
  SELECT id, ROW_NUMBER() OVER (PARTITION BY code, player_id ORDER BY redeemed_at ASC, id ASC) AS rn
  FROM "cdk_redemptions"
)
DELETE FROM "cdk_redemptions" cr
USING dup_cdk d
WHERE cr.id = d.id AND d.rn > 1;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cdk_redemptions_code_player_idx"
  ON "cdk_redemptions" ("code", "player_id");--> statement-breakpoint
ALTER TABLE "arcane_sacrifice_contributions"
  ADD COLUMN IF NOT EXISTS "idempotency_key" varchar(128),
  ADD COLUMN IF NOT EXISTS "input_quantity" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sacrifice_contrib_player_idemp_idx"
  ON "arcane_sacrifice_contributions" ("player_id", "idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;--> statement-breakpoint
UPDATE "arcane_sacrifice_rounds"
SET status = 'closed',
    completed_at = COALESCE(completed_at, now())
WHERE status = 'open'
  AND day_date < to_char((now() AT TIME ZONE 'Asia/Shanghai'), 'YYYY-MM-DD');--> statement-breakpoint
WITH newly_claimed AS (
  UPDATE "player_quests"
  SET status = 'claimed',
      claimed_at = now()
  WHERE status = 'completed' AND claimed_at IS NULL
  RETURNING player_id, reward_gold, reward_relics
),
totals AS (
  SELECT player_id,
         COALESCE(SUM(reward_gold), 0)::bigint AS add_gold,
         COALESCE(SUM(reward_relics), 0)::bigint AS add_relics
  FROM newly_claimed
  GROUP BY player_id
)
UPDATE "players" p
SET gold = p.gold + t.add_gold,
    relics = p.relics + t.add_relics
FROM totals t
WHERE p.id = t.player_id;--> statement-breakpoint
WITH relic_sums AS (
  SELECT player_id, COALESCE(SUM(batch_relics), 0)::int AS drops
  FROM "fishing_runs"
  GROUP BY player_id
)
UPDATE "players" p
SET total_relic_drops = GREATEST(p.total_relic_drops, rs.drops)
FROM relic_sums rs
WHERE p.id = rs.player_id AND rs.drops > p.total_relic_drops;
