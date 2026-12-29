import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

const h = vi.hoisted(() => ({ d1: null as unknown, getQuotes: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: { DB: h.d1 } }) }));
vi.mock("~/server/market", () => ({ getQuotes: h.getQuotes }));

import { createD1Db, type AppDb } from "~/server/d1db";
import { d1Shim, freshSqlite } from "~/server/sqlite-d1.test-util";
import { GET } from "./route";

let sqlite: DatabaseSync;
let db: AppDb;
const fetchMock = vi.fn();
const run = (auth?: string) =>
  GET(new NextRequest("https://holdr.test/api/alerts/push-check", { headers: auth ? { authorization: auth } : {} }));
const add = (symbol: string, targetPrice: number, userId = "u1") =>
  db.priceAlert.create({
    data: { userId, email: `${userId}@example.com`, symbol, targetPrice, direction: "above" },
  });
const subscribe = (userId: string, endpoint: string) => {
  const data = { userId, endpoint, p256dh: "p", auth: "a" };
  return db.pushSubscription.upsert({ where: { endpoint }, update: data, create: data });
};
const endpoints = async () => (await db.pushSubscription.findMany({ where: {} })).map((s) => s.endpoint).sort();
const pushedTo = () => fetchMock.mock.calls.map(([url]) => String(url)).sort();

beforeEach(async () => {
  sqlite = freshSqlite("u1", "u2");
  h.d1 = d1Shim(sqlite);
  db = createD1Db(d1Shim(sqlite));
  await subscribe("u1", "https://push.example.com/1");
  h.getQuotes.mockReset().mockResolvedValue([{ symbol: "AAPL", price: 150 }]);
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  vi.stubEnv("NEXT_PUBLIC_VAPID_PUBLIC_KEY", Buffer.from(raw).toString("base64url"));
  vi.stubEnv("VAPID_PRIVATE_KEY", (await crypto.subtle.exportKey("jwk", pair.privateKey)).d);
  vi.stubEnv("CRON_SECRET", "s");
  fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /api/alerts/push-check", () => {
  it("401s without the cron secret", async () => {
    expect((await run()).status).toBe(401);
    expect((await run("Bearer wrong")).status).toBe(401);
  });

  it.each([[undefined, "Bearer undefined"], ["", "Bearer "], ["", "Bearer"]])(
    "401s for everyone when CRON_SECRET is %j",
    async (secret, header) => {
      vi.stubEnv("CRON_SECRET", secret);
      expect((await run(header)).status).toBe(401);
    },
  );

  it("sends an alert to every browser of its owner and to nobody else", async () => {
    await subscribe("u1", "https://push.example.com/1-phone");
    await subscribe("u2", "https://push.example.com/2");
    await add("AAPL", 100);
    expect(await (await run("Bearer s")).json()).toEqual({ checked: 1, triggered: 1, pushed: 2 });
    expect(pushedTo()).toEqual(["https://push.example.com/1", "https://push.example.com/1-phone"]);
  });

  it("two owners with the same alert each get their own push", async () => {
    await subscribe("u2", "https://push.example.com/2");
    await add("AAPL", 100);
    await add("AAPL", 100, "u2");
    expect(await (await run("Bearer s")).json()).toMatchObject({ triggered: 2, pushed: 2 });
    expect(pushedTo()).toEqual(["https://push.example.com/1", "https://push.example.com/2"]);
  });

  it("pushes and disarms only the alerts that hit", async () => {
    await add("AAPL", 100);
    const waiting = await add("AAPL", 200);
    expect(await (await run("Bearer s")).json()).toEqual({ checked: 2, triggered: 1, pushed: 1 });
    const left = await db.priceAlert.findMany({ where: { active: true, deletedAt: null } });
    expect(left.map((a) => [a.id, a.lastPrice])).toEqual([[waiting.id, 150]]);
  });

  it("drops a subscription the push service reports gone (410)", async () => {
    await add("AAPL", 100);
    fetchMock.mockResolvedValue(new Response(null, { status: 410 }));
    await subscribe("u2", "https://push.example.com/2");
    await run("Bearer s");
    expect(await endpoints()).toEqual(["https://push.example.com/2"]);
  });

  // KNOWN BUG: sendPush returns false for every failure, and the route treats
  // false as "gone", so one outage deletes every subscriber.
  it.fails("keeps the subscription on a transient push-service failure (503)", async () => {
    await add("AAPL", 100);
    fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
    await run("Bearer s");
    expect(await endpoints()).toHaveLength(1);
  });
});
