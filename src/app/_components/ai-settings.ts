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

export interface AiModel {
  id: string;
  name: string;
}

interface Provider {
  id: string;
  name: string;
  needsKey: boolean;
  defaultModel: string;
  /** What the provider lists now; undefined = not known (yet). */
  models?: AiModel[];
}

const unlisted = (id: string): AiModel => ({ id, name: id.split("/").pop() ?? id });

/** The provider's live list. Without one, the model in use, so that the picker is never empty. */
export const offeredModels = (p: Provider, inUse?: string): AiModel[] =>
  p.models ?? [unlisted(inUse ?? p.defaultModel)];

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

/**
 * What the settings mean today. A model the provider no longer lists becomes its
 * default; without a list the saved pick stands.
 */
export function aiPick(settings: AiSettings, providers: Provider[]): AiPick | null {
  const p = providers.find((x) => x.id === settings.provider) ?? providers[0];
  if (!p) return null;
  const saved = p.id === settings.provider ? settings.model : "";
  const listed = (id: string) => p.models?.find((x) => x.id === id);
  const m = p.models
    ? (listed(saved) ?? listed(p.defaultModel) ?? p.models[0])
    : unlisted(saved || p.defaultModel);
  if (!m) return null;
  return {
    provider: p.id,
    model: m.id,
    needsKey: p.needsKey,
    apiKey: p.needsKey ? (settings.apiKeys[p.id] ?? "") : "",
    providerName: p.name,
    modelName: m.name,
  };
}

/** The vendor refused the key: an error of the AI routes that ends in its HTTP status. */
export const isKeyRefused = (msg: string) => msg.endsWith("(HTTP 401)");

/** An AI error as the UI shows it: our own codes in words, anything else as the provider said it. */
export function aiErrorMessage(msg: string): string {
  if (msg === "no-binding") return "AI is unavailable right now. Try again in a bit.";
  if (msg.endsWith("-needs-key"))
    return "This provider needs an API key. Add one and try again.";
  if (msg === "AI_ERROR") return "Something went wrong in Holdr, not at the AI provider. Try again.";
  return msg;
}
