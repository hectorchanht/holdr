/** The shared AI settings: one pick for chat and insights, one key per vendor, no key in what backups export. */
import { beforeEach, describe, expect, it, vi } from "vitest";

let store: Map<string, string>;
beforeEach(() => {
  store = new Map();
  vi.resetModules();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    },
  });
});

const model = (id: string) => ({ id, name: id.toUpperCase() });
const PROVIDERS = [
  { id: "cloudflare", name: "Cloudflare", description: "", needsKey: false, defaultModel: "cf-1", models: [model("cf-1"), model("cf-2")] },
  { id: "openai", name: "OpenAI", description: "", needsKey: true, defaultModel: "gpt-1", models: [model("gpt-1")] },
  { id: "anthropic", name: "Anthropic", description: "", needsKey: true, defaultModel: "claude-1", models: [model("claude-1")] },
];

describe("API keys", () => {
  it("one vendor's key is never offered to another", async () => {
    const { aiPick, loadAiSettings } = await import("./ai-settings");
    const s = { ...loadAiSettings(), apiKeys: { openai: "sk-openai" } };
    expect(aiPick({ ...s, provider: "openai" }, PROVIDERS)?.apiKey).toBe("sk-openai");
    expect(aiPick({ ...s, provider: "anthropic" }, PROVIDERS)?.apiKey).toBe("");
    expect(aiPick({ ...s, provider: "cloudflare" }, PROVIDERS)?.apiKey).toBe("");
  });

  it("the settings entry, which backups export, holds no key", async () => {
    const { setAiSettings } = await import("./ai-settings");
    setAiSettings((s) => ({ ...s, provider: "openai", apiKeys: { openai: "sk-SECRET" } }));
    expect(store.get("holdr.ai-chat-settings")).toContain('"provider":"openai"');
    expect(store.get("holdr.ai-chat-settings")).not.toContain("SECRET");
  });

  it.each([["sk-ant-SECRET", "anthropic"], ["sk-SECRET", "openai"]])(
    "moves the old shared key %s to %s and out of the settings entry",
    async (apiKey, owner) => {
      store.set("holdr.ai-chat-settings", JSON.stringify({ provider: "cloudflare", tone: "wsb", apiKey }));
      const { loadAiSettings } = await import("./ai-settings");
      expect(loadAiSettings()).toMatchObject({ provider: "cloudflare", tone: "wsb", apiKeys: { [owner]: apiKey } });
      expect(store.get("holdr.ai-chat-settings")).not.toContain("SECRET");
      expect(loadAiSettings().apiKeys).toEqual({ [owner]: apiKey });
    },
  );
});

describe("aiPick", () => {
  it("keeps a listed model, replaces a retired one or an unknown provider with the default", async () => {
    const { aiPick, loadAiSettings } = await import("./ai-settings");
    const s = loadAiSettings();
    expect(aiPick(s, PROVIDERS)).toMatchObject({ provider: "cloudflare", model: "cf-1" });
    expect(aiPick({ ...s, model: "cf-2" }, PROVIDERS)?.model).toBe("cf-2");
    expect(aiPick({ ...s, provider: "openai", model: "gpt-4o" }, PROVIDERS)?.model).toBe("gpt-1");
    expect(aiPick({ ...s, provider: "gone" }, PROVIDERS)?.provider).toBe("cloudflare");
    expect(aiPick(s, [])).toBeNull();
  });

  it("without a list the saved pick stands; with one, the default is never a model the provider dropped", async () => {
    const { aiPick, loadAiSettings } = await import("./ai-settings");
    const s = { ...loadAiSettings(), model: "@cf/x/saved" };
    const [cf] = PROVIDERS;
    expect(aiPick(s, [{ ...cf!, models: undefined }])).toMatchObject({ model: "@cf/x/saved", modelName: "saved" });
    expect(aiPick(s, [{ ...cf!, models: [model("cf-9")] }])?.model).toBe("cf-9");
  });
});

describe("aiErrorMessage", () => {
  it("shows the provider's words as they are, and our own codes in words", async () => {
    const { aiErrorMessage } = await import("./ai-settings");
    expect(aiErrorMessage("OpenAI: Rate limit reached (HTTP 429)")).toBe("OpenAI: Rate limit reached (HTTP 429)");
    expect(aiErrorMessage("no-binding")).toContain("unavailable");
    expect(aiErrorMessage("openai-needs-key")).toContain("needs an API key");
  });
});
