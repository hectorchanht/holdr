/** Holdr shares one PostHog project with other apps: every event must say it is Holdr's. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ capture: vi.fn(), init: vi.fn() }));
vi.mock("posthog-js", () => ({ default: { capture: h.capture } }));
vi.mock("@dawn-studio/analytics", () => ({ initAnalytics: h.init }));

let store: Map<string, string>;
beforeEach(() => {
  vi.resetModules();
  h.capture.mockReset();
  h.init.mockReset();
  store = new Map();
  vi.stubGlobal("document", { referrer: "" });
  vi.stubGlobal("window", {
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
    location: { search: "?utm_source=x" },
    navigator: { language: "en" },
  });
});
afterEach(() => vi.unstubAllGlobals());

it("tags every event with the app and drops undefined values", async () => {
  const { initAnalytics, track } = await import("./posthog");
  track("too_early");
  initAnalytics();
  initAnalytics();
  await vi.waitFor(() => expect(h.capture).toHaveBeenCalled());
  track("tip_verified", { success: true, why: undefined });
  expect(h.init).toHaveBeenCalledTimes(1);
  expect(h.init).toHaveBeenCalledWith(expect.objectContaining({ app: "holdr" }));
  expect(h.capture.mock.calls).toEqual([
    ["app_first_open", { app: "holdr", utm_source: "x", locale: "en" }],
    ["tip_verified", { app: "holdr", success: true }],
  ]);
});

it("reports the first open once per browser, and an SDK failure is silent", async () => {
  store.set("dawn_ph_first_open", "1");
  h.init.mockImplementation(() => {
    throw new Error("blocked");
  });
  const { initAnalytics } = await import("./posthog");
  initAnalytics();
  await vi.waitFor(() => expect(h.init).toHaveBeenCalled());
  expect(h.capture).not.toHaveBeenCalled();
});

it("counts leave the browser as buckets", async () => {
  const { countBucket } = await import("./posthog");
  expect([NaN, 0, 1, 9, 10, 49, 50].map(countBucket)).toEqual(["0", "0", "1-9", "1-9", "10-49", "10-49", "50+"]);
});
