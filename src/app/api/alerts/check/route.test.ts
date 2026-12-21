/** Price-alert cron route on real SQL; only quotes and email are faked. */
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
const run = (key = "k") => GET(new Request(`https://holdr.test/api/alerts/check?key=${key}`));
const quote = (prices: Record<string, number | null>) =>
  h.getQuotes.mockResolvedValue(Object.entries(prices).map(([symbol, price]) => ({ symbol, price })));
const add = (symbol: string, targetPrice: number, direction: "above" | "below") =>
  db.priceAlert.create({ data: { userId: "u1", email: "u1@example.com", symbol, targetPrice, direction } });
const live = () => db.priceAlert.findMany({ where: { active: true, deletedAt: null } });

beforeEach(() => {
  const sqlite = freshSqlite();
  sqlite.exec(`INSERT INTO "User" ("id","email") VALUES ('u1','u1@example.com')`);
  h.db = db = createD1Db(d1Shim(sqlite));
  h.getQuotes.mockReset();
  h.sendEmail.mockReset().mockResolvedValue(undefined);
  vi.stubEnv("ALERTS_CRON_KEY", "k");
});
afterEach(() => vi.unstubAllEnvs());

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
    expect(await (await run()).json()).toEqual({ checked: 1, triggered: fires ? ["AAPL"] : [] });
    expect(h.sendEmail).toHaveBeenCalledTimes(fires ? 1 : 0);
    expect(await live()).toHaveLength(fires ? 0 : 1);
  });

  it("is one-shot: a second run sends no second email", async () => {
    await add("AAPL", 100, "above");
    quote({ AAPL: 150 });
    await run();
    expect(await (await run()).json()).toEqual({ checked: 0, triggered: [] });
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });

  it("a missing quote never fires a 'below' alert", async () => {
    await add("AAPL", 100, "below");
    quote({ AAPL: null });
    expect(await (await run()).json()).toEqual({ checked: 1, triggered: [] });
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

  it("reports a mail failure and still checks the other alerts", async () => {
    await add("AAPL", 100, "above");
    await add("MSFT", 100, "above");
    quote({ AAPL: 150, MSFT: 150 });
    h.sendEmail.mockRejectedValueOnce(new Error("resend down"));
    const body = (await (await run()).json()) as { triggered: string[] };
    expect(body.triggered).toHaveLength(2);
    expect(body.triggered.filter((t) => t.includes("email failed: resend down"))).toHaveLength(1);
  });
});
