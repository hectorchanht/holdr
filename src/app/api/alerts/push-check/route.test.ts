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
const add = (symbol: string, targetPrice: number) =>
  db.priceAlert.create({
    data: { userId: "u1", email: "u1@example.com", symbol, targetPrice, direction: "above" },
  });

beforeEach(async () => {
  sqlite = freshSqlite();
  sqlite.exec(`INSERT INTO "User" ("id","email") VALUES ('u1','u1@example.com')`);
  h.d1 = d1Shim(sqlite);
  db = createD1Db(d1Shim(sqlite));
  await db.pushSubscription.create({ data: { endpoint: "https://push.example.com/1", p256dh: "p", auth: "a" } });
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

  // KNOWN BUG: with CRON_SECRET unset the expected header is the literal
  // "Bearer undefined". Drop `.fails` once the route rejects a missing secret.
  it.fails("401s for everyone when CRON_SECRET is not configured", async () => {
    vi.stubEnv("CRON_SECRET", undefined);
    expect((await run("Bearer undefined")).status).toBe(401);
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
    await run("Bearer s");
    expect(await db.pushSubscription.findMany()).toEqual([]);
  });

  // KNOWN BUG: sendPush returns false for every failure, and the route treats
  // false as "gone", so one outage deletes every subscriber.
  it.fails("keeps the subscription on a transient push-service failure (503)", async () => {
    await add("AAPL", 100);
    fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
    await run("Bearer s");
    expect(await db.pushSubscription.findMany()).toHaveLength(1);
  });
});
