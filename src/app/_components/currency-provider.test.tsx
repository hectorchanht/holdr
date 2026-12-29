// @vitest-environment jsdom
/** Display currency: every amount on the dashboard passes through this provider. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrencyPicker, CurrencyProvider, useCurrency } from "./currency";
import { mount, resetDom, type, unmount } from "./dom.test-util";

const PRIMARY = "https://latest.currency-api.pages.dev/v1/currencies/usd.json";
const HOUR = 3600_000;
let urls: string[];
const rates = (hkd: number) => new Response(JSON.stringify({ date: "2026-12-01", usd: { hkd, jpy: 150 } }));
/** A failed answer can still carry a body that parses. */
const down = () => new Response(JSON.stringify({ date: "x", usd: { hkd: 999 } }), { status: 503 });
const online = (reply: (url: string) => Response) =>
  vi.stubGlobal("fetch", async (url: string) => (urls.push(url), reply(url)));
const cache = (hkd: number, age: number) =>
  localStorage.setItem("holdr.fx.usd", JSON.stringify({ rates: { hkd }, date: "2026-11-30", fetchedAt: Date.now() - age }));

function Amount() {
  const { fmt, fmtCompact, convert } = useCurrency();
  return <output>{`${fmt(100)} / ${fmtCompact(1000)} / ${convert(1)}`}</output>;
}
const open = () => mount(<CurrencyProvider><CurrencyPicker /><Amount /></CurrencyProvider>);
const shown = () => document.querySelector("output")!.textContent;

beforeEach(() => {
  urls = [];
});
afterEach(async () => {
  await resetDom();
  vi.unstubAllGlobals();
});

describe("CurrencyProvider", () => {
  it("converts every format after a pick, and the pick survives a reload", async () => {
    online(() => rates(8));
    await open();
    expect(shown()).toBe("$100 / $1K / 1");
    await type("Display currency", "HKD");
    expect(shown()).toBe("HK$800 / HK$8K / 8");
    await unmount();
    await open();
    expect(shown()).toBe("HK$800 / HK$8K / 8");
  });

  it("asks the mirror when the primary source is down", async () => {
    localStorage.setItem("holdr.currency", "HKD");
    online((url) => (url === PRIMARY ? down() : rates(7.5)));
    await open();
    expect(urls).toHaveLength(2);
    expect(shown()).toContain("HK$750");
  });

  it("uses the saved rate when both sources are down", async () => {
    localStorage.setItem("holdr.currency", "HKD");
    cache(7, HOUR / 2);
    online(down);
    await open();
    expect(shown()).toContain("HK$700");
  });

  it("ignores a saved currency it does not know", async () => {
    localStorage.setItem("holdr.currency", "XYZ");
    online(() => rates(8));
    await open();
    expect(shown()).toContain("$100");
    expect(shown()).not.toContain("XYZ");
  });

  // KNOWN BUG: with no rate the USD number is printed under the HK$ sign, so a
  // US$100 position reads as HK$100 (about 1/8 of its value).
  it.fails("never prints a USD amount as HKD when no rate is known", async () => {
    localStorage.setItem("holdr.currency", "HKD");
    online(down);
    await open();
    expect(shown()).not.toContain("HK$100");
  });
});
