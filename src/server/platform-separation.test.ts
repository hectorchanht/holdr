/**
 * Seam test for the platform-separation migration (canon Dawn-App-Playbook §A,
 * conv-566): real SQLite, every committed migration replayed in order, a seeded
 * mixed-platform data set, then the 20261219120000_platform_separation migration.
 * Fails if the backfill drops a row, mislabels a platform, or still folds two
 * platforms into one Holding row (the gate's R2 "blended-row").
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { D1Database } from "@cloudflare/workers-types";

import { createD1Db } from "./d1db";
import { recomputeHolding } from "./ibkr-import";

const MIGRATIONS = path.resolve(__dirname, "../../prisma/migrations");
const TARGET = "20261219120000_platform_separation";

function migrate(db: DatabaseSync, upTo: (name: string) => boolean) {
  for (const dir of readdirSync(MIGRATIONS).filter((d) => /^\d{14}_/.test(d)).sort()) {
    if (!upTo(dir)) continue;
    db.exec(readFileSync(path.join(MIGRATIONS, dir, "migration.sql"), "utf8"));
  }
}

type Row = Record<string, unknown>;
const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Row[];

function seed(db: DatabaseSync) {
  const tx = db.prepare(
    `INSERT INTO "Transaction" ("id","symbol","type","quantity","price","fees","executedAt","note","source","externalId","createdAt")
     VALUES (?,?,?,?,?,?,?,NULL,?,?,CURRENT_TIMESTAMP)`,
  );
  // Manual and IBKR buys of the same symbol: the fold the gate flags.
  tx.run("t1", "AAPL", "BUY", 10, 100, 1, "2026-01-02T12:00:00.000Z", "manual", null);
  tx.run("t2", "AAPL", "BUY", 5, 120, 0, "2026-01-03T12:00:00.000Z", "ibkr", "ibkr:1");
  tx.run("t3", "AAPL", "SELL", 2, 130, 0, "2026-01-04T12:00:00.000Z", "ibkr", "ibkr:2");
  tx.run("t4", "MSFT", "BUY", 3, 300, 0, "2026-01-05T12:00:00.000Z", "ibkr", "ibkr:3");
  tx.run("t5", "TSLA", "BUY", 1, 200, 0, "2026-01-05T12:00:00.000Z", "manual", null);
  tx.run("t6", "TSLA", "SELL", 1, 210, 0, "2026-01-06T12:00:00.000Z", "manual", null);
  tx.run("t7", "NVDA", "BUY", 4, 50, 0, "2026-01-06T12:00:00.000Z", "", "ibkr:4"); // blank source
  const h = db.prepare(
    `INSERT INTO "Holding" ("id","symbol","name","quantity","avgCost","createdAt","updatedAt","deletedAt") VALUES (?,?,?,?,?,?,?,?)`,
  );
  h.run("h1", "AAPL", "Apple", 13, 0, "2026-01-02T00:00:00.000Z", "2026-01-04T00:00:00.000Z", null);
  h.run("h2", "MSFT", null, 3, 300, "2026-01-05T00:00:00.000Z", "2026-01-05T00:00:00.000Z", "2026-02-01T00:00:00.000Z");
  const d = db.prepare(
    `INSERT INTO "DeletedTransaction" ("id","symbol","type","quantity","price","executedAt","externalId") VALUES (?,?,?,?,?,?,?)`,
  );
  d.run("d1", "AAPL", "BUY", 1, 90, "2026-01-01T12:00:00.000Z", null);
  d.run("d2", "AAPL", "BUY", 1, 91, "2026-01-01T12:00:00.000Z", "ibkr:9");
  const accounts = ["U1234567", "questrade:555", "futu:u1:a", "webull:u1:x", "longbridge:u1:y"];
  accounts.forEach((acct, i) => {
    db.prepare(
      `INSERT INTO "BrokerPosition" ("id","accountId","symbol","assetCategory","currency","quantity","markPrice","costBasisPrice")
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run(`p${i}`, acct, "AAPL", "STK", "USD", i + 1, 150, 100);
    db.prepare(
      `INSERT INTO "BrokerTrade" ("id","accountId","symbol","assetCategory","currency","tradeDate","quantity","tradePrice")
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run(`bt${i}`, acct, "AAPL", "STK", "USD", "20260102", i + 1, 100);
    db.prepare(
      `INSERT INTO "BrokerCashFlow" ("id","accountId","currency","dateTime","amount","type") VALUES (?,?,?,?,?,?)`,
    ).run(`cf${i}`, acct, "USD", "20260102", 10 * (i + 1), "Dividends");
  });
}

/** Minimal D1 binding over node:sqlite, so the real createD1Db SQL runs. */
function d1Shim(db: DatabaseSync): D1Database {
  const stmt = (sql: string, binds: unknown[] = []) => {
    const args = binds.map((b) => (b === undefined ? null : b)) as never[];
    return {
      bind: (...b: unknown[]) => stmt(sql, b),
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      first: async () => db.prepare(sql).get(...args) ?? null,
      run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    };
  };
  return { prepare: (sql: string) => stmt(sql) } as unknown as D1Database;
}

