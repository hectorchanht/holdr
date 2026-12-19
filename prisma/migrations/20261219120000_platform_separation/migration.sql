-- Platform data stays separated (canon Dawn-App-Playbook §A, conv-566;
-- todo holdr-platform-separation-unblend-2026-12-19).
-- Every ingested row carries its platform in a mandatory column, and every
-- derived row is keyed by it. Backfill rules (no row is invented or dropped):
--   Transaction.source         kept; NULL/blank -> from externalId prefix, else 'manual'
--   DeletedTransaction.source  externalId NULL -> 'manual', else its prefix ('ibkr:…' -> 'ibkr')
--   Broker*.broker             accountId prefix 'questrade:'/'futu:'/'webull:'/'longbridge:', else 'ibkr'
--   Holding                    rebuilt per (source, symbol) from the Transaction log with the
--                              same average-cost walk as recomputeHolding; name/createdAt/
--                              deletedAt carried from the old per-symbol row.
-- SQLite cannot drop a default or add a NOT NULL column without one, so each table is
-- redefined (create new -> copy -> drop -> rename), the pattern Prisma emits for SQLite.
PRAGMA defer_foreign_keys = ON;

-- Transaction: source becomes mandatory with no default.
CREATE TABLE "new_Transaction" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "symbol" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "quantity" REAL NOT NULL,
    "price" REAL NOT NULL,
    "fees" REAL NOT NULL DEFAULT 0,
    "executedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" TEXT,
    "source" TEXT NOT NULL,
    "externalId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_Transaction" ("id", "symbol", "type", "quantity", "price", "fees", "executedAt", "note", "source", "externalId", "createdAt")
SELECT "id", "symbol", "type", "quantity", "price", "fees", "executedAt", "note",
       COALESCE(NULLIF(TRIM("source"), ''),
                CASE WHEN "externalId" IS NULL OR instr("externalId", ':') = 0 THEN 'manual'
                     ELSE lower(substr("externalId", 1, instr("externalId", ':') - 1)) END),
       "externalId", "createdAt"
FROM "Transaction";
DROP TABLE "Transaction";
ALTER TABLE "new_Transaction" RENAME TO "Transaction";
CREATE UNIQUE INDEX "Transaction_externalId_key" ON "Transaction"("externalId");
CREATE INDEX "Transaction_symbol_idx" ON "Transaction"("symbol");
CREATE INDEX "Transaction_executedAt_idx" ON "Transaction"("executedAt");
CREATE INDEX "Transaction_source_symbol_idx" ON "Transaction"("source", "symbol");

-- DeletedTransaction: tombstones name their platform.
CREATE TABLE "new_DeletedTransaction" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "source" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "quantity" REAL NOT NULL,
    "price" REAL NOT NULL,
    "executedAt" DATETIME NOT NULL,
    "externalId" TEXT,
    "deletedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_DeletedTransaction" ("id", "source", "symbol", "type", "quantity", "price", "executedAt", "externalId", "deletedAt")
SELECT "id",
       CASE WHEN "externalId" IS NULL OR instr("externalId", ':') = 0 THEN 'manual'
            ELSE lower(substr("externalId", 1, instr("externalId", ':') - 1)) END,
       "symbol", "type", "quantity", "price", "executedAt", "externalId", "deletedAt"
FROM "DeletedTransaction";
DROP TABLE "DeletedTransaction";
ALTER TABLE "new_DeletedTransaction" RENAME TO "DeletedTransaction";
CREATE UNIQUE INDEX "DeletedTransaction_externalId_key" ON "DeletedTransaction"("externalId");
CREATE INDEX "DeletedTransaction_symbol_idx" ON "DeletedTransaction"("symbol");

-- Holding: one row per (source, symbol), rebuilt from the log.
CREATE TABLE "new_Holding" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "source" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "name" TEXT,
    "quantity" REAL NOT NULL,
    "avgCost" REAL NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "deletedAt" DATETIME
);
WITH RECURSIVE
  ordered AS (
    SELECT "source", "symbol", "type", "quantity", "price", "fees",
           ROW_NUMBER() OVER (PARTITION BY "source", "symbol"
                              ORDER BY "executedAt" ASC, "externalId" ASC, "id" ASC) AS rn
    FROM "Transaction"
  ),
  walk("source", "symbol", rn, q, cb) AS (
    SELECT DISTINCT "source", "symbol", 0, 0.0, 0.0 FROM ordered
    UNION ALL
    SELECT w."source", w."symbol", o.rn,
           CASE WHEN o."type" = 'BUY' THEN w.q + o."quantity" ELSE w.q - o."quantity" END,
           CASE WHEN o."type" = 'BUY' THEN w.cb + o."quantity" * o."price" + o."fees"
                ELSE w.cb - w.cb * (CASE WHEN w.q > 0 THEN o."quantity" / w.q ELSE 0 END) END
    FROM walk w
    JOIN ordered o ON o."source" = w."source" AND o."symbol" = w."symbol" AND o.rn = w.rn + 1
  ),
  final AS (
    SELECT w."source", w."symbol", w.q, w.cb
    FROM walk w
    JOIN (SELECT "source", "symbol", MAX(rn) AS rn FROM walk GROUP BY "source", "symbol") m
      ON m."source" = w."source" AND m."symbol" = w."symbol" AND m.rn = w.rn
    WHERE w.q > 1e-9
  )
