/** getDailyCloses: the request behind every historical curve, and its cache. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type * as Yahoo from "./yahoo";

const fetchMock = vi.fn();
const from = new Date("2026-01-05T00:00:00Z");
const to = new Date("2026-01-07T00:00:00Z");
const chart = (close: number) =>
  Response.json({ chart: { result: [{ timestamp: [from.getTime() / 1000], indicators: { quote: [{ close: [close] }] } }] } });
let getDailyCloses: typeof Yahoo.getDailyCloses;

beforeEach(async () => {
  vi.useFakeTimers({ now: to });
  vi.resetModules(); // the cache is module state
  ({ getDailyCloses } = await import("./yahoo"));
  fetchMock.mockReset().mockImplementation(async () => chart(10));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("asks for the whole range in seconds, with the .HK suffix and FX pairs escaped", async () => {
  expect(await getDailyCloses("0700", from, to)).toEqual([{ date: "2026-01-05", close: 10, adjclose: null }]);
  await getDailyCloses("HKD=X", from, to);
  const urls = fetchMock.mock.calls.map((c) => new URL(c[0] as string));
  expect(urls.map((u) => u.pathname)).toEqual(["/v8/finance/chart/0700.HK", "/v8/finance/chart/HKD%3DX"]);
  expect(Object.fromEntries(urls[0]!.searchParams)).toMatchObject({
    period1: String(from.getTime() / 1000), period2: String(to.getTime() / 1000), interval: "1d",
  });
});

it("caches per symbol and range for a day", async () => {
  await getDailyCloses("AAPL", from, to);
  await getDailyCloses("AAPL", from, to);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await getDailyCloses("MSFT", from, to);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(24 * 3600_000);
  await getDailyCloses("AAPL", from, to);
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it("throws on an HTTP error and does not cache the failure", async () => {
  fetchMock.mockResolvedValueOnce(new Response("", { status: 429 }));
  await expect(getDailyCloses("AAPL", from, to)).rejects.toThrow(/AAPL: HTTP 429/);
  expect(await getDailyCloses("AAPL", from, to)).toHaveLength(1);
});
