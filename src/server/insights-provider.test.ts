/** Insights are answered by the provider the user picked, with their key and nobody else's. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type NextRequest } from "next/server";

const h = vi.hoisted(() => ({ env: {} as Record<string, unknown> }));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: h.env }) }));

import { POST } from "~/app/api/ai/insights-stream/route";
import { generateInsights, insightsInputSchema } from "./ai";
import { PROVIDERS } from "./ai-providers";

const KEY = "sk-SECRET-user-key";
const fetchMock = vi.fn();
const run = vi.fn();
const snapshot = {
  positions: [{ symbol: "AAPL", marketValue: 1000, totalPL: 50, totalPLPct: 5, dayPL: null, weightPct: 100 }],
  totals: { marketValue: 1000, dayPL: null, totalPL: 50, totalPLPct: 5 },
};
const sse = (o: object) => new Response(`data: ${JSON.stringify(o)}\n\ndata: [DONE]\n\n`);
const ANSWER = {
  openai: () => sse({ choices: [{ delta: { content: "from openai" } }] }),
  anthropic: () => sse({ type: "content_block_delta", delta: { type: "text_delta", text: "from anthropic" } }),
};
const HOST = { openai: "https://api.openai.com/", anthropic: "https://api.anthropic.com/" };

const ask = async (pick: object) =>
  (await POST(new Request("https://holdr.lol/api/ai/insights-stream", {
    method: "POST",
    body: JSON.stringify({ ...snapshot, ...pick }),
  }) as NextRequest)).text();
const sent = () => {
  const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
  return { url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> };
};

beforeEach(() => {
  run.mockReset().mockImplementation(async () => sse({ response: "from workers ai" }).body);
  h.env = { AI: { run } };
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the picked provider answers", () => {
  it.each(["openai", "anthropic"] as const)("%s, with the picked model and the user's key", async (provider) => {
    const model = PROVIDERS.find((p) => p.id === provider)!.models[1].id;
    fetchMock.mockResolvedValue(ANSWER[provider]());
    expect(await ask({ provider, model, apiKey: KEY })).toContain(`from ${provider}`);
    expect(run).not.toHaveBeenCalled();
    expect(sent().url.startsWith(HOST[provider])).toBe(true);
    expect(sent().body.model).toBe(model);
    expect(JSON.stringify(sent().headers)).toContain(KEY);
    // The current models of both vendors answer 400 to a temperature.
    expect(sent().body).not.toHaveProperty("temperature");
  });

  it("another Workers AI model", async () => {
    const model = PROVIDERS[0].models[1].id;
    expect(await ask({ provider: "cloudflare", model })).toContain("from workers ai");
    expect(run.mock.calls[0]![0]).toBe(model);
  });

  it("Workers AI sends a digits-only token as a JSON number: the figures stay in the answer", async () => {
    const events = ["AAPL is ", 44, ".", 9, "% of $", 1, ",", "000", " and ", 0, "% cash"];
    run.mockResolvedValue(
      new Response(events.map((response) => `data: ${JSON.stringify({ response })}\n\n`).join("") + "data: [DONE]\n\n").body,
    );
    const tokens = (await ask({})).split("\n\n").filter((e) => e.startsWith('data: "'));
    expect(tokens.map((e) => JSON.parse(e.slice(6)) as string).join("")).toBe("AAPL is 44.9% of $1,000 and 0% cash");
  });

  it("no pick: the default Workers AI model, capped at 700 tokens", async () => {
    expect(await ask({})).toContain("from workers ai");
    expect(run).toHaveBeenCalledWith(PROVIDERS[0].models[0].id, expect.objectContaining({ max_tokens: 700 }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a model off the list never reaches the account that pays for Workers AI", async () => {
    await ask({ provider: "cloudflare", model: "@cf/some/expensive-model" });
    expect(run.mock.calls[0]![0]).toBe(PROVIDERS[0].models[0].id);
  });

  it("an unknown total P/L is accepted: a position without a recorded cost makes it null", async () => {
    expect(await ask({ totals: { ...snapshot.totals, totalPL: null } })).toContain("from workers ai");
  });

  it("a BYOK pick without a key is an error, not a silent switch to Workers AI", async () => {
    expect(await ask({ provider: "openai" })).toContain("openai-needs-key");
    expect(run).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("portfolio.insights (generateInsights)", () => {
  const input = (pick: object) => insightsInputSchema.parse({ ...snapshot, ...pick });

  it("calls the picked provider", async () => {
    fetchMock.mockResolvedValue(Response.json({ choices: [{ message: { content: "ok" } }] }));
    expect(await generateInsights(input({ provider: "openai", apiKey: KEY }))).toEqual({ text: "ok" });
    expect(run).not.toHaveBeenCalled();
  });

  it("a vendor error that quotes the key is not logged", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fetchMock.mockResolvedValue(new Response(`Incorrect API key: ${KEY}`, { status: 401 }));
    expect(await generateInsights(input({ provider: "openai", apiKey: KEY }))).toMatchObject({ unavailable: true });
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain("SECRET");
  });
});
