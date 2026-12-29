/** The Worker's 15-minute cron: which users get backfilled, with whose credentials, and the alerts ping. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

const h = vi.hoisted(() => ({ backfill: vi.fn(), fetch: vi.fn() }));

vi.mock("./.open-next/worker.js", () => ({ default: { fetch: h.fetch } }));
vi.mock("./src/server/ibkr-backfill", () => ({ runBackfillWindow: h.backfill }));

import worker from "./custom-worker";
import { encryptCredentials } from "./src/server/crypto";
import { createD1Db, type BrokerId } from "./src/server/d1db";
import { d1Shim, freshSqlite } from "./src/server/sqlite-d1.test-util";

const KEY = Buffer.alloc(32, 7).toString("base64");
let sqlite: DatabaseSync;

async function seedCred(userId: string, token: string, queryId: string, broker: BrokerId = "ibkr") {
  const enc = await encryptCredentials(token, queryId);
  await createD1Db(d1Shim(sqlite)).brokerCredential.upsert({
    where: { userId_broker: { userId, broker } }, update: enc, create: { userId, broker, ...enc },
  });
}

async function tick(env: Record<string, unknown> = {}) {
  let work: Promise<unknown> = Promise.resolve();
  await worker.scheduled(
    {} as never,
    { DB: d1Shim(sqlite), CREDENTIALS_KEY: KEY, ...env } as never,
    { waitUntil: (p: Promise<unknown>) => void (work = p) } as never,
  );
  let done = false;
  void work.finally(() => (done = true));
  while (!done) {
    await vi.advanceTimersByTimeAsync(2000); // the pause between users
    await new Promise((r) => setImmediate(r)); // let WebCrypto finish
  }
  await work;
}
type Creds = { userId: string; token: string; queryId: string };
const calls = () =>
  (h.backfill.mock.calls as Array<[unknown, Creds]>).map(([, o]) => [o.userId, o.token, o.queryId]);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  process.env.CREDENTIALS_KEY = KEY;
  sqlite = freshSqlite();
  sqlite.exec(`INSERT INTO "User" ("id","email") VALUES ('u1','u1@example.com'),('u2','u2@example.com')`);
  h.backfill.mockReset().mockResolvedValue({ done: false, windowFetched: null, tradesFetched: 0, cashFlowsStored: 0 });
  h.fetch.mockReset().mockResolvedValue(new Response("ok"));
  // A global fetch would leave the Worker; the ping must go to the app in-process.
  vi.stubGlobal("fetch", () => { throw new Error("no outside request expected"); });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("scheduled", () => {
  it("backfills each unfinished user with their own credentials and skips finished ones", async () => {
    await seedCred("u1", "t1", "q1");
    await seedCred("u2", "t2", "q2");
    await createD1Db(d1Shim(sqlite)).brokerBackfill.upsert({
      where: { userId: "u2" },
      update: { oldestCovered: "20000101", emptyStreak: 3, doneAt: new Date() },
      create: { userId: "u2", oldestCovered: "20000101" },
    });
    await tick();
    expect(calls()).toEqual([["u1", "t1", "q1"]]);
  });

  it("one user's failure stops neither the next user nor the alerts ping", async () => {
    await seedCred("u1", "t1", "q1");
    await seedCred("u2", "t2", "q2");
    h.backfill.mockRejectedValueOnce(new Error("boom"));
    await tick({ ALERTS_CRON_KEY: "k&1", NEXTAUTH_URL: "https://dev.example" });
    expect(calls()).toHaveLength(2);
    expect(h.fetch.mock.calls.map(([r]) => (r as Request).url)).toEqual(["https://dev.example/api/alerts/check?key=k%261"]);
  });

  it("logs a refused alert check as an error", async () => {
    h.fetch.mockResolvedValue(new Response("unauthorized", { status: 401 }));
    await tick({ ALERTS_CRON_KEY: "k" });
    expect(console.error).toHaveBeenCalledWith("alerts tick: 401 unauthorized");
  });

  it("does not ping alerts without the cron key", async () => {
    await tick();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  // IBKR would receive a Webull/Longbridge/Questrade secret as a Flex token.
  it("never hands another broker's secret to the IBKR backfill", async () => {
    await seedCred("u1", '{"appKey":"k","appSecret":"s"}', "", "webull");
    await seedCred("u2", "rotating", "https://api01/", "questrade");
    await seedCred("u2", "t2", "q2");
    await tick();
    expect(calls()).toEqual([["u2", "t2", "q2"]]);
  });
});
