/**
 * Broker routers on the real createD1Db SQL and the committed migrations:
 * whose rows a sync replaces, who can read them, and where credentials go.
 * Only the brokers' network calls are stubbed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

const net = vi.hoisted(() => ({
  wbAccounts: vi.fn(), wbPositions: vi.fn(), wbBalance: vi.fn(), wbOrders: vi.fn(),
  lbPositions: vi.fn(), lbBalance: vi.fn(), lbOrders: vi.fn(),
  qtExchange: vi.fn(), qtAccounts: vi.fn(), qtPositions: vi.fn(), qtBalances: vi.fn(),
  qtActivities: vi.fn(), qtCurrencies: vi.fn(),
  flex: vi.fn(), backfill: vi.fn(),
}));

vi.mock("~/server/market", async () => ({
  ...(await vi.importActual<object>("~/server/currency")),
  getFxRates: async () => ({ hkd: 8 }),
  resolveSymbolNames: async () => ({}),
}));
vi.mock("~/server/webull", async () => ({
  ...(await vi.importActual<object>("~/server/webull")),
  getAccountList: net.wbAccounts, getPositions: net.wbPositions,
  getBalance: net.wbBalance, getOrderHistory: net.wbOrders,
}));
vi.mock("~/server/longbridge", async () => ({
  ...(await vi.importActual<object>("~/server/longbridge")),
  getStockPositions: net.lbPositions, getAccountBalance: net.lbBalance, getHistoryOrders: net.lbOrders,
}));
vi.mock("~/server/questrade", async () => ({
  ...(await vi.importActual<object>("~/server/questrade")),
  exchangeRefreshToken: net.qtExchange, getAccounts: net.qtAccounts, getPositions: net.qtPositions,
  getBalances: net.qtBalances, getActivities: net.qtActivities, resolvePositionCurrencies: net.qtCurrencies,
}));
vi.mock("~/server/ibkr", async () => ({
  ...(await vi.importActual<object>("~/server/ibkr")),
  fetchFlexPositions: net.flex,
}));
vi.mock("~/server/ibkr-backfill", () => ({ runBackfillWindow: net.backfill }));

import { callAs } from "./router.test-util";
import { futuRouter } from "./api/routers/futu";
import { ibkrRouter } from "./api/routers/ibkr";
import { longbridgeRouter } from "./api/routers/longbridge";
import { questradeRouter } from "./api/routers/questrade";
import { webullRouter } from "./api/routers/webull";
import { createTRPCRouter } from "./api/trpc";
import { encryptCredentials } from "./crypto";
import { createD1Db, type AppDb, type BrokerId } from "./d1db";
import { sha256Hex } from "./futu";
import { FlexError } from "./ibkr";
import { d1Shim, freshSqlite } from "./sqlite-d1.test-util";

const router = createTRPCRouter({
  webull: webullRouter, longbridge: longbridgeRouter, questrade: questradeRouter,
  ibkr: ibkrRouter, futu: futuRouter,
});

let sqlite: DatabaseSync;
let db: AppDb;
const api = (userId?: string) => callAs(router, db, userId);

/** Seed a saved credential directly, named "<broker>:<userId>". */
async function seedCred(name: string, token: string, second = "") {
  const [broker, userId] = name.split(":") as [BrokerId, string];
  const enc = await encryptCredentials(token, second);
  await db.brokerCredential.upsert({
    where: { userId_broker: { userId, broker } }, update: enc, create: { userId, broker, ...enc },
  });
}
const positions = async () =>
  (await db.brokerPosition.findMany({ orderBy: [{ symbol: "asc" }] }))
    .map((r) => `${r.broker}|${r.accountId}|${r.symbol}|${r.quantity}`)
    .sort();
const trades = async () =>
  (await db.brokerTrade.findMany({ orderBy: [{ tradeDate: "asc" }] })).map(
    (t) => `${t.accountId}|${t.symbol}|${t.quantity}|${t.currency}`,
  );
const seedPosition = (broker: "ibkr" | "webull" | "longbridge" | "questrade" | "futu", accountId: string, symbol: string) =>
  db.brokerPosition.createMany({
    data: [{ broker, accountId, symbol, assetCategory: "STK", currency: "USD", quantity: 1 }],
  });
const ymdAgo = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");

