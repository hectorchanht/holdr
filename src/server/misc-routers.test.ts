/** AI chat, web-push and top-picks endpoints, and the tRPC request context. */
import { createECDH } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  chat: vi.fn(), session: vi.fn(), quotes: vi.fn(), env: null as Record<string, unknown> | null,
}));

// tRPC reads this at import: outside production it adds 100-500 ms per call.
vi.hoisted(() => vi.stubEnv("NODE_ENV", "production"));
vi.mock("server-only", () => ({}));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    if (!h.env) throw new Error("no context");
    return { env: h.env };
  },
}));
vi.mock("~/server/auth", () => ({ getServerAuthSession: h.session }));
vi.mock("~/server/db", () => ({ getDb: () => "db" }));
vi.mock("~/server/ai-chat", () => ({ chat: h.chat }));
vi.mock("~/server/toppicks/holdr", async () => ({
  ...(await vi.importActual<object>("~/server/toppicks/holdr")),
  quotesForSymbols: h.quotes,
}));

import { GET as topPicks } from "~/app/api/top-picks/crypto/route";
import { AiError } from "./ai-errors";
import { aiRouter } from "./api/routers/ai";
import { pushRouter } from "./api/routers/push";
import { createCallerFactory, createTRPCContext } from "./api/trpc";
import { createD1Db, type AppDb } from "./d1db";
import { d1Shim, freshSqlite } from "./sqlite-d1.test-util";

const ctx = (db?: AppDb) => ({ db, session: null, headers: new Headers() }) as never;