INSERT INTO "new_Holding" ("id", "source", "symbol", "name", "quantity", "avgCost", "createdAt", "updatedAt", "deletedAt")
SELECT lower(hex(randomblob(16))), f."source", f."symbol", h."name", f.q, f.cb / f.q,
       COALESCE(h."createdAt", CURRENT_TIMESTAMP), CURRENT_TIMESTAMP, h."deletedAt"
FROM final f
LEFT JOIN "Holding" h ON h."symbol" = f."symbol";
DROP TABLE "Holding";
ALTER TABLE "new_Holding" RENAME TO "Holding";
CREATE UNIQUE INDEX "Holding_source_symbol_key" ON "Holding"("source", "symbol");
CREATE INDEX "Holding_symbol_idx" ON "Holding"("symbol");

-- BrokerPosition / BrokerTrade / BrokerCashFlow: mandatory broker column.
CREATE TABLE "new_BrokerPosition" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "broker" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "description" TEXT,
    "assetCategory" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "quantity" REAL NOT NULL,
    "markPrice" REAL,
    "costBasisPrice" REAL,
    "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_BrokerPosition" ("id", "broker", "accountId", "symbol", "description", "assetCategory", "currency", "quantity", "markPrice", "costBasisPrice", "syncedAt")
SELECT "id",
       CASE WHEN "accountId" LIKE 'questrade:%' THEN 'questrade'
            WHEN "accountId" LIKE 'futu:%' THEN 'futu'
            WHEN "accountId" LIKE 'webull:%' THEN 'webull'
            WHEN "accountId" LIKE 'longbridge:%' THEN 'longbridge'
            ELSE 'ibkr' END,
       "accountId", "symbol", "description", "assetCategory", "currency", "quantity", "markPrice", "costBasisPrice", "syncedAt"
FROM "BrokerPosition";
DROP TABLE "BrokerPosition";
ALTER TABLE "new_BrokerPosition" RENAME TO "BrokerPosition";
CREATE INDEX "BrokerPosition_broker_idx" ON "BrokerPosition"("broker");
CREATE INDEX "BrokerPosition_accountId_idx" ON "BrokerPosition"("accountId");
CREATE INDEX "BrokerPosition_symbol_idx" ON "BrokerPosition"("symbol");

CREATE TABLE "new_BrokerTrade" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "broker" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "description" TEXT,
    "assetCategory" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "tradeDate" TEXT NOT NULL,
    "quantity" REAL NOT NULL,
    "tradePrice" REAL,
    "proceeds" REAL,
    "commission" REAL,
    "realizedPnl" REAL,
    "openClose" TEXT,
    "transactionType" TEXT,
    "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_BrokerTrade" ("id", "broker", "accountId", "symbol", "description", "assetCategory", "currency", "tradeDate", "quantity", "tradePrice", "proceeds", "commission", "realizedPnl", "openClose", "transactionType", "syncedAt")
SELECT "id",
       CASE WHEN "accountId" LIKE 'questrade:%' THEN 'questrade'
            WHEN "accountId" LIKE 'futu:%' THEN 'futu'
            WHEN "accountId" LIKE 'webull:%' THEN 'webull'
            WHEN "accountId" LIKE 'longbridge:%' THEN 'longbridge'
            ELSE 'ibkr' END,
       "accountId", "symbol", "description", "assetCategory", "currency", "tradeDate", "quantity", "tradePrice", "proceeds", "commission", "realizedPnl", "openClose", "transactionType", "syncedAt"
FROM "BrokerTrade";
DROP TABLE "BrokerTrade";
ALTER TABLE "new_BrokerTrade" RENAME TO "BrokerTrade";
CREATE INDEX "BrokerTrade_broker_idx" ON "BrokerTrade"("broker");
CREATE INDEX "BrokerTrade_symbol_idx" ON "BrokerTrade"("symbol");
CREATE INDEX "BrokerTrade_tradeDate_idx" ON "BrokerTrade"("tradeDate");

CREATE TABLE "new_BrokerCashFlow" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "broker" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "symbol" TEXT,
    "description" TEXT,
    "currency" TEXT NOT NULL,
    "dateTime" TEXT NOT NULL,
    "amount" REAL NOT NULL,
    "type" TEXT NOT NULL,
    "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_BrokerCashFlow" ("id", "broker", "accountId", "symbol", "description", "currency", "dateTime", "amount", "type", "syncedAt")
SELECT "id",
       CASE WHEN "accountId" LIKE 'questrade:%' THEN 'questrade'
            WHEN "accountId" LIKE 'futu:%' THEN 'futu'
            WHEN "accountId" LIKE 'webull:%' THEN 'webull'
            WHEN "accountId" LIKE 'longbridge:%' THEN 'longbridge'
            ELSE 'ibkr' END,
       "accountId", "symbol", "description", "currency", "dateTime", "amount", "type", "syncedAt"
FROM "BrokerCashFlow";
DROP TABLE "BrokerCashFlow";
ALTER TABLE "new_BrokerCashFlow" RENAME TO "BrokerCashFlow";
CREATE INDEX "BrokerCashFlow_broker_idx" ON "BrokerCashFlow"("broker");
CREATE INDEX "BrokerCashFlow_type_idx" ON "BrokerCashFlow"("type");
