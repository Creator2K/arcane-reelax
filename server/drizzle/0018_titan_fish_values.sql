CREATE TABLE IF NOT EXISTS "player_inventory_fish_titan_values" (
  "player_id" uuid NOT NULL REFERENCES "players"("id") ON DELETE CASCADE,
  "fish_id" varchar(64) NOT NULL REFERENCES "fish"("id"),
  "titan_multiplier_units" integer NOT NULL,
  "quantity" bigint NOT NULL DEFAULT 0,
  PRIMARY KEY ("player_id", "fish_id", "titan_multiplier_units")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_player_inventory_fish_titan_values_player_fish"
  ON "player_inventory_fish_titan_values" ("player_id", "fish_id");
