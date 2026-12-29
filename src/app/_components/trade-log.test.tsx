// @vitest-environment jsdom
/**
 * The dashboard's hand-entered trade log: what the forms send to the server
 * and what the destructive buttons ask first. Sections with their own tests or
 * their own network are stubbed; the dashboard itself is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { button, click, deferred, field, inputsOf, mount, resetDom, server, submit, type, USER } from "./dom.test-util";

const none = vi.hoisted(() => (...names: string[]) => () => Object.fromEntries(names.map((n) => [n, () => null])));
vi.mock("~/lib/posthog", () => ({ track: vi.fn() }));
vi.mock("./broker", none("BrokerCard"));
vi.mock("./questrade", none("QuestradeCard"));
vi.mock("./futu", none("FutuCard"));
vi.mock("./longbridge", none("LongbridgeCard"));
vi.mock("./webull", none("WebullCard"));
vi.mock("./exchanges", none("ExchangeCards"));
vi.mock("./performance", none("PerformanceSection", "useSnapshotRecorder"));
vi.mock("./allocation", none("AllocationDonut"));
vi.mock("./insights", none("AiInsights"));
vi.mock("./ai-chat", none("AiChat"));
vi.mock("./smart-alerts", none("SmartAlerts"));
vi.mock("./financial-freedom", none("FinancialFreedom"));
vi.mock("./diamond-hands", none("DiamondHands"));
vi.mock("./wsb", none("FlairBadge", "YoloMeter", "GainLossPorn"));
vi.mock("./dawn-chrome", () => ({ DawnHeader: (p: { actions: unknown }) => p.actions }));
import { Dashboard } from "./dashboard";

const row = (symbol: string, ledger: "manual" | "ibkr" | null, marketValue: number | null = 1000) => ({
  id: `${ledger}-${symbol}`, symbol, name: `${symbol} Inc`, source: ledger === "manual" ? "manual" : "broker",
  ledger, brokerLabel: ledger === "manual" ? null : "IBKR", quantity: 10, avgCost: 90, costBasis: 900,
  price: marketValue == null ? null : marketValue / 10, marketValue, dayPL: 5, dayChangePct: 1, totalPL: 100, totalPLPct: 11, weightPct: 50,
});
const summary = (rows: ReturnType<typeof row>[]) => ({
  rows,
  totals: {
    marketValue: 2000, costBasis: 1800, dayPL: 10, totalPL: 200, totalPLPct: 11, brokerMissingBasis: 0, byPlatform: [],
    holdingsCount: rows.length, pricedCount: rows.filter((r) => r.marketValue != null).length,
  },
});
const txn = (id: string, symbol: string, source = "manual", over: object = {}) => ({
  id, symbol, type: "BUY", quantity: 10, price: 90, fees: 1.5, note: "why", source, externalId: null,
  executedAt: new Date("2026-03-02T02:30:00Z"), ...over,
});
const section = (id: string) => document.getElementById(`section-${id}`)!;
const form = () => section("log-txn");
const open = async () => {
  // The log form starts collapsed; an open layout is what a user who logs trades has.
  localStorage.setItem("holdr.dashboard-layout.v2", JSON.stringify({ collapsed: { "log-txn": false } }));
  await mount(<Dashboard />, USER);
};
const fill = async (values: Record<string, string>) => {
  for (const [label, value] of Object.entries(values)) await type(label, value, form());
  await submit(field("Symbol", form()));
};
const TZ = process.env.TZ;

beforeEach(() => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ date: "2026-12-01", usd: { hkd: 8 } })));
  vi.stubGlobal("confirm", vi.fn(() => true));
  Element.prototype.scrollIntoView = vi.fn();
  server["portfolio.summary"] = () => summary([row("AAPL", "manual"), row("MSFT", "ibkr")]);
  server["portfolio.transactions"] = () => [txn("t1", "AAPL"), txn("t2", "MSFT", "ibkr")];
  server["portfolio.recordTransaction"] = () => ({});
  server["portfolio.updateTransaction"] = () => ({});
  server["portfolio.deleteTransaction"] = () => ({});
  server["portfolio.deleteHolding"] = () => ({});
  server["portfolio.clearManualData"] = () => ({ deletedTrades: 1, failed: [] });
});
afterEach(async () => {
  await resetDom();
  vi.unstubAllGlobals();
  if (TZ === undefined) delete process.env.TZ;
  else process.env.TZ = TZ;
});

describe("log a trade", () => {
  it("sends the typed trade as numbers, then clears the amounts but keeps the symbol", async () => {
    await open();
    await click("SELL", form());
    await fill({ Symbol: "nvda", Quantity: "2.5", "Price / share": "120.25", "Fees (optional)": "1", "Note (optional)": "trim" });
    expect(inputsOf("portfolio.recordTransaction")).toEqual([
      expect.objectContaining({ symbol: "NVDA", type: "SELL", quantity: 2.5, price: 120.25, fees: 1, note: "trim" }),
    ]);
    expect(field("Symbol", form()).value).toBe("NVDA");
    expect(field("Quantity", form()).value + field("Price / share", form()).value).toBe("");
    // Holdings and the log are read again, or the trade would look lost.
    expect(inputsOf("portfolio.summary").length).toBeGreaterThan(1);
    expect(inputsOf("portfolio.transactions").length).toBeGreaterThan(1);
  });

  it.each([
    [{ Symbol: "", Quantity: "1", "Price / share": "1" }, "Enter a symbol"],
    [{ Symbol: "AAPL", Quantity: "0", "Price / share": "1" }, "quantity above zero"],
    [{ Symbol: "AAPL", Quantity: "1,000", "Price / share": "1" }, "quantity above zero"],
    [{ Symbol: "AAPL", Quantity: "1", "Price / share": "" }, "price above zero"],
  ])("refuses %j", async (values, message) => {
    await open();
    await fill(values);
    expect(form().textContent).toContain(message);
    expect(inputsOf("portfolio.recordTransaction")).toEqual([]);
  });

  it("a refused oversell is explained and nothing typed is lost", async () => {
    server["portfolio.recordTransaction"] = () => { throw new Error("only 0 held"); };
    await open();
    await fill({ Symbol: "AAPL", Quantity: "5", "Price / share": "10" });
    expect(form().textContent).toContain("only 0 held");
    expect(field("Quantity", form()).value).toBe("5");
  });

  it("the button is blocked while the trade is being saved", async () => {
    const reply = deferred<object>();
    server["portfolio.recordTransaction"] = () => reply.promise;
    await open();
    await fill({ Symbol: "AAPL", Quantity: "5", "Price / share": "10" });
    expect((button("Record buy") as HTMLButtonElement).disabled).toBe(true);
    reply.resolve({});
  });

  it("fetches a live price for the typed symbol and fills it in on request", async () => {
    server["portfolio.quote"] = () => ({ symbol: "AAPL", price: 187.456 });
    await open();
    await type("Symbol", "aapl", form());
    await click("Fetch live price", form());
    expect(inputsOf("portfolio.quote")).toEqual([{ symbol: "AAPL" }]);
    expect(field("Price / share", form()).value).toBe("");
    await click("Use live $187.46", form());
    expect(field("Price / share", form()).value).toBe("187.46");
  });

  // KNOWN BUG: the date box is filled with UTC but read back as local time, so
  // an untouched form logs the trade hours off (8h early in Hong Kong).
  it.fails("an untouched date means now, in Hong Kong too", async () => {
    process.env.TZ = "Asia/Hong_Kong";
    await open();
    await fill({ Symbol: "AAPL", Quantity: "5", "Price / share": "10" });
    const [sent] = inputsOf("portfolio.recordTransaction") as { executedAt: Date }[];
    expect(Math.abs(sent!.executedAt.getTime() - Date.now())).toBeLessThan(5 * 60_000);
  });
});

describe("edit and delete a trade", () => {
  const edit = async () => {
    await open();
    await click("Review AAPL trades");
    await click("Edit trade t1");
    return document.querySelector<HTMLElement>('[role=dialog][aria-label="Edit trade AAPL"]')!;
  };

  it("sends the changed trade under its own id and closes", async () => {
    const dialog = await edit();
    await type("Quantity", "7", dialog);
    await type("Note", " ", dialog);
    await submit(field("Quantity", dialog));
    expect(inputsOf("portfolio.updateTransaction")).toEqual([
      expect.objectContaining({ id: "t1", type: "BUY", quantity: 7, price: 90, fees: 1.5, note: "" }),
    ]);
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("a refused edit keeps the dialog open with the reason", async () => {
    server["portfolio.updateTransaction"] = () => { throw new Error("only 3 held"); };
    const dialog = await edit();
    await submit(field("Quantity", dialog));
    expect(dialog.isConnected).toBe(true);
    expect(dialog.textContent).toContain("only 3 held");
  });

  // KNOWN BUG: same UTC/local mix-up. Each save moves the trade by the UTC
  // offset: this one lands on the day before.
  it.fails("saving without touching the date keeps it, in Hong Kong too", async () => {
    process.env.TZ = "Asia/Hong_Kong";
    const dialog = await edit();
    await submit(field("Quantity", dialog));
    const [sent] = inputsOf("portfolio.updateTransaction") as { executedAt: Date }[];
    expect(sent!.executedAt.toISOString()).toBe("2026-03-02T02:30:00.000Z");
  });

  it("an IBKR trade can be deleted but not edited", async () => {
    await open();
    await click("Review MSFT trades");
    expect(() => button("Edit trade t2")).toThrow();
    await click("Delete trade t2");
    expect(inputsOf("portfolio.deleteTransaction")).toEqual([{ id: "t2" }]);
  });
});

describe("delete a holding", () => {
  it.each([["AAPL", "manual"], ["MSFT", "ibkr"]])("%s is deleted on its own platform only", async (symbol, source) => {
    await open();
    await click(`Delete ${symbol}`);
    expect(vi.mocked(confirm).mock.calls[0]![0]).toContain(symbol);
    expect(inputsOf("portfolio.deleteHolding")).toEqual([{ symbol, source }]);
  });

  it("declining deletes nothing", async () => {
    vi.mocked(confirm).mockReturnValue(false);
    await open();
    await click("Delete AAPL");
    expect(inputsOf("portfolio.deleteHolding")).toEqual([]);
  });

  it("a live broker position has no delete button", async () => {
    server["portfolio.summary"] = () => summary([row("AAPL", "manual"), row("LIVE", null)]);
    await open();
    expect(() => button("Delete LIVE")).toThrow();
  });
});

describe("clear manual data", () => {
  const dialog = () => document.querySelector<HTMLElement>('[role=dialog][aria-label="Clear manual data"]')!;
  const openDialog = async () => {
    await open();
    await click("Manual holdings", section("holdings"));
    await click("Clear manual holdings", section("holdings"));
  };

  it("does nothing until the warning is ticked, and leaves IBKR trades by default", async () => {
    await openDialog();
    await click("Delete", dialog());
    expect(inputsOf("portfolio.clearManualData")).toEqual([]);
    await click(dialog().querySelector<HTMLElement>("input[type=checkbox]")!);
    await click("Delete", dialog());
    expect(inputsOf("portfolio.clearManualData")).toEqual([{ includeIbkr: false }]);
    expect(dialog()).toBeNull();
  });

  it("takes IBKR trades only after Full reset is picked", async () => {
    await openDialog();
    await click(/^Full reset/, dialog());
    await click(dialog().querySelector<HTMLElement>("input[type=checkbox]")!);
    await click("Delete", dialog());
    expect(inputsOf("portfolio.clearManualData")).toEqual([{ includeIbkr: true }]);
  });
});

describe("transaction list", () => {
  it("keeps manual and IBKR trades on separate tabs", async () => {
    await open();
    expect(section("txns").textContent).toContain("AAPL");
    expect(section("txns").textContent).not.toContain("MSFT");
    await click("IBKR · 1", section("txns"));
    expect(section("txns").textContent).toContain("MSFT");
    expect(section("txns").textContent).not.toContain("AAPL");
  });

  it("opens on IBKR when nothing was entered by hand", async () => {
    server["portfolio.transactions"] = () => [txn("t2", "MSFT", "ibkr")];
    await open();
    expect(section("txns").textContent).toContain("MSFT");
  });

  // KNOWN BUG: a Hong Kong trade is stored in HKD, but the list formats it as
  // USD: "$500", and "HK$4,000" once the display currency is HKD.
  it.fails("shows a Hong Kong trade price in its own currency or converted", async () => {
    server["portfolio.transactions"] = () => [txn("t1", "0700.HK", "manual", { price: 500 })];
    await open();
    const text = section("txns").textContent!;
    expect(text).toContain("0700.HK");
    expect(text).toMatch(/@ (HK\$500|\$63)/);
  });
});

describe("a visitor", () => {
  beforeEach(async () => {
    // A broker synced in this browser only: no row comes from a stored log.
    server["portfolio.summary"] = () => summary([row("AAPL", null)]);
    localStorage.setItem("holdr.dashboard-layout.v2", JSON.stringify({ collapsed: { "log-txn": false } }));
    await mount(<Dashboard />);
  });

  it("is offered sign-in instead of the log and its form, and no trade is asked for", () => {
    for (const [id, action] of [["log-txn", "Sign in to log a trade"], ["txns", "Sign in to see your trades"]] as const) {
      const link = section(id).querySelector("a")!;
      expect([link.textContent, link.getAttribute("href")]).toEqual([action, "/login"]);
      expect(section(id).querySelector("input")).toBeNull();
    }
    expect(inputsOf("portfolio.transactions")).toEqual([]);
  });

  it("has no backup buttons in the settings menu", async () => {
    await click("Settings menu");
    expect(document.body.textContent).toContain("Sign in to back up your trade log");
    expect(() => button("Export backup")).toThrow();
  });
});

describe("overview", () => {
  it("a position without a price is counted out loud, not shown as zero", async () => {
    server["portfolio.summary"] = () => summary([row("AAPL", "manual"), row("GONE", "manual", null)]);
    await open();
    await click("1 no price");
    const dialog = document.querySelector('[role=dialog][aria-label="Positions without a price"]')!;
    expect(dialog.textContent).toContain("GONE");
    expect(dialog.textContent).not.toContain("AAPL");
  });

  it("a failed load says so and Retry asks again", async () => {
    server["portfolio.summary"] = () => { throw new Error("down"); };
    await open();
    expect(document.body.textContent).toContain("Couldn't load the portfolio");
    server["portfolio.summary"] = () => summary([row("AAPL", "manual")]);
    await act(async () => button("Retry").click());
    await vi.waitFor(() => expect(section("holdings").textContent).toContain("AAPL"));
  });
});
