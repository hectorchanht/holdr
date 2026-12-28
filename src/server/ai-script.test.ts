/** AI text reaches a Traditional reader in Traditional, whichever model or route wrote it (conv-690). */
import { findScriptLeaks } from "@dawn-studio/zh-convert";
import { type NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ env: {} as Record<string, unknown> }));
vi.mock("~/server/auth", () => ({ getServerAuthSession: async () => null }));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: h.env }) }));

import { POST as chatStream } from "~/app/api/ai/chat-stream/route";
import { POST as insightsStream } from "~/app/api/ai/insights-stream/route";
import { generateInsights, insightsInputSchema } from "./ai";
import { chat } from "./ai-chat";

// A model that ignores "answer in Traditional". 头|发 and 风|险 arrive split.
const TOKENS = ["• 这个组", "合集中风", "险很高。", "头", "发都白了，", "AAPL 占 44%\n", "• 建议减", "仓"];
const SIMPLIFIED = TOKENS.join("");
const TRADITIONAL = "• 這個組合集中風險很高。頭髮都白了，AAPL 占 44%\n• 建議減倉";

const snapshot = {
  positions: [{ symbol: "AAPL", marketValue: 1000, totalPL: 50, totalPLPct: 5, dayPL: null, weightPct: 100 }],
  totals: { marketValue: 1000, dayPL: null, totalPL: 50, totalPLPct: 5 },
};
const chatBody = (locale: string) => ({
  question: "?",
  portfolio: { ...snapshot, recentTrades: [], locale },
  locale,
  provider: "cloudflare",
});
const post = (body: object) =>
  new Request("https://holdr.lol/", { method: "POST", body: JSON.stringify(body) }) as NextRequest;
const read = async (res: Response) =>
  (await res.text())
    .split("\n\n")
    .filter((e) => e.startsWith("data: ") && e !== "data: [DONE]")
    .map((e) => JSON.parse(e.slice(6)) as string)
    .join("");

const SURFACES: Record<string, (locale: string) => Promise<string>> = {
  "insights stream": async (locale) => read(await insightsStream(post({ ...snapshot, locale }))),
  "insights call": async (locale) => {
    const r = await generateInsights(insightsInputSchema.parse({ ...snapshot, locale }));
    return "text" in r ? r.text : r.reason;
  },
  "chat stream": async (locale) => read(await chatStream(post(chatBody(locale)))),
  "chat call": async (locale) =>
    (await chat({
      ...chatBody(locale), history: [], skills: [], tone: "analyst", length: "medium",
      temperature: 0.7, maxTokens: 1000, emojis: true, followUps: true,
    })).text,
};

let tokens = TOKENS;
beforeEach(() => {
  tokens = TOKENS;
  h.env = {
    AI: {
      run: async (_model: string, params: { stream?: boolean }) =>
        params.stream
          ? new Response(tokens.map((response) => `data: ${JSON.stringify({ response })}\n\n`).join("") + "data: [DONE]\n\n").body
          : { response: tokens.join("") },
    },
  };
});

describe.each(Object.entries(SURFACES))("%s", (_name, ask) => {
  it("a Simplified answer is shown in Traditional", async () => {
    const shown = await ask("zh-Hant");
    expect(await findScriptLeaks(shown, "zh-Hant")).toEqual([]);
    expect(shown).toBe(TRADITIONAL);
  });

  it("a Traditional answer is shown in Simplified to a Simplified reader", async () => {
    tokens = ["這個組合", "風險很高"];
    expect(await ask("zh-Hans")).toBe("这个组合风险很高");
  });

  it("an English answer is untouched", async () => {
    expect(await ask("en")).toBe(SIMPLIFIED);
  });
});

it("the stream still streams: text goes out at each break, not at the end", async () => {
  const res = await chatStream(post(chatBody("zh-Hant")));
  expect((await res.text()).split("\n\n").filter((e) => e.startsWith("data: ")).length).toBeGreaterThan(3);
});
