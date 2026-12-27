import { useSyncExternalStore } from "react";

/**
 * The user's AI settings: one store for the chat and the insights card, so a
 * pick made in either one holds in both. Browser only (localStorage).
 */

const SETTINGS_KEY = "holdr.ai-chat-settings";
/** On its own, because backups export SETTINGS_KEY and must never carry a key. */
const KEYS_KEY = "holdr.ai-keys";

export interface AiSettings {
  provider: string;
  /** "" = the provider's default model. */
  model: string;
  /** The user's own API keys by provider id; each goes only to its vendor. */
  apiKeys: Record<string, string>;
  skills: string[];
  tone: string;
  length: string;
  temperature: number;
  maxTokens: number;
  emojis: boolean;
  followUps: boolean;
  /** Chat-only reply language; empty = use global. */
  locale: string;
}

const DEFAULTS: AiSettings = {
  provider: "cloudflare",
  model: "",
  apiKeys: {},
  skills: [],
  tone: "analyst",
  length: "medium",
  temperature: 0.7,
  maxTokens: 1000,
  emojis: true,
  followUps: true,
  locale: "",
};

function read(key: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(window.localStorage.getItem(key) ?? "{}");
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function save({ apiKeys, ...settings }: AiSettings) {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    window.localStorage.setItem(KEYS_KEY, JSON.stringify(apiKeys));
  } catch {
    /* ignore */
  }
}

export function loadAiSettings(): AiSettings {
  const { apiKey: oldKey, ...stored } = read(SETTINGS_KEY);
  const settings: AiSettings = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS) as (keyof AiSettings)[]) {
    const v = stored[k];
    if (typeof v === typeof DEFAULTS[k] && Array.isArray(v) === Array.isArray(DEFAULTS[k]))
      Object.assign(settings, { [k]: v });
  }
  settings.apiKeys = Object.fromEntries(
    Object.entries(read(KEYS_KEY)).filter((e): e is [string, string] => typeof e[1] === "string"),
  );
  // Until 2026-12-27 one key for all providers sat among the settings.
  if (typeof oldKey === "string") {
    const owner = oldKey.startsWith("sk-ant-") ? "anthropic" : "openai";
    if (oldKey) settings.apiKeys = { [owner]: oldKey, ...settings.apiKeys };
    save(settings);
  }
  return settings;
}

let current: AiSettings | null = null;
const listeners = new Set<() => void>();
const snapshot = () => (current ??= loadAiSettings());

function onOtherTab(e: StorageEvent) {
  if (e.key !== null && e.key !== SETTINGS_KEY && e.key !== KEYS_KEY) return;
  current = null;
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) window.addEventListener("storage", onOtherTab);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("storage", onOtherTab);
  };
}

export function setAiSettings(update: (s: AiSettings) => AiSettings) {
  current = update(snapshot());
  save(current);
  listeners.forEach((l) => l());
}

export function useAiSettings() {
  return useSyncExternalStore(subscribe, snapshot, () => DEFAULTS);
}

/** One entry of ai.meta's provider list. */
interface Provider {
  id: string;
  name: string;
  needsKey: boolean;
  models: { id: string; name: string }[];
}

export interface AiPick {
  provider: string;
  model: string;
  needsKey: boolean;
  /** This provider's key, "" when it has none or needs none. */
  apiKey: string;
  /** For people: "OpenAI" and "GPT-6 Luna". */
  providerName: string;
  modelName: string;
}

/** What the settings mean today: a provider or model we no longer offer becomes the default one. */
export function aiPick(settings: AiSettings, providers: Provider[]): AiPick | null {
  const p = providers.find((x) => x.id === settings.provider) ?? providers[0];
  const m = p?.models.find((x) => x.id === settings.model) ?? p?.models[0];
  if (!p || !m) return null;
  return {
    provider: p.id,
    model: m.id,
    needsKey: p.needsKey,
    apiKey: p.needsKey ? (settings.apiKeys[p.id] ?? "") : "",
    providerName: p.name,
    modelName: m.name,
  };
}

/** Map an AI error to the message the UI shows. */
export function aiErrorMessage(msg: string): string {
  if (msg.includes("no-binding") || msg.includes("AI_UNAVAILABLE"))
    return "AI is unavailable right now. Try again in a bit.";
  if (msg.includes("needs-key") || msg.includes("NEEDS_API_KEY"))
    return "This provider needs an API key. Add one and try again.";
  if (/^(openai|anthropic)-401/.test(msg))
    return `${msg.startsWith("openai") ? "OpenAI" : "Anthropic"} did not accept this API key. Check it and try again.`;
  if (/^(openai-|anthropic-|PROVIDER_ERROR)/.test(msg))
    return `Provider error: ${msg.replace("PROVIDER_ERROR: ", "").slice(0, 160)}`;
  return "Couldn't get an answer. Try again.";
}