function freshAll() {
  const db = new DatabaseSync(":memory:");
  migrate(db, () => true);
  return db;
}

function migrated() {
  const db = new DatabaseSync(":memory:");
  migrate(db, (d) => d < TARGET);
  seed(db);
  migrate(db, (d) => d === TARGET);
  return db;
}

describe("platform-separation migration (seeded mixed rows)", () => {
  it("keeps every Transaction row and makes source mandatory", () => {
    const db = migrated();
    const rows = all(db, `SELECT "id","source" FROM "Transaction" ORDER BY "id"`);
    expect(rows.map((r) => [r.id, r.source])).toEqual([
      ["t1", "manual"], ["t2", "ibkr"], ["t3", "ibkr"], ["t4", "ibkr"],
      ["t5", "manual"], ["t6", "manual"], ["t7", "ibkr"],
    ]);
    const col = all(db, `PRAGMA table_info("Transaction")`).find((c) => c.name === "source")!;
    expect(col.notnull).toBe(1);
    expect(col.dflt_value).toBeNull();
    expect(() =>
      db.exec(`INSERT INTO "Transaction" ("id","symbol","type","quantity","price","executedAt") VALUES ('x','A','BUY',1,1,'2026-01-01')`),
    ).toThrow(/NOT NULL/);
  });

  it("labels tombstones by platform", () => {
    const db = migrated();
    expect(all(db, `SELECT "id","source" FROM "DeletedTransaction" ORDER BY "id"`)).toEqual([
      { id: "d1", source: "manual" },
      { id: "d2", source: "ibkr" },
    ]);
  });

  it("backfills broker from the accountId prefix on all three broker tables", () => {
    const db = migrated();
    const want = ["ibkr", "questrade", "futu", "webull", "longbridge"];
    for (const t of ["BrokerPosition", "BrokerTrade", "BrokerCashFlow"]) {
      const rows = all(db, `SELECT "broker" FROM "${t}" ORDER BY "id"`);
      expect(rows.map((r) => r.broker), t).toEqual(want);
      const col = all(db, `PRAGMA table_info("${t}")`).find((c) => c.name === "broker")!;
      expect(col.notnull, t).toBe(1);
      expect(col.dflt_value, t).toBeNull();
    }
  });

  it("rebuilds Holding per (source, symbol) with the average-cost walk", () => {
    const db = migrated();
    const rows = all(
      db,
      `SELECT "source","symbol","name","quantity","avgCost","deletedAt" FROM "Holding" ORDER BY "symbol","source"`,
    );
    expect(rows).toHaveLength(4);
    const by = (s: string, sym: string) => rows.find((r) => r.source === s && r.symbol === sym)!;
    expect(by("manual", "AAPL")).toMatchObject({ quantity: 10, name: "Apple", deletedAt: null });
    expect(by("manual", "AAPL").avgCost).toBeCloseTo(100.1, 10);
    expect(by("ibkr", "AAPL")).toMatchObject({ quantity: 3, name: "Apple" });
    expect(by("ibkr", "AAPL").avgCost).toBeCloseTo(120, 10);
    // soft delete survives the rebuild
    expect(by("ibkr", "MSFT").deletedAt).toBe("2026-02-01T00:00:00.000Z");
    expect(by("ibkr", "NVDA")).toMatchObject({ quantity: 4, avgCost: 50 });
    // fully sold position leaves no row
    expect(rows.some((r) => r.symbol === "TSLA")).toBe(false);
    // one row per (source, symbol)
    expect(() =>
      db.exec(`INSERT INTO "Holding" ("id","source","symbol","quantity","avgCost","updatedAt") VALUES ('z','manual','AAPL',1,1,'x')`),
    ).toThrow(/UNIQUE/);
  });

  it("no Holding row folds two platforms (gate R2)", () => {
    const db = migrated();
    const inputs = all(db, `SELECT "source","symbol" FROM "Transaction"`);
    const outputs = all(db, `SELECT "source","symbol" FROM "Holding"`);
    for (const o of outputs) {
      expect(o.source, String(o.symbol)).toBeTruthy();
      const plats = new Set(
        inputs.filter((r) => r.symbol === o.symbol && r.source === o.source).map((r) => r.source),
      );
      expect(plats.size).toBe(1);
    }
    // When the agent-board gate is checked out next to this repo, run its own checkFold too.
    const gate = [
      process.env.PLATFORM_SEPARATION_GATE,
      path.join(homedir(), "agent-board/tools/platform-separation/gate.js"),
    ].find((p) => p && existsSync(p));
    if (gate) {
      const { checkFold } = createRequire(import.meta.url)(gate) as {
        checkFold: (i: Row[], o: Row[], opts: { keys: string[] }) => unknown[];
      };
      expect(checkFold(inputs, outputs, { keys: ["symbol"] })).toEqual([]);
      // and the pre-migration shape (no source on Holding) is the blend it catches
      expect(checkFold(inputs, [{ symbol: "AAPL" }], { keys: ["symbol"] })).toHaveLength(1);
    }
  });
});