const WB_KEYS = { appKey: "wb-key", appSecret: "wb-secret" };
const LB_KEYS = { appKey: "lb-key", appSecret: "lb-secret", accessToken: "lb-token" };

beforeEach(() => {
  process.env.CREDENTIALS_KEY = Buffer.alloc(32, 7).toString("base64");
  delete process.env.IBKR_FLEX_TOKEN;
  delete process.env.IBKR_FLEX_QUERY_ID;
  delete process.env.IBKR_FLEX_USER_EMAIL;
  sqlite = freshSqlite("u1", "u2");
  db = createD1Db(d1Shim(sqlite));
  for (const f of Object.values(net)) f.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);

  net.wbAccounts.mockResolvedValue([{ accountId: "A1", accountType: null }, { accountId: "A2", accountType: null }]);
  net.wbPositions.mockResolvedValue([{ symbol: " aapl ", quantity: 3, costPrice: 100, instrumentType: null, currency: null }]);
  net.wbBalance.mockResolvedValue({ totalCashBalance: 5, totalMarketValue: 6, totalNetLiquidationValue: 11, currency: null });
  net.wbOrders.mockResolvedValue([]);
  net.lbPositions.mockResolvedValue([]);
  net.lbBalance.mockResolvedValue([]);
  net.lbOrders.mockResolvedValue([]);
  net.qtExchange.mockResolvedValue({ accessToken: "at", refreshToken: "rotated", apiServer: "https://api01/", expiresIn: 1800 });
  net.qtAccounts.mockResolvedValue([{ number: "111" }]);
  net.qtPositions.mockResolvedValue([]);
  net.qtBalances.mockResolvedValue([]);
  net.qtActivities.mockResolvedValue([]);
  net.qtCurrencies.mockResolvedValue(new Map());
});

describe("webull", () => {
  it("a saved-credential sync replaces only this user's Webull rows", async () => {
    await seedPosition("webull", "webull:u1:A1", "OLD");
    await seedPosition("webull", "webull:u2:A1", "THEIRS");
    await seedPosition("ibkr", "U123", "IBKR");
    await seedCred("webull:u1", JSON.stringify(WB_KEYS));

    const r = await api("u1").webull.sync();
    expect(r.persisted).toBe(true);
    expect(net.wbAccounts).toHaveBeenCalledWith(WB_KEYS);
    expect(await positions()).toEqual([
      "ibkr|U123|IBKR|1", "webull|webull:u1:A1|AAPL|3", "webull|webull:u2:A1|THEIRS|1",
    ]);
  });

  it("pasted keys return data without touching the database", async () => {
    await seedPosition("webull", "webull:u1:A1", "KEEP");
    const r = await api("u1").webull.sync(WB_KEYS);
    expect(r.persisted).toBe(false);
    expect(r.positions[0]).toMatchObject({ symbol: "AAPL", currency: "USD" });
    expect(await positions()).toEqual(["webull|webull:u1:A1|KEEP|1"]);
  });

  it("a broker failure leaves the previous snapshot in place", async () => {
    await seedPosition("webull", "webull:u1:A1", "KEEP");
    await seedCred("webull:u1", JSON.stringify(WB_KEYS));
    net.wbPositions.mockRejectedValue(new Error("boom wb-secret"));
    await expect(api("u1").webull.sync()).rejects.toThrow("Webull sync failed unexpectedly.");
    expect(await positions()).toEqual(["webull|webull:u1:A1|KEEP|1"]);
  });

  it("stores only dated orders from the last year", async () => {
    await seedCred("webull:u1", JSON.stringify(WB_KEYS));
    const order = (symbol: string, tradeDate: string | null, quantity: number) => ({
      symbol, tradeDate, quantity, side: "BUY", tradePrice: 1, currency: "USD", orderId: null,
    });
    net.wbOrders.mockResolvedValue([
      order("NEW", ymdAgo(10), -2), order("ANCIENT", ymdAgo(400), 1), order("UNDATED", null, 1),
    ]);
    expect((await api("u1").webull.sync()).trades).toBe(1);
    expect(await trades()).toEqual(["webull:u1:A1|NEW|-2|USD"]);
  });

  it("rejects an account id the key does not own", async () => {
    await expect(api("u1").webull.sync({ ...WB_KEYS, accountId: "NOPE" })).rejects.toThrow(/Unknown Webull account/);
    expect(net.wbPositions).not.toHaveBeenCalled();
  });

  it("status shows a user only their own rows, and a visitor none", async () => {
    await seedPosition("webull", "webull:u1:A1", "MINE");
    await seedPosition("webull", "webull:u2:A1", "THEIRS");
    expect((await api("u1").webull.status()).positions.map((p) => [p.accountNumber, p.symbol])).toEqual([["A1", "MINE"]]);
    expect((await api().webull.status()).positions).toEqual([]);
  });

  it("disconnect removes the credential and this user's rows only", async () => {
    await seedCred("webull:u1", JSON.stringify(WB_KEYS));
    await seedCred("webull:u2", JSON.stringify(WB_KEYS));
    await seedPosition("webull", "webull:u1:A1", "MINE");
    await seedPosition("webull", "webull:u2:A1", "THEIRS");
    await api("u1").webull.clearCredentials();
    expect(await positions()).toEqual(["webull|webull:u2:A1|THEIRS|1"]);
    expect(await api("u1").webull.savedCredentials()).toEqual({ saved: false });
    expect(await api("u2").webull.savedCredentials()).toEqual({ saved: true });
  });
});

