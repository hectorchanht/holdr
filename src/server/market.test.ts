import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const cfEnv: { FINNHUB_API_KEY?: string } = {};
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({ env: cfEnv }),
}));

type MarketModule = typeof import("./market");

// market.ts keeps module-level caches (quotes 60s, FX 1h): load a fresh
// module per test so cache state never leaks between cases.
async function loadMarket(): Promise<MarketModule> {
  vi.resetModules();
  return import("./market");
}

const fetchMock = vi.fn<typeof fetch>();

function json(body: unknown, ok = true): Response {
  return { ok, json: async () => body, text: async () => JSON.stringify(body) } as Response;
}
function text(body: string, ok = true): Response {
  return { ok, text: async () => body, json: async () => JSON.parse(body) as unknown } as Response;
}

function yahooBody(closes: Array<number | null>, meta: Record<string, unknown> = {}) {
  return {
    chart: {
      result: [{ meta, indicators: { quote: [{ close: closes }] } }],
    },
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  delete cfEnv.FINNHUB_API_KEY;
  delete process.env.FINNHUB_API_KEY;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("getQuote provider chain", () => {
  it("uses Yahoo when no Finnhub key is set", async () => {
    const m = await loadMarket();
    fetchMock.mockResolvedValueOnce(
      json(yahooBody([100, null, 110], { longName: "Apple Inc.", currency: "USD" })),
    );
    const q = await m.getQuote(" aapl ");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/chart/AAPL?");
    expect(q).toMatchObject({
      symbol: "AAPL",
      name: "Apple Inc.",
      price: 110,
      prevClose: 100,
      currency: "USD",
      source: "yahoo",
    });
    expect(q.dayChangePct).toBeCloseTo(10);
  });

  it("adds the .HK suffix for HKEX numeric codes but keys by the bare code", async () => {
    const m = await loadMarket();
    fetchMock.mockResolvedValueOnce(json(yahooBody([10, 11], { shortName: "HK Co" })));
    const q = await m.getQuote("2225");
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/chart/2225.HK?");
    expect(q.symbol).toBe("2225");
    expect(q.name).toBe("HK Co");
  });

  it("tries Finnhub first when a key is configured", async () => {
    cfEnv.FINNHUB_API_KEY = "fh-key";
    const m = await loadMarket();
    fetchMock.mockResolvedValueOnce(json({ c: 200, pc: 190, dp: 5.26 }));
    const q = await m.getQuote("MSFT");
    expect(String(fetchMock.mock.calls[0]![0])).toContain("finnhub.io");
    expect(q).toMatchObject({ price: 200, prevClose: 190, dayChangePct: 5.26, source: "finnhub" });
  });

  it("falls through Finnhub (price 0) → Yahoo (HTTP error) → Stooq", async () => {
    process.env.FINNHUB_API_KEY = "fh-key";
    const m = await loadMarket();
    fetchMock
      .mockResolvedValueOnce(json({ c: 0, pc: 0 })) // Finnhub: unknown symbol
      .mockResolvedValueOnce(json({}, false)) // Yahoo: 404
      .mockResolvedValueOnce(
        text("Symbol,Date,Time,Open,High,Low,Close,Volume\nXYZ.US,2026-12-12,22:00:00,1,2,0.5,1.5,1000"),
      );
    const q = await m.getQuote("xyz");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[2]![0])).toContain("s=xyz.us");
    expect(q).toMatchObject({ price: 1.5, prevClose: null, dayChangePct: null, source: "stooq" });
  });

  it("treats a thrown provider as a miss and returns an empty quote when all fail", async () => {
    const m = await loadMarket();
    fetchMock
      .mockRejectedValueOnce(new Error("network down")) // Yahoo
      .mockResolvedValueOnce(text("Symbol,Date,Time,Open,High,Low,Close,Volume\nX,N/D,N/D,N/D,N/D,N/D,N/D,N/D"));
    const q = await m.getQuote("NOPE");
    expect(q).toMatchObject({ symbol: "NOPE", price: null, source: "unavailable" });
  });

  it("rejects a Yahoo result with no finite closes", async () => {
    const m = await loadMarket();
    fetchMock
      .mockResolvedValueOnce(json(yahooBody([null, null])))
      .mockResolvedValueOnce(text("header only"));
    const q = await m.getQuote("EMPTY");
    expect(q.source).toBe("unavailable");
  });

  it("caches quotes for 60s, then refetches", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-14T00:00:00Z"));
    const m = await loadMarket();
    fetchMock.mockImplementation(async () => json(yahooBody([1, 2])));
    await m.getQuote("AAPL");
    await m.getQuote("aapl");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-12-14T00:01:01Z"));
    await m.getQuote("AAPL");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("getQuotes / resolveSymbolNames", () => {
  it("dedupes symbols case-insensitively", async () => {
    const m = await loadMarket();
    fetchMock.mockImplementation(async () => json(yahooBody([1, 2])));
    const qs = await m.getQuotes(["aapl", "AAPL ", "msft"]);
    expect(qs.map((q) => q.symbol)).toEqual(["AAPL", "MSFT"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("resolves names only for HK codes", async () => {
    const m = await loadMarket();
    expect(await m.resolveSymbolNames(["AAPL", "TSLA"])).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockImplementation(async () => json(yahooBody([1, 2], { longName: "Tencent" })));
    expect(await m.resolveSymbolNames(["AAPL", "700", "700"])).toEqual({ "700": "Tencent" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("getFxRates", () => {
  it("falls back to the mirror URL when the primary fails", async () => {
    const m = await loadMarket();
    fetchMock
      .mockRejectedValueOnce(new Error("primary down"))
      .mockResolvedValueOnce(json({ usd: { hkd: 7.8 } }));
    expect(await m.getFxRates()).toEqual({ hkd: 7.8 });
    expect(String(fetchMock.mock.calls[1]![0])).toContain("jsdelivr");
  });

  it("caches rates for an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-14T00:00:00Z"));
    const m = await loadMarket();
    fetchMock.mockResolvedValue(json({ usd: { hkd: 7.8 } }));
    await m.getFxRates();
    await m.getFxRates();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-12-14T01:00:01Z"));
    await m.getFxRates();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("serves stale rates when every source fails after expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-14T00:00:00Z"));
    const m = await loadMarket();
    fetchMock.mockResolvedValueOnce(json({ usd: { hkd: 7.8 } }));
    await m.getFxRates();
    vi.setSystemTime(new Date("2026-12-14T02:00:00Z"));
    fetchMock.mockResolvedValue(json({}, false));
    expect(await m.getFxRates()).toEqual({ hkd: 7.8 });
  });

  it("returns {} (never throws) on a cold start with every source down", async () => {
    const m = await loadMarket();
    fetchMock.mockRejectedValue(new Error("offline"));
    expect(await m.getFxRates()).toEqual({});
  });
});
