ALTER TABLE "party_boats"
  ADD COLUMN IF NOT EXISTS "treasury_relics" bigint DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS "treasury_fragments" bigint DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS "cross_biome_xp_ends_at" timestamp;

CREATE TABLE IF NOT EXISTS "party_boat_treasury_logs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "boat_id" uuid NOT NULL REFERENCES "party_boats"("id") ON DELETE cascade,
  "actor_player_id" uuid NOT NULL REFERENCES "players"("id") ON DELETE cascade,
  "entry_type" varchar(32) NOT NULL,
  "currency" varchar(16) NOT NULL,
  "amount" bigint NOT NULL,
  "balance_after" bigint DEFAULT 0 NOT NULL,
  "detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_party_boat_treasury_logs_boat_created"
  ON "party_boat_treasury_logs" ("boat_id", "created_at" DESC);
