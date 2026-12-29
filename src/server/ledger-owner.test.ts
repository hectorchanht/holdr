/**
 * Who may see and change the trade log: only the signed-in user it belongs to.
 * Runs on the real createD1Db SQL. Every portfolio procedure is listed here, so
 * a new one fails the first test until someone decides who may call it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

vi.hoisted(() => vi.stubEnv("NODE_ENV", "production"));
vi.mock("server-only", () => ({}));
vi.mock("~/server/auth", () => ({ getServerAuthSession: async () => null }));
vi.mock("~/server/db", () => ({ getDb: () => null }));
vi.mock("~/server/market", async () => {
  const quote = (symbol: string) => ({ symbol, name: null, price: 150, prevClose: 140, dayChangePct: null });
  return {
    ...(await vi.importActual<object>("~/server/currency")),
    getQuote: async (s: string) => quote(s),
    getQuotes: async (s: string[]) => s.map(quote),
    getFxRates: async () => ({ hkd: 8 }),
    resolveSymbolNames: async () => ({}),
  };
});
vi.mock("~/server/price-history", () => ({ getPriceHistory: async () => ({ bars: [] }) }));

import { appRouter } from "./api/root";
import { createCallerFactory } from "./api/trpc";
import { createD1Db, type AppDb } from "./d1db";
import { d1Shim, freshSqlite } from "./sqlite-d1.test-util";

let sqlite: DatabaseSync;
let db: AppDb;
const as = (userId?: string) =>
  createCallerFactory(appRouter)({
    db,
    session: userId ? { user: { id: userId, email: `${userId}@example.com` }, expires: "2099-01-01" } : null,
    headers: new Headers(),
  } as never);

const TABLES = ["Transaction", "Holding", "DeletedTransaction", "PortfolioSnapshot", "BrokerPosition", "BrokerTrade", "BrokerCashFlow"];
const dump = () => JSON.stringify(TABLES.map((t) => sqlite.prepare(`SELECT * FROM "${t}" ORDER BY "id"`).all()));

const when = new Date(Date.UTC(2026, 0, 5, 12));
const buy = { symbol: "SECRETCO", type: "BUY" as const, quantity: 7, price: 123, executedAt: when };
const backup = { version: 3 as const, transactions: [{ ...buy, symbol: "EVIL" }] };

let txnId: string;
beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  sqlite = freshSqlite();
  sqlite.exec(`INSERT INTO "User" ("id","email") VALUES ('u1','u1@example.com'),('u2','u2@example.com')`);
  db = createD1Db(d1Shim(sqlite));
  txnId = (await as("u1").portfolio.recordTransaction(buy)).id;
  await as("u1").portfolio.recordTransaction({ ...buy, symbol: "GONECO" });
  await as("u1").portfolio.deleteHolding({ symbol: "GONECO" });
  await as("u1").portfolio.recordSnapshot({});
});

type Api = ReturnType<typeof as>["portfolio"];
/** Reads and writes of the log itself: an anonymous caller is turned away. */
const REFUSED: Record<string, (p: Api) => Promise<unknown>> = {
  transactions: (p) => p.transactions({}),
  flair: (p) => p.flair({ symbols: ["SECRETCO"] }),
  exportBackup: (p) => p.exportBackup(),
  recordTransaction: (p) => p.recordTransaction({ ...buy, symbol: "EVIL" }),
  updateTransaction: (p) => p.updateTransaction({ ...buy, id: txnId, quantity: 1 }),
  deleteTransaction: (p) => p.deleteTransaction({ id: txnId }),
  deleteHolding: (p) => p.deleteHolding({ symbol: "SECRETCO" }),
  clearManualData: (p) => p.clearManualData({ includeIbkr: true }),
  importBackup: (p) => p.importBackup(backup),
  importIbkrTrades: (p) => p.importIbkrTrades({ trades: [], positions: [] }),
  recordSnapshot: (p) => p.recordSnapshot({}),
  clearSnapshots: (p) => p.clearSnapshots(),
};
/** Maths over positions the browser sends: open to visitors, blind to any stored log. */
const COMPUTED: Record<string, (p: Api) => Promise<unknown>> = {
  summary: (p) => p.summary({}),
  handsStats: (p) => p.handsStats({}),
  equityCurve: (p) => p.equityCurve({ days: 0 }),
  xirr: (p) => p.xirr({}),
};
/** Touch no stored data at all. */
const STATELESS = ["quote", "insights"];

it("every portfolio procedure has a decision on who may call it", () => {
  const all = Object.keys(appRouter._def.procedures).filter((p) => p.startsWith("portfolio.")).map((p) => p.slice(10));
  expect(all.sort()).toEqual([...Object.keys(REFUSED), ...Object.keys(COMPUTED), ...STATELESS].sort());
});

