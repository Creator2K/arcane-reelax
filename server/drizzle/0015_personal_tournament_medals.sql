CREATE TABLE IF NOT EXISTS "player_tournament_medals" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "player_id" uuid NOT NULL REFERENCES "players"("id") ON DELETE CASCADE,
  "tournament_id" uuid NOT NULL REFERENCES "tournaments"("id") ON DELETE CASCADE,
  "medal_type" varchar(32) NOT NULL,
  "rank" integer NOT NULL,
  "awarded_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "player_tournament_medals_player_tournament_idx"
  ON "player_tournament_medals" ("player_id", "tournament_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "player_tournament_medals_player_idx"
  ON "player_tournament_medals" ("player_id");
