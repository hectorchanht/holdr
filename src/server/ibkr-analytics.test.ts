import { beforeEach, describe, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => ({ rates: { hkd: 8 } as Record<string, number> }));

vi.mock("~/server/market", async () => {
  const currency = await import("~/server/currency");
  return {
    inferCurrency: currency.inferCurrency,
    toUsd: currency.toUsd,
    getFxRates: async () => fx.rates,
  };
});

import { computeAnalytics, type CashFlowLike, type TradeLike } from "./ibkr-analytics";

let seq = 0;
function trade(p: Partial<TradeLike>): TradeLike {
  return {
    id: `t${++seq}`,
    symbol: "AAPL",
    tradeDate: "20241015",
    quantity: 10,
    tradePrice: 100,
    commission: null,
    realizedPnl: null,
    openClose: "O",
    currency: "USD",
    ...p,
  } as TradeLike;
}
function flow(p: Partial<CashFlowLike>): CashFlowLike {
  return {
    id: `c${++seq}`,
    type: "Dividends",
    symbol: "AAPL",
    dateTime: "20241015;093000",
    amount: 0,
    currency: "USD",
    ...p,
  } as CashFlowLike;
}

beforeEach(() => {
  fx.rates = { hkd: 8 };
});

describe("computeAnalytics totals", () => {
  it("converts each amount to USD before summing (never mixes HKD and USD)", async () => {
    const r = await computeAnalytics(
      [
        trade({ realizedPnl: 100, commission: -1, currency: "USD" }),
        trade({ symbol: "700", realizedPnl: 800, commission: -8, currency: "HKD" }),
      ],
      [],
    );
    expect(r.totals.realizedPnl).toBe(200);
    expect(r.totals.commissions).toBe(2);
    expect(r.totals.trades).toBe(2);
  });

  it("infers HKD for numeric HKEX symbols when IBKR omits the currency", async () => {
    const r = await computeAnalytics(
      [trade({ symbol: "2225", realizedPnl: 80, currency: null as unknown as string })],
      [],
    );
    expect(r.totals.realizedPnl).toBe(10);
    expect(r.symbols[0]!.currency).toBe("HKD");
    expect(r.recentTrades[0]!.currency).toBe("HKD");
  });

  it("reports realizedPnl null when no trade carries one (not 0)", async () => {
    const r = await computeAnalytics([trade({}), trade({})], []);
    expect(r.totals.realizedPnl).toBeNull();
  });

  it("sums dividends and withholding separately, matching type case-insensitively", async () => {
    const r = await computeAnalytics(
      [],
      [
        flow({ type: "Dividends", amount: 50 }),
        flow({ type: "Payment In Lieu Of DIVIDEND", amount: 10 }),
        flow({ type: "Withholding Tax", amount: -15 }),
        flow({ type: "Deposits/Withdrawals", amount: 1000 }),
        flow({ type: "Dividends", amount: 80, currency: "HKD" }),
      ],
    );
    expect(r.totals.dividends).toBe(70);
    expect(r.totals.withholding).toBe(-15);
  });

  it("current behaviour: with no FX rates (feed down, cold cache) HKD is summed 1:1 as USD", async () => {
    // Documents a silent failure mode: getFxRates() returns {} and toUsd()
    // passes the native amount through, so HK$800 reads as US$800.
    fx.rates = {};
    const r = await computeAnalytics(
      [trade({ symbol: "700", realizedPnl: 800, currency: "HKD" })],
      [],
    );
    expect(r.totals.realizedPnl).toBe(800);
  });
});

describe("dividendsByMonth", () => {
  it("groups by YYYY-MM in USD, sorted ascending, skipping bad dates", async () => {
    const r = await computeAnalytics(
      [],
      [
        flow({ dateTime: "20241101;000000", amount: 5 }),
        flow({ dateTime: "20241015;093000", amount: 10 }),
        flow({ dateTime: "20241020", amount: 80, currency: "HKD" }),
        flow({ dateTime: "", amount: 999 }),
        flow({ dateTime: null as unknown as string, amount: 999 }),
        flow({ dateTime: "2024-10-15", amount: 999 }),
        flow({ type: "Withholding Tax", dateTime: "20241015", amount: -3 }),
      ],
    );
    expect(r.dividendsByMonth).toEqual([
      { month: "2024-10", amount: 20 },
      { month: "2024-11", amount: 5 },
    ]);
  });
});

describe("per-symbol breakdown", () => {
  it("aggregates trades, abs commissions and quantity per symbol, sorted by |realizedPnl|", async () => {
    const r = await computeAnalytics(
      [
        trade({ symbol: "AAPL", quantity: 10, realizedPnl: 5, commission: -1 }),
        trade({ symbol: "AAPL", quantity: -4, realizedPnl: 20, commission: -2 }),
        trade({ symbol: "TSLA", quantity: 3, realizedPnl: -100, commission: 1.5 }),
      ],
      [],
    );
    expect(r.symbols).toEqual([
      { symbol: "TSLA", trades: 1, realizedPnl: -100, commissions: 1.5, qty: 3, currency: "USD" },
      { symbol: "AAPL", trades: 2, realizedPnl: 25, commissions: 3, qty: 6, currency: "USD" },
    ]);
  });
});

describe("recent lists", () => {
  it("caps recent trades and cash flows at 20, keeping input order", async () => {
    const trades = Array.from({ length: 25 }, (_, i) => trade({ id: `T${i}` }));
    const flows = Array.from({ length: 25 }, (_, i) => flow({ id: `C${i}` }));
    const r = await computeAnalytics(trades, flows);
    expect(r.recentTrades).toHaveLength(20);
    expect(r.recentTrades[0]!.id).toBe("T0");
    expect(r.recentCashFlows).toHaveLength(20);
    expect(r.recentCashFlows[19]!.id).toBe("C19");
    expect(r.totals.trades).toBe(25);
  });
});