describe("a visitor without a session", () => {
  it.each(Object.keys(REFUSED))("is refused: %s", async (name) => {
    const before = dump();
    await expect(REFUSED[name]!(as().portfolio)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(dump()).toBe(before);
  });

  it.each(Object.keys(COMPUTED))("%s answers as if no log existed", async (name) => {
    const seen = await COMPUTED[name]!(as().portfolio);
    sqlite.exec(TABLES.map((t) => `DELETE FROM "${t}";`).join(""));
    expect(seen).toEqual(await COMPUTED[name]!(as().portfolio));
  });
});

describe("another signed-in user", () => {
  it("sees none of the owner's log", async () => {
    const p = as("u2").portfolio;
    expect(await p.transactions({})).toEqual([]);
    expect((await p.exportBackup()).transactions).toEqual([]);
    expect(await p.flair({ symbols: ["SECRETCO"] })).toEqual({});
    for (const name of Object.keys(COMPUTED)) {
      expect(await COMPUTED[name]!(p), name).toEqual(await COMPUTED[name]!(as().portfolio));
    }
  });

  it("cannot edit or delete the owner's trade by its id", async () => {
    const before = dump();
    await expect(REFUSED.updateTransaction!(as("u2").portfolio)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(REFUSED.deleteTransaction!(as("u2").portfolio)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(dump()).toBe(before);
  });

  it("wipes, restores and snapshots only their own rows", async () => {
    const mine = async () => [await as("u1").portfolio.transactions({}), (await as("u1").portfolio.summary({})).rows];
    const before = await mine();
    const p = as("u2").portfolio;
    await p.recordTransaction({ ...buy, quantity: 1 });
    await p.deleteHolding({ symbol: "SECRETCO" });
    await p.importBackup(backup);
    await p.clearManualData({ includeIbkr: true });
    await p.recordSnapshot({});
    expect(await p.clearSnapshots()).toEqual({ ok: true, cleared: 1 });
    expect(await mine()).toEqual(before);
    expect(await as("u1").portfolio.clearSnapshots()).toEqual({ ok: true, cleared: 1 });
  });

  it("can import the same IBKR trade: one user's keys and deletions never block another's", async () => {
    const trades = [{ symbol: "MSFT", tradeDate: "20260105", quantity: 2, tradePrice: 10, commission: 0, transactionId: "77" }];
    expect((await as("u1").portfolio.importIbkrTrades({ trades })).imported).toBe(1);
    await as("u1").portfolio.deleteHolding({ symbol: "MSFT" });
    expect((await as("u1").portfolio.importIbkrTrades({ trades })).imported).toBe(0);
    expect((await as("u2").portfolio.importIbkrTrades({ trades })).imported).toBe(1);
    expect((await as("u2").portfolio.summary({})).rows.map((r) => r.symbol)).toEqual(["MSFT"]);
  });
});

describe("broker snapshots", () => {
  // One stored IBKR and one Questrade snapshot, both u1's.
  beforeEach(async () => {
    for (const broker of ["ibkr", "questrade"] as const) {
      await db.brokerPosition.createMany({
        data: [{ broker, accountId: `${broker}:u1:ACCT9`, symbol: "SECRETCO", assetCategory: "STK", currency: "USD", quantity: 7 }],
      });
      await db.brokerTrade.createMany({
        data: [{ broker, accountId: `${broker}:u1:ACCT9`, symbol: "SECRETCO", assetCategory: "STK", currency: "USD", tradeDate: "20260105", quantity: 7, tradePrice: 1 }],
      });
      await db.brokerCashFlow.createMany({
        data: [{ broker, accountId: `${broker}:u1:ACCT9`, currency: "USD", dateTime: "20260105", amount: 5, type: "Dividends" }],
      });
    }
  });

  it.each(["ibkr", "questrade"] as const)("%s: only the owner reads them", async (broker) => {
    for (const who of [undefined, "u2"]) {
      expect(await as(who)[broker].status()).toMatchObject({ positionCount: 0, positions: [], lastSyncedAt: null });
      expect((await as(who)[broker].analytics()).totals).toMatchObject({ trades: 0, dividends: 0 });
    }
    const mine = await as("u1")[broker].status();
    expect(mine.positionCount).toBe(1);
    expect(JSON.stringify(mine)).toContain("ACCT9");
    expect(JSON.stringify(mine)).not.toContain("u1:");
    expect((await as("u1")[broker].analytics()).totals.trades).toBe(1);
  });
});