describe("longbridge", () => {
  it("stores held, currency-resolved positions and falls back to the single channel for orders", async () => {
    await seedCred("longbridge:u1", JSON.stringify(LB_KEYS));
    await seedPosition("longbridge", "longbridge:u2:HK", "THEIRS");
    const pos = (symbol: string, currency: string | null, quantity: number) => ({
      accountChannel: "HK", symbol, description: null, currency, quantity,
      availableQuantity: null, costPrice: null, market: null,
    });
    net.lbPositions.mockResolvedValue([pos("0700", "HKD", 100), pos("CLOSED", "HKD", 0), pos("NOCCY", null, 5)]);
    net.lbOrders.mockResolvedValue([
      { orderId: "o1", accountChannel: null, symbol: "0700", currency: null, tradeDate: ymdAgo(3), quantity: 100, tradePrice: 300 },
    ]);
    const r = await api("u1").longbridge.sync();
    expect(net.lbPositions).toHaveBeenCalledWith("lb-key", "lb-secret", "lb-token");
    expect(r.positions).toHaveLength(3); // the unresolved one stays visible
    expect(await positions()).toEqual(["longbridge|longbridge:u1:HK|0700|100", "longbridge|longbridge:u2:HK|THEIRS|1"]);
    expect(await trades()).toEqual(["longbridge:u1:HK|0700|100|HKD"]);
  });

  it("rejects a partial set of pasted keys instead of using the saved ones", async () => {
    await seedCred("longbridge:u1", JSON.stringify(LB_KEYS));
    await expect(api("u1").longbridge.sync({ appKey: "x" })).rejects.toThrow(/together/);
    expect(net.lbPositions).not.toHaveBeenCalled();
  });

  it("a broker failure leaves the previous snapshot and hides the cause", async () => {
    await seedCred("longbridge:u1", JSON.stringify(LB_KEYS));
    await seedPosition("longbridge", "longbridge:u1:HK", "KEEP");
    net.lbOrders.mockRejectedValue(new Error("boom lb-secret"));
    await expect(api("u1").longbridge.sync()).rejects.toThrow("Longbridge sync failed unexpectedly.");
    expect(await positions()).toEqual(["longbridge|longbridge:u1:HK|KEEP|1"]);
  });

  it("status and disconnect touch only the caller's rows and credential", async () => {
    await seedCred("longbridge:u1", JSON.stringify(LB_KEYS));
    await seedCred("longbridge:u2", JSON.stringify(LB_KEYS));
    await seedPosition("longbridge", "longbridge:u1:HK", "MINE");
    await seedPosition("longbridge", "longbridge:u2:HK", "THEIRS");
    const s = await api("u1").longbridge.status();
    expect(s).toMatchObject({ configured: true, positionCount: 1, positions: [{ accountNumber: "HK", symbol: "MINE" }] });
    expect(await api().longbridge.status()).toMatchObject({ configured: false, positions: [] });

    await api("u1").longbridge.clearCredentials();
    expect(await positions()).toEqual(["longbridge|longbridge:u2:HK|THEIRS|1"]);
    expect(await api("u1").longbridge.savedCredentials()).toEqual({ saved: false });
    expect(await api("u2").longbridge.savedCredentials()).toEqual({ saved: true });
  });

  it("asks to reconnect when the stored credential is corrupt", async () => {
    await seedCred("longbridge:u1", "not json");
    await expect(api("u1").longbridge.sync()).rejects.toThrow(/corrupt/);
  });
});

