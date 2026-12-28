/** AI chat and insights: provider requests, SSE parsing, and the two stream routes. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type NextRequest } from "next/server";

const h = vi.hoisted(() => ({ env: {} as Record<string, unknown> }));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: h.env }) }));
vi.mock("~/server/auth", () => ({ getServerAuthSession: async () => null }));
vi.mock("~/server/db", () => ({ getDb: () => null }));

import { POST as chatRoute } from "~/app/api/ai/chat-stream/route";
import { POST as insightsRoute } from "~/app/api/ai/insights-stream/route";
import { buildChatMessages, type ChatInput } from "./ai-chat";
import { chatWithProvider, chatWithProviderStream, normalizeProvider, type ProviderId } from "./ai-providers";

const fetchMock = vi.fn();
const MSGS = [
  { role: "system" as const, content: "sys" },
  { role: "user" as const, content: "hi" },
];
/** A byte stream cut every `size` bytes, so events and characters get split. */
const bytes = (text: string, size = 7) => {
  const all = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < all.length; i += size) c.enqueue(all.slice(i, i + size));
      c.close();
    },
  });
};
const collect = async (p: ProviderId, key: string | null = "sk-user") => {
  const out: string[] = [];
  for await (const t of chatWithProviderStream(p, MSGS, key)) out.push(t);
  return out;
};
const sent = () => {
  const [url, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string>; body: string }];
  return { url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> };
};

beforeEach(() => {
  h.env = {};
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("BYOK providers", () => {
  it.each(["openai", "anthropic"] as const)("%s without a key calls nobody", async (p) => {
    await expect(chatWithProvider(p, MSGS, null)).rejects.toThrow(`${p}-needs-key`);
    await expect(collect(p, null)).rejects.toThrow(`${p}-needs-key`);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an unknown provider falls back to the keyless one", () => {
    expect(normalizeProvider("evil")).toBe("cloudflare");
    expect(normalizeProvider("openai")).toBe("openai");
  });

  it("each key goes only to its own vendor; Anthropic gets the system prompt separately", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: " ok " } }] }));
    expect(await chatWithProvider("openai", MSGS, "sk-user", { maxTokens: 99999 })).toEqual({ text: "ok" });
    expect(sent().url).toBe("https://api.openai.com/v1/chat/completions");
    expect(sent().headers.Authorization).toBe("Bearer sk-user");
    expect(sent().body.max_completion_tokens).toBe(8000); // 4000 of answer plus room to reason

    fetchMock.mockReset().mockResolvedValueOnce(
      Response.json({ content: [{ type: "thinking" }, { type: "text", text: "yo" }] }),
    );
    expect(await chatWithProvider("anthropic", MSGS, "sk-ant")).toEqual({ text: "yo" });
    expect(sent().url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent().headers["x-api-key"]).toBe("sk-ant");
    expect(sent().body).toMatchObject({ system: "sys", messages: [{ role: "user", content: "hi" }] });
  });

  it("reports the vendor's status, and an empty answer as an error", async () => {
    fetchMock.mockResolvedValueOnce(new Response("bad key", { status: 401 }));
    await expect(chatWithProvider("openai", MSGS, "sk-user")).rejects.toThrow("OpenAI: bad key (HTTP 401)");
    fetchMock.mockResolvedValueOnce(new Response("overloaded", { status: 529 }));
    await expect(collect("anthropic")).rejects.toThrow("Anthropic: overloaded (HTTP 529)");
    fetchMock.mockResolvedValueOnce(Response.json({ choices: [] }));
    await expect(chatWithProvider("openai", MSGS, "sk-user")).rejects.toThrow("OpenAI: the model ended its answer without any text");
  });
});

