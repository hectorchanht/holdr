/**
 * Portfolio history on the real createD1Db SQL: daily snapshots, which source
 * the equity curve picks, and the hands stats. Yahoo and FX are the only stubs.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

import type { DailyBar } from "~/server/yahoo";

const h = vi.hoisted(() => ({
  prices: {} as Record<string, number>,
  fx: { hkd: 8 } as Record<string, number>,
  bars: {} as Record<string, unknown[]>,
}));

vi.mock("server-only", () => ({}));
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
    getFxRates: async () => h.fx,
  };
});
vi.mock("~/server/yahoo", () => ({
  getDailyCloses: async (symbol: string, from: Date, to: Date) => {
    const bars = h.bars[symbol] as DailyBar[] | undefined;
    if (!bars) throw new Error("yahoo down");
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    return bars.filter((b) => b.date >= iso(from) && b.date <= iso(to));
  },
}));

import { portfolioRouter } from "./api/routers/portfolio";
import { createCallerFactory } from "./api/trpc";
import { createD1Db, type AppDb } from "./d1db";
import { d1Shim, freshSqlite } from "./sqlite-d1.test-util";

let sqlite: DatabaseSync;
let db: AppDb;
const api = () =>
  createCallerFactory(portfolioRouter)({ db, session: { user: { id: "u1" }, expires: "2099-01-01" }, headers: new Headers() } as never);

const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
const iso = (days: number) => ago(days).toISOString().slice(0, 10);
/** One bar per day, oldest first, ending today. */
const bars = (...closes: number[]): DailyBar[] =>
  closes.map((close, i) => ({ date: iso(closes.length - 1 - i), close, adjclose: null }));
const buy = (symbol: string, quantity: number, price: number, daysAgo: number) =>
  api().recordTransaction({ symbol, type: "BUY", quantity, price, executedAt: ago(daysAgo) });
const snapshot = (date: string, marketValue: number) => {
  const v = { marketValue, costBasis: null };
  const key = { userId: "u1", date };
  return db.portfolioSnapshot.upsert({ where: { userId_date: key }, create: { ...key, ...v }, update: v });
};
const snapshots = () => db.portfolioSnapshot.findMany({ where: { userId: "u1" }, orderBy: [{ date: "asc" }] });