describe("questrade", () => {
  it("returns the rotated token and keeps other brokers' rows", async () => {
    await seedPosition("ibkr", "U123", "IBKR");
    await seedPosition("questrade", "questrade:u1:111", "OLD");
    net.qtPositions.mockResolvedValue([
      { accountNumber: "111", symbol: "SHOP", symbolId: 1, openQuantity: 2, currentPrice: 10, currentMarketValue: 20 },
      { accountNumber: "111", symbol: "MYSTERY", symbolId: 2, openQuantity: 1, currentPrice: 1, currentMarketValue: 1 },
    ]);
    net.qtBalances.mockResolvedValue([
      { currency: "CAD", cash: 0, marketValue: 20, totalEquity: 20, buyingPower: null },
      { currency: "USD", cash: 0, marketValue: 1, totalEquity: 1, buyingPower: null },
    ]);
    net.qtCurrencies.mockResolvedValue(new Map([[1, { currency: "CAD", assetCategory: "STK" }]]));
    await seedCred("questrade:u1", "stored");
    const r = await api("u1").questrade.sync({ refreshToken: "pasted" });
    expect(r.newRefreshToken).toBe("rotated");
    expect(r.reconciliation.map((i) => i.kind)).toContain("unresolved-currency");
    expect(await positions()).toEqual(["ibkr|U123|IBKR|1", "questrade|questrade:u1:111|SHOP|2"]);
  });

  it("a rejected token never reaches the snapshot or the error text", async () => {
    await seedPosition("questrade", "questrade:u1:111", "KEEP");
    net.qtExchange.mockRejectedValue(new Error("bad token pasted-secret"));
    await expect(api().questrade.sync({ refreshToken: "pasted-secret" })).rejects.toThrow(
      "Questrade sync failed unexpectedly.",
    );
    expect(await positions()).toEqual(["questrade|questrade:u1:111|KEEP|1"]);
  });

  it("a saved-credential sync spends the stored token and stores the rotated one", async () => {
    await seedCred("questrade:u1", "stored", "https://old/");
    await seedCred("questrade:u2", "theirs", "https://old/");
    await api("u1").questrade.sync();
    expect(net.qtExchange).toHaveBeenLastCalledWith("stored", { practice: false });
    // Tokens are single-use: keeping the spent one would lock the user out.
    net.qtExchange.mockResolvedValue({ accessToken: "at", refreshToken: "rotated-2", apiServer: "https://api02/", expiresIn: 1800 });
    await api("u1").questrade.sync();
    expect(net.qtExchange).toHaveBeenLastCalledWith("rotated", { practice: false });
    expect(await api("u1").questrade.exportCredentials()).toEqual({ refreshToken: "rotated-2", apiServer: "https://api02/" });
    expect(await api("u2").questrade.exportCredentials()).toMatchObject({ refreshToken: "theirs" });
  });

  it("keeps the rotated token even when the data calls then fail", async () => {
    await seedCred("questrade:u1", "stored");
    await seedPosition("questrade", "questrade:u1:111", "KEEP");
    net.qtPositions.mockRejectedValue(new Error("down"));
    await expect(api("u1").questrade.sync()).rejects.toThrow("Questrade sync failed unexpectedly.");
    expect((await api("u1").questrade.exportCredentials()).refreshToken).toBe("rotated");
    expect(await positions()).toEqual(["questrade|questrade:u1:111|KEEP|1"]);
  });

  it("asks to reconnect when the server key changed, without calling Questrade", async () => {
    await seedCred("questrade:u1", "stored");
    process.env.CREDENTIALS_KEY = Buffer.alloc(32, 9).toString("base64");
    await expect(api("u1").questrade.sync()).rejects.toThrow(/could not be decrypted.*connect again/);
    expect(net.qtExchange).not.toHaveBeenCalled();
  });

  it("files each trade and dividend under its own account", async () => {
    const activity = (type: string, symbol: string, over: object = {}) => ({
      tradeDate: "2026-01-05T00:00:00-05:00", transactionDate: null, settlementDate: null, action: "Buy",
      symbol, symbolId: 1, description: null, currency: "USD", quantity: 2, price: 10,
      grossAmount: null, commission: -1, netAmount: 7, type, ...over,
    });
    net.qtAccounts.mockResolvedValue([{ number: "111" }, { number: "222" }]);
    net.qtActivities
      .mockResolvedValueOnce([activity("Dividends", "SHOP", { currency: "CAD" }), activity("Trades", "SHOP")])
      .mockResolvedValueOnce([activity("Trades", "MSFT", { action: "Sell" }), activity("Dividends", "MSFT")]);
    await seedCred("questrade:u1", "stored");
    await api("u1").questrade.sync();
    expect((await trades()).sort()).toEqual(["questrade:u1:111|SHOP|2|USD", "questrade:u1:222|MSFT|-2|USD"]);
    const cash = await db.brokerCashFlow.findMany({ orderBy: [{ dateTime: "asc" }] });
    expect(cash.map((c) => `${c.broker}|${c.accountId}|${c.symbol}|${c.amount}|${c.currency}`).sort()).toEqual([
      "questrade|questrade:u1:111|SHOP|7|CAD", "questrade|questrade:u1:222|MSFT|7|USD",
    ]);
  });

  it("an empty account list is an error, not an emptied snapshot", async () => {
    await seedPosition("questrade", "questrade:u1:111", "KEEP");
    net.qtAccounts.mockResolvedValue([]);
    await expect(api().questrade.sync({ refreshToken: "t" })).rejects.toThrow(/no accounts/);
    expect(await positions()).toEqual(["questrade|questrade:u1:111|KEEP|1"]);
  });

  it("only the owner can export or clear a saved token", async () => {
    await seedCred("questrade:u1", "stored");
    await expect(api("u2").questrade.exportCredentials()).rejects.toThrow(/No saved credentials/);
    await api("u2").questrade.clearCredentials();
    expect(await api("u1").questrade.savedCredentials()).toEqual({ saved: true });
    await api("u1").questrade.clearCredentials();
    expect(await api("u1").questrade.savedCredentials()).toEqual({ saved: false });
  });

  it("a logged-out visitor cannot read synced positions", async () => {
    await seedPosition("questrade", "questrade:u1:111", "PRIVATE");
    expect((await api().questrade.status()).positions).toEqual([]);
  });

  it("a visitor's sync returns the positions and stores nothing", async () => {
    await seedPosition("questrade", "questrade:u1:111", "KEEP");
    net.qtPositions.mockResolvedValue([
      { accountNumber: "111", symbol: "SHOP", symbolId: 1, openQuantity: 2, currentPrice: 10, currentMarketValue: 20 },
    ]);
    net.qtCurrencies.mockResolvedValue(new Map([[1, { currency: "CAD", assetCategory: "STK" }]]));
    const r = await api().questrade.sync({ refreshToken: "pasted" });
    expect(r).toMatchObject({ persisted: false, newRefreshToken: "rotated", positions: [{ symbol: "SHOP" }] });
    expect(await positions()).toEqual(["questrade|questrade:u1:111|KEEP|1"]);
  });

  it("a second person's sync leaves the first person's rows alone", async () => {
    const pos = (n: string) => [
      { accountNumber: n, symbol: `S${n}`, symbolId: 1, openQuantity: 1, currentPrice: 1, currentMarketValue: 1 },
    ];
    net.qtCurrencies.mockResolvedValue(new Map([[1, { currency: "CAD", assetCategory: "STK" }]]));
    net.qtPositions.mockResolvedValueOnce(pos("111"));
    await seedCred("questrade:u1", "first");
    await seedCred("questrade:u2", "second");
    await api("u1").questrade.sync();
    net.qtAccounts.mockResolvedValue([{ number: "222" }]);
    net.qtPositions.mockResolvedValueOnce(pos("222"));
    await api("u2").questrade.sync();
    expect((await positions()).map((p) => p.split("|")[2])).toEqual(["S111", "S222"]);
  });
});

