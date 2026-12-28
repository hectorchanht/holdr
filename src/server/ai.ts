import { z } from "zod";

import {
  chatWithProvider,
  chatWithProviderStream,
  normalizeModel,
  normalizeProvider,
  type ChatMessage,
} from "~/server/ai-providers";
import { lockAiStream, lockAiText } from "~/server/ai-script";

/**
 * Portfolio insights. The user picks the provider and model; the default is
 * Cloudflare Workers AI (no API key, billed to the Cloudflare account through
 * the AI binding, which exists only in production).
 */

/** Longest insights answer, whoever writes it. */
const MAX_TOKENS = 700;
/** Workers AI's own default. */
const TEMPERATURE = 0.6;

/**
 * Locales the AI can reply in. The code is client-chosen (see
 * ~/app/_components/locale.tsx) and allowlist-validated — it only selects
 * among these pre-written prompts, never interpolates user text.
 */
export const SUPPORTED_LOCALES = ["en", "zh-Hant", "zh-Hans"] as const;
export type AiLocale = (typeof SUPPORTED_LOCALES)[number];

export function normalizeLocale(v: unknown): AiLocale {
  return typeof v === "string" &&
    (SUPPORTED_LOCALES as readonly string[]).includes(v)
    ? (v as AiLocale)
    : "en";
}

/** What the insights card sends: shared by its stream route and portfolio.insights. */
export const insightsInputSchema = z.object({
  positions: z
    .array(
      z.object({
        symbol: z.string().max(12),
        marketValue: z.number(),
        totalPL: z.number(),
        totalPLPct: z.number().nullable(),
        dayPL: z.number().nullable(),
        weightPct: z.number(),
      }),
    )
    .max(200),
  totals: z.object({
    marketValue: z.number(),
    dayPL: z.number().nullable(),
    /** Null when any position lacks a recorded cost — never $0-filled. */
    totalPL: z.number().nullable(),
    totalPLPct: z.number().nullable(),
  }),
  recentTrades: z
    .array(
      z.object({
        symbol: z.string().max(12),
        type: z.string().max(4),
        quantity: z.number(),
        price: z.number(),
        date: z.string().max(10),
      }),
    )
    .max(10)
    .default([]),
  /** Reply language. Anything outside SUPPORTED_LOCALES means English. */
  locale: z.string().max(16).default("en"),
  /** The user's pick. Unknown values mean the default provider or model. */
  provider: z.string().max(32).default("cloudflare"),
  model: z.string().max(120).nullable().default(null),
  /** BYOK key: used for this one call, never stored or logged. */
  apiKey: z.string().max(300).nullable().default(null),
});

export type InsightsRequest = z.infer<typeof insightsInputSchema>;
/** The portfolio part, which the chat prompt reads too. */
export type InsightInput = Omit<
  InsightsRequest,
  "provider" | "model" | "apiKey"
>;

const SYSTEM_PROMPTS: Record<AiLocale, string> = {
  en:
    "You are a sharp, plain-spoken portfolio analyst with a dash of WallStreetBets humor. " +
    "You analyze a stock portfolio snapshot (all amounts in USD) and give short, genuinely useful insights. " +
    "Cover: concentration risk, the biggest winners/losers and what likely drove them, today's notable movers, " +
    "and ONE concrete suggestion. Each bullet under 25 words. No disclaimers, no headings, no intro — just the bullets.",
  "zh-Hant":
    "你係一個把炮、講嘢直接嘅港式散戶組合分析師，識啲 WallStreetBets 式幽默。" +
    "你會分析一個股票組合 snapshot（金額全部係 USD），畀簡短但真係有用嘅見解。" +
    "內容覆蓋：集中風險、最大贏家／輸家同埋背後可能嘅原因、今日最搶眼嘅郁動，同埋一個具體建議。" +
    "每點唔超過 30 個中文字。唔要免責聲明、唔要標題、唔要開場白 — 直接畀 bullet points。" +
    "全程用繁體中文（廣東話口語）回答。",
  "zh-Hans":
    "你是一位犀利、说话直接的股票组合分析师，带一点 WallStreetBets 式的幽默。" +
    "你分析股票组合快照（金额均为 USD），给出简短但真正有用的见解。" +
    "覆盖：集中度风险、最大赢家／输家及其可能原因、今日最值得注意的异动，以及一个具体建议。" +
    "每条不超过 30 个汉字。不要免责声明、不要标题、不要开场白——直接给 bullet points。" +
    "全程用简体中文回答。",
};

