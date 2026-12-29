/** Price-alert cron route on real SQL; only quotes, email and the push service are faked. */
import { createECDH, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ db: null as unknown, getQuotes: vi.fn(), sendEmail: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    throw new Error("no worker scope");
  },
}));
vi.mock("~/server/db", () => ({ getDb: () => h.db }));
vi.mock("~/server/mail", () => ({ sendEmail: h.sendEmail }));
vi.mock("~/server/market", async () => ({
  ...(await vi.importActual<object>("~/server/currency")),
  getQuotes: h.getQuotes,
}));

import { createD1Db, type AppDb } from "~/server/d1db";
import { d1Shim, freshSqlite } from "~/server/sqlite-d1.test-util";
import { GET } from "./route";

let db: AppDb;
const pushService = vi.fn();
const run = (key = "k") => GET(new Request(`https://holdr.test/api/alerts/check?key=${key}`));
const quote = (prices: Record<string, number | null>) =>
  h.getQuotes.mockResolvedValue(Object.entries(prices).map(([symbol, price]) => ({ symbol, price })));
const add = (symbol: string, targetPrice: number, direction: "above" | "below", userId = "u1") =>
  db.priceAlert.create({ data: { userId, email: `${userId}@example.com`, symbol, targetPrice, direction } });
const subscribe = (userId: string, endpoint: string) => {
  const p256dh = createECDH("prime256v1").generateKeys().toString("base64url");
  const data = { userId, endpoint, p256dh, auth: randomBytes(16).toString("base64url") };
  return db.pushSubscription.upsert({ where: { endpoint }, update: data, create: data });
};
const endpoints = async () => (await db.pushSubscription.findMany({ where: {} })).map((s) => s.endpoint).sort();
const pushedTo = () => pushService.mock.calls.map(([url]) => String(url)).sort();
const live = () => db.priceAlert.findMany({ where: { active: true, deletedAt: null } });

