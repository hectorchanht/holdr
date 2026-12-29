/**
 * Performance numbers restricted to the connected platforms (onlySources), AI
 * insights, and the login-only IBKR merge, on the real createD1Db SQL.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  prices: {} as Record<string, number>,
  env: {} as Record<string, unknown>,
}));

// tRPC reads this at import: outside production it adds 100-500 ms per call.
vi.hoisted(() => vi.stubEnv("NODE_ENV", "production"));
vi.mock("server-only", () => ({}));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: h.env }) }));
vi.mock("~/server/auth", () => ({ getServerAuthSession: async () => null }));
vi.mock("~/server/db", () => ({ getDb: () => null }));
vi.mock("~/server/market", async () => {
  const quote = (symbol: string) => ({
    symbol, name: null, price: h.prices[symbol] ?? null, prevClose: null, dayChangePct: null,
  });
  return {
    ...(await vi.importActual<object>("~/server/currency")),
    getQuote: async (s: string) => quote(s),
    getQuotes: async (s: string[]) => s.map(quote),
    getFxRates: async () => ({ hkd: 8 }),
  };
});
vi.mock("~/server/price-history", () => ({ getPriceHistory: async () => { throw new Error("yahoo down"); } }));

import { portfolioRouter } from "./api/routers/portfolio";
import { createCallerFactory } from "./api/trpc";
import { createD1Db, type AppDb } from "./d1db";
import { d1Shim, freshSqlite } from "./sqlite-d1.test-util";

let db: AppDb;
const api = (userId?: string) =>
  createCallerFactory(portfolioRouter)({
    db, session: userId ? { user: { id: userId }, expires: "2099-01-01" } : null, headers: new Headers(),
  } as never);
const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
const ymd = (days: number) => ago(days).toISOString().slice(0, 10).replace(/-/g, "");
const ibkrTrade = (symbol: string, quantity: number, tradePrice: number, days: number, transactionId = "1") => ({
  symbol, tradeDate: ymd(days), quantity, tradePrice, commission: null, transactionId,
});
const ibkrPosition = (symbol: string, quantity: number, costBasisPrice: number) => ({ symbol, quantity, costBasisPrice });

beforeEach(() => {
  db = createD1Db(d1Shim(freshSqlite("u1")));
  h.prices = {};
  h.env = {};
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("importIbkrTrades", () => {
  it("needs a login, then merges once into the IBKR sub-ledger", async () => {
    const input = { trades: [ibkrTrade("ACME", 10, 100, 5)], positions: [ibkrPosition("ACME", 10, 100)] };
    await expect(api().importIbkrTrades(input)).rejects.toThrow("UNAUTHORIZED");
    expect(await db.transaction.findMany({ where: { userId: "u1" }, orderBy: [{ id: "asc" }] })).toEqual([]);
    expect(await api("u1").importIbkrTrades(input)).toMatchObject({ imported: 1 });
    expect(await api("u1").importIbkrTrades(input)).toMatchObject({ imported: 0, alreadyImported: 1 });
    expect(await db.holding.findMany({ where: { userId: "u1" }, orderBy: { symbol: "asc" } })).toMatchObject([
      { source: "ibkr", symbol: "ACME", quantity: 10, avgCost: 100 },
    ]);
  });
});

describe("xirr by source", () => {
  it("measures a platform's trades against that platform's value only", async () => {
    h.prices = { AAPL: 110, ACME: 300 };
    await api("u1").recordTransaction({ symbol: "AAPL", type: "BUY", quantity: 10, price: 100, executedAt: ago(365) });
    await api("u1").importIbkrTrades({
      trades: [ibkrTrade("ACME", 10, 100, 365)], positions: [ibkrPosition("ACME", 10, 100)],
    });
    const manual = await api("u1").xirr({ onlySources: [" Manual "] });
    expect(manual.contributions).toBe(1000);
    expect(manual.xirr).toBeCloseTo(0.1, 2);
    const ibkr = await api("u1").xirr({ onlySources: ["ibkr"] });
    expect(ibkr.contributions).toBe(1000);
    expect(ibkr.xirr).toBeCloseTo(2, 1);
    expect((await api("u1").xirr({})).contributions).toBe(2000);
  });

  it("nets fees out of sells and into buys", async () => {
    h.prices = { AAPL: 100 };
    await api("u1").recordTransaction({ symbol: "AAPL", type: "BUY", quantity: 10, price: 100, fees: 5, executedAt: ago(60) });
    await api("u1").recordTransaction({ symbol: "AAPL", type: "SELL", quantity: 4, price: 120, fees: 5, executedAt: ago(40) });
    expect(await api("u1").xirr({})).toMatchObject({ contributions: 1005, withdrawals: 475, currentValue: 600 });
  });
});

describe("portfolio.insights", () => {
  const input = {
    positions: [
      { symbol: "SMALL", marketValue: 1, totalPL: 0, totalPLPct: null, dayPL: null, weightPct: 1 },
      { symbol: "BIG", marketValue: 99, totalPL: 0, totalPLPct: null, dayPL: null, weightPct: 99 },
    ],
    totals: { marketValue: 100, dayPL: null, totalPL: null, totalPLPct: null },
  };

  it("sends the largest positions first and says n/a for unknown figures", async () => {
    const run = vi.fn(async (_model: string, _params: { messages: { content: string }[] }) => ({ response: " • ok " }));
    h.env = { AI: { run } };
    expect(await api().insights(input)).toMatchObject({ text: "• ok" });
    const prompt = run.mock.calls[0]![1].messages[1]!.content;
    expect(prompt.indexOf("BIG")).toBeLessThan(prompt.indexOf("SMALL"));
    expect(prompt).toContain("today n/a, all-time P/L n/a");
  });

  it("degrades to unavailable without the binding, on an empty reply, and on a failure", async () => {
    expect(await api().insights(input)).toMatchObject({ unavailable: true, reason: "no-binding" });
    h.env = { AI: { run: async () => ({ response: " " }) } };
    expect(await api().insights(input)).toMatchObject({ unavailable: true, reason: "Cloudflare: the model ended its answer without any text" });
    h.env = { AI: { run: async () => { throw new Error("quota"); } } };
    expect(await api().insights(input)).toMatchObject({ unavailable: true, reason: "Cloudflare: quota" });
  });
});
