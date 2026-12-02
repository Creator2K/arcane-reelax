ALTER TABLE "market_trades"
  ADD COLUMN IF NOT EXISTS "asset_snapshot" jsonb;
