import { getCloudflareContext } from "@opennextjs/cloudflare";

import { reserveBudget, type Tokens } from "~/server/ai-budget";
import { AiError, refusedBy, toAiError } from "~/server/ai-errors";
import { listProviderModels } from "~/server/ai-models";

/**
 * AI providers for the chat and the insights card. Cloudflare Workers AI is
 * built-in (no key). OpenAI / Anthropic are BYOK — the key travels with the
 * request and is never stored server-side.
 *
 * Only the default model of each provider is named here. The models a user can
 * pick come from the provider itself (ai-models.ts).
 */

export const PROVIDERS = [
  {
    id: "cloudflare",
    name: "Cloudflare",
    description: "Workers AI — free, no key needed",
    needsKey: false,
    defaultModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  },
  {
    id: "openai",
    name: "OpenAI",
    description: "Needs your API key",
    needsKey: true,
    defaultModel: "gpt-6-luna",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    description: "Needs your API key",
    needsKey: true,
    defaultModel: "claude-sonnet-5-6",
  },
] as const;

export type ProviderId = (typeof PROVIDERS)[number]["id"];

export function normalizeProvider(v: unknown): ProviderId {
  return PROVIDERS.find((p) => p.id === v)?.id ?? "cloudflare";
}

const providerOf = (id: ProviderId) => PROVIDERS.find((p) => p.id === id)!;

/** The picked model, or the provider's default when there is no pick. */
const modelFor = (id: ProviderId, opts: ChatOptions) =>
  opts.model?.trim() ? opts.model.trim() : providerOf(id).defaultModel;

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface ChatResult {
  text: string;
}

export interface ChatOptions {
  model?: string | null;
  /** 0 = precise/factual, 1 = creative. Workers AI only: the current OpenAI and Anthropic models refuse it. */
  temperature?: number;
  /** Cap on the visible answer. */
  maxTokens?: number;
}

/**
 * Current OpenAI and Anthropic models reason first, and count that against the
 * same token cap. Without this room a short cap can end before any text.
 */
const REASONING_ROOM = 4000;

