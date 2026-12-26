/** Crypto-exchange router on the real createD1Db SQL: what is stored, whose it is, and who can read keys. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

const net = vi.hoisted(() => ({ balances: vi.fn(), price: vi.fn() }));

// tRPC reads this at import: outside production it adds 100-500 ms per call.
vi.hoisted(() => vi.stubEnv("NODE_ENV", "production"));
vi.mock("server-only", () => ({}));
vi.mock("~/server/auth", () => ({ getServerAuthSession: async () => null }));
vi.mock("~/server/db", () => ({ getDb: () => null }));
vi.mock("~/server/exchanges", async () => ({
  ...(await vi.importActual<object>("~/server/exchanges")),
  fetchCoinbaseBalances: net.balances,
  fetchCoinbasePrice: net.price,
}));
// No network fallback: an asset without an exchange price stays unpriced.
vi.mock("~/server/toppicks/holdr", () => ({
  holdrCryptoEnv: () => ({ coingeckoKey: null, coincapKey: null }),
  withTopPicksFallback: (primary: unknown) => primary,
}));

import { exchangesRouter } from "./api/routers/exchanges";
import { createCallerFactory } from "./api/trpc";
import { createD1Db, type AppDb } from "./d1db";
import { ExchangeError } from "./exchanges";
import { d1Shim, freshSqlite } from "./sqlite-d1.test-util";

let sqlite: DatabaseSync;
let db: AppDb;
const api = (userId?: string) =>
  createCallerFactory(exchangesRouter)({
    db,
    session: userId ? { user: { id: userId }, expires: "2099-01-01" } : null,
    headers: new Headers(),
  } as never);

const KEYS = { exchange: "coinbase", apiKey: "key-ABCD", apiSecret: "s3cret" } as const;
const rows = async (userId: string, exchange: "coinbase" | "binance" = "coinbase") =>
  (await db.exchangeBalance.findMany({ where: { userId, exchange } })).map((b) => [b.asset, b.quantity, b.valueCents]);

beforeEach(() => {
  process.env.CREDENTIALS_KEY = Buffer.alloc(32, 7).toString("base64");
  sqlite = freshSqlite();
  sqlite.exec(`INSERT INTO "User" ("id","email") VALUES ('u1','u1@example.com'),('u2','u2@example.com')`);
  db = createD1Db(d1Shim(sqlite));
  net.balances.mockReset().mockResolvedValue([
    { asset: "BTC", quantity: "0.05" },
    { asset: "WEIRD", quantity: "7" },
  ]);
  net.price.mockReset().mockImplementation(async (a: string) => (a === "BTC" ? { price: "60000.10", source: "cb" } : null));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("credentials", () => {
  it("are verified first, stored encrypted, and masked to the last four characters", async () => {
    await api("u1").saveCredentials(KEYS);
    expect(net.balances).toHaveBeenCalledWith("key-ABCD", "s3cret");
    const raw = JSON.stringify(sqlite.prepare(`SELECT * FROM "ExchangeCredential"`).all());
    expect(raw).not.toContain("s3cret");
    expect(raw).not.toContain("key-ABCD");
    expect(await api("u1").savedCredentials({ exchange: "coinbase" })).toEqual({ saved: true, keyLast4: "ABCD" });
  });

  it("a key the exchange rejects is not stored, and only its own error is shown", async () => {
    net.balances.mockRejectedValueOnce(new ExchangeError("coinbase", "Coinbase: invalid key"));
    await expect(api("u1").saveCredentials(KEYS)).rejects.toThrow("Coinbase: invalid key");
    net.balances.mockRejectedValueOnce(new Error("request with s3cret failed"));
    await expect(api("u1").saveCredentials(KEYS)).rejects.toThrow("coinbase sync failed unexpectedly.");
    expect(await api("u1").savedCredentials({ exchange: "coinbase" })).toEqual({ saved: false, keyLast4: null });
  });

  it("the decrypted secret goes to its owner only", async () => {
    await api("u1").saveCredentials(KEYS);
    expect(await api("u1").credentialSecret({ exchange: "coinbase" })).toEqual({
      found: true, apiKey: "key-ABCD", apiSecret: "s3cret",
    });
    expect(await api("u2").credentialSecret({ exchange: "coinbase" })).toEqual({ found: false });
    await expect(api().credentialSecret({ exchange: "coinbase" })).rejects.toThrow(/UNAUTHORIZED/);
  });
});

describe("sync", () => {
  it("saved keys persist exact cents, keep unpriced assets, and replace the last sync", async () => {
    await api("u1").saveCredentials(KEYS);
    await api("u1").sync({ exchange: "coinbase" });
    const r = await api("u1").sync({ exchange: "coinbase" });
    expect(r).toMatchObject({ persisted: true, totalCents: 300001, unpriced: ["WEIRD"], reconciled: true });
    expect(await rows("u1")).toEqual([["BTC", "0.05", "300001"], ["WEIRD", "7", null]]);
    const { exchanges } = await api("u1").status();
    expect(exchanges.coinbase).toMatchObject({
      configured: true, keyLast4: "ABCD", assetCount: 2, pricedCount: 1, totalCents: 300001, unpriced: ["WEIRD"],
    });
    expect(exchanges.binance.configured).toBe(false);
  });

  it("pasted keys never write, even when logged in", async () => {
    expect((await api("u1").sync(KEYS)).persisted).toBe(false);
    expect(await rows("u1")).toEqual([]);
  });

  it("a failed fetch keeps the last good balances", async () => {
    await api("u1").saveCredentials(KEYS);
    await api("u1").sync({ exchange: "coinbase" });
    net.balances.mockRejectedValue(new ExchangeError("coinbase", "down"));
    await expect(api("u1").sync({ exchange: "coinbase" })).rejects.toThrow("down");
    expect(await rows("u1")).toHaveLength(2);
  });

  it("without keys asks for setup", async () => {
    await expect(api("u1").sync({ exchange: "coinbase" })).rejects.toThrow(/Coinbase is not connected/);
  });
});

describe("clearCredentials", () => {
  it("removes this user's key and balances for that exchange only", async () => {
    for (const u of ["u1", "u2"]) {
      await api(u).saveCredentials(KEYS);
      await api(u).sync({ exchange: "coinbase" });
    }
    await api("u1").clearCredentials({ exchange: "coinbase" });
    expect(await rows("u1")).toEqual([]);
    expect(await api("u1").savedCredentials({ exchange: "coinbase" })).toMatchObject({ saved: false });
    expect(await rows("u2")).toHaveLength(2);
    expect(await api("u2").savedCredentials({ exchange: "coinbase" })).toMatchObject({ saved: true });
    expect(await api().balances({ exchange: "coinbase" })).toEqual({ items: [] });
  });
});

describe("binanceDirectSync", () => {
  const accountJson = { balances: [{ asset: "BTC", free: "0.4", locked: "0.1" }] };
  const tickersJson = [{ symbol: "BTCUSDT", price: "100" }];
  const fill = (isBuyer: boolean, price: string, qty: string, id: number) => ({
    symbol: "BTCUSDT", id, price, qty, quoteQty: String(Number(price) * Number(qty)),
    commission: "0", commissionAsset: "USDT", time: id, isBuyer,
  });

  it("stores the real average cost from the posted fills", async () => {
    const r = await api("u1").binanceDirectSync({
      accountJson, tickersJson,
      tradesJson: [{ symbol: "BTCUSDT", trades: [fill(true, "40", "1", 1), fill(true, "80", "1", 2)] }],
    });
    expect(r).toMatchObject({ persisted: true, totalCents: 5000 });
    const { items } = await api("u1").balances({ exchange: "binance" });
    expect(items).toMatchObject([{ asset: "BTC", quantity: "0.5", valueCents: 5000, costTradeCount: 2 }]);
    expect(Number(items[0]!.avgCostUsd)).toBe(60);
  });

  it("without fills the cost is unknown, not zero", async () => {
    await api("u1").binanceDirectSync({ accountJson, tickersJson });
    expect((await api("u1").balances({ exchange: "binance" })).items[0]!.avgCostUsd).toBeNull();
  });

  it("garbage payloads are rejected before the stored balances are touched", async () => {
    await api("u1").binanceDirectSync({ accountJson, tickersJson });
    await expect(api("u1").binanceDirectSync({ accountJson: "x", tickersJson })).rejects.toThrow(/Invalid Binance response/);
    await expect(api("u1").binanceDirectSync({ accountJson, tickersJson, tradesJson: "x" })).rejects.toThrow(/trades payload/);
    expect(await rows("u1", "binance")).toEqual([["BTC", "0.5", "5000"]]);
  });

  it("a logged-out sync is valued but not stored", async () => {
    expect(await api().binanceDirectSync({ accountJson, tickersJson })).toMatchObject({ persisted: false, totalCents: 5000 });
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM "ExchangeBalance"`).get()).toEqual({ n: 0 });
  });
});
