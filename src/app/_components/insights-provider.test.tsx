/** The insights card: a model picker where the answer appears, and a request and cache entry that carry the pick. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

type SelectorProps = {
  label: string;
  value?: string;
  options: { options?: { value: string }[] }[];
  onChange: (v: string) => void;
};
const h = vi.hoisted(() => ({ selectors: {} as Record<string, unknown>, settings: {} as Record<string, unknown> }));

vi.mock("@astryxdesign/core", () => ({
  Button: (p: { label: string }) => p.label,
  IconButton: () => null,
  TextInput: (p: { label: string }) => p.label,
  Selector: (p: SelectorProps) => {
    h.selectors[p.label] = p;
    return null;
  },
}));
vi.mock("~/app/_components/locale", () => ({ useLocale: () => ({ aiLocale: "en" }), localeShort: () => "EN" }));
vi.mock("~/app/_components/ai-settings", async (original) => ({
  ...(await original<object>()),
  useAiSettings: () => h.settings,
  setAiSettings: (update: (s: object) => Record<string, unknown>) => (h.settings = update(h.settings)),
}));
vi.mock("~/app/_components/ai-models", async (original) => ({
  ...(await original<object>()),
  useAiProviders: () => providers,
}));
vi.mock("next-auth/react", () => ({ useSession: () => ({ status: "authenticated" }) }));
vi.mock("~/trpc/react", () => ({
  api: {
    portfolio: { transactions: { useQuery: () => ({ data: [] }) } },
    ai: { meta: { useQuery: () => ({}) } },
  },
}));

const providers = [
  { id: "cloudflare", name: "Cloudflare", needsKey: false, defaultModel: "cf-1", models: [{ id: "cf-1", name: "Llama" }, { id: "cf-2", name: "Scout" }] },
  { id: "openai", name: "OpenAI", needsKey: true, defaultModel: "gpt-1", models: [{ id: "gpt-1", name: "Luna" }] },
];

import { type AiPick } from "./ai-settings";
import { AiInsights } from "./insights";
import { insightsCacheKey, insightsRequest } from "./insights-request";

const render = () =>
  renderToStaticMarkup(
    createElement(AiInsights, {
      rows: [{ symbol: "AAPL", marketValue: 100, totalPL: 1 }],
      totals: { marketValue: 100 },
    } as unknown as Parameters<typeof AiInsights>[0]),
  );
const picker = () => h.selectors["AI model for insights and chat"] as SelectorProps;

beforeEach(() => {
  h.selectors = {};
  h.settings = { provider: "cloudflare", model: "", apiKeys: {} };
});

describe("the picker on the card", () => {
  it("offers every provider's models, with today's default selected", () => {
    render();
    expect(picker().value).toBe("cf-1");
    expect(picker().options.flatMap((s) => s.options!.map((o) => o.value))).toEqual(["cf-1", "cf-2", "gpt-1"]);
  });

  it("a pick changes provider and model, and a keyless BYOK pick asks for that vendor's key", () => {
    render();
    picker().onChange("gpt-1");
    expect(h.settings).toMatchObject({ provider: "openai", model: "gpt-1" });
    expect(render()).toContain("OpenAI API key");
    expect(picker().value).toBe("gpt-1");
  });
});

const pick = (over: Partial<AiPick>): AiPick => ({
  provider: "cloudflare", model: "cf-1", needsKey: false, apiKey: "", providerName: "", modelName: "", ...over,
});
const position = (symbol: string, marketValue: number) =>
  ({ symbol, marketValue, totalPL: 0, totalPLPct: null, dayPL: null, weightPct: 50 });
const snapshot = (price: number, symbols = ["AAPL", "TSLA"]) => ({
  positions: symbols.map((s) => position(s, price)),
  totals: { marketValue: price * 2, dayPL: null, totalPL: null, totalPLPct: null },
  recentTrades: [],
  locale: "en",
});

describe("request and cache", () => {
  it("the request carries the pick and its key", () => {
    expect(insightsRequest(snapshot(1), pick({ provider: "openai", model: "gpt-1", apiKey: "sk-1" })))
      .toMatchObject({ provider: "openai", model: "gpt-1", apiKey: "sk-1" });
    expect(insightsRequest(snapshot(1), pick({})).apiKey).toBeNull();
  });

  it("providers and models never share an entry", () => {
    const keys = [pick({}), pick({ model: "cf-2" }), pick({ provider: "openai", model: "gpt-1", needsKey: true }),
      pick({ provider: "anthropic", model: "gpt-1", needsKey: true })].map((p) => insightsCacheKey(snapshot(1), p));
    expect(new Set(keys).size).toBe(4);
  });

  it("the API key has no part in the entry's name", () => {
    const byok = (apiKey: string) => insightsCacheKey(snapshot(1), pick({ provider: "openai", needsKey: true, apiKey }));
    expect(byok("sk-1")).toBe(byok("sk-2"));
    expect(byok("sk-1")).not.toContain("sk-1");
  });

  it("a price move renews the free answer, not the one the user pays for", () => {
    const paid = pick({ provider: "openai", needsKey: true });
    expect(insightsCacheKey(snapshot(1), pick({}))).not.toBe(insightsCacheKey(snapshot(2), pick({})));
    expect(insightsCacheKey(snapshot(1), paid)).toBe(insightsCacheKey(snapshot(2), paid));
    expect(insightsCacheKey(snapshot(1), paid)).not.toBe(insightsCacheKey(snapshot(1, ["AAPL"]), paid));
  });
});