describe("saving credentials", () => {
  it("IBKR: stored encrypted, exported to the owner only, then cleared", async () => {
    await api("u1").ibkr.saveCredentials({ token: "flex-token", queryId: "42" });
    expect(JSON.stringify(sqlite.prepare(`SELECT * FROM "BrokerCredential"`).all())).not.toContain("flex-token");
    expect(await api("u1").ibkr.exportCredentials()).toEqual({ token: "flex-token", queryId: "42" });
    await expect(api("u2").ibkr.exportCredentials()).rejects.toThrow(/No saved credentials/);
    await expect(api().ibkr.exportCredentials()).rejects.toThrow(/UNAUTHORIZED/);
    await api("u1").ibkr.clearCredentials();
    expect(await api("u1").ibkr.savedCredentials()).toEqual({ saved: false });
  });

  it("Webull: keys the broker rejects are not stored", async () => {
    net.wbAccounts.mockRejectedValue(new Error("nope"));
    await expect(api("u1").webull.saveCredentials(WB_KEYS)).rejects.toThrow(/sync failed/);
    expect(await api("u1").webull.savedCredentials()).toEqual({ saved: false });
  });

  it("one user keeps a credential per broker, each cleared on its own", async () => {
    const me = api("u1");
    const saved = async (who = me) =>
      Promise.all([who.ibkr, who.webull, who.longbridge, who.questrade].map(async (r) => (await r.savedCredentials()).saved));
    await me.ibkr.saveCredentials({ token: "flex-token", queryId: "42" });
    await me.webull.saveCredentials(WB_KEYS);
    await me.longbridge.saveCredentials(LB_KEYS);
    await me.questrade.saveCredentials({ refreshToken: "t" });
    expect(await saved()).toEqual([true, true, true, true]);
    expect(await saved(api("u2"))).toEqual([false, false, false, false]);
    // Each broker reads back its own secret, never a neighbour's.
    expect(await me.ibkr.exportCredentials()).toEqual({ token: "flex-token", queryId: "42" });
    expect(await me.questrade.exportCredentials()).toMatchObject({ refreshToken: "rotated" });
    await me.webull.sync();
    expect(net.wbAccounts).toHaveBeenLastCalledWith(WB_KEYS);
    await me.longbridge.sync();
    expect(net.lbPositions).toHaveBeenLastCalledWith("lb-key", "lb-secret", "lb-token");

    await me.webull.clearCredentials();
    expect(await saved()).toEqual([true, false, true, true]);
  });

  it("saving again replaces the broker's credential", async () => {
    await api("u1").ibkr.saveCredentials({ token: "old", queryId: "1" });
    await api("u1").ibkr.saveCredentials({ token: "new", queryId: "2" });
    expect(await api("u1").ibkr.exportCredentials()).toEqual({ token: "new", queryId: "2" });
  });

  it("a signed-in Questrade sync with a pasted token keeps the rotated one", async () => {
    const r = await api("u1").questrade.sync({ refreshToken: "pasted" });
    expect(r.newRefreshToken).toBe("rotated");
    expect((await api("u1").questrade.exportCredentials()).refreshToken).toBe("rotated");
  });
});

