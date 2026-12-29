/**
 * Seam test for R3 "soft delete by default" on the trade log (canon
 * Dawn-App-Playbook §A, conv-575; todo janitor-repair-mac32-softdelete-r3).
 * Every committed migration, the real createD1Db SQL and the real router: fails
 * if an action drops a Transaction, Holding or PortfolioSnapshot row, or if a
 * deleted row still shows up in a read.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/market", async () => (await import("./router.test-util")).marketStub(() => ({ price: null }), () => ({ hkd: 8 })));

import { callAs } from "./router.test-util";
import { portfolioRouter } from "./api/routers/portfolio";
import { createD1Db, type AppDb } from "./d1db";
import { importIbkrTrades } from "./ibkr-import";
import { d1Shim, freshSqlite } from "./sqlite-d1.test-util";

let sqlite: DatabaseSync;
let db: AppDb;
const api = () => callAs(portfolioRouter, db, "u1");

const day = (d: number) => new Date(Date.UTC(2026, 0, d, 12));
const buy = (symbol: string, quantity: number, d: number, externalId?: string) =>
  db.transaction.create({
    data: {
      userId: "u1", symbol, type: "BUY", quantity, price: 10, fees: 1.5, note: "why I bought", executedAt: day(d),
      source: externalId ? "ibkr" : "manual", externalId: externalId ?? null,
    },
  });
/** [live, deleted] row counts of a table. */
const rows = (table: string) => {
  const n = (is: string) =>
    (sqlite.prepare(`SELECT COUNT(*) n FROM "${table}" WHERE "deletedAt" ${is} NULL`).get() as { n: number }).n;
  return [n("IS"), n("IS NOT")];
};

beforeEach(() => {
  sqlite = freshSqlite("u1");
  db = createD1Db(d1Shim(sqlite));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("a deleted trade stays in the table, whole", () => {
  it("deleteTransaction keeps fees and note, and hides the row everywhere", async () => {
    const gone = await buy("AAPL", 5, 1);
    await api().deleteTransaction({ id: gone.id });
    expect(sqlite.prepare(`SELECT "fees","note" FROM "Transaction" WHERE "deletedAt" IS NOT NULL`).get()).toEqual({
      fees: 1.5,
      note: "why I bought",
    });
    expect(await api().transactions({})).toEqual([]);
    expect((await api().exportBackup()).transactions).toEqual([]);
    expect(await api().flair({ symbols: ["AAPL"] })).toEqual({});
    const edit = { id: gone.id, type: "BUY" as const, quantity: 1, price: 1, executedAt: day(1) };
    await expect(api().updateTransaction(edit)).rejects.toThrow(/not found/i);
  });

  it("deleteHolding and clearManualData drop no row", async () => {
    await buy("AAPL", 1, 1);
    await buy("AAPL", 2, 2, "ibkr:1");
    await api().recordTransaction({ symbol: "TSLA", type: "BUY", quantity: 1, price: 10, executedAt: day(3) });
    await api().deleteHolding({ symbol: "AAPL", source: "ibkr" });
    expect(rows("Transaction")).toEqual([2, 1]);
    await api().clearManualData({ includeIbkr: true });
    expect(rows("Transaction")).toEqual([0, 3]);
    expect(rows("Holding")).toEqual([0, 1]);
  });

  it("restoring a backup keeps the log it replaces, IBKR keys included", async () => {
    await buy("AAPL", 3, 1, "ibkr:1");
    await buy("MSFT", 1, 2);
    const backup = JSON.parse(JSON.stringify(await api().exportBackup())) as never;
    await api().importBackup(backup);
    expect(rows("Transaction")).toEqual([2, 2]);
    await api().importBackup(backup);
    expect(rows("Transaction")).toEqual([2, 4]);
  });

  it("an IBKR key is still unique among live trades", async () => {
    await buy("AAPL", 1, 1, "ibkr:1");
    await expect(buy("AAPL", 1, 1, "ibkr:1")).rejects.toThrow(/unique/i);
  });

  it("the split repair re-imports a trade and keeps the row it replaces", async () => {
    await buy("NVDA", 100, 5, "ibkr:9");
    const trade = {
      symbol: "NVDA", tradeDate: "20260105", quantity: 100, tradePrice: 10, commission: 0, transactionId: "9",
    };
    const position = { symbol: "NVDA", quantity: 1000, costBasisPrice: 1 };
    const stats = await importIbkrTrades(db, "u1", [trade], [position]);
    expect(stats.repairedSymbols).toEqual(["NVDA"]);
    expect(rows("Transaction")).toEqual([1, 1]);
    expect((await api().transactions({})).map((t) => t.quantity)).toEqual([1000]);
  });
});

describe("daily snapshots", () => {
  it("clearSnapshots hides them; recording the same day again brings that day back", async () => {
    await api().recordSnapshot({});
    expect(await api().clearSnapshots()).toEqual({ ok: true, cleared: 1 });
    expect(rows("PortfolioSnapshot")).toEqual([0, 1]);
    expect(await api().clearSnapshots()).toEqual({ ok: true, cleared: 0 });
    await api().recordSnapshot({});
    expect(rows("PortfolioSnapshot")).toEqual([1, 0]);
  });
});

it("no source file hard-deletes a ledger row", () => {
  const src = path.resolve(__dirname, "..");
  const hard = /DELETE\s+FROM\s+"?(Transaction|Holding|PortfolioSnapshot)\b|\.(transaction|holding|portfolioSnapshot)\.delete(Many)?\s*\(/;
  const offenders = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
    (f) =>
      /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && statSync(path.join(src, f)).isFile() &&
      hard.test(readFileSync(path.join(src, f), "utf8")),
  );
  expect(offenders).toEqual([]);
});
