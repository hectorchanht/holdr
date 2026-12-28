/**
 * conv-697: the model list comes live from the provider, a failure says what the provider said, and no listed model
 * gets past the daily budget. Only the HTTP answers, the AI binding and D1 (SQLite with the real migrations) are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";

const h = vi.hoisted(() => ({ env: {} as Record<string, unknown> }));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: h.env }) }));

import { d1Shim, freshSqlite } from "./sqlite-d1.test-util";
import type { ProviderId } from "./ai-providers";

const DEFAULT = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const KEY = "sk-SECRET-user-key";
const MSGS = [{ role: "user" as const, content: "hi" }];
const NOON = Date.parse("2026-12-28T12:00:00Z");

const cf = (name: string, input?: number, output?: number, more: object[] = []) => ({
  name,
  task: { name: "Text Generation" },
  properties: [
    ...(input === undefined ? [] : [{ property_id: "price", value: [
      { unit: "per M input tokens", price: input }, { unit: "per M output tokens", price: output },
    ] }]),
    ...more,
  ],
});

let db: DatabaseSync;
let answer: () => Response;
const run = vi.fn();
const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => answer());

beforeEach(() => {
  vi.resetModules(); // the catalog is kept for ten minutes
  vi.useFakeTimers({ now: NOON, toFake: ["Date"] });
  db = freshSqlite();
  run.mockReset().mockResolvedValue({ response: "ok" });
  h.env = { AI: { run }, DB: d1Shim(db) };
  answer = () => Response.json({ models: [cf(DEFAULT, 0.3, 2.3), cf("@cf/v/a", 1, 1)] });
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const list = async (provider: string, apiKey?: string) => {
  const { POST } = await import("~/app/api/ai/models/route");
  const res = await POST(new Request("https://holdr.test/api/ai/models", {
    method: "POST", body: JSON.stringify({ provider, apiKey }),
  }));
  return { status: res.status, body: (await res.json()) as { models?: { id: string }[]; error?: string } };
};
const ids = async (...a: Parameters<typeof list>) => (await list(...a)).body.models?.map((m) => m.id);
const chat = async (model?: string, provider: ProviderId = "cloudflare", maxTokens = 1000) =>
  (await import("./ai-providers")).chatWithProvider(provider, MSGS, provider === "cloudflare" ? null : KEY, { model, maxTokens });
const spent = () => (db.prepare(`SELECT "count" FROM "AuthRateLimit"`).get()?.count as number | undefined) ?? 0;

describe("POST /api/ai/models", () => {
  it("follows Cloudflare: an added model appears and a removed one is gone, with no change in the code", async () => {
    expect(await ids("cloudflare")).toEqual([DEFAULT, "@cf/v/a"]);
    answer = () => Response.json({ models: [cf("@cf/v/brand-new", 1, 1)] });
    vi.setSystemTime(NOON + 11 * 60_000);
    expect(await ids("cloudflare")).toEqual(["@cf/v/brand-new"]);
  });

  it.each([
    ["openai", "https://api.openai.com/v1/models", "authorization", `Bearer ${KEY}`],
    ["anthropic", "https://api.anthropic.com/v1/models?limit=1000", "x-api-key", KEY],
  ])("%s is asked with the user's key, every time", async (provider, url, header, value) => {
    answer = () => Response.json({ data: [{ id: "new-1" }] });
    expect(await ids(provider, KEY)).toEqual(["new-1"]);
    answer = () => Response.json({ data: [{ id: "new-2" }] });
    expect(await ids(provider, KEY)).toEqual(["new-2"]);
    expect(fetchMock.mock.calls[0]![0]).toBe(url);
    expect((fetchMock.mock.calls[0]![1]!.headers as Record<string, string>)[header]).toBe(value);
  });

  it("a refused key: the provider's own words, without the key, whole or half-masked", async () => {
    answer = () => Response.json({ error: { message: `Incorrect API key provided: ${KEY} (sk-SECR***-key).` } }, { status: 401 });
    const { status, body } = await list("openai", KEY);
    expect([status, body]).toEqual([502, { error: "Incorrect API key provided: [key] ([key]). (HTTP 401)" }]);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("SECR");
  });

  it("a failure is not cached and never replaced by a built-in list", async () => {
    answer = () => new Response("Down for maintenance", { status: 503 });
    expect((await list("cloudflare")).body).toMatchObject({ error: "Down for maintenance (HTTP 503)" });
    answer = () => Response.json({ models: [cf("@cf/v/a", 1, 1)] });
    expect(await ids("cloudflare")).toEqual(["@cf/v/a"]);
  });

  it("an unknown provider is a 400", async () => {
    expect((await list("evil")).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("the daily Workers AI budget", () => {
  it("the default model needs no list and no budget", async () => {
    h.env = { AI: { run } };
    answer = () => new Response("", { status: 500 });
    expect(await chat()).toEqual({ text: "ok" });
    expect(run).toHaveBeenCalledWith(DEFAULT, expect.objectContaining({ max_tokens: 1000 }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a model Cloudflare does not list never runs", async () => {
    await expect(chat("@cf/some/expensive-model")).rejects.toThrow("does not list the model @cf/some/expensive-model");
    expect(run).not.toHaveBeenCalled();
  });

  it("no list or no counter: no call", async () => {
    answer = () => new Response("Down", { status: 503 });
    await expect(chat("@cf/v/a")).rejects.toThrow("Cloudflare: Down (HTTP 503)");
    answer = () => Response.json({ models: [cf("@cf/v/a", 1, 1)] });
    h.env = { AI: { run } };
    await expect(chat("@cf/v/a")).rejects.toThrow("budget cannot be read");
    expect(run).not.toHaveBeenCalled();
  });

  it("a model without a price counts at the highest price in the catalog", async () => {
    answer = () => Response.json({ models: [cf("@cf/v/a", 1, 1), cf("@cf/v/dear", 2, 40), cf("@cf/v/new")] });
    await chat("@cf/v/new");
    expect(spent()).toBeGreaterThanOrEqual(40_000);
    await chat("@cf/v/new");
    await expect(chat("@cf/v/new")).rejects.toThrow("budget for the free models is used up");
    expect(run).toHaveBeenCalledTimes(2);
    expect(await chat()).toEqual({ text: "ok" }); // the default still answers
    vi.setSystemTime(NOON + 86_400_000);
    expect(await chat("@cf/v/new")).toEqual({ text: "ok" }); // and tomorrow is a new day
  });

  it("one answer that costs more than the whole day never runs", async () => {
    answer = () => Response.json({ models: [cf("@cf/v/huge", 1, 500)] });
    await expect(chat("@cf/v/huge")).rejects.toThrow("used up");
    expect(run).not.toHaveBeenCalled();
  });

  it("gives back what the answer did not use, and everything when Cloudflare refused to run it", async () => {
    run.mockResolvedValueOnce({ response: "ok", usage: { prompt_tokens: 10, completion_tokens: 20 } });
    await chat("@cf/v/a");
    expect(spent()).toBe(30);
    run.mockRejectedValueOnce(new Error("5018: This account is not allowed to access this model"));
    await expect(chat("@cf/v/a")).rejects.toThrow("Cloudflare: 5018: This account is not allowed to access this model");
    expect(spent()).toBe(30);
    run.mockRejectedValueOnce(new Error("3046: Request timeout")); // may have run: stays counted
    await expect(chat("@cf/v/a")).rejects.toThrow("3046");
    expect(spent()).toBeGreaterThan(1000);
  });

  it("a model that thinks first gets room for it, inside the budget", async () => {
    answer = () => Response.json({ models: [cf("@cf/v/r", 1, 1, [{ property_id: "reasoning", value: "true" }])] });
    await chat("@cf/v/r");
    expect(run.mock.calls[0]![1]).toMatchObject({ max_tokens: 5000 });
    expect(spent()).toBeGreaterThanOrEqual(5000);
  });
});

describe("answers", () => {
  const stream = (...events: object[]) =>
    new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n").body;
  const collect = async (model?: string) => {
    const { chatWithProviderStream } = await import("./ai-providers");
    const out: string[] = [];
    for await (const t of chatWithProviderStream("cloudflare", MSGS, null, { model })) out.push(t);
    return out;
  };

  it("reads both answer shapes of Workers AI, whole and streamed, and settles from the stream's usage", async () => {
    run.mockResolvedValueOnce({ choices: [{ message: { content: "new shape" } }] });
    expect(await chat()).toEqual({ text: "new shape" });
    run.mockResolvedValueOnce(stream(
      { choices: [{ delta: { reasoning_content: "hmm" } }] }, { choices: [{ delta: { content: "A" } }] },
      { choices: [{ delta: { content: "B" } }] }, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } },
    ));
    expect(await collect("@cf/v/a")).toEqual(["A", "B"]);
    expect(spent()).toBe(7);
  });

  it("an error inside a stream, and an answer without text, are errors with a reason", async () => {
    run.mockResolvedValueOnce(stream({ errors: [{ message: "3040: Capacity temporarily exceeded" }] }));
    await expect(collect()).rejects.toThrow("Cloudflare: 3040: Capacity temporarily exceeded");
    run.mockResolvedValueOnce(stream({ response: "" }));
    await expect(collect()).rejects.toThrow("Cloudflare: the model ended its answer without any text");
  });

  it.each([
    ["openai", "reasoning_effort", "Unrecognized request argument supplied: reasoning_effort"],
    ["anthropic", "output_config", "This model does not support the effort parameter."],
  ] as const)("%s: a listed model that refuses the effort setting is asked again without it", async (provider, field, message) => {
    const bodies: Record<string, unknown>[] = [];
    fetchMock.mockImplementation(async (_u, init) => {
      bodies.push(JSON.parse(init!.body as string) as Record<string, unknown>);
      return bodies.length === 1
        ? Response.json({ error: { message } }, { status: 400 })
        : Response.json({ choices: [{ message: { content: "ok" } }], content: [{ type: "text", text: "ok" }] });
    });
    expect(await chat("older", provider)).toEqual({ text: "ok" });
    expect(bodies.map((b) => field in b)).toEqual([true, false]);
  });
});
