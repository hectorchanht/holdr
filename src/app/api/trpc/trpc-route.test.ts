/**
 * The tRPC HTTP endpoint as the browser calls it: real appRouter, real
 * context, real D1 SQL. Only NextAuth's session lookup and the Worker context
 * are stubbed. Guards the login boundary for every procedure at once.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import superjson from "superjson";
import { type NextRequest } from "next/server";
import type { DatabaseSync } from "node:sqlite";

const h = vi.hoisted(() => ({ env: {} as Record<string, unknown>, session: vi.fn() }));

// tRPC reads this at import: outside production it adds 100-500 ms per call.
vi.hoisted(() => vi.stubEnv("NODE_ENV", "production"));
vi.mock("server-only", () => ({}));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: h.env }) }));
vi.mock("~/env", () => ({ env: {} }));
vi.mock("~/server/auth", () => ({ getServerAuthSession: h.session, isEmailConfigured: () => false }));
vi.mock("@prisma/client", () => ({
  PrismaClient: class {
    constructor() {
      throw new Error("Prisma cannot run on Workers: must use D1");
    }
  },
}));

import { GET, POST } from "./[trpc]/route";
import { appRouter } from "~/server/api/root";
import { d1Shim, freshSqlite } from "~/server/sqlite-d1.test-util";

const URL_BASE = "https://holdr.lol/api/trpc/";
type Reply = { result?: { data: { json: unknown } }; error?: { json: { message: string; data: { code: string; zodError: unknown } } } };
const query = async (path: string, input?: unknown) => {
  const qs = input === undefined ? "" : `?input=${encodeURIComponent(superjson.stringify(input))}`;
  const res = await GET(new Request(URL_BASE + path + qs) as NextRequest);
  return { status: res.status, body: (await res.json()) as Reply };
};
const mutate = async (path: string, input?: unknown) => {
  const res = await POST(
    new Request(URL_BASE + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: superjson.stringify(input),
    }) as NextRequest,
  );
  return { status: res.status, body: (await res.json()) as Reply };
};

let sqlite: DatabaseSync;
beforeEach(() => {
  sqlite = freshSqlite();
  sqlite.exec(`INSERT INTO "User" ("id","email") VALUES ('u1','u1@example.com')`);
  h.env = { DB: d1Shim(sqlite) };
  h.session.mockReset().mockResolvedValue(null);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("login boundary", () => {
  const procedures = Object.entries(
    appRouter._def.procedures as unknown as Record<string, { _def: { type: "query" | "mutation" } }>,
  ).map(([path, p]) => [path, p._def.type] as const);

  /** Reachable without a login on purpose. Adding to this list is a decision. */
  const PUBLIC = [
    "ai.chat", "ai.meta", "auth.emailConfigured",
    "exchanges.balances", "exchanges.binanceDirectSync", "exchanges.status", "exchanges.sync",
    "ibkr.analytics", "ibkr.status", "ibkr.sync",
    "longbridge.analytics", "longbridge.status", "longbridge.sync",
    "portfolio.clearManualData", "portfolio.clearSnapshots", "portfolio.deleteHolding",
    "portfolio.deleteTransaction", "portfolio.equityCurve", "portfolio.exportBackup", "portfolio.flair",
    "portfolio.handsStats", "portfolio.importBackup", "portfolio.insights", "portfolio.quote",
    "portfolio.recordSnapshot", "portfolio.recordTransaction", "portfolio.summary",
    "portfolio.transactions", "portfolio.updateTransaction", "portfolio.xirr",
    "push.subscribe", "push.unsubscribe", "push.vapidKey",
    "questrade.analytics", "questrade.status", "questrade.sync",
    "webull.analytics", "webull.status", "webull.sync",
  ];

  it("the public list names only procedures that exist", () => {
    const all = procedures.map(([path]) => path);
    expect(PUBLIC.filter((p) => !all.includes(p))).toEqual([]);
  });

  it.each(procedures.filter(([path]) => !PUBLIC.includes(path)))(
    "%s is a 401 without a session, whatever the input",
    async (path, type) => {
      const r = await (type === "query" ? query(path) : mutate(path, {}));
      expect(r.status).toBe(401);
      expect(r.body.error?.json.data.code).toBe("UNAUTHORIZED");
    },
  );
});

describe("the endpoint", () => {
  const row = { symbol: "aapl", type: "BUY", quantity: 2, price: 100, executedAt: new Date("2026-01-05T12:00:00Z") };

  it("a written trade reads back from D1 with its Date intact", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
    try {
      expect((await mutate("portfolio.recordTransaction", row)).status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
    }
    const res = await GET(new Request(`${URL_BASE}portfolio.transactions?input=${encodeURIComponent(superjson.stringify({}))}`) as NextRequest);
    const body = (await res.json()) as { result: { data: Parameters<typeof superjson.deserialize>[0] } };
    expect(superjson.deserialize(body.result.data)).toMatchObject([
      { symbol: "AAPL", type: "BUY", quantity: 2, price: 100, executedAt: row.executedAt, source: "manual" },
    ]);
  });

  it("bad input is a 400 naming the field, and writes nothing", async () => {
    const r = await mutate("portfolio.recordTransaction", { ...row, quantity: -1 });
    expect(r.status).toBe(400);
    expect(r.body.error?.json.data.zodError).toMatchObject({ fieldErrors: { quantity: expect.any(Array) as unknown } });
    expect(sqlite.prepare(`SELECT count(*) AS n FROM "Transaction"`).get()).toEqual({ n: 0 });
  });

  it("a session is honoured, and scopes alerts to its user", async () => {
    h.session.mockResolvedValue({ user: { id: "u1", email: "u1@example.com" }, expires: "2099-01-01" });
    const made = await mutate("alerts.create", { symbol: "tsla", targetPrice: 5, direction: "above" });
    expect(made.status).toBe(200);
    expect(sqlite.prepare(`SELECT "userId","email","symbol" FROM "PriceAlert"`).all()).toEqual([
      { userId: "u1", email: "u1@example.com", symbol: "TSLA" },
    ]);
  });

  it("alerts: re-creating moves the target instead of adding a second alert", async () => {
    h.session.mockResolvedValue({ user: { id: "u1", email: "u1@example.com" }, expires: "2099-01-01" });
    for (const [targetPrice, direction] of [[5, "above"], [7, "above"], [3, "below"]] as const) {
      await mutate("alerts.create", { symbol: "TSLA", targetPrice, direction });
    }
    expect(sqlite.prepare(`SELECT "targetPrice","direction" FROM "PriceAlert" ORDER BY "direction"`).all()).toEqual([
      { targetPrice: 7, direction: "above" }, { targetPrice: 3, direction: "below" },
    ]);
    h.session.mockResolvedValue({ user: { id: "u1", email: null }, expires: "2099-01-01" });
    const noEmail = await mutate("alerts.create", { symbol: "AMD", targetPrice: 5, direction: "above" });
    expect(noEmail.status).toBe(400);
  });

  it("a failure is logged with its path", async () => {
    await query("alerts.list");
    expect(console.error).toHaveBeenCalledWith("[tRPC] alerts.list failed:", expect.anything());
  });
});
