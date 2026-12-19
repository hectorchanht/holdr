// Holdr seam: exchange balances fall back to the shared top-picks chain only
// when the exchange has no spot price, with an honest price source, and the
// result flows through exchanges.valuate (the real valuation path).
import { describe, expect, it } from "vitest";

import { valuate } from "~/server/exchanges";
import { memoryStore, type FetchLike } from "./core";
import { priceToDecimal, quotesForSymbols, withTopPicksFallback } from "./holdr";

const CG = [
  { id: "bitcoin", current_price: 47161.5, price_change_percentage_24h: 4.2 },
  { id: "pepe", current_price: 0.00000712, price_change_percentage_24h: 1 },
];
function fake(mode: "up" | "down") {
  const calls: string[] = [];
  const f: FetchLike = async (url) => {
    calls.push(url);
    if (mode === "down") throw new TypeError("fetch failed");
    if (url.startsWith("https://api.coingecko.com/")) {
      const ids = new URL(url).searchParams.get("ids")!.split(",");
      return Response.json(CG.filter((c) => ids.includes(c.id)));
    }
    return new Response("", { status: 404 });
  };
  return { f, calls };
}
const opts = (f: FetchLike) => ({ store: memoryStore(), env: {}, fetchImpl: f });

describe("priceToDecimal", () => {
  it("never emits an exponent", () => {
    expect(priceToDecimal(47161.5)).toBe("47161.5");
    expect(priceToDecimal(0.00000712)).toBe("0.00000712");
    expect(priceToDecimal(0)).toBeNull();
    expect(priceToDecimal(Number.NaN)).toBeNull();
  });
});

describe("withTopPicksFallback", () => {
  it("exchange price wins; no top-picks call", async () => {
    const { f, calls } = fake("up");
    const p = withTopPicksFallback(async () => ({ price: "47000", source: "binance:x" }), opts(f));
    expect(await p("BTC")).toEqual({ price: "47000", source: "binance:x" });
    expect(calls).toHaveLength(0);
  });

  it("exchange null/throw → CoinGecko, source tagged top-picks", async () => {
    const { f } = fake("up");
    const p = withTopPicksFallback(async () => {
      throw new Error("pair not listed");
    }, opts(f));
    expect(await p("btc")).toEqual({ price: "47161.5", source: "top-picks:coingecko:bitcoin" });
  });

  it("unknown symbol is never guessed", async () => {
    const { f, calls } = fake("up");
    expect(await withTopPicksFallback(async () => null, opts(f))("ZZZQ")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("all sources down → unpriced (null), never a throw", async () => {
    const { f } = fake("down");
    expect(await withTopPicksFallback(async () => null, opts(f))("BTC")).toBeNull();
  });

  it("flows through valuate: fallback-priced asset is valued, unknown stays unpriced", async () => {
    const { f } = fake("up");
    const v = await valuate(
      [
        { asset: "BTC", quantity: "0.5" },
        { asset: "PEPE", quantity: "1000000" },
        { asset: "ZZZQ", quantity: "3" },
      ],
      withTopPicksFallback(async () => null, opts(f)),
      "2026-12-19T00:00:00.000Z",
    );
    const by = Object.fromEntries(v.items.map((i) => [i.asset, i]));
    expect(by.BTC!.valueCents).toBe(2358075n);
    expect(by.BTC!.priceSource).toBe("top-picks:coingecko:bitcoin");
    expect(by.PEPE!.priceUsd).toBe("0.00000712");
    expect(v.unpriced).toEqual(["ZZZQ"]);
  });
});

describe("quotesForSymbols", () => {
  it("maps symbols to ids and back; drops unknown", async () => {
    const { f, calls } = fake("up");
    const r = await quotesForSymbols(["BTC", "nope"], opts(f));
    expect(r.status).toBe("fresh");
    expect(r.items).toEqual([{ id: "bitcoin", symbol: "BTC", price: 47161.5, change24h: 4.2 }]);
    expect(calls[0]).toContain("ids=bitcoin&");
  });
});
