ALTER TABLE "market_orders"
  ADD COLUMN IF NOT EXISTS "asset_snapshot" jsonb;
