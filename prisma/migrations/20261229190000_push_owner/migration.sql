-- Push subscriptions belong to a signed-in user, and a saved broker credential
-- names its broker (todo holdr-push-alerts-not-per-user-2026-12-29).
-- SQLite cannot add a NOT NULL column without a default, so both tables are redefined.
PRAGMA defer_foreign_keys = ON;

-- One row per (user, broker). Webull, Longbridge and Questrade used to be saved
-- under userId "<broker>:<userId>", which the User foreign key always refused, so
-- every stored row is IBKR's. A database that ran without that check may hold
-- such rows: they are split into the two columns.
CREATE TABLE "new_BrokerCredential" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "broker" TEXT NOT NULL,
    "encToken" TEXT NOT NULL,
    "encQueryId" TEXT NOT NULL,
    "iv" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "BrokerCredential_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_BrokerCredential" ("id", "userId", "broker", "encToken", "encQueryId", "iv", "createdAt", "updatedAt")
SELECT "id",
  substr("userId", instr("userId", ':') + 1),
  CASE WHEN instr("userId", ':') = 0 THEN 'ibkr' ELSE substr("userId", 1, instr("userId", ':') - 1) END,
  "encToken", "encQueryId", "iv", "createdAt", "updatedAt"
FROM "BrokerCredential";
DROP TABLE "BrokerCredential";
ALTER TABLE "new_BrokerCredential" RENAME TO "BrokerCredential";
CREATE UNIQUE INDEX "BrokerCredential_userId_broker_key" ON "BrokerCredential"("userId", "broker");

-- Old subscriptions name no user and nothing tells whose they are, so they are not
-- carried over: that browser turns notifications on again. scripts/d1-push-owner.mjs
-- stops the production run if there is any.
DROP TABLE "PushSubscription";
CREATE TABLE "PushSubscription" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PushSubscription_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PushSubscription_endpoint_key" ON "PushSubscription"("endpoint");
CREATE INDEX "PushSubscription_userId_idx" ON "PushSubscription"("userId");