describe("ibkr sync", () => {
  const flexResult = {
    positions: [{ accountId: "U1", symbol: "AAPL", description: null, assetCategory: "STK", currency: "USD", quantity: 5, markPrice: 1, costBasisPrice: 1 }],
    trades: [], cashFlows: [], generatedAt: null,
  };

  it("pasted credentials are used once and nothing is written", async () => {
    net.flex.mockResolvedValue(flexResult);
    const r = await api().ibkr.sync({ token: "t", queryId: "q" });
    expect(net.flex).toHaveBeenCalledWith("t", "q");
    expect(r).toMatchObject({ persisted: false, tradeImport: null, backfill: null });
    expect(await positions()).toEqual([]);
    expect(net.backfill).not.toHaveBeenCalled();
  });

  it("server mode replaces the user's IBKR rows and leaves everyone else's", async () => {
    process.env.IBKR_FLEX_TOKEN = "env-t";
    process.env.IBKR_FLEX_QUERY_ID = "env-q";
    process.env.IBKR_FLEX_USER_EMAIL = "U1@example.com";
    await seedPosition("ibkr", "ibkr:u1:U1", "OLD");
    await seedPosition("ibkr", "ibkr:u2:U2", "THEIRS");
    await seedPosition("futu", "futu:u1:9", "FUTU");
    net.flex.mockResolvedValue(flexResult);
    // Anyone can sign up, so the env account syncs for its named owner only.
    await expect(api().ibkr.sync()).rejects.toThrow(/IBKR is not connected/);
    await expect(api("u2").ibkr.sync()).rejects.toThrow(/IBKR is not connected/);
    expect(net.flex).not.toHaveBeenCalled();
    expect((await api("u1").ibkr.sync()).persisted).toBe(true);
    expect(net.flex).toHaveBeenCalledWith("env-t", "env-q");
    expect(await positions()).toEqual(["futu|futu:u1:9|FUTU|1", "ibkr|ibkr:u1:U1|AAPL|5", "ibkr|ibkr:u2:U2|THEIRS|1"]);
  });

  it("server mode without a named owner syncs for nobody", async () => {
    process.env.IBKR_FLEX_TOKEN = "env-t";
    process.env.IBKR_FLEX_QUERY_ID = "env-q";
    await expect(api("u1").ibkr.sync()).rejects.toThrow(/IBKR is not connected/);
    expect(net.flex).not.toHaveBeenCalled();
  });

  it("a failed history window does not fail the main sync", async () => {
    await api("u1").ibkr.saveCredentials({ token: "saved-t", queryId: "saved-q" });
    net.flex.mockResolvedValue(flexResult);
    net.backfill.mockRejectedValue(new Error("window down"));
    const r = await api("u1").ibkr.sync();
    expect(net.flex).toHaveBeenCalledWith("saved-t", "saved-q");
    expect(r.positions).toHaveLength(1);
    expect(r.backfill).toMatchObject({ done: false, error: "window down" });
  });

  it("shows IBKR's own error but hides unexpected ones", async () => {
    net.flex.mockRejectedValueOnce(new FlexError("Token has expired.", "1012"));
    await expect(api().ibkr.sync({ token: "t", queryId: "q" })).rejects.toThrow("Token has expired.");
    net.flex.mockRejectedValueOnce(new Error("fetch https://ibkr/?t=secret failed"));
    await expect(api().ibkr.sync({ token: "t", queryId: "q" })).rejects.toThrow("IBKR sync failed unexpectedly.");
  });

  it("without any credentials asks for setup and calls nobody", async () => {
    await expect(api("u1").ibkr.sync()).rejects.toThrow(/IBKR is not connected/);
    expect(net.flex).not.toHaveBeenCalled();
  });
});

