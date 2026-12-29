-- The trade log and the daily snapshots are soft-deleted (R3, conv-575; todo
-- janitor-repair-mac32-softdelete-r3). Holding already has "deletedAt".
ALTER TABLE "Transaction" ADD COLUMN "deletedAt" DATETIME;
ALTER TABLE "PortfolioSnapshot" ADD COLUMN "deletedAt" DATETIME;

-- One LIVE row per IBKR trade key: a deleted row keeps its key, and the same
-- trade can still come back from a backup or a re-import.
DROP INDEX "Transaction_userId_externalId_key";
CREATE UNIQUE INDEX "Transaction_userId_externalId_live_key" ON "Transaction"("userId", "externalId") WHERE "deletedAt" IS NULL;
