-- Soft delete by default (canon Dawn-App-Playbook §A, conv-575; todo softdelete-r3-holdr-2026-12-20).
-- PriceAlert is the one user-authored record table: removing an alert stamps deletedAt
-- (and clears active) instead of dropping the row. Additive and nullable, so code
-- deployed before this column exists keeps working (it never names the column).
ALTER TABLE "PriceAlert" ADD COLUMN "deletedAt" DATETIME;
CREATE INDEX "PriceAlert_userId_deletedAt_idx" ON "PriceAlert"("userId", "deletedAt");