describe("streaming", () => {
  it("OpenAI: reassembles split events and stops at [DONE]", async () => {
    const ev = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
    fetchMock.mockResolvedValue(new Response(bytes(`: ping\n\n${ev("你好")}${ev(" there")}data: [DONE]\n\n${ev("late")}`)));
    expect(await collect("openai")).toEqual(["你好", " there"]);
  });

  it("Anthropic: yields text deltas only", async () => {
    const ev = (o: object) => `event: x\ndata: ${JSON.stringify(o)}\n\n`;
    const delta = (d: object) => ev({ type: "content_block_delta", delta: d });
    fetchMock.mockResolvedValue(
      new Response(bytes(
        ev({ type: "message_start" }) + delta({ type: "thinking_delta", thinking: "hmm" }) +
        delta({ type: "text_delta", text: "A" }) + delta({ type: "text_delta", text: "B" }) + ev({ type: "message_stop" }),
      )),
    );
    expect(await collect("anthropic")).toEqual(["A", "B"]);
  });

  it("Workers AI: needs the binding, and an empty stream is an error", async () => {
    await expect(collect("cloudflare", null)).rejects.toThrow("no-binding");
    h.env = { AI: { run: async () => bytes('data: {"response":"x"}\n\ndata: {"response":"y"}\n\ndata: [DONE]\n\n') } };
    expect(await collect("cloudflare", null)).toEqual(["x", "y"]);
    h.env = { AI: { run: async () => bytes('data: {"response":""}\n\n') } };
    await expect(collect("cloudflare", null)).rejects.toThrow("without any text");
  });
});

const position = { symbol: "AAPL", marketValue: 1000, totalPL: 50, totalPLPct: 5, dayPL: null, weightPct: 100 };
const totals = { marketValue: 1000, dayPL: null, totalPL: null as number | null, totalPLPct: null };
const chatInput: ChatInput = {
  question: "q", history: [], locale: "en", provider: "cloudflare", skills: [], tone: "analyst", length: "medium",
  temperature: 0.7, maxTokens: 1000, emojis: true, followUps: false,
  portfolio: { positions: [position], totals, recentTrades: [], locale: "en" },
};

describe("buildChatMessages", () => {
  it("says n/a for an unknown P/L instead of $0", () => {
    const system = buildChatMessages(chatInput)[0]!.content;
    expect(system).toContain("all-time P/L n/a");
    expect(system).toContain("AAPL: $1000 (100.0%), P/L $50 (5.0%)");
  });

  it("keeps the last ten turns, question last", () => {
    const history = Array.from({ length: 14 }, (_, i) => ({ role: "user" as const, content: `h${i}` }));
    const m = buildChatMessages({ ...chatInput, history });
    expect(m.map((x) => x.content).slice(1)).toEqual([...history.slice(4).map((x) => x.content), "q"]);
  });
});

describe("stream routes", () => {
  const post = (route: (r: NextRequest) => Promise<Response>, body: unknown) =>
    route(new Request("https://holdr.lol/api/ai", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }) as NextRequest);
  const insights = { positions: [position], totals: { ...totals, totalPL: 50 }, recentTrades: [], locale: "en" };
  const ai = { run: async () => bytes('data: {"response":"a\\nb"}\n\ndata: [DONE]\n\n') };

  it.each([["chat", chatRoute, chatInput], ["insights", insightsRoute, insights]] as const)(
    "%s: streams JSON tokens then [DONE]; a failure arrives as an error event; junk is a 400",
    async (_n, route, body) => {
      h.env = { AI: ai };
      expect(await (await post(route, body)).text()).toBe('data: "a\\nb"\n\ndata: [DONE]\n\n');
      h.env = {};
      const failed = await (await post(route, body)).text();
      expect(failed).toMatch(/^data: \{"error":".*binding.*"\}\n\n$/);
      expect((await post(route, "nope")).status).toBe(400);
      expect((await post(route, {})).status).toBe(400);
    },
  );

  // insights.tsx sends totalPL: null when any position has no recorded cost.
  it("insights accepts an unknown total P/L", async () => {
    h.env = { AI: ai };
    expect((await post(insightsRoute, { ...insights, totals })).status).toBe(200);
  });
});
