// @vitest-environment jsdom
/** conv-697: the picker on the page shows what the provider lists now, and its own words when that fails. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Options = { title?: string; options: { value: string }[] }[];
const h = vi.hoisted(() => ({ options: [] as unknown[] }));

vi.mock("@astryxdesign/core", () => ({
  Button: (p: { label: string; onClick: () => void }) => createElement("button", { onClick: p.onClick }, p.label),
  IconButton: () => null,
  TextInput: () => null,
  Selector: (p: { label: string; options: unknown[] }) => {
    if (p.label.startsWith("AI model")) h.options = p.options;
    return null;
  },
}));
vi.mock("~/app/_components/locale", () => ({ useLocale: () => ({ aiLocale: "en" }), localeShort: () => "EN" }));
vi.mock("next-auth/react", () => ({ useSession: () => ({ status: "authenticated" }) }));
vi.mock("~/trpc/react", () => {
  const meta = {
    providers: [
      { id: "cloudflare", name: "Cloudflare", needsKey: false, defaultModel: "@cf/a/default" },
      { id: "openai", name: "OpenAI", needsKey: true, defaultModel: "gpt-default" },
    ],
  };
  return {
    api: {
      portfolio: { transactions: { useQuery: () => ({ data: [] }) } },
      ai: { meta: { useQuery: () => ({ data: meta }) } },
    },
  };
});

import { AiInsights } from "./insights";

let root: Root;
let box: HTMLElement;
let answer: (provider: string) => Promise<Response>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.localStorage.clear();
  window.localStorage.setItem("holdr.ai-keys", JSON.stringify({ openai: "sk-user" }));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) =>
    url === "/api/ai/models"
      ? answer((JSON.parse(init.body as string) as { provider: string }).provider)
      : new Response("data: \"ok\"\n\ndata: [DONE]\n\n")));
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.unstubAllGlobals();
});

const show = () =>
  act(async () =>
    root.render(
      createElement(QueryClientProvider, { client: new QueryClient() },
        createElement(AiInsights, {
          rows: [{ symbol: "AAPL", marketValue: 100, totalPL: 1 }], totals: { marketValue: 100 },
        } as unknown as Parameters<typeof AiInsights>[0])),
    ),
  );
const offered = () => (h.options as Options).map((s) => s.options.map((o) => o.value));
const models = (...ids: string[]) => Response.json({ models: ids.map((id) => ({ id, name: id })) });

it("a spinner while the lists load, then the models each provider lists", async () => {
  const waiting: (() => void)[] = [];
  answer = (p) => new Promise((done) => waiting.push(() => done(p === "openai" ? models("gpt-brand-new") : models("@cf/a/default", "@cf/b/brand-new"))));
  await show();
  expect(box.querySelector('[role="status"][aria-label="Getting the model list"] svg')).not.toBeNull();
  expect(offered()).toEqual([["@cf/a/default"], ["gpt-default"]]);
  await act(async () => waiting.forEach((go) => go()));
  await vi.waitFor(() => expect(offered()).toEqual([["@cf/a/default", "@cf/b/brand-new"], ["gpt-brand-new"]]));
  expect(box.querySelector('[aria-label="Getting the model list"]')).toBeNull();
});

it("a failed list shows the provider's own words, leaves the other list alone, and can be tried again", async () => {
  let down = true;
  answer = async (p) =>
    p === "openai" && down
      ? Response.json({ error: "Incorrect API key provided: [key]. (HTTP 401)" }, { status: 502 })
      : models(`${p}-1`);
  await show();
  await vi.waitFor(() => expect(box.querySelector('[role="alert"]')?.textContent).toContain(
    "Couldn't get the model list from OpenAI: Incorrect API key provided: [key]. (HTTP 401)"));
  expect(offered()).toEqual([["cloudflare-1"], ["gpt-default"]]);
  expect(box.textContent).not.toContain("sk-user");
  down = false;
  await act(async () => [...box.querySelectorAll("button")].find((b) => b.textContent === "Reload list")!.click());
  await vi.waitFor(() => expect(offered()).toEqual([["cloudflare-1"], ["openai-1"]]));
  expect(box.querySelector('[role="alert"]')).toBeNull();
});