function clamp(n: number | undefined, min: number, max: number, fallback: number) {
  if (typeof n !== "number" || Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

type AiBinding = { run: (model: string, params: object) => Promise<unknown> };

/** A Workers AI answer or stream event: the older models use `response`, the newer ones the OpenAI shape. */
interface WorkersAiOutput {
  response?: unknown;
  choices?: { message?: { content?: unknown }; delta?: { content?: unknown } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function workersAiText(out: WorkersAiOutput): string {
  const choice = out.choices?.[0];
  const text = out.response ?? choice?.delta?.content ?? choice?.message?.content;
  // A token of digits only arrives as a JSON number.
  return typeof text === "number" ? String(text) : typeof text === "string" ? text : "";
}

/** Errors with which Cloudflare refuses a model before it runs: nothing was spent. */
const NOT_RUN = /\b(4003|5007|5018)\b/;

/**
 * What a Workers AI call needs. Any model but the default must be on
 * Cloudflare's list today and fit in the daily budget.
 */
async function prepareWorkersAi(messages: ChatMessage[], opts: ChatOptions) {
  let ai: AiBinding | undefined;
  try {
    ai = (getCloudflareContext().env as { AI?: AiBinding }).AI;
  } catch {
    // Not inside a worker.
  }
  if (typeof ai?.run !== "function") throw new AiError("no-binding");

  const model = modelFor("cloudflare", opts);
  let maxTokens = clamp(opts.maxTokens, 100, 4000, 1000);
  let settle: ((used: Tokens) => Promise<void>) | undefined;
  if (model !== providerOf("cloudflare").defaultModel) {
    const listed = (await listProviderModels("cloudflare")).find((m) => m.id === model);
    if (!listed) throw new AiError(`Cloudflare does not list the model ${model} today. Pick another one.`);
    if (!listed.price) throw new AiError("Cloudflare lists no prices today, so only the default model can answer.");
    if (listed.reasoning) maxTokens += REASONING_ROOM;
    // A token is at least one byte, so this is never too low.
    const input = new TextEncoder().encode(JSON.stringify(messages)).length;
    settle = await reserveBudget({ input, output: maxTokens }, listed.price);
  }
  const params = {
    messages,
    max_tokens: maxTokens,
    temperature: clamp(opts.temperature, 0, 1, 0.7),
  };
  const run = async (extra?: object) => {
    try {
      return await ai.run(model, { ...params, ...extra });
    } catch (e) {
      if (NOT_RUN.test(String(e))) await settle?.({ input: 0, output: 0 });
      throw e;
    }
  };
  /** Give back what the answer did not use. Without a usage report the full price stays counted. */
  const settleUsage = async (usage: WorkersAiOutput["usage"]) => {
    if (usage?.prompt_tokens === undefined || usage.completion_tokens === undefined) return;
    await settle?.({ input: usage.prompt_tokens, output: usage.completion_tokens });
  };
  return { run, settleUsage };
}

/** Cloudflare Workers AI via the production binding. */
async function chatCloudflare(
  messages: ChatMessage[],
  opts: ChatOptions,
): Promise<ChatResult> {
  const { run, settleUsage } = await prepareWorkersAi(messages, opts);
  const out = (await run()) as WorkersAiOutput;
  await settleUsage(out.usage);
  return { text: workersAiText(out).trim() };
}

/** Workers AI streaming: yields raw text tokens as the model produces them. */
async function* streamCloudflare(
  messages: ChatMessage[],
  opts: ChatOptions,
): AsyncGenerator<string, void, unknown> {
  const { run, settleUsage } = await prepareWorkersAi(messages, opts);
  const stream = (await run({ stream: true })) as ReadableStream<Uint8Array>;
  let usage: WorkersAiOutput["usage"];
  try {
    yield* parseSse(stream, (event) => {
      const out = event as WorkersAiOutput;
      usage = out.usage ?? usage;
      return workersAiText(out);
    });
  } finally {
    await settleUsage(usage);
  }
}

/**
 * Send a chat to a BYOK vendor. `tuning` is the body field that asks for little
 * reasoning: the list also has models that refuse it, and those run without.
 */
async function postChat(
  provider: ProviderId,
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  tuning: string,
  apiKey: string,
  timeoutMs: number,
): Promise<Response> {
  const post = (b: object) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(b),
      signal: AbortSignal.timeout(timeoutMs),
    });
  let res = await post(body);
  if (res.ok) return res;
  let text = await res.text().catch(() => "");
  if (res.status === 400 && /effort|output_config/i.test(text)) {
    res = await post({ ...body, [tuning]: undefined });
    if (res.ok) return res;
    text = await res.text().catch(() => "");
  }
  throw refusedBy(providerOf(provider).name, text, res.status, apiKey);
}

/** OpenAI chat completions (BYOK). */
async function chatOpenAI(
  messages: ChatMessage[],
  apiKey: string,
  opts: ChatOptions,
): Promise<ChatResult> {
  const res = await postChat(
    "openai",
    "https://api.openai.com/v1/chat/completions",
    { Authorization: `Bearer ${apiKey}` },
    {
      model: modelFor("openai", opts),
      messages,
      max_completion_tokens:
        clamp(opts.maxTokens, 100, 4000, 1000) + REASONING_ROOM,
      reasoning_effort: "low",
    },
    "reasoning_effort",
    apiKey,
    60_000,
  );
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = json.choices?.[0]?.message?.content?.trim() ?? "";
  return { text };
}

/** Anthropic messages API (BYOK). System prompt goes in `system`. */
async function chatAnthropic(
  messages: ChatMessage[],
  apiKey: string,
  opts: ChatOptions,
): Promise<ChatResult> {
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const rest = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({ role: m.role, content: m.content }));
  const res = await postChat(
    "anthropic",
    "https://api.anthropic.com/v1/messages",
    {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    {
      model: modelFor("anthropic", opts),
      max_tokens: clamp(opts.maxTokens, 100, 4000, 1000) + REASONING_ROOM,
      output_config: { effort: "low" },
      system: system || undefined,
      messages: rest,
    },
    "output_config",
    apiKey,
    60_000,
  );
  const json = (await res.json()) as {
    content?: Array<{ type?: string; text?: string }>;
  };
  const text =
    json.content
      ?.filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("")
      .trim() ?? "";
  return { text };
}

/** Parse an SSE stream and yield its text. An error event ends it with the provider's own words. */
async function* parseSse(
  body: ReadableStream<Uint8Array> | null,
  extract: (event: unknown) => string | null | undefined,
): AsyncGenerator<string, void, unknown> {
  const reader = body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      // The last event may come without a line end.
      buf += done ? "\n" : decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith("data:")) continue;
        const data = t.slice(5).trim();
        if (data === "[DONE]") return;
        let event: { error?: unknown; errors?: { message?: unknown }[] } | null;
        try {
          event = JSON.parse(data) as typeof event;
        } catch {
          continue; // Not a JSON event.
        }
        const error = event?.error ?? event?.errors?.[0];
        if (error) {
          const message = (error as { message?: unknown }).message ?? error;
          throw new Error(typeof message === "string" ? message : JSON.stringify(message));
        }
        const chunk = event && extract(event);
        if (chunk) yield chunk;
      }
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}