describe("D1 adapter on the migrated schema (seam)", () => {
  const gatePath = [
    process.env.PLATFORM_SEPARATION_GATE,
    path.join(homedir(), "agent-board/tools/platform-separation/gate.js"),
  ].find((p) => p && existsSync(p));

  it("manual and IBKR buys of one symbol recompute into two platform rows (no R2)", async () => {
    const sqlite = freshAll();
    const app = createD1Db(d1Shim(sqlite));
    const at = new Date("2026-03-02T12:00:00Z");
    await app.transaction.create({
      data: { symbol: "AAPL", type: "BUY", quantity: 10, price: 100, fees: 0, executedAt: at, source: "manual" },
    });
    await app.transaction.create({
      data: { symbol: "AAPL", type: "BUY", quantity: 5, price: 120, fees: 0, executedAt: at, source: "ibkr", externalId: "ibkr:1" },
    });
    await recomputeHolding(app, "manual", "AAPL");
    await recomputeHolding(app, "ibkr", "AAPL");
    const holdings = await app.holding.findMany({ orderBy: { symbol: "asc" } });
    expect(holdings.map((h) => [h.source, h.symbol, h.quantity, h.avgCost]).sort()).toEqual([
      ["ibkr", "AAPL", 5, 120],
      ["manual", "AAPL", 10, 100],
    ]);
    // a manual sell never draws on IBKR shares
    await app.transaction.create({
      data: { symbol: "AAPL", type: "SELL", quantity: 12, price: 130, fees: 0, executedAt: new Date("2026-03-03T12:00:00Z"), source: "manual" },
    });
    await expect(recomputeHolding(app, "manual", "AAPL")).rejects.toThrow(/Cannot sell 12 AAPL: only 10 held \(manual\)/);
    if (gatePath) {
      const { checkFold } = createRequire(import.meta.url)(gatePath) as {
        checkFold: (i: unknown[], o: unknown[], opts: { keys: string[] }) => unknown[];
      };
      const inputs = await app.transaction.findMany({ orderBy: [{ id: "asc" }] });
      expect(checkFold(inputs, holdings, { keys: ["symbol"] })).toEqual([]);
    }
  });

  it("a broker sync replaces only its own broker's rows", async () => {
    const app = createD1Db(d1Shim(freshAll()));
    const row = { symbol: "AAPL", assetCategory: "STK", currency: "USD", quantity: 1 };
    await app.brokerPosition.createMany({
      data: [
        { ...row, broker: "ibkr", accountId: "U1" },
        { ...row, broker: "questrade", accountId: "questrade:9" },
        { ...row, broker: "webull", accountId: "webull:u1:a" },
        { ...row, broker: "webull", accountId: "webull:u2:a" },
      ],
    });
    await app.brokerPosition.deleteForBroker!("ibkr");
    await app.brokerPosition.deleteForBroker!("webull", "webull:u1:");
    const left = await app.brokerPosition.findMany({ orderBy: [{ accountId: "asc" }] });
    expect(left.map((r) => [r.broker, r.accountId])).toEqual([
      ["questrade", "questrade:9"],
      ["webull", "webull:u2:a"],
    ]);
  });

  it("deleteHolding scope: soft-deletes one platform's row only", async () => {
    const sqlite = freshAll();
    const app = createD1Db(d1Shim(sqlite));
    await app.holding.upsert({
      where: { source_symbol: { source: "manual", symbol: "MSFT" } },
      update: { quantity: 1, avgCost: 1 },
      create: { source: "manual", symbol: "MSFT", quantity: 1, avgCost: 1 },
    });
    await app.holding.upsert({
      where: { source_symbol: { source: "ibkr", symbol: "MSFT" } },
      update: { quantity: 2, avgCost: 2 },
      create: { source: "ibkr", symbol: "MSFT", quantity: 2, avgCost: 2 },
    });
    await app.holding.deleteMany({ where: { symbol: "MSFT", source: "manual" } });
    const live = await app.holding.findMany({ orderBy: { symbol: "asc" } });
    expect(live.map((h) => h.source)).toEqual(["ibkr"]);
  });
});