const BULLET_TAIL: Record<AiLocale, string> = {
  en: `Give 4-6 bullets, each on its own line starting with "• ".`,
  "zh-Hant": "畀 4-6 點，每點一行，開頭用「• 」。",
  "zh-Hans": "给出 4-6 条，每条一行，开头用「• 」。",
};

function buildPrompt(input: InsightInput, locale: AiLocale): string {
  const pos = input.positions
    .map(
      (p) =>
        `- ${p.symbol}: $${p.marketValue.toFixed(0)} (${p.weightPct.toFixed(1)}% of portfolio), ` +
        `all-time P/L $${p.totalPL.toFixed(0)}` +
        (p.totalPLPct != null ? ` (${p.totalPLPct.toFixed(1)}%)` : "") +
        (p.dayPL != null ? `, today $${p.dayPL.toFixed(0)}` : ""),
    )
    .join("\n");
  const t = input.totals;
  const trades =
    input.recentTrades.length > 0
      ? input.recentTrades
          .map(
            (tr) =>
              `- ${tr.date} ${tr.type} ${tr.quantity} ${tr.symbol} @ $${tr.price.toFixed(2)}`,
          )
          .join("\n")
      : "(no recent trades)";
  return (
    `Portfolio: $${t.marketValue.toFixed(0)} total, ` +
    `today ${t.dayPL != null ? `$${t.dayPL.toFixed(0)}` : "n/a"}, ` +
    `all-time P/L ${t.totalPL != null ? `$${t.totalPL.toFixed(0)}` : "n/a"}` +
    (t.totalPLPct != null ? ` (${t.totalPLPct.toFixed(1)}%)` : "") +
    `.\n\nPositions:\n${pos}\n\nRecent trades:\n${trades}\n\n` +
    BULLET_TAIL[locale]
  );
}

function insightsCall(input: InsightsRequest) {
  const locale = normalizeLocale(input.locale);
  const provider = normalizeProvider(input.provider);
  const positions = input.positions.toSorted(
    (a, b) => b.marketValue - a.marketValue,
  );
  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPTS[locale] },
    { role: "user", content: buildPrompt({ ...input, positions }, locale) },
  ];
  return [
    provider,
    messages,
    input.apiKey,
    {
      model: normalizeModel(provider, input.model),
      maxTokens: MAX_TOKENS,
      temperature: TEMPERATURE,
    },
  ] as const;
}

export async function generateInsights(
  input: InsightsRequest,
): Promise<{ text: string } | { unavailable: true; reason: string }> {
  try {
    const { text } = await chatWithProvider(...insightsCall(input));
    return { text: await lockAiText(text, normalizeLocale(input.locale)) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Log the short code only: a vendor's error text can quote the user's key.
    console.error("[ai] insights generation failed:", msg.split(":")[0]);
    return {
      unavailable: true,
      reason: /^(no-binding|ai-error)$|-needs-key$/.test(msg)
        ? msg
        : `ai-error: ${msg.slice(0, 160)}`,
    };
  }
}

/** Streaming variant: yields text as the picked model writes it, throws on failure. */
export function generateInsightsStream(
  input: InsightsRequest,
): AsyncGenerator<string, void, unknown> {
  return lockAiStream(
    chatWithProviderStream(...insightsCall(input)),
    normalizeLocale(input.locale),
  );
}
