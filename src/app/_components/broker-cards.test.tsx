// @vitest-environment jsdom
/**
 * The IBKR and Questrade cards: when they call the broker by themselves, when
 * they must not, and what disconnecting leaves behind. IBKR can lock a token
 * that keeps syncing through a rate limit, and a Questrade token works once.
 */
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { button, click, inputsOf, mount, resetDom, server, settle, type, unmount } from "./dom.test-util";

vi.mock("~/lib/posthog", () => ({ track: vi.fn(), countBucket: () => "1-5" }));
import { BrokerCard } from "./broker";
import { CurrencyProvider } from "./currency";
import { QuestradeCard } from "./questrade";

const USER = { id: "u1", email: "u1@example.com" };
const MINUTE = 60_000;
const CREDS = { token: "tok", queryId: "42" };
const position = { symbol: "AAPL", description: null, assetCategory: "STK", currency: "USD", quantity: 3, markPrice: 10, costBasisPrice: 8 };
const analytics = {
  totals: { trades: 0, dividends: null, commissions: null, realizedPnl: null }, symbols: [], recentTrades: [], dividendsByMonth: [], names: {},
};
const synced = (over: object = {}) => ({
  positions: [position], trades: [], analytics, backfill: null, tradeImport: null, persisted: false, ...over,
});
const save = (key: string, value: unknown) => localStorage.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
const snapshot = (age: number) => ({ at: new Date(Date.now() - age).toISOString(), data: synced() });
const text = () => document.body.textContent!;
const wait = async (ms: number) => {
  await act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  await settle();
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-01T12:00:00Z") });
  server["ibkr.savedCredentials"] = () => ({ saved: false });
  server["ibkr.sync"] = () => synced();
  server["portfolio.importIbkrTrades"] = () => ({ imported: 1, skipped: 0 });
});
afterEach(async () => {
  await resetDom();
  vi.useRealTimers();
});

describe("IBKR card", () => {
  const onPositions = vi.fn();
  const open = async (user?: typeof USER) => {
    onPositions.mockClear();
    await mount(<BrokerCard onPositions={onPositions} />, user);
  };
  const reported = () => (onPositions.mock.lastCall as [unknown[]])[0].length;

  it("connecting saves the trimmed pair in this browser, syncs and reports positions", async () => {
    await open();
    await type("Flex Web Service token", " tok ");
    await type("Flex Query ID", " 42 ");
    await click("Connect & sync");
    expect(JSON.parse(localStorage.getItem("holdr.ibkr.creds")!)).toEqual(CREDS);
    expect(inputsOf("ibkr.sync")).toEqual([CREDS]);
    expect(reported()).toBe(1);
  });

  it("a fresh snapshot is shown without calling IBKR; an old one is refreshed", async () => {
    save("holdr.ibkr.creds", CREDS);
    save("holdr.ibkr.snapshot", snapshot(30 * MINUTE));
    await open();
    expect(reported()).toBe(1);
    expect(inputsOf("ibkr.sync")).toEqual([]);
    await unmount();
    save("holdr.ibkr.snapshot", snapshot(61 * MINUTE));
    await open();
    expect(inputsOf("ibkr.sync")).toEqual([CREDS]);
  });

  it.each(["IBKR error 1018", "HTTP 403", "HTTP 429"])("%s blocks every sync for 10 minutes, across a reload", async (message) => {
    server["ibkr.sync"] = () => { throw new Error(message); };
    save("holdr.ibkr.creds", CREDS);
    await open();
    expect(inputsOf("ibkr.sync")).toHaveLength(1);
    await click("IBKR settings");
    expect((button(/^Cooling down/) as HTMLButtonElement).disabled).toBe(true);
    await unmount();
    await wait(9 * MINUTE);
    await open();
    expect(inputsOf("ibkr.sync")).toHaveLength(1);
    await unmount();
    await wait(2 * MINUTE);
    await open();
    expect(inputsOf("ibkr.sync")).toHaveLength(2);
  });

  it("an ordinary failure starts no cooldown", async () => {
    server["ibkr.sync"] = () => { throw new Error("Token expired"); };
    save("holdr.ibkr.creds", CREDS);
    await open();
    expect(text()).toContain("Token expired");
    expect(localStorage.getItem("holdr.ibkr.cooldownUntil")).toBeNull();
  });

  it("a sync cut off by the phone is retried twice, then left to the user", async () => {
    server["ibkr.sync"] = () => { throw new Error("Invalid response or stream interrupted"); };
    save("holdr.ibkr.creds", CREDS);
    await open();
    for (let i = 0; i < 5; i++) await wait(2100);
    expect(inputsOf("ibkr.sync")).toEqual([CREDS, CREDS, CREDS]);
    expect(text()).toContain("tap Sync now to retry");
  });

  it("merges trades into the log only for a signed-in user the server did not already merge for", async () => {
    const trade = { tradeId: "1", symbol: "AAPL" };
    server["ibkr.sync"] = () => synced({ trades: [trade] });
    save("holdr.ibkr.creds", CREDS);
    await open();
    expect(inputsOf("portfolio.importIbkrTrades")).toEqual([]);
    await unmount();
    localStorage.removeItem("holdr.ibkr.snapshot");
    await open(USER);
    expect(inputsOf("portfolio.importIbkrTrades")).toEqual([
      { trades: [trade], positions: [{ symbol: "AAPL", quantity: 3, costBasisPrice: 8 }] },
    ]);
  });

  it("credentials saved to the account sync by themselves, and never travel to the browser", async () => {
    server["ibkr.savedCredentials"] = () => ({ saved: true });
    await open(USER);
    expect(inputsOf("ibkr.sync")).toEqual([undefined]);
    expect(localStorage.getItem("holdr.ibkr.creds")).toBeNull();
  });

  it("disconnecting wipes the token and the positions from this browser", async () => {
    save("holdr.ibkr.creds", CREDS);
    save("holdr.ibkr.snapshot", snapshot(MINUTE));
    await open();
    await click("IBKR settings");
    await click("Disconnect");
    expect(localStorage.getItem("holdr.ibkr.creds")).toBeNull();
    expect(localStorage.getItem("holdr.ibkr.snapshot")).toBeNull();
    expect(reported()).toBe(0);
  });

  // KNOWN BUG: the last sync's answer outlives the disconnect, so its positions
  // stay in the dashboard totals until the page is reloaded.
  it.fails("disconnecting after a sync in the same visit also removes the positions", async () => {
    save("holdr.ibkr.creds", CREDS);
    await open();
    expect(inputsOf("ibkr.sync")).toHaveLength(1);
    await click("IBKR settings");
    await click("Disconnect");
    expect(reported()).toBe(0);
  });
});