beforeEach(() => {
  const sqlite = freshSqlite("u1", "u2");
  h.db = db = createD1Db(d1Shim(sqlite));
  h.getQuotes.mockReset();
  h.sendEmail.mockReset().mockResolvedValue(undefined);
  vi.stubEnv("ALERTS_CRON_KEY", "k");
  const server = createECDH("prime256v1");
  server.generateKeys();
  vi.stubEnv("VAPID_PRIVATE_KEY", server.getPrivateKey().toString("base64url"));
  pushService.mockReset().mockImplementation(async () => new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", pushService);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /api/alerts/check", () => {
  it("401s on a wrong key, and on any key when none is configured", async () => {
    expect((await run("wrong")).status).toBe(401);
    vi.stubEnv("ALERTS_CRON_KEY", "");
    expect((await run("")).status).toBe(401);
    expect((await run("undefined")).status).toBe(401);
    expect(h.getQuotes).not.toHaveBeenCalled();
  });

  it.each([
    ["above", 100, 100, true],
    ["above", 100, 99.99, false],
    ["below", 100, 100, true],
    ["below", 100, 100.01, false],
  ] as const)("%s target %d at price %d fires: %s", async (direction, target, price, fires) => {
    await add("AAPL", target, direction);
    quote({ AAPL: price });
    expect(await (await run()).json()).toMatchObject({ checked: 1, triggered: fires ? ["AAPL"] : [] });
    expect(h.sendEmail).toHaveBeenCalledTimes(fires ? 1 : 0);
    expect(await live()).toHaveLength(fires ? 0 : 1);
  });

  it("is one-shot: a second run sends no second email", async () => {
    await add("AAPL", 100, "above");
    quote({ AAPL: 150 });
    await run();
    expect(await (await run()).json()).toMatchObject({ checked: 0, triggered: [] });
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });

  it("a missing quote never fires a 'below' alert", async () => {
    await add("AAPL", 100, "below");
    quote({ AAPL: null });
    expect(await (await run()).json()).toMatchObject({ checked: 1, triggered: [] });
    expect(await live()).toHaveLength(1);
  });

  it("emails the alert's owner, in HK$ for an HKEX code", async () => {
    await add("0700", 400, "above");
    quote({ "0700": 410 });
    await run();
    expect(h.sendEmail.mock.calls[0]![0]).toMatchObject({
      to: "u1@example.com",
      subject: "🔔 0700 hit HK$400",
    });
  });

  it.each([[342.6000061035156, "$342.6"], [0.00001234, "$0.00001234"]])("shows the price %d as %s", async (price, shown) => {
    await add("X", 0, "above");
    quote({ X: price });
    await run();
    expect((h.sendEmail.mock.calls[0]![0] as { text: string }).text).toContain(`X is now ${shown} —`);
  });

  it("reports a mail failure and still checks the other alerts", async () => {
    await add("AAPL", 100, "above");
    await add("MSFT", 100, "above");
    quote({ AAPL: 150, MSFT: 150 });
    h.sendEmail.mockRejectedValueOnce(new Error("resend down"));
    const body = (await (await run()).json()) as { triggered: string[] };
    expect(body.triggered).toHaveLength(2);
    expect(body.triggered.filter((t) => t.includes("email failed: resend down"))).toHaveLength(1);
  });

  it("pushes a hit alert to every browser of its owner, beside the email, and to nobody else", async () => {
    await subscribe("u1", "https://push.example.com/1");
    await subscribe("u1", "https://push.example.com/1-phone");
    await subscribe("u2", "https://push.example.com/2");
    await add("AAPL", 100, "above");
    quote({ AAPL: 150 });
    expect(await (await run()).json()).toEqual({ checked: 1, triggered: ["AAPL"], pushed: 2, pushFailed: 0 });
    expect(pushedTo()).toEqual(["https://push.example.com/1", "https://push.example.com/1-phone"]);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });

  it("two owners with the same alert each get their own push", async () => {
    await subscribe("u1", "https://push.example.com/1");
    await subscribe("u2", "https://push.example.com/2");
    await add("AAPL", 100, "above");
    await add("AAPL", 100, "above", "u2");
    quote({ AAPL: 150 });
    expect(await (await run()).json()).toMatchObject({ pushed: 2 });
    expect(pushedTo()).toEqual(["https://push.example.com/1", "https://push.example.com/2"]);
  });

  it("does not push an alert that has not hit", async () => {
    await subscribe("u1", "https://push.example.com/1");
    await add("AAPL", 200, "above");
    quote({ AAPL: 150 });
    expect(await (await run()).json()).toMatchObject({ pushed: 0 });
    expect(pushService).not.toHaveBeenCalled();
  });

  it("still pushes when the email fails", async () => {
    await subscribe("u1", "https://push.example.com/1");
    await add("AAPL", 100, "above");
    quote({ AAPL: 150 });
    h.sendEmail.mockRejectedValueOnce(new Error("resend down"));
    expect(await (await run()).json()).toMatchObject({ pushed: 1 });
  });

  it("drops only the subscription the push service reports gone (410)", async () => {
    await subscribe("u1", "https://push.example.com/1");
    await subscribe("u2", "https://push.example.com/2");
    await add("AAPL", 100, "above");
    quote({ AAPL: 150 });
    pushService.mockResolvedValue(new Response(null, { status: 410 }));
    expect(await (await run()).json()).toMatchObject({ pushed: 0, pushFailed: 0 });
    expect(await endpoints()).toEqual(["https://push.example.com/2"]);
  });

  it("keeps the subscription on a transient push-service failure (503), and reports it", async () => {
    await subscribe("u1", "https://push.example.com/1");
    await add("AAPL", 100, "above");
    quote({ AAPL: 150 });
    pushService.mockResolvedValue(new Response(null, { status: 503 }));
    expect(await (await run()).json()).toMatchObject({ pushed: 0, pushFailed: 1 });
    expect(await endpoints()).toHaveLength(1);
  });
});
