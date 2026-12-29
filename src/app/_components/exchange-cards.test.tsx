// @vitest-environment jsdom
/**
 * Crypto exchange cards: where an API secret goes, and what disconnecting
 * removes. Binance signs in the browser; the others sync on the server. The
 * Binance socket is stubbed (binance-ws.test.ts covers it).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { button, calls, click, inputsOf, mount, resetDom, server, type } from "./dom.test-util";

const ws = vi.hoisted(() => ({ sync: vi.fn(), trades: vi.fn() }));
vi.mock("./binance-ws", () => ({
  syncBinanceViaWs: ws.sync,
  syncBinanceMyTrades: ws.trades,
  binanceTradePairs: () => ["BTCUSDT"],
}));
import { ExchangeCards } from "./exchanges";

const USER = { id: "u1", email: "u1@example.com" };
const CREDS = "holdr.binance.creds";
const item = (asset: string) => ({
  asset, quantity: "2", priceUsd: "50", priceSource: "spot", priceAt: null, valueCents: 10000, avgCostUsd: null, costTradeCount: 0,
});
const result = (asset: string) => ({ items: [item(asset)], totalCents: 10000, unpriced: [] });
const status = (over: object = {}) => ({
  exchanges: Object.fromEntries(["coinbase", "binance", "kraken"].map((e) => [e, { configured: false, keyLast4: null, lastSyncedAt: null, ...(over as Record<string, object>)[e] }])),
});
const onPositions = vi.fn();
const reported = () => (onPositions.mock.lastCall as [{ symbol: string }[]])[0].map((p) => p.symbol);
const open = async (exchange: string, user?: typeof USER) => {
  localStorage.setItem("holdr.crypto.selected", exchange);
  await mount(<ExchangeCards onPositions={onPositions} />, user);
};
const connect = async () => {
  await type("API key", " key ");
  await type("API secret", " SECRET ");
  await click("Connect & sync");
};

beforeEach(() => {
  onPositions.mockReset();
  ws.sync.mockReset().mockResolvedValue({ ok: true, accountJson: { a: 1 }, tickersJson: [] });
  ws.trades.mockReset().mockResolvedValue({ ok: true, pairs: [{ symbol: "BTCUSDT", trades: [{ id: 1 }] }] });
  server["exchanges.status"] = () => status();
  server["exchanges.savedCredentials"] = () => ({ saved: false });
  server["exchanges.balances"] = () => ({ items: [] });
  server["exchanges.sync"] = () => result("ETH");
  server["exchanges.binanceDirectSync"] = () => result("BTC");
  server["exchanges.saveCredentials"] = () => ({});
  server["exchanges.clearCredentials"] = () => ({});
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  await resetDom();
  vi.restoreAllMocks();
});

describe("Binance", () => {
  it("a visitor's secret signs in the browser and never reaches the server", async () => {
    await open("binance");
    await connect();
    expect(ws.sync.mock.calls[0]![0]).toMatchObject({ apiKey: "key" });
    expect(inputsOf("exchanges.binanceDirectSync")).toEqual([
      { accountJson: { a: 1 }, tickersJson: [], tradesJson: [{ symbol: "BTCUSDT", trades: [{ id: 1 }] }], label: "browser" },
    ]);
    expect(JSON.stringify(calls)).not.toContain("SECRET");
    expect(JSON.parse(localStorage.getItem(CREDS)!)).toEqual({ k: "key", s: "SECRET" });
    expect(reported()).toEqual(["BTC"]);
  });

  it("signs with HMAC-SHA256, as Binance documents it", async () => {
    await open("binance");
    await connect();
    const { sign } = ws.sync.mock.calls[0]![0] as { sign: (s: string) => Promise<string> };
    const { createHmac } = await import("node:crypto");
    expect(await sign("a=1")).toBe(createHmac("sha256", "SECRET").update("a=1").digest("hex"));
  });

  it("a signed-in user can keep the key off the account", async () => {
    await open("binance", USER);
    await click(button(/Save to my account/));
    await connect();
    expect(inputsOf("exchanges.binanceDirectSync")).toHaveLength(1);
    expect(JSON.stringify(calls)).not.toContain("SECRET");
  });

  it("with the switch on, the key is saved to the account", async () => {
    await open("binance", USER);
    await connect();
    expect(inputsOf("exchanges.saveCredentials")).toEqual([{ exchange: "binance", apiKey: "key", apiSecret: "SECRET", skipVerify: true }]);
  });

  // KNOWN BUG: the card makes this promise even right after saving the key to the account.
  it.fails("does not claim the key never leaves the device once it is on the account", async () => {
    await open("binance", USER);
    await connect();
    expect(inputsOf("exchanges.saveCredentials")).toHaveLength(1);
    expect(document.body.textContent).not.toContain("key never leaves your device");
  });

  it("balances still arrive when the trade history cannot be read", async () => {
    ws.trades.mockRejectedValue(new Error("socket closed"));
    await open("binance");
    await connect();
    expect(inputsOf("exchanges.binanceDirectSync")).toEqual([expect.objectContaining({ tradesJson: undefined })]);
    expect(reported()).toEqual(["BTC"]);
  });

  it("a rejected key is explained and not kept", async () => {
    ws.sync.mockResolvedValue({ ok: false, error: "Invalid API-key" });
    await open("binance");
    await connect();
    expect(document.body.textContent).toContain("Invalid API-key");
    expect(localStorage.getItem(CREDS)).toBeNull();
    expect(inputsOf("exchanges.binanceDirectSync")).toEqual([]);
  });

  it("a key saved on another device connects this one", async () => {
    server["exchanges.savedCredentials"] = () => ({ saved: true });
    server["exchanges.credentialSecret"] = () => ({ found: true, apiKey: "key", apiSecret: "SECRET" });
    await open("binance", USER);
    expect(ws.sync).toHaveBeenCalledTimes(1);
    expect(reported()).toEqual(["BTC"]);
  });

  // KNOWN BUG: the check for this only runs when the browser holds no key, so it can never find one to drop.
  it.fails("a key that came from the account is dropped after a disconnect elsewhere", async () => {
    localStorage.setItem(CREDS, JSON.stringify({ k: "key", s: "SECRET", fromServer: true }));
    await open("binance", USER);
    expect(localStorage.getItem(CREDS)).toBeNull();
  });

  // KNOWN BUG: same path. This device then syncs and, with the switch on by
  // default, uploads the key the user had just removed from the account.
  it.fails("a key removed from the account elsewhere is not uploaded again", async () => {
    localStorage.setItem(CREDS, JSON.stringify({ k: "key", s: "SECRET", fromServer: true }));
    await open("binance", USER);
    expect(ws.sync).toHaveBeenCalled();
    expect(inputsOf("exchanges.saveCredentials")).toEqual([]);
  });

  it("disconnecting removes the key here and on the server", async () => {
    await open("binance");
    await connect();
    await click("Binance settings");
    await click("Disconnect");
    expect(localStorage.getItem(CREDS)).toBeNull();
    expect(localStorage.getItem("holdr.exchange.binance.snapshot")).toBeNull();
    expect(inputsOf("exchanges.clearCredentials")).toEqual([{ exchange: "binance" }]);
    expect(reported()).toEqual([]);
  });
});

describe("Coinbase", () => {
  it("a visitor's keys are used for one sync and stored nowhere", async () => {
    await open("coinbase");
    await connect();
    expect(inputsOf("exchanges.sync")).toEqual([{ exchange: "coinbase", apiKey: "key", apiSecret: "SECRET" }]);
    expect(inputsOf("exchanges.saveCredentials")).toEqual([]);
    expect(JSON.stringify({ ...localStorage })).not.toContain("SECRET");
  });

  it("a signed-in user's keys are saved only after the sync proved them", async () => {
    server["exchanges.sync"] = () => { throw new Error("401 from Coinbase"); };
    await open("coinbase", USER);
    await connect();
    expect(inputsOf("exchanges.saveCredentials")).toEqual([]);
    server["exchanges.sync"] = () => result("ETH");
    await click("Connect & sync");
    expect(inputsOf("exchanges.saveCredentials")).toEqual([{ exchange: "coinbase", apiKey: "key", apiSecret: "SECRET" }]);
  });

  // KNOWN BUG: the last sync's answer outlives the removal, and the reload of
  // the server's balances reports it to the dashboard again.
  it.fails("removing the credentials after a sync in the same visit removes the balances", async () => {
    let configured = true;
    server["exchanges.status"] = () => status({ coinbase: { configured } });
    server["exchanges.balances"] = () => ({ items: configured ? [item("ETH")] : [] });
    server["exchanges.clearCredentials"] = () => ((configured = false), {});
    await open("coinbase", USER);
    expect(inputsOf("exchanges.sync")).toHaveLength(1);
    await click("Coinbase settings");
    await click("Remove saved credentials");
    expect(inputsOf("exchanges.clearCredentials")).toEqual([{ exchange: "coinbase" }]);
    expect(reported()).toEqual([]);
  });

  it("switching platform keeps the first one's balances in the total", async () => {
    await open("coinbase");
    await connect();
    expect(reported()).toEqual(["ETH"]);
    localStorage.setItem("holdr.exchange.kraken.snapshot", JSON.stringify({ at: new Date().toISOString(), data: result("SOL") }));
    await click(document.querySelector<HTMLElement>("[role=combobox], button[aria-haspopup=listbox]")!);
    await click([...document.querySelectorAll<HTMLElement>("[role=option]")].find((o) => o.textContent!.includes("Kraken"))!);
    expect(reported()).toEqual(["ETH", "SOL"]);
  });
});