/** OpenAI streaming via SSE. */
async function* streamOpenAI(
  messages: ChatMessage[],
  apiKey: string,
  opts: ChatOptions,
): AsyncGenerator<string, void, unknown> {
  const res = await postChat(
    "openai",
    "https://api.openai.com/v1/chat/completions",
    { Authorization: `Bearer ${apiKey}` },
    {
      model: modelFor("openai", opts),
      messages,
      max_completion_tokens:
        clamp(opts.maxTokens, 100, 4000, 1000) + REASONING_ROOM,
      reasoning_effort: "low",
      stream: true,
    },
    "reasoning_effort",
    apiKey,
    120_000,
  );
  yield* parseSse(
    res.body,
    (e) => (e as { choices?: { delta?: { content?: string } }[] }).choices?.[0]?.delta?.content,
  );
}

/** Anthropic streaming via SSE. */
async function* streamAnthropic(
  messages: ChatMessage[],
  apiKey: string,
  opts: ChatOptions,
): AsyncGenerator<string, void, unknown> {
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const rest = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({ role: m.role, content: m.content }));
  const res = await postChat(
    "anthropic",
    "https://api.anthropic.com/v1/messages",
    {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    {
      model: modelFor("anthropic", opts),
      max_tokens: clamp(opts.maxTokens, 100, 4000, 1000) + REASONING_ROOM,
      output_config: { effort: "low" },
      system: system || undefined,
      messages: rest,
      stream: true,
    },
    "output_config",
    apiKey,
    120_000,
  );
  yield* parseSse(res.body, (e) => {
    const { type, delta } = e as {
      type?: string;
      delta?: { type?: string; text?: string };
    };
    return type === "content_block_delta" && delta?.type === "text_delta"
      ? delta.text
      : null;
  });
}

const noText = (name: string) =>
  new AiError(`${name}: the model ended its answer without any text`);

/**
 * Route a chat to the selected provider. The apiKey is used transiently
 * for this call only — never persisted.
 *
 * @throws AiError with the provider's own words
 */
export async function chatWithProvider(
  provider: ProviderId,
  messages: ChatMessage[],
  apiKey?: string | null,
  opts: ChatOptions = {},
): Promise<ChatResult> {
  const { name, needsKey } = providerOf(provider);
  if (needsKey && !apiKey) throw new AiError(`${provider}-needs-key`);
  try {
    const result =
      provider === "openai"
        ? await chatOpenAI(messages, apiKey!, opts)
        : provider === "anthropic"
          ? await chatAnthropic(messages, apiKey!, opts)
          : await chatCloudflare(messages, opts);
    if (!result.text) throw noText(name);
    return result;
  } catch (e) {
    throw toAiError(name, e, apiKey);
  }
}

/** Streaming variant — yields text chunks as they arrive. */
export async function* chatWithProviderStream(
  provider: ProviderId,
  messages: ChatMessage[],
  apiKey?: string | null,
  opts: ChatOptions = {},
): AsyncGenerator<string, void, unknown> {
  const { name, needsKey } = providerOf(provider);
  if (needsKey && !apiKey) throw new AiError(`${provider}-needs-key`);
  let wrote = false;
  try {
    const chunks =
      provider === "openai"
        ? streamOpenAI(messages, apiKey!, opts)
        : provider === "anthropic"
          ? streamAnthropic(messages, apiKey!, opts)
          : streamCloudflare(messages, opts);
    for await (const chunk of chunks) {
      wrote = true;
      yield chunk;
    }
    if (!wrote) throw noText(name);
  } catch (e) {
    throw toAiError(name, e, apiKey);
  }
}
