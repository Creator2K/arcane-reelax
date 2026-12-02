ALTER TABLE "tournaments" ADD COLUMN IF NOT EXISTS "group_configs" jsonb;--> statement-breakpoint
ALTER TABLE "tournament_catch_events" ADD COLUMN IF NOT EXISTS "group_id" varchar(32);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tournament_catch_guild_group_idx" ON "tournament_catch_events" ("tournament_id", "guild_id", "group_id", "player_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tournament_catch_group_player_idx" ON "tournament_catch_events" ("tournament_id", "group_id", "player_id");--> statement-breakpoint
ALTER TABLE "tournament_registrations" ADD COLUMN IF NOT EXISTS "bonus_score" integer NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE "tournament_registrations" ADD COLUMN IF NOT EXISTS "gold_reward" bigint NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE "tournament_registrations" ADD COLUMN IF NOT EXISTS "relic_reward" integer NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE "tournament_registrations" ADD COLUMN IF NOT EXISTS "treasury_gold_reward" bigint NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE "tournament_registrations" ADD COLUMN IF NOT EXISTS "trophy_type" varchar(32);--> statement-breakpoint
ALTER TABLE "tournament_registrations" ADD COLUMN IF NOT EXISTS "reward_details" jsonb;--> statement-breakpoint
ALTER TABLE "guild_trophies" ADD COLUMN IF NOT EXISTS "group_id" varchar(32);