describe("Questrade card", () => {
  const answer = (newRefreshToken: string) => ({
    newRefreshToken, positions: [], reconciliation: [], balances: [{ accountNumber: "111", currency: "CAD", cash: 1000, marketValue: 0, totalEquity: 1000 }], analytics,
  });
  const TOKEN = "holdr.qt.refreshToken";

  it("every sync stores the replacement token and the next sync uses it", async () => {
    let n = 1;
    server["questrade.sync"] = () => answer(`tok-${++n}`);
    save(TOKEN, "tok-1");
    await mount(<QuestradeCard />);
    expect(localStorage.getItem(TOKEN)).toBe("tok-2");
    await click("Questrade settings");
    await click("Sync now");
    expect(inputsOf("questrade.sync")).toEqual([{ refreshToken: "tok-1" }, { refreshToken: "tok-2" }]);
    expect(localStorage.getItem(TOKEN)).toBe("tok-3");
  });

  it("a failed sync keeps the token and shows why", async () => {
    server["questrade.sync"] = () => { throw new Error("Questrade is down"); };
    save(TOKEN, "tok-1");
    await mount(<QuestradeCard />);
    expect(text()).toContain("Questrade is down");
    expect(localStorage.getItem(TOKEN)).toBe("tok-1");
  });

  it("disconnecting removes the token and asks for a new one", async () => {
    server["questrade.sync"] = () => answer("tok-2");
    save(TOKEN, "tok-1");
    await mount(<QuestradeCard />);
    await click("Questrade settings");
    await click("Disconnect");
    expect(localStorage.length).toBe(0);
    expect(button("Connect & sync")).toBeTruthy();
  });

  // KNOWN BUG: balances are formatted as if every one of them were in USD, so
  // C$1,000 is listed as $1,000, or HK$8,000 with HKD as display currency.
  it.fails("a CAD balance is converted like the rest of the card", async () => {
    server["questrade.sync"] = () => answer("tok-2");
    save(TOKEN, "tok-1");
    save("holdr.currency", "HKD");
    save("holdr.fx.usd", { rates: { hkd: 8, cad: 1.25 }, date: "2026-12-01", fetchedAt: Date.now() });
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    await mount(<CurrencyProvider><QuestradeCard /></CurrencyProvider>);
    vi.unstubAllGlobals();
    expect(text()).toContain("CAD");
    expect(text()).not.toContain("HK$8,000");
  });
});