describe("futu sync tokens", () => {
  it("shows the token once and stores only its hash", async () => {
    const made = await api("u1").futu.createToken({ name: " laptop " });
    const rows = JSON.stringify(sqlite.prepare(`SELECT * FROM "SyncToken"`).all());
    expect(rows).not.toContain(made.token);
    expect(rows).toContain(await sha256Hex(made.token));
    const { tokens } = await api("u1").futu.listTokens();
    expect(tokens).toMatchObject([{ id: made.id, name: "laptop", revokedAt: null }]);
    expect(Object.keys(tokens[0]!)).not.toContain("tokenHash");
  });

  it("only the owner can revoke, and a revoked token frees a slot", async () => {
    const made = await api("u1").futu.createToken({ name: "t" });
    await expect(api("u2").futu.revokeToken({ id: made.id })).rejects.toThrow(/not found/i);
    expect((await api("u1").futu.listTokens()).tokens[0]!.revokedAt).toBeNull();

    let created = 1;
    await expect(
      (async () => {
        for (; created < 200; created++) await api("u1").futu.createToken({ name: "t" });
      })(),
    ).rejects.toThrow(/Token limit reached/);
    await api("u1").futu.revokeToken({ id: made.id });
    await expect(api("u1").futu.createToken({ name: "again" })).resolves.toBeTruthy();
  });

  it("status groups rows per account and never shows another user's", async () => {
    await seedPosition("futu", "futu:u1:9", "MINE");
    await seedPosition("futu", "futu:u2:9", "THEIRS");
    const s = await api("u1").futu.status();
    expect(s.accounts.map((a) => [a.label, a.positions.map((p) => p.symbol)])).toEqual([["9", ["MINE"]]]);
  });
});
