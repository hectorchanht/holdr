// @vitest-environment jsdom
/** The price-alert form: what it sends, what it refuses, and what it lists. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { button, click, deferred, field, inputsOf, mount, resetDom, server, submit, type, unmount } from "./dom.test-util";

const track = vi.hoisted(() => vi.fn());
vi.mock("~/lib/posthog", () => ({ track }));
import { PriceAlerts } from "./price-alerts";

const USER = { id: "u1", email: "u1@example.com" };
const alert = (symbol: string, targetPrice: number, active = true) => ({
  id: `a-${symbol}`, symbol, targetPrice, direction: "above", active, lastPrice: null,
});
const symbols = () => [...document.querySelectorAll("li")].map((li) => li.querySelector("span")!.textContent);
const fill = async (symbol: string, target: string) => {
  await type("Symbol", symbol);
  await type("Target price", target);
  await submit(field("Symbol"));
};

beforeEach(() => {
  track.mockReset();
  server["alerts.list"] = () => [alert("TSLA", 100), alert("AAPL", 300), alert("OLD", 5, false)];
  server["alerts.create"] = () => ({});
  server["alerts.remove"] = () => ({});
});
afterEach(resetDom);

describe("PriceAlerts", () => {
  it("a visitor is sent to sign in and nothing is requested", async () => {
    const host = await mount(<PriceAlerts />);
    expect(host.querySelector("a")!.getAttribute("href")).toBe("/login");
    expect(inputsOf("alerts.list")).toEqual([]);
  });

  it("sends symbol, price and direction, then clears the form and reloads the list", async () => {
    await mount(<PriceAlerts />, USER);
    await click("Alert when price goes below target");
    await fill("nvda", "120.5");
    expect(inputsOf("alerts.create")).toEqual([{ symbol: "NVDA", targetPrice: 120.5, direction: "below" }]);
    expect(field("Symbol").value + field("Target price").value).toBe("");
    expect(inputsOf("alerts.list")).toHaveLength(2);
  });

  it.each([["", "10", "Enter a symbol"], ["AAPL", "0", "above zero"], ["AAPL", "-5", "above zero"], ["AAPL", "1,000", "above zero"]])(
    "refuses %j at %j",
    async (symbol, target, message) => {
      const host = await mount(<PriceAlerts />, USER);
      await fill(symbol, target);
      expect(host.textContent).toContain(message);
      expect(inputsOf("alerts.create")).toEqual([]);
    },
  );

  it("a second submit while the first is in flight sends nothing", async () => {
    const reply = deferred<object>();
    server["alerts.create"] = () => reply.promise;
    await mount(<PriceAlerts />, USER);
    await fill("NVDA", "120");
    await submit(field("Symbol"));
    expect(inputsOf("alerts.create")).toHaveLength(1);
    reply.resolve({});
  });

  it("a server refusal is shown and the typed values stay", async () => {
    server["alerts.create"] = () => { throw new Error("Your account has no email address"); };
    const host = await mount(<PriceAlerts />, USER);
    await fill("NVDA", "120");
    expect(host.textContent).toContain("Your account has no email address");
    expect(field("Target price").value).toBe("120");
  });

  it("deletes the alert of the row that was clicked", async () => {
    await mount(<PriceAlerts />, USER);
    await click("Delete alert for TSLA");
    expect(inputsOf("alerts.remove")).toEqual([{ id: "a-TSLA" }]);
  });

  it("keeps triggered alerts last under either order, and remembers the order", async () => {
    await mount(<PriceAlerts />, USER);
    expect(symbols()).toEqual(["AAPL", "TSLA", "OLD"]);
    await click("Target");
    expect(symbols()).toEqual(["TSLA", "AAPL", "OLD"]);
    await unmount();
    await mount(<PriceAlerts />, USER);
    expect(button("Target").getAttribute("aria-pressed")).toBe("true");
    expect(symbols()).toEqual(["TSLA", "AAPL", "OLD"]);
  });

  it("a bare HKEX code is shown in HK$", async () => {
    server["alerts.list"] = () => [alert("700", 500)];
    expect((await mount(<PriceAlerts />, USER)).textContent).toContain("HK$500");
  });

  // KNOWN BUG: the rest of the app also accepts 0700.HK, which this list prices in US$.
  it.fails("a .HK code is shown in HK$", async () => {
    server["alerts.list"] = () => [alert("0700.HK", 500)];
    expect((await mount(<PriceAlerts />, USER)).textContent).toContain("HK$500");
  });
});
