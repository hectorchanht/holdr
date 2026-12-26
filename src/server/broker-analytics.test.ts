/**
 * Broker analytics on the real createD1Db SQL: realized P/L, commissions and
 * dividends come from one broker's rows, and (Webull, Longbridge) one user's.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// tRPC reads this at import: outside production it adds 100-500 ms per call.
vi.hoisted(() => vi.stubEnv("NODE_ENV", "production"));
vi.mock("server-only", () => ({}));
vi.mock("~/server/auth", () => ({ getServerAuthSession: async () => null }));
vi.mock("~/server/db", () => ({ getDb: () => null }));
vi.mock("~/server/market", async () => ({
  ...(await vi.importActual<object>("~/server/currency")),
  getFxRates: async () => ({ hkd: 8 }),
  resolveSymbolNames: async (s: string[]) => Object.fromEntries(s.map((x) => [x, `${x} Ltd`])),
}));

import { ibkrRouter } from "./api/routers/ibkr";
import { longbridgeRouter } from "./api/routers/longbridge";
import { questradeRouter } from "./api/routers/questrade";
import { webullRouter } from "./api/routers/webull";
import { createCallerFactory, createTRPCRouter } from "./api/trpc";
import { createD1Db, type AppDb } from "./d1db";
import { d1Shim, freshSqlite } from "./sqlite-d1.test-util";

const router = createTRPCRouter({
  webull: webullRouter, longbridge: longbridgeRouter, questrade: questradeRouter, ibkr: ibkrRouter,
});
type Broker = "webull" | "longbridge" | "questrade" | "ibkr";

let db: AppDb;
const api = (userId?: string) =>
  createCallerFactory(router)({
    db,
    session: userId ? { user: { id: userId }, expires: "2099-01-01" } : null,
    headers: new Headers(),
  } as never);
/** One closed trade (and its commission) plus one dividend for an account. */
const seed = async (broker: Broker, accountId: string, realizedPnl: number, currency = "USD") => {
  await db.brokerTrade.createMany({
    data: [{
      broker, accountId, symbol: "ACME", assetCategory: "STK", currency, tradeDate: "20260105",
      quantity: -1, tradePrice: 10, commission: -8, realizedPnl,
    }],
  });
  await db.brokerCashFlow.createMany({
    data: [{ broker, accountId, symbol: "ACME", currency, dateTime: "20260110", amount: realizedPnl / 10, type: "Dividends" }],
  });
};

beforeEach(() => {
  db = createD1Db(d1Shim(freshSqlite()));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe.each(["webull", "longbridge"] as const)("%s analytics", (broker) => {
  it("counts only the caller's rows, and nothing for a visitor", async () => {
    await seed(broker, `${broker}:u1:A`, 100);
    await seed(broker, `${broker}:u2:B`, 5000);
    await seed("ibkr", "U1", 70000);
    expect((await api("u1")[broker].analytics()).totals).toMatchObject({
      trades: 1, realizedPnl: 100, commissions: 8, dividends: 10,
    });
    expect((await api()[broker].analytics()).totals).toMatchObject({ trades: 0, realizedPnl: null, dividends: 0 });
  });

  it("a user id that is a prefix of another does not see the longer one", async () => {
    await seed(broker, `${broker}:u10:A`, 100);
    expect((await api("u1")[broker].analytics()).totals.trades).toBe(0);
  });

  it("converts HKD to USD before totalling", async () => {
    await seed(broker, `${broker}:u1:A`, 100);
    await seed(broker, `${broker}:u1:A`, 800, "HKD");
    expect((await api("u1")[broker].analytics()).totals).toMatchObject({
      realizedPnl: 200, commissions: 9, dividends: 20,
    });
  });
});

describe("shared-snapshot brokers", () => {
  it.each(["ibkr", "questrade"] as const)("%s analytics excludes every other broker's rows", async (broker) => {
    await seed("ibkr", "U1", 100);
    await seed("questrade", "questrade:111", 100);
    await seed("webull", "webull:u1:A", 5000);
    expect((await api("u1")[broker].analytics()).totals).toMatchObject({ trades: 1, realizedPnl: 100, dividends: 10 });
  });

  it("IBKR analytics carries display names", async () => {
    await seed("ibkr", "U1", 100);
    expect((await api().ibkr.analytics()).names).toEqual({ ACME: "ACME Ltd" });
  });

  // KNOWN BUG: same cause as the positions leak in broker-routers.test.ts:
  // the rows carry no user id and the procedure is public.
  it.fails("a logged-out visitor cannot read Questrade trades", async () => {
    await seed("questrade", "questrade:111", 100);
    expect((await api().questrade.analytics()).recentTrades).toEqual([]);
  });
});
