/**
 * Portfolio router on the real createD1Db SQL: the mutations that rewrite or
 * delete the user's trade log, and the money maths in the summary.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

const h = vi.hoisted(() => ({ prices: {} as Record<string, [number, number]>, asked: [] as string[] }));

vi.mock("server-only", () => ({}));
vi.mock("~/server/auth", () => ({ getServerAuthSession: async () => null }));
vi.mock("~/server/db", () => ({ getDb: () => null }));
vi.mock("~/server/market", async () => {
  const quote = (symbol: string) => {
    h.asked.push(symbol);
    const p = h.prices[symbol];
    return { symbol, name: p ? `${symbol} Inc` : null, price: p?.[0] ?? null, prevClose: p?.[1] ?? null, dayChangePct: null };
  };
  return {
    ...(await vi.importActual<object>("~/server/currency")),
    getQuote: async (s: string) => quote(s),
    getQuotes: async (s: string[]) => s.map(quote),
    getFxRates: async () => ({ hkd: 8 }),
  };
});

import { portfolioRouter } from "./api/routers/portfolio";
import { createCallerFactory } from "./api/trpc";
import { createD1Db, type AppDb } from "./d1db";
import { d1Shim, freshSqlite } from "./sqlite-d1.test-util";

let sqlite: DatabaseSync;
let db: AppDb;
const api = (userId?: string) =>
  createCallerFactory(portfolioRouter)({
    db,
    session: userId ? { user: { id: userId, email: `${userId}@example.com` }, expires: "2099-01-01" } : null,
    headers: new Headers(),
  } as never);

const day = (d: number) => new Date(Date.UTC(2026, 0, d, 12));
const trade = (symbol: string, type: "BUY" | "SELL", quantity: number, price: number, d: number, externalId?: string) =>
  db.transaction.create({
    data: {
      symbol, type, quantity, price, fees: 0, executedAt: day(d),
      source: externalId ? "ibkr" : "manual", externalId: externalId ?? null,
    },
  });
const log = async () =>
  (await db.transaction.findMany({ orderBy: [{ executedAt: "asc" }] })).map(
    (t) => [t.source, t.symbol, t.type, t.quantity],
  );
const holdings = async () =>
  (await db.holding.findMany({ orderBy: { symbol: "asc" } })).map((x) => [x.source, x.symbol, x.quantity, x.avgCost]);
const stones = async () => (await db.deletedTransaction.findMany()).map((s) => s.externalId);

beforeEach(() => {
  sqlite = freshSqlite();
  sqlite.exec(`INSERT INTO "User" ("id","email") VALUES ('u1','u1@example.com'),('u2','u2@example.com')`);
  db = createD1Db(d1Shim(sqlite));
  h.prices = {};
  h.asked = [];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("recordTransaction", () => {
  it("normalises the symbol, folds fees into cost and backfills the name", async () => {
    h.prices = { AAPL: [120, 110] };
    await api().recordTransaction({ symbol: " aapl ", type: "BUY", quantity: 10, price: 100, fees: 5, executedAt: day(1) });
    await api().recordTransaction({ symbol: "AAPL", type: "SELL", quantity: 4, price: 120, executedAt: day(2) });
    expect(await holdings()).toEqual([["manual", "AAPL", 6, 100.5]]);
    expect((await db.holding.findMany({ orderBy: { symbol: "asc" } }))[0]!.name).toBe("AAPL Inc");
  });

  it("a manual sell cannot draw on IBKR shares", async () => {
    await trade("AAPL", "BUY", 10, 100, 1, "ibkr:1");
    await expect(
      api().recordTransaction({ symbol: "AAPL", type: "SELL", quantity: 1, price: 100, executedAt: day(2) }),
    ).rejects.toThrow(/only 0 held/);
  });

  // KNOWN BUG: the row is written before the oversell check, and nothing
  // removes it, so the rejected sell poisons every later recompute.
  it.fails("a rejected oversell leaves no row in the log", async () => {
    await trade("AAPL", "BUY", 1, 100, 1);
    await expect(
      api().recordTransaction({ symbol: "AAPL", type: "SELL", quantity: 5, price: 100, executedAt: day(2) }),
    ).rejects.toThrow(/Cannot sell/);
    expect(await log()).toEqual([["manual", "AAPL", "BUY", 1]]);
  });
});

describe("updateTransaction", () => {
  const edit = (id: string, quantity: number) =>
    api().updateTransaction({ id, type: "SELL", quantity, price: 100, executedAt: day(2) });

  it("recomputes the holding, and 404s on an unknown id", async () => {
    await trade("AAPL", "BUY", 10, 100, 1);
    const sell = await trade("AAPL", "SELL", 1, 100, 2);
    await edit(sell.id, 4);
    expect(await holdings()).toEqual([["manual", "AAPL", 6, 100]]);
    await expect(edit("nope", 1)).rejects.toThrow(/not found/i);
  });

  // KNOWN BUG: same write-before-validate order as recordTransaction.
  it.fails("a rejected oversell edit leaves the original row intact", async () => {
    await trade("AAPL", "BUY", 10, 100, 1);
    const sell = await trade("AAPL", "SELL", 1, 100, 2);
    await expect(edit(sell.id, 50)).rejects.toThrow(/Cannot sell/);
    expect((await db.transaction.findUnique({ where: { id: sell.id } }))?.quantity).toBe(1);
  });
});

describe("deletes", () => {
  it("deleteTransaction tombstones the IBKR row so a sync cannot restore it", async () => {
    await trade("AAPL", "BUY", 10, 100, 1, "ibkr:1");
    const gone = await trade("AAPL", "BUY", 5, 130, 2, "ibkr:2");
    await api().deleteTransaction({ id: gone.id });
    expect(await stones()).toEqual(["ibkr:2"]);
    expect(await holdings()).toEqual([["ibkr", "AAPL", 10, 100]]);
    await expect(api().deleteTransaction({ id: gone.id })).rejects.toThrow(/not found/i);
  });

  it("deleteHolding with a source leaves the other platform's rows alone", async () => {
    await trade("AAPL", "BUY", 1, 100, 1);
    await trade("AAPL", "BUY", 2, 100, 2, "ibkr:1");
    await trade("MSFT", "BUY", 3, 100, 3, "ibkr:2");
    await api().deleteHolding({ symbol: "AAPL", source: "ibkr" });
    expect(await log()).toEqual([["manual", "AAPL", "BUY", 1], ["ibkr", "MSFT", "BUY", 3]]);
    expect(await stones()).toEqual(["ibkr:1"]);
  });

  it("clearManualData keeps IBKR rows by default; a full reset tombstones them", async () => {
    await api().recordTransaction({ symbol: "TSLA", type: "BUY", quantity: 1, price: 10, executedAt: day(1) });
    await trade("AAPL", "BUY", 2, 100, 2, "ibkr:1");
    expect((await api().clearManualData({})).deletedTrades).toBe(1);
    expect(await log()).toEqual([["ibkr", "AAPL", "BUY", 2]]);
    expect(await holdings()).toEqual([]);
    expect(await stones()).toEqual([]);
    await api().clearManualData({ includeIbkr: true });
    expect(await log()).toEqual([]);
    expect(await stones()).toEqual(["ibkr:1"]);
  });
});

describe("backup", () => {
  it("export → import restores log, holdings and only this user's alerts", async () => {
    await api().recordTransaction({ symbol: "TSLA", type: "BUY", quantity: 2, price: 10, fees: 1, executedAt: day(1) });
    await trade("AAPL", "BUY", 3, 100, 2, "ibkr:1");
    for (const userId of ["u1", "u2"]) {
      await db.priceAlert.create({
        data: { userId, email: `${userId}@example.com`, symbol: "TSLA", targetPrice: 50, direction: "above" },
      });
    }
    const backup = await api("u1").exportBackup();
    expect(backup.priceAlerts).toHaveLength(1);
    await api().clearManualData({ includeIbkr: true });

    const r = await api("u1").importBackup(JSON.parse(JSON.stringify(backup)) as never);
    expect(r).toEqual({ ok: true, restored: 2, alertsRestored: 1 });
    expect(await log()).toEqual([["manual", "TSLA", "BUY", 2], ["ibkr", "AAPL", "BUY", 3]]);
    expect(await holdings()).toEqual([["ibkr", "AAPL", 3, 100], ["manual", "TSLA", 2, 10.5]]);
    const alerts = await db.priceAlert.findMany({ where: { active: true, deletedAt: null } });
    expect(alerts.map((x) => x.userId).sort()).toEqual(["u1", "u2"]);
  });

  it("anonymous export carries no price alerts", async () => {
    await db.priceAlert.create({
      data: { userId: "u1", email: "u1@example.com", symbol: "TSLA", targetPrice: 50, direction: "above" },
    });
    expect((await api().exportBackup()).priceAlerts).toEqual([]);
  });

  it("infers the platform of legacy rows from the IBKR externalId", async () => {
    const row = { type: "BUY", quantity: 1, price: 1, executedAt: day(1) };
    await api().importBackup({
      version: 1,
      transactions: [{ ...row, symbol: "A", externalId: "ibkr:9" }, { ...row, symbol: "B" }],
    });
    expect((await holdings()).map((x) => x.slice(0, 2))).toEqual([["ibkr", "A"], ["manual", "B"]]);
  });

  // KNOWN BUG: the live log is wiped before the backup is validated, so a bad
  // file destroys the existing data and then errors.
  it.fails("a backup that fails to restore leaves the existing log untouched", async () => {
    await trade("AAPL", "BUY", 3, 100, 1);
    await expect(
      api().importBackup({
        version: 3,
        transactions: [{ symbol: "MSFT", type: "SELL", quantity: 1, price: 1, executedAt: day(1) }],
      }),
    ).rejects.toThrow(/Cannot sell/);
    expect(await log()).toEqual([["manual", "AAPL", "BUY", 3]]);
  });
});

describe("summary", () => {
  it("converts HKD to USD and weights rows on the USD total", async () => {
    h.prices = { "0700": [400, 392], AAPL: [150, 140] };
    await api().recordTransaction({ symbol: "0700", type: "BUY", quantity: 10, price: 320, executedAt: day(1) });
    await api().recordTransaction({ symbol: "AAPL", type: "BUY", quantity: 10, price: 100, executedAt: day(1) });
    const s = await api().summary({});
    expect(s.totals).toMatchObject({ marketValue: 2000, costBasis: 1400, totalPL: 600, dayPL: 110, holdingsCount: 2 });
    expect(s.rows.map((r) => [r.symbol, r.currency, r.marketValue, r.weightPct])).toEqual([
      ["0700", "HKD", 500, 25],
      ["AAPL", "USD", 1500, 75],
    ]);
  });

  it("never prices a crypto-exchange token with the stock sharing its ticker", async () => {
    h.prices = { SLP: [20, 20] };
    const s = await api().summary({
      brokerPositions: [{ symbol: "SLP", quantity: 1000, markPrice: null, label: "BINANCE" }],
    });
    expect(h.asked).not.toContain("SLP");
    expect(s.totals.marketValue).toBe(0);
  });

  it("reports unknown P/L, not phantom profit, when any cost is missing", async () => {
    const s = await api().summary({
      brokerPositions: [
        { symbol: "BTC", quantity: 1, markPrice: 100, label: "BINANCE" },
        { symbol: "MSFT", quantity: 1, markPrice: 50, costBasisPrice: 40, label: "IBKR" },
      ],
    });
    expect(s.totals).toMatchObject({ marketValue: 150, costBasis: null, totalPL: null, totalPLPct: null, brokerMissingBasis: 1 });
  });

  it("an IBKR ledger row replaces only the IBKR snapshot of the same symbol", async () => {
    h.prices = { AAPL: [100, 100] };
    await trade("AAPL", "BUY", 2, 90, 1, "ibkr:1");
    await db.holding.upsert({
      where: { source_symbol: { source: "ibkr", symbol: "AAPL" } },
      update: { quantity: 2, avgCost: 90 },
      create: { source: "ibkr", symbol: "AAPL", quantity: 2, avgCost: 90 },
    });
    const s = await api().summary({
      brokerPositions: [
        { symbol: "AAPL", quantity: 2, markPrice: 100, label: "IBKR" },
        { symbol: "AAPL", quantity: 5, markPrice: 100, label: "FUTU" },
      ],
    });
    expect(s.rows.map((r) => [r.brokerLabel, r.quantity])).toEqual([["IBKR", 2], ["FUTU", 5]]);
    expect(s.totals.marketValue).toBe(700);
  });
});

describe("xirr", () => {
  it("stays null under 30 days of history and counts HKD flows in USD", async () => {
    h.prices = { "0700": [440, 440] };
    const buy = (daysAgo: number) =>
      api().recordTransaction({
        symbol: "0700", type: "BUY", quantity: 10, price: 400, executedAt: new Date(Date.now() - daysAgo * 86_400_000),
      });
    await buy(10);
    const young = await api().xirr({});
    expect(young.xirr).toBeNull();
    expect(young.contributions).toBe(500);
    sqlite.exec(`DELETE FROM "Transaction"; DELETE FROM "Holding"`);
    await buy(365);
    expect((await api().xirr({})).xirr).toBeCloseTo(0.1, 2);
  });
});
