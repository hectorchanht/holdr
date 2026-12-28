/** Coinbase / Binance / Kraken balance requests: signing, paging and readable errors. */
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { ExchangeError, fetchBinanceBalances, fetchCoinbaseBalances, fetchKrakenBalances } from "./exchanges";

const KEY = "the-key";
const SECRET = Buffer.from("the-secret").toString("base64");
type Init = { method?: string; headers: Record<string, string>; body?: string };
const fetcher = (...queue: Response[]) => vi.fn(async (_url: string, _init: Init) => queue.shift()!);
const as = (f: unknown) => f as typeof fetch;

describe("fetchCoinbaseBalances", () => {
  const account = (currency: string, value: string) => ({ currency, available_balance: { value, currency }, hold: { value: "0", currency } });

  it("follows the cursor and concatenates every page", async () => {
    const f = fetcher(
      Response.json({ accounts: [account("BTC", "0.5")], has_next: true, cursor: "a/b" }),
      Response.json({ accounts: [account("ETH", "2")], has_next: false, cursor: "ignored" }),
    );
    const out = await fetchCoinbaseBalances(KEY, SECRET, as(f));
    expect(out.map((b) => [b.asset, b.quantity])).toEqual([["BTC", "0.5"], ["ETH", "2"]]);
    expect(f).toHaveBeenCalledTimes(2);
    expect(f.mock.calls[1]![0]).toContain("cursor=a%2Fb");
    expect(f.mock.calls[0]![1].headers["CB-ACCESS-KEY"]).toBe(KEY);
  });

  it("stops at five pages if the cursor never ends", async () => {
    const f = vi.fn(async () => Response.json({ accounts: [], has_next: true, cursor: "x" }));
    await fetchCoinbaseBalances(KEY, SECRET, as(f));
    expect(f).toHaveBeenCalledTimes(5);
  });
});

describe("fetchBinanceBalances", () => {
  it("signs exactly the query it sends and keeps the secret out of the URL", async () => {
    const f = fetcher(Response.json({ balances: [{ asset: "BTC", free: "1", locked: "0.5" }] }));
    expect(await fetchBinanceBalances(KEY, SECRET, as(f))).toEqual([{ asset: "BTC", quantity: "1.5" }]);
    const [url, init] = f.mock.calls[0]!;
    const [query, signature] = url.split("?")[1]!.split("&signature=");
    expect(signature).toBe(createHmac("sha256", SECRET).update(query!).digest("hex"));
    expect(url).not.toContain(SECRET);
    expect(init.headers["X-MBX-APIKEY"]).toBe(KEY);
  });
});

describe("fetchKrakenBalances", () => {
  it("posts the nonce it signed", async () => {
    const f = fetcher(Response.json({ error: [], result: { XXBT: "0.25", ZUSD: "0" } }));
    expect(await fetchKrakenBalances(KEY, SECRET, as(f))).toEqual([{ asset: "BTC", quantity: "0.25" }]);
    const init = f.mock.calls[0]![1];
    expect(init.method).toBe("POST");
    expect(init.body).toMatch(/^nonce=\d+$/);
    expect(init.headers["API-Sign"]).toBeTruthy();
  });
});

describe.each([
  ["coinbase", fetchCoinbaseBalances],
  ["binance", fetchBinanceBalances],
  ["kraken", fetchKrakenBalances],
] as const)("%s failures", (name, fetchBalances) => {
  const fail = async (res: Response | Error): Promise<ExchangeError> => {
    const f = vi.fn(async () => {
      if (res instanceof Error) throw res;
      return res;
    });
    const err: unknown = await fetchBalances(KEY, SECRET, as(f)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExchangeError);
    return err as ExchangeError;
  };

  it("401 carries the status, the upstream reason and what to check", async () => {
    const e = await fail(Response.json({ code: -2015, msg: "Invalid API-key" }, { status: 401 }));
    expect(e.status).toBe(401);
    expect(e.message).toContain("(code -2015): Invalid API-key");
    expect(e.message).toMatch(/Check (that )?the API key/);
  });

  it("an HTML block page is reduced to short text", async () => {
    const e = await fail(new Response(`<html><h1>Restricted</h1>${"<p>x</p>".repeat(500)}</html>`, { status: 451 }));
    expect(e.message).toContain("Restricted");
    expect(e.message).not.toContain("<");
    expect(e.message.length).toBeLessThan(400);
  });

  it("429 says to wait; an unreachable host never echoes the cause", async () => {
    expect((await fail(new Response("", { status: 429 }))).message).toMatch(/Rate limited/);
    const down = await fail(new Error(`connect failed ${SECRET}`));
    expect(down.message).toMatch(new RegExp(`Could not reach ${name}`, "i"));
    expect(down.message).not.toContain(SECRET);
  });
});
