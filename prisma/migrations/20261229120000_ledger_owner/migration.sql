-- The trade log belongs to a signed-in user (todo holdr-public-trades-no-signin-2026-12-29).
-- Until now Transaction, DeletedTransaction, Holding and PortfolioSnapshot had no
-- owner: anyone could read and change them, and every user's IBKR sync wrote into
-- one shared log. Each row now names its user, and every key starts with it.
--
-- Existing rows go to the one user who ever synced IBKR (BrokerBackfill, or a saved
-- IBKR credential; other brokers' credentials carry a "<broker>:" prefix), else to
-- the only account there is. With no such single user the NOT NULL below aborts the
-- migration and changes nothing: rows are never handed to a guess. Self-hosting
-- without an account yet: sign in once, then migrate.
--
-- No row is added, dropped or changed otherwise. SQLite cannot add a NOT NULL column
-- without a default, so each table is redefined (create, copy, drop, rename).
PRAGMA defer_foreign_keys = ON;

CREATE TABLE "new_Transaction" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "quantity" REAL NOT NULL,
    "price" REAL NOT NULL,
    "fees" REAL NOT NULL DEFAULT 0,
    "executedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" TEXT,
    "source" TEXT NOT NULL,
    "externalId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Transaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_Transaction" ("userId", "id", "symbol", "type", "quantity", "price", "fees", "executedAt", "note", "source", "externalId", "createdAt")
SELECT COALESCE(
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("userId") END FROM (
       SELECT "userId" FROM "BrokerBackfill"
       UNION SELECT "userId" FROM "BrokerCredential" WHERE instr("userId", ':') = 0)),
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("id") END FROM "User")),
  "id", "symbol", "type", "quantity", "price", "fees", "executedAt", "note", "source", "externalId", "createdAt"
FROM "Transaction";
DROP TABLE "Transaction";
ALTER TABLE "new_Transaction" RENAME TO "Transaction";
CREATE UNIQUE INDEX "Transaction_userId_externalId_key" ON "Transaction"("userId", "externalId");
CREATE INDEX "Transaction_userId_source_symbol_idx" ON "Transaction"("userId", "source", "symbol");
CREATE INDEX "Transaction_userId_executedAt_idx" ON "Transaction"("userId", "executedAt");

CREATE TABLE "new_DeletedTransaction" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "quantity" REAL NOT NULL,
    "price" REAL NOT NULL,
    "executedAt" DATETIME NOT NULL,
    "externalId" TEXT,
    "deletedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DeletedTransaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_DeletedTransaction" ("userId", "id", "source", "symbol", "type", "quantity", "price", "executedAt", "externalId", "deletedAt")
SELECT COALESCE(
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("userId") END FROM (
       SELECT "userId" FROM "BrokerBackfill"
       UNION SELECT "userId" FROM "BrokerCredential" WHERE instr("userId", ':') = 0)),
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("id") END FROM "User")),
  "id", "source", "symbol", "type", "quantity", "price", "executedAt", "externalId", "deletedAt"
FROM "DeletedTransaction";
DROP TABLE "DeletedTransaction";
ALTER TABLE "new_DeletedTransaction" RENAME TO "DeletedTransaction";
CREATE UNIQUE INDEX "DeletedTransaction_userId_externalId_key" ON "DeletedTransaction"("userId", "externalId");

CREATE TABLE "new_Holding" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "name" TEXT,
    "quantity" REAL NOT NULL,
    "avgCost" REAL NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "deletedAt" DATETIME,
    CONSTRAINT "Holding_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_Holding" ("userId", "id", "source", "symbol", "name", "quantity", "avgCost", "createdAt", "updatedAt", "deletedAt")
SELECT COALESCE(
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("userId") END FROM (
       SELECT "userId" FROM "BrokerBackfill"
       UNION SELECT "userId" FROM "BrokerCredential" WHERE instr("userId", ':') = 0)),
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("id") END FROM "User")),
  "id", "source", "symbol", "name", "quantity", "avgCost", "createdAt", "updatedAt", "deletedAt"
FROM "Holding";
DROP TABLE "Holding";
ALTER TABLE "new_Holding" RENAME TO "Holding";
CREATE UNIQUE INDEX "Holding_userId_source_symbol_key" ON "Holding"("userId", "source", "symbol");

CREATE TABLE "new_PortfolioSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "marketValue" REAL NOT NULL,
    "costBasis" REAL,
    "totalPL" REAL,
    "dayPL" REAL,
    "holdingsCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PortfolioSnapshot_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_PortfolioSnapshot" ("userId", "id", "date", "marketValue", "costBasis", "totalPL", "dayPL", "holdingsCount", "createdAt")
SELECT COALESCE(
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("userId") END FROM (
       SELECT "userId" FROM "BrokerBackfill"
       UNION SELECT "userId" FROM "BrokerCredential" WHERE instr("userId", ':') = 0)),
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("id") END FROM "User")),
  "id", "date", "marketValue", "costBasis", "totalPL", "dayPL", "holdingsCount", "createdAt"
FROM "PortfolioSnapshot";
DROP TABLE "PortfolioSnapshot";
ALTER TABLE "new_PortfolioSnapshot" RENAME TO "PortfolioSnapshot";
CREATE UNIQUE INDEX "PortfolioSnapshot_userId_date_key" ON "PortfolioSnapshot"("userId", "date");

-- Stored IBKR snapshots carry the user in accountId, like Futu, Webull and Longbridge
-- rows do: "ibkr:<userId>:<account>". Rows already in that shape are left alone.
UPDATE "BrokerPosition" SET "accountId" = 'ibkr:' || COALESCE(
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("userId") END FROM (
       SELECT "userId" FROM "BrokerBackfill"
       UNION SELECT "userId" FROM "BrokerCredential" WHERE instr("userId", ':') = 0)),
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("id") END FROM "User")) || ':' || "accountId"
WHERE "broker" = 'ibkr' AND "accountId" NOT LIKE 'ibkr:%';
UPDATE "BrokerTrade" SET "accountId" = 'ibkr:' || COALESCE(
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("userId") END FROM (
       SELECT "userId" FROM "BrokerBackfill"
       UNION SELECT "userId" FROM "BrokerCredential" WHERE instr("userId", ':') = 0)),
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("id") END FROM "User")) || ':' || "accountId"
WHERE "broker" = 'ibkr' AND "accountId" NOT LIKE 'ibkr:%';
UPDATE "BrokerCashFlow" SET "accountId" = 'ibkr:' || COALESCE(
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("userId") END FROM (
       SELECT "userId" FROM "BrokerBackfill"
       UNION SELECT "userId" FROM "BrokerCredential" WHERE instr("userId", ':') = 0)),
    (SELECT CASE WHEN COUNT(*) = 1 THEN MIN("id") END FROM "User")) || ':' || "accountId"
WHERE "broker" = 'ibkr' AND "accountId" NOT LIKE 'ibkr:%';
