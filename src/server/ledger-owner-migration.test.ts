/**
 * 20261229120000_ledger_owner on real SQLite: existing trade-log rows go to the
 * one user who synced IBKR, unchanged; with no such user nothing is touched.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

const MIGRATIONS = path.resolve(__dirname, "../../prisma/migrations");
const TARGET = "20261229120000_ledger_owner";
const sql = (dir: string) => readFileSync(path.join(MIGRATIONS, dir, "migration.sql"), "utf8");
const LOG = ["Transaction", "DeletedTransaction", "Holding", "PortfolioSnapshot"];
type Row = Record<string, unknown>;
const all = (db: DatabaseSync, table: string) => db.prepare(`SELECT * FROM "${table}" ORDER BY "id"`).all() as Row[];

/** The schema just before the migration, with one row or more in every table it rewrites. */
function before(setup: string) {
  const db = new DatabaseSync(":memory:");
  for (const dir of readdirSync(MIGRATIONS).filter((d) => /^\d{14}_/.test(d) && d < TARGET).sort()) db.exec(sql(dir));
  db.exec(`
    INSERT INTO "User" ("id") VALUES ('visitor'), ('owner');
    INSERT INTO "Transaction" ("id","symbol","type","quantity","price","fees","note","source","externalId") VALUES
      ('t1','AAPL','BUY',2,10,1,'why','ibkr','ibkr:1'), ('t2','TSLA','BUY',1,5,0,NULL,'manual',NULL);
    INSERT INTO "DeletedTransaction" ("id","source","symbol","type","quantity","price","executedAt","externalId")
      VALUES ('d1','ibkr','AAPL','BUY',1,9,'2026-01-01','ibkr:0');
    INSERT INTO "Holding" ("id","source","symbol","name","quantity","avgCost","updatedAt","deletedAt")
      VALUES ('h1','ibkr','AAPL','Apple',2,10.5,'2026-01-01','2026-02-01');
    INSERT INTO "PortfolioSnapshot" ("id","date","marketValue") VALUES ('s1','2026-01-01',20);
    INSERT INTO "BrokerPosition" ("id","broker","accountId","symbol","assetCategory","currency","quantity") VALUES
      ('p1','ibkr','U123','AAPL','STK','USD',2), ('p2','futu','futu:visitor:9','AAPL','STK','USD',1);
    INSERT INTO "BrokerTrade" ("id","broker","accountId","symbol","assetCategory","currency","tradeDate","quantity")
      VALUES ('b1','ibkr','U123','AAPL','STK','USD','20260101',2);
    INSERT INTO "BrokerCashFlow" ("id","broker","accountId","currency","dateTime","amount","type")
      VALUES ('c1','ibkr','U123','USD','20260101',3,'Dividends');
    ${setup}
  `);
  return db;
}
const backfill = (user: string) =>
  `INSERT INTO "BrokerBackfill" ("id","userId","oldestCovered","updatedAt") VALUES ('b-${user}','${user}','20250101','2026-01-01');`;

describe("ledger owner migration", () => {
  it("gives every row to the one IBKR user and changes nothing else", () => {
    const db = before(backfill("owner"));
    const old = LOG.map((t) => all(db, t));
    db.exec(sql(TARGET));
    expect(LOG.map((t) => all(db, t))).toEqual(old.map((rows) => rows.map((r) => ({ ...r, userId: "owner" }))));
    expect(all(db, "BrokerPosition").map((r) => r.accountId)).toEqual(["ibkr:owner:U123", "futu:visitor:9"]);
    expect(all(db, "BrokerTrade")[0]!.accountId).toBe("ibkr:owner:U123");
    expect(all(db, "BrokerCashFlow")[0]!.accountId).toBe("ibkr:owner:U123");
  });

  it.each([
    ["nobody synced IBKR and there are several accounts", ""],
    ["two people synced IBKR", backfill("owner") + backfill("visitor")],
  ])("stops without losing a row when %s", (_why, setup) => {
    const db = before(setup);
    const old = LOG.map((t) => all(db, t));
    db.exec("BEGIN");
    expect(() => db.exec(sql(TARGET))).toThrow(/NOT NULL constraint failed/);
    db.exec("ROLLBACK");
    expect(LOG.map((t) => all(db, t))).toEqual(old);
  });

  it("falls back to the only account (self-hosted, no IBKR)", () => {
    const db = before(`DELETE FROM "User" WHERE "id" = 'visitor';`);
    db.exec(sql(TARGET));
    expect(all(db, "Transaction").map((r) => r.userId)).toEqual(["owner", "owner"]);
  });

  it("erasing the account erases its log", () => {
    const db = before(backfill("owner"));
    db.exec(sql(TARGET));
    db.exec(`DELETE FROM "User" WHERE "id" = 'owner'`);
    expect(LOG.flatMap((t) => all(db, t))).toEqual([]);
  });
});