beforeEach(() => {
  h.chat.mockReset();
  h.session.mockReset().mockResolvedValue(null);
  h.quotes.mockReset().mockResolvedValue({ items: [], status: "fresh" });
  h.env = null;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("ai.chat", () => {
  const api = createCallerFactory(aiRouter)(ctx());
  const input = {
    question: "q", locale: "en", provider: "openai", apiKey: "sk-user",
    portfolio: {
      positions: [], recentTrades: [], locale: "en",
      totals: { marketValue: 1, dayPL: null, totalPL: null, totalPLPct: null },
    },
  };

  it("fills in defaults and passes the caller's key through", async () => {
    h.chat.mockResolvedValue({ text: "hi" });
    expect(await api.chat(input)).toEqual({ text: "hi" });
    expect(h.chat).toHaveBeenCalledWith(expect.objectContaining({
      apiKey: "sk-user", history: [], tone: "analyst", length: "medium", maxTokens: 1000, temperature: 0.7,
    }));
  });

  it.each([
    [new AiError("openai-needs-key"), "openai-needs-key"],
    [new AiError("Anthropic: overloaded (HTTP 529)"), "Anthropic: overloaded (HTTP 529)"],
    [new Error("TypeError at /srv/internal.js"), "AI_ERROR"],
  ])("answers with the provider's words, never with a fault of our own: %s", async (thrown, shown) => {
    h.chat.mockRejectedValue(thrown);
    const err = (await api.chat(input).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe(shown);
  });

  it("refuses oversized questions and token budgets before calling a provider", async () => {
    await expect(api.chat({ ...input, question: "x".repeat(2001) })).rejects.toThrow();
    await expect(api.chat({ ...input, maxTokens: 4001 })).rejects.toThrow();
    expect(h.chat).not.toHaveBeenCalled();
  });

  it("meta lists choices without the system prompts behind them", async () => {
    const meta = await api.meta();
    expect(meta.providers.map((p) => p.id)).toEqual(expect.arrayContaining(["cloudflare", "openai", "anthropic"]));
    expect(meta.skills.length).toBeGreaterThan(0);
    expect(JSON.stringify(meta)).not.toContain('"prompt"');
  });
});

describe("push subscriptions", () => {
  const sub = { endpoint: "https://push.example.com/a", p256dh: "p", auth: "a" };
  const setup = () => {
    const db = createD1Db(d1Shim(freshSqlite("u1", "u2")));
    const as = (id?: string) =>
      createCallerFactory(pushRouter)({
        db, session: id ? { user: { id } } : null, headers: new Headers(),
      } as never);
    const rows = async () =>
      (await db.pushSubscription.findMany({ where: {} })).map((s) => `${s.userId}|${s.endpoint}`).sort();
    return { as, rows, api: as("u1") };
  };

  it("subscribing twice keeps one row; unsubscribing twice is fine", async () => {
    const { rows, api } = setup();
    await api.subscribe(sub);
    await api.subscribe(sub);
    await api.subscribe({ ...sub, endpoint: "https://push.example.com/b" });
    expect(await rows()).toEqual(["u1|https://push.example.com/a", "u1|https://push.example.com/b"]);
    expect(await api.unsubscribe({ endpoint: sub.endpoint })).toEqual({ ok: true });
    expect(await api.unsubscribe({ endpoint: sub.endpoint })).toEqual({ ok: true });
    expect(await rows()).toEqual(["u1|https://push.example.com/b"]);
  });

  it("a visitor can neither subscribe, unsubscribe nor look one up", async () => {
    const { as, rows, api } = setup();
    await api.subscribe(sub);
    const visitor = as();
    await expect(visitor.subscribe({ ...sub, endpoint: "https://push.example.com/x" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(visitor.unsubscribe({ endpoint: sub.endpoint })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(visitor.status({ endpoint: sub.endpoint })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await rows()).toEqual(["u1|https://push.example.com/a"]);
  });

  it("another user cannot remove or see the owner's subscription", async () => {
    const { as, rows, api } = setup();
    await api.subscribe(sub);
    await as("u2").unsubscribe({ endpoint: sub.endpoint });
    expect(await rows()).toEqual(["u1|https://push.example.com/a"]);
    expect(await api.status({ endpoint: sub.endpoint })).toEqual({ subscribed: true });
    expect(await as("u2").status({ endpoint: sub.endpoint })).toEqual({ subscribed: false });
  });

  it("serves the public half of the Worker's key, in the form browsers subscribe with", async () => {
    const { as } = setup();
    const pair = createECDH("prime256v1");
    const publicKey = pair.generateKeys();
    vi.stubEnv("VAPID_PRIVATE_KEY", pair.getPrivateKey().toString("base64url"));
    expect(await as().vapidKey()).toEqual({ publicKey: publicKey.toString("base64url") });
    vi.stubEnv("VAPID_PRIVATE_KEY", "");
    await expect(as().vapidKey()).rejects.toThrow("VAPID not configured");
    vi.unstubAllEnvs();
  });

  it("a shared browser belongs to whoever turned notifications on last", async () => {
    const { as, rows, api } = setup();
    await api.subscribe(sub);
    await as("u2").subscribe(sub);
    expect(await rows()).toEqual(["u2|https://push.example.com/a"]);
  });

  it("rejects an endpoint that is not a URL", async () => {
    await expect(setup().api.subscribe({ ...sub, endpoint: "nope" })).rejects.toThrow();
  });
});

describe("GET /api/top-picks/crypto", () => {
  const get = (q = "") => topPicks(new Request(`https://holdr.test/api/top-picks/crypto${q}`));

  it("serves known symbols only, with the Worker's keys", async () => {
    h.env = { COINGECKO_API_KEY: "cg" };
    const res = await get("?symbols=btc,%20eth,EVIL,../x");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    expect(h.quotes).toHaveBeenCalledWith(["BTC", "ETH"], { env: { coingeckoKey: "cg", coincapKey: null } });
  });

  it("defaults to BTC and ETH, and works outside a Worker", async () => {
    await get();
    expect(h.quotes.mock.calls[0]![0]).toEqual(["BTC", "ETH"]);
  });
});

describe("createTRPCContext", () => {
  it("an auth outage degrades to signed-out instead of failing every call", async () => {
    h.session.mockRejectedValue(new Error("auth down"));
    expect(await createTRPCContext({ headers: new Headers() })).toMatchObject({ db: "db", session: null });
    h.session.mockResolvedValue({ user: { id: "u1" } });
    expect((await createTRPCContext({ headers: new Headers() })).session).toEqual({ user: { id: "u1" } });
  });
});
