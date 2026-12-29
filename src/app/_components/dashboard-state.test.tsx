// @vitest-environment jsdom
/** Browser-side dashboard logic with no form: smart alerts, the daily snapshot, the saved layout, push opt-in. */
import { Bell } from "lucide-react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { button, click, inputsOf, mount, resetDom, server, settle, unmount, USER } from "./dom.test-util";
import { useSnapshotRecorder } from "./performance";
import { PushToggle } from "./push-toggle";
import { SmartAlerts } from "./smart-alerts";
import { useDashboardLayout, type DashboardLayout } from "./widgets";

const NOW = new Date("2026-12-01T12:00:00Z");
const text = () => document.body.textContent!;
beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(async () => {
  await resetDom();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("SmartAlerts", () => {
  const row = (symbol: string, over: object = {}) => ({
    symbol, name: null, source: "manual", price: 10, marketValue: 100, costBasis: 90, dayPL: 1, dayChangePct: 0, totalPL: 10, totalPLPct: 10, weightPct: 5, ...over,
  });
  const show = (...rows: object[]) => mount(<SmartAlerts rows={rows as never} />);

  it.each([
    ["a 5% drop", { dayChangePct: -5 }, "-5.0%"],
    ["a quarter of the portfolio", { weightPct: 25 }, "25% of portfolio"],
    ["a 20% loss", { totalPLPct: -20 }, "-20.0%"],
    ["a broker position without cost", { source: "broker", costBasis: null }, "No cost basis"],
  ])("raises %s", async (_, over, headline) => {
    await show(row("AAPL", over));
    expect(text()).toContain(headline);
  });

  it("stays quiet just under every limit", async () => {
    await show(row("AAPL", { dayChangePct: 4.9, weightPct: 24.9, totalPLPct: -19.9 }));
    expect(text()).toContain("All clear");
  });

  it("a dismissed alert stays away for a day, over a reload, then returns", async () => {
    const drop = row("AAPL", { dayChangePct: -8 });
    await show(drop);
    await click("Dismiss");
    await unmount();
    vi.setSystemTime(NOW.getTime() + 23 * 3600_000);
    await show(drop);
    expect(text()).toContain("All clear");
    await unmount();
    vi.setSystemTime(NOW.getTime() + 25 * 3600_000);
    await show(drop);
    expect(text()).toContain("-8.0%");
  });

  // KNOWN BUG: the rule also asks for a market value above zero, and the server
  // sends null for both, so this alert can never fire.
  it.fails("raises a holding with no live price", async () => {
    await show(row("GONE", { price: null, marketValue: null, dayPL: null, dayChangePct: null, totalPL: null, totalPLPct: null, weightPct: null }));
    expect(text()).toContain("No live price");
  });
});

describe("useSnapshotRecorder", () => {
  const broker = [{ symbol: "AAPL", quantity: 1, markPrice: 1 }];
  function Recorder(p: { loaded: boolean; positions: typeof broker }) {
    useSnapshotRecorder(p.loaded, p.positions);
    return null;
  }
  const visit = async (loaded: boolean, positions: typeof broker) => {
    await mount(<Recorder loaded={loaded} positions={positions} />, USER);
    await unmount();
  };
  const sent = () => inputsOf("portfolio.recordSnapshot").length;
  beforeEach(() => {
    server["portfolio.recordSnapshot"] = () => ({});
  });

  it("records once a day, and once more when broker positions arrive", async () => {
    await visit(false, []);
    expect(sent()).toBe(0);
    await visit(true, []);
    await visit(true, []);
    expect(sent()).toBe(1);
    await visit(true, broker);
    await visit(true, broker);
    await visit(true, []);
    expect(sent()).toBe(2);
    vi.setSystemTime(NOW.getTime() + 24 * 3600_000);
    await visit(true, broker);
    expect(sent()).toBe(3);
  });

  it("a visitor has nothing recorded", async () => {
    await mount(<Recorder loaded positions={broker} />);
    expect(sent()).toBe(0);
  });

  it("a failed record is tried again on the next visit", async () => {
    server["portfolio.recordSnapshot"] = () => { throw new Error("down"); };
    await visit(true, []);
    await visit(true, []);
    expect(sent()).toBe(2);
  });
});

describe("useDashboardLayout", () => {
  const KEY = "holdr.dashboard-layout.v2";
  const DEFS = ["a", "b", "c"].map((id) => ({ id, title: id, icon: Bell }));
  let layout: DashboardLayout;
  function Probe() {
    layout = useDashboardLayout(DEFS);
    return null;
  }
  const run = (f: () => void) => act(async () => f());

  it("a rearranged dashboard survives a reload", async () => {
    await mount(<Probe />);
    await run(() => layout.move("c", 0));
    await run(() => layout.nudge("a", 1));
    await run(() => layout.toggleSpan("a"));
    await run(() => layout.toggleCollapsed("b"));
    await unmount();
    await mount(<Probe />);
    expect(layout.order).toEqual(["c", "b", "a"]);
    expect(layout.spans.a).toBe("half");
    expect(layout.collapsed.b).toBe(true);
    await run(() => layout.openSection("b"));
    expect(layout.collapsed.b).toBe(false);
  });

  it("a widget added since the layout was saved appears, and a removed one goes", async () => {
    localStorage.setItem(KEY, JSON.stringify({ order: ["b", "gone", "a"], spans: { gone: "half", a: "huge" } }));
    await mount(<Probe />);
    expect(layout.order).toEqual(["b", "a", "c"]);
    expect(layout.spans).toEqual({ a: "full", b: "full", c: "full" });
  });

  it.each(["not json", '{"order":5}'])("falls back to the default for %s", async (saved) => {
    localStorage.setItem(KEY, saved);
    await mount(<Probe />);
    expect(layout.order).toEqual(["a", "b", "c"]);
  });
});

describe("PushToggle", () => {
  const toggle = () => button(/Push notifications/);
  const browser = (permission: string, existing: object | null = null) => {
    const subscription = {
      endpoint: "https://push/1", unsubscribe: vi.fn(async () => true), toJSON: () => ({ keys: { p256dh: "p", auth: "a" } }),
    };
    const reg = { pushManager: { getSubscription: async () => existing && subscription, subscribe: vi.fn(async () => subscription) } };
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { ready: Promise.resolve(reg), register: async () => reg } });
    vi.stubGlobal("PushManager", class {});
    vi.stubGlobal("Notification", { permission: "default", requestPermission: async () => permission });
    return { reg, subscription };
  };
  beforeEach(() => {
    server["push.vapidKey"] = () => ({ publicKey: "AQID" });
    server["push.subscribe"] = () => ({});
    server["push.unsubscribe"] = () => ({});
    server["push.status"] = () => ({ subscribed: true });
  });
  const isOn = () => (toggle() as HTMLInputElement).checked || toggle().getAttribute("aria-checked") === "true";
  afterEach(() => {
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  });

  it("granting permission registers this browser with the server's key", async () => {
    const { reg } = browser("granted");
    await mount(<PushToggle />, USER);
    await click(toggle());
    expect(reg.pushManager.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: new Uint8Array([1, 2, 3]) });
    expect(inputsOf("push.subscribe")).toEqual([{ endpoint: "https://push/1", p256dh: "p", auth: "a" }]);
  });

  it("a denied permission registers nothing", async () => {
    browser("denied");
    await mount(<PushToggle />, USER);
    await click(toggle());
    expect(inputsOf("push.subscribe")).toEqual([]);
  });

  it("is off when this browser's subscription belongs to another account, and turning it on takes it over", async () => {
    browser("granted", {});
    server["push.status"] = () => ({ subscribed: false });
    await mount(<PushToggle />, USER);
    await settle();
    expect(inputsOf("push.status")).toEqual([{ endpoint: "https://push/1" }]);
    expect(isOn()).toBe(false);
    await click(toggle());
    expect(inputsOf("push.subscribe")).toEqual([{ endpoint: "https://push/1", p256dh: "p", auth: "a" }]);
    expect(isOn()).toBe(true);
  });

  it("a visitor is asked to sign in, and nothing is sent", async () => {
    browser("granted", {});
    await mount(<PushToggle />);
    expect(text()).toContain("Sign in to get push notifications");
    expect(document.querySelector('a[href="/login"]')).not.toBeNull();
    expect(inputsOf("push.status")).toEqual([]);
  });

  it("turning it off removes the subscription on both sides", async () => {
    const { subscription } = browser("granted", {});
    await mount(<PushToggle />, USER);
    await settle();
    await click(toggle());
    expect(inputsOf("push.unsubscribe")).toEqual([{ endpoint: "https://push/1" }]);
    expect(subscription.unsubscribe).toHaveBeenCalled();
  });
});