beforeEach(() => {
  sqlite = freshSqlite("u1");
  db = createD1Db(d1Shim(sqlite));
  h.prices = {};
  h.fx = { hkd: 8 };
  h.bars = {};
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("recordSnapshot", () => {
  const position = (over: object) => ({ symbol: "MSFT", quantity: 2, markPrice: 50, label: "IBKR", ...over });

  it("keeps one row per day, the latest", async () => {
    await api().recordSnapshot({ brokerPositions: [position({ costBasisPrice: 40 })] });
    await api().recordSnapshot({ brokerPositions: [position({ costBasisPrice: 40, markPrice: 60 })] });
    expect(await snapshots()).toMatchObject([{ marketValue: 120, costBasis: 80, totalPL: 40, holdingsCount: 1 }]);
  });

  it("stores an unknown cost as null, not zero", async () => {
    await api().recordSnapshot({ brokerPositions: [position({})] });
    expect(await snapshots()).toMatchObject([{ marketValue: 100, costBasis: null, totalPL: null }]);
  });

  // KNOWN BUG: with every FX source down on a cold start getFxRates() is {},
  // and toUsd() then passes HKD through as USD (~7.8x too high).
  it.fails("does not store HKD as USD when no FX rate is known", async () => {
    h.fx = {};
    await api().recordSnapshot({ brokerPositions: [position({ symbol: "0700", currency: "HKD", markPrice: 400 })] });
    expect((await snapshots()).map((s) => s.marketValue)).not.toContain(800);
  });

  it("clearSnapshots removes them all", async () => {
    await snapshot(iso(2), 1);
    await snapshot(iso(1), 2);
    expect(await api().clearSnapshots()).toEqual({ ok: true, cleared: 2 });
    expect(await snapshots()).toEqual([]);
  });
});

describe("equityCurve", () => {
  it("values past days at that day's close and ends on the live value", async () => {
    h.bars = { AAPL: bars(100, 110, 120, 130) };
    h.prices = { AAPL: 150 };
    await buy("AAPL", 10, 100, 3);
    const c = await api().equityCurve({ days: 0 });
    expect(c.source).toBe("true");
    expect(c.points.map((p) => p.value)).toEqual([1000, 1100, 1200, 1500]);
    expect(c.legSources).toEqual(["manual"]);
  });

  it("re-reading keeps one stored bar per day and lets revised closes win", async () => {
    h.bars = { AAPL: bars(100, 110, 120, 130) };
    h.prices = { AAPL: 150 };
    await buy("AAPL", 10, 100, 3);
    await api().equityCurve({ days: 0 });
    h.bars = { AAPL: bars(100, 110, 125, 130) };
    const c = await api().equityCurve({ days: 0 });
    expect(c.points.map((p) => p.value)).toEqual([1000, 1100, 1250, 1500]);
    expect(sqlite.prepare(`SELECT count(*) AS n FROM "YahooDailyBar"`).get()).toEqual({ n: 4 });
  });

  it("lists a symbol without price history as estimated at cost", async () => {
    h.prices = { XYZ: 12 };
    await buy("XYZ", 10, 10, 3);
    const c = await api().equityCurve({ days: 0 });
    expect(c).toMatchObject({ source: "true", estimatedSymbols: [{ symbol: "XYZ" }] });
    expect(c.points.map((p) => p.value)).toEqual([100, 100, 100, 120]);
  });

  it("uses snapshots in range when there is no trade log", async () => {
    expect(await api().equityCurve({ days: 30 })).toMatchObject({ source: "none", points: [] });
    await snapshot(iso(60), 1);
    await snapshot(iso(5), 2);
    expect((await api().equityCurve({ days: 30 })).source).toBe("none");
    await snapshot(iso(4), 3);
    expect(await api().equityCurve({ days: 30 })).toMatchObject({
      source: "snapshots",
      points: [{ value: 2 }, { value: 3 }],
    });
  });

  it("a filter that matches no trades never falls back to unfiltered snapshots", async () => {
    await snapshot(iso(2), 1);
    await snapshot(iso(1), 2);
    await buy("AAPL", 1, 100, 3);
    expect(await api().equityCurve({ days: 30, onlySources: ["ibkr"] })).toEqual({
      source: "none", points: [], legSources: [],
    });
  });

  it("without any HKD rate falls back rather than drawing a true curve", async () => {
    h.fx = {};
    h.bars = { "0700": bars(400, 400, 400) };
    await snapshot(iso(2), 7);
    await snapshot(iso(1), 8);
    await buy("0700", 10, 400, 2);
    expect(await api().equityCurve({ days: 30 })).toMatchObject({
      source: "snapshots", points: [{ value: 7 }, { value: 8 }],
    });
  });
});

describe("handsStats", () => {
  it("reports tenure and drawdown since the first buy, and nulls for a position with no trades", async () => {
    h.bars = { AAPL: bars(500, 100, 200, 150, 180) };
    h.prices = { AAPL: 180 };
    await buy("AAPL", 1, 100, 3);
    const s = await api().handsStats({
      brokerPositions: [{ symbol: "MSFT", quantity: 1, markPrice: 900, label: "FUTU" }],
    });
    expect(s.positions).toMatchObject([
      { symbol: "MSFT", firstBuyDate: null, daysHeld: null, maxDrawdownPct: null },
      { symbol: "AAPL", firstBuyDate: iso(3), daysHeld: 3, maxDrawdownPct: 0.25 },
    ]);
    expect(s.longestHeld?.symbol).toBe("AAPL");
    expect(s.deepestDip?.symbol).toBe("AAPL");
    expect(s.buyMonths).toBe(1);
  });

  it("a failed price fetch leaves the drawdown unknown", async () => {
    h.prices = { AAPL: 180 };
    await buy("AAPL", 1, 100, 3);
    expect((await api().handsStats({})).positions).toMatchObject([{ daysHeld: 3, maxDrawdownPct: null }]);
  });
});
