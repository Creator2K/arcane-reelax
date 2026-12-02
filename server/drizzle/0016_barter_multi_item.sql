ALTER TABLE "barter_offers"
  DROP COLUMN IF EXISTS "give_fish_id",
  DROP COLUMN IF EXISTS "want_fish_id",
  DROP COLUMN IF EXISTS "quantity";--> statement-breakpoint
ALTER TABLE "barter_offers"
  ADD COLUMN IF NOT EXISTS "rarity" varchar(16) NOT NULL DEFAULT 'mythic',
  ADD COLUMN IF NOT EXISTS "completion_reason" varchar(32),
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "barter_items" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "barter_offer_id" uuid NOT NULL REFERENCES "barter_offers"("id") ON DELETE CASCADE,
  "kind" varchar(16) NOT NULL,
  "fish_id" varchar(64) NOT NULL REFERENCES "fish"("id"),
  "quantity" integer NOT NULL DEFAULT 1,
  "remaining_quantity" integer NOT NULL DEFAULT 1
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "barter_items_offer_idx"
  ON "barter_items" ("barter_offer_id");
