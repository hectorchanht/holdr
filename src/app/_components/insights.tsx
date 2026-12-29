"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";

import { Button, IconButton, Selector, TextInput } from "@astryxdesign/core";

import { api, type RouterOutputs } from "~/trpc/react";
import { useTrades } from "~/app/_components/signed-in";
import {
  aiErrorMessage,
  aiPick,
  isKeyRefused,
  setAiSettings,
  useAiSettings,
} from "~/app/_components/ai-settings";
import {
  ModelListState,
  modelOptions,
  useAiProviders,
} from "~/app/_components/ai-models";
import { AstryxScope } from "~/app/_components/astryx-scope";
import {
  insightsCacheKey,
  insightsRequest,
} from "~/app/_components/insights-request";
import { localeShort, useLocale } from "~/app/_components/locale";

type Summary = RouterOutputs["portfolio"]["summary"];

const card = "rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/60 p-4 sm:p-5";
const CACHE_TTL_MS = 24 * 3600 * 1000;

function loadCache(key: string): { text: string; at: number } | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { text: string; at: number };
    if (!parsed.text || Date.now() - parsed.at > CACHE_TTL_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

function timeAgo(at: number): string {
  const mins = Math.max(1, Math.round((Date.now() - at) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

function toBullets(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => l.replace(/^[•\-*]\s*/, ""));
}

type Phase = "idle" | "waiting" | "streaming" | "error";

/**
 * AI portfolio brief from the provider the user picks (Workers AI by default).
 * Streams tokens live via /api/ai/insights-stream (SSE) so the response
 * types out as it's generated; the completed text is cached in
 * localStorage for 24h (see insightsCacheKey). Workers AI starts on its own;
 * a provider billed to the user's key runs only when they press a button.
 */
export function AiInsights({
  rows,
  totals,
}: {
  rows: Summary["rows"];
  totals: Summary["totals"];
}) {
  const { data: txns } = useTrades(10);
  const { aiLocale: globalAiLocale } = useLocale();
  // Per-section locale override — defaults to global AI locale.
  const [localeOverride, setLocaleOverride] = useState<"en" | "zh-Hant" | "zh-Hans" | null>(null);
  const locale = localeOverride ?? globalAiLocale;

  const settings = useAiSettings();
  const { isError: metaFailed, refetch: loadMeta } = api.ai.meta.useQuery();
  const providers = useAiProviders();
  const currentPick = aiPick(settings, providers);
  // The same object until the pick itself changes: the answer below hangs on it.
  const pickId = JSON.stringify(currentPick);
  const pick = useMemo(() => JSON.parse(pickId) as typeof currentPick, [pickId]);
  const [keyDraft, setKeyDraft] = useState("");

  const input = useMemo(() => {
    const mv = totals.marketValue > 0 ? totals.marketValue : 1;
    // Send up to 200 positions by market value (server cap) — the AI
    // sees the whole portfolio, dust included.
    const topPositions = rows
      .filter((r) => (r.marketValue ?? 0) > 0)
      .sort((a, b) => (b.marketValue ?? 0) - (a.marketValue ?? 0));
    return {
      // The locale is part of the cache key, so each language keeps its
      // own 24h cache and switching languages regenerates.
      locale,
      positions: topPositions.slice(0, 200).map((r) => ({
        symbol: r.symbol,
        marketValue: r.marketValue ?? 0,
        totalPL: r.totalPL ?? 0,
        totalPLPct: r.totalPLPct ?? null,
        dayPL: r.dayPL ?? null,
        weightPct: ((r.marketValue ?? 0) / mv) * 100,
      })),
      totals: {
        marketValue: totals.marketValue,
        dayPL: totals.dayPL ?? null,
        totalPL: totals.totalPL ?? null,
        totalPLPct: totals.totalPLPct ?? null,
      },
      recentTrades: (txns ?? []).map((t) => ({
        symbol: t.symbol,
        type: t.type,
        quantity: t.quantity,
        price: t.price,
        date: new Date(t.executedAt).toISOString().slice(0, 10),
      })),
    };
  }, [rows, totals, txns, locale]);

  const positionCount = rows.filter((r) => (r.marketValue ?? 0) > 0).length;

  const key = useMemo(
    () => (pick ? insightsCacheKey(input, pick) : null),
    [input, pick],
  );
  const [answer, setAnswer] = useState<{
    key: string;
    text: string;
    at: number;
  } | null>(null);
  // An answer counts only for the pick and portfolio it was written for.
  const cached = answer?.key === key ? answer : null;
  const [phase, setPhase] = useState<Phase>("idle");
  const [streamed, setStreamed] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const startedKeyRef = useRef<string | null>(null);

  const startStream = useCallback(async (newKey?: string) => {
    if (!pick || !key) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setStreamed("");
    setErrorMsg(null);
    setPhase("waiting");
    let full = "";
    try {
      const res = await fetch("/api/ai/insights-stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          insightsRequest(input, newKey ? { ...pick, apiKey: newKey } : pick),
        ),
        signal: ac.signal,
      });
      if (!res.ok) throw new Error(`Holdr did not answer (HTTP ${res.status})`);
      if (!res.body) throw new Error("The answer came back empty");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let firstToken = true;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split("\n\n");
        buf = parts.pop() ?? "";
        for (const part of parts) {
          for (const line of part.split("\n")) {
            const t = line.trim();
            if (!t.startsWith("data:")) continue;
            const data = t.slice(5).trim();
            if (data === "[DONE]") {
              const text = full.trim();
              if (!text) throw new Error("The answer came back empty");
              const entry = { text, at: Date.now() };
              try {
                window.localStorage.setItem(key, JSON.stringify(entry));
              } catch {
                /* ignore */
              }
              setAnswer({ key, ...entry });
              setPhase("idle");
              return;
            }
            let payload: unknown = null;
            try {
              payload = JSON.parse(data);
            } catch {
              continue;
            }
            if (payload && typeof payload === "object" && "error" in payload) {
              throw new Error(String((payload as { error: unknown }).error));
            }
            if (typeof payload === "string" && payload) {
              full += payload;
              if (firstToken) {
                firstToken = false;
                setPhase("streaming");
              }
              setStreamed(full);
            }
          }
        }
      }
      // Stream ended without [DONE] — accept what we got if non-empty.
      const text = full.trim();
      if (text) {
        const entry = { text, at: Date.now() };
        try {
          window.localStorage.setItem(key, JSON.stringify(entry));
        } catch {
          /* ignore */
        }
        setAnswer({ key, ...entry });
        setPhase("idle");
      } else {
        throw new Error("The answer came back empty");
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      setErrorMsg(e instanceof Error ? e.message : "AI_ERROR");
      setPhase("error");
    }
  }, [input, key, pick]);

  // Reset on input change; load cache.
  useEffect(() => {
    abortRef.current?.abort();
    const saved = key ? loadCache(key) : null;
    setAnswer(key && saved ? { key, ...saved } : null);
    setStreamed("");
    setErrorMsg(null);
    setPhase("idle");
    startedKeyRef.current = null;
  }, [key]);

  // Auto-start when there's no cache and we have rows, but never on the
  // user's own bill.
  const autoStart = pick?.needsKey === false;
  useEffect(() => {
    if (!autoStart || !key || cached || rows.length === 0) return;
    if (startedKeyRef.current === key || loadCache(key)) return;
    startedKeyRef.current = key;
    void startStream();
  }, [autoStart, cached, rows.length, key, startStream]);

  // Abort on unmount.
  useEffect(() => () => abortRef.current?.abort(), []);

  const regenerate = useCallback(
    (newKey?: string) => {
      if (!key) return;
      try {
        window.localStorage.removeItem(key);
      } catch {
        /* ignore */
      }
      setAnswer(null);
      startedKeyRef.current = key;
      void startStream(newKey);
    },
    [key, startStream],
  );

  const pickAi = (value: string) => {
    const p = providers.find((x) =>
      modelOptions(x, x.id === pick?.provider ? pick.model : undefined).some(
        (o) => o.value === value,
      ),
    );
    if (!p) return;
    setKeyDraft("");
    setAiSettings((s) => ({ ...s, provider: p.id, model: value }));
  };

  const submitKey = () => {
    const apiKey = keyDraft.trim();
    if (!apiKey || !pick) return;
    setAiSettings((s) => ({
      ...s,
      apiKeys: { ...s.apiKeys, [pick.provider]: apiKey },
    }));
    setKeyDraft("");
    regenerate(apiKey);
  };

  const text = cached?.text ?? null;
  const isBusy = phase === "waiting" || phase === "streaming";
  // Ask for a key when there is none, or when the vendor refused this one.
  const askKey =
    pick?.needsKey &&
    !isBusy &&
    (!pick.apiKey || (errorMsg && isKeyRefused(errorMsg)));
  const bullets = toBullets(streamed);

  if (rows.length === 0)
    return (
      <div className={`${card} border-violet-900/40`}>
        <p className="text-sm text-zinc-500">
          Log some transactions or sync IBKR first — the AI needs a portfolio to roast.
        </p>
      </div>
    );

  return (
    <div className={`${card} border-violet-900/40`}>
      {text ? (
        <ul className="space-y-2.5 text-sm leading-relaxed text-zinc-800 dark:text-zinc-200">
          {toBullets(text).map((b, i) => (
            <li key={i} className="flex gap-2">
              <span className="shrink-0 text-violet-400">✦</span>
              <span className="min-w-0 break-words">{b}</span>
            </li>
          ))}
        </ul>
      ) : phase === "streaming" ? (
        <ul className="space-y-2.5 text-sm leading-relaxed text-zinc-800 dark:text-zinc-200">
          {bullets.map((b, i) => (
            <li key={i} className="flex gap-2">
              <span className="shrink-0 text-violet-400">✦</span>
              <span className="min-w-0 break-words">
                {b}
                {i === bullets.length - 1 && (
                  <span className="animate-pulse text-violet-400"> ▍</span>
                )}
              </span>
            </li>
          ))}
          {bullets.length === 0 && (
            <li className="flex gap-2">
              <span className="animate-pulse text-violet-400">▍</span>
            </li>
          )}
        </ul>
      ) : metaFailed && !pick ? (
        <AstryxScope className="flex flex-wrap items-center justify-between gap-3">
          <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
            Couldn&apos;t load the AI models.
          </p>
          <Button
            variant="secondary"
            label="Try again"
            onClick={() => void loadMeta()}
          />
        </AstryxScope>
      ) : phase === "error" || askKey || (pick?.needsKey && !isBusy) ? (
        <div className="space-y-3">
          {errorMsg && (
            <p role="alert" className="text-sm text-rose-600 [overflow-wrap:anywhere] dark:text-rose-400">
              {aiErrorMessage(errorMsg)}
            </p>
          )}
          {askKey ? (
            <>
              <AstryxScope className="flex flex-wrap items-end gap-2">
                <div className="min-w-0 flex-1 basis-48">
                  <TextInput
                    type="password"
                    label={`${pick?.providerName} API key`}
                    value={keyDraft}
                    onChange={setKeyDraft}
                    onEnter={submitKey}
                    placeholder="sk-…"
                    autoComplete="off"
                    width="100%"
                  />
                </div>
                <Button
                  variant="primary"
                  label="Generate insights"
                  isDisabled={!keyDraft.trim()}
                  onClick={submitKey}
                />
              </AstryxScope>
              <p className="text-xs text-zinc-600 dark:text-zinc-400">
                Stored only in this browser. Sent with your AI requests, never
                saved on the server.
              </p>
            </>
          ) : (
            <AstryxScope>
              <Button
                variant="primary"
                label={errorMsg ? "Try again" : "Generate insights"}
                onClick={() => regenerate()}
              />
            </AstryxScope>
          )}
          {pick?.needsKey && !askKey && (
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              Runs only when you press the button, billed to your{" "}
              {pick.providerName} key.
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-2.5" role="status" aria-label="Generating insights">
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-4 animate-pulse rounded bg-zinc-200 motion-reduce:animate-none dark:bg-zinc-800"
              style={{ width: `${92 - i * 9}%` }}
            />
          ))}
        </div>
      )}
      <div className="mt-3 space-y-2 border-t border-zinc-200 pt-2.5 dark:border-zinc-800/60">
        <AstryxScope className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1 basis-32">
            <Selector
              label="AI model for insights and chat"
              isLabelHidden
              options={providers.map((p) => ({
                type: "section" as const,
                title: p.needsKey ? `${p.name} (your API key)` : `${p.name} (free)`,
                options: modelOptions(p, p.id === pick?.provider ? pick.model : undefined),
              }))}
              value={pick?.model}
              onChange={pickAi}
              isLoading={providers.length === 0 && !metaFailed}
              hasSearch
              searchPlaceholder="Search models"
              emptySearchText="No model matches"
              width="100%"
            />
          </div>
          <Selector
            label="Language for this section"
            isLabelHidden
            options={[
              { value: "en", label: "EN" },
              { value: "zh-Hant", label: "繁" },
              { value: "zh-Hans", label: "简" },
            ]}
            value={locale}
            onChange={(v) => {
              const val = v as "en" | "zh-Hant" | "zh-Hans";
              setLocaleOverride(val === globalAiLocale ? null : val);
            }}
          />
          {(text ?? isBusy) && (
            <IconButton
              variant="secondary"
              size="sm"
              label="Regenerate insights"
              tooltip="Regenerate insights"
              icon={<RefreshCw size={13} />}
              isLoading={isBusy}
              onClick={() => regenerate()}
            />
          )}
        </AstryxScope>
        <ModelListState providers={providers} />
        {pick && (text ?? isBusy) && (
          <p className="text-xs text-zinc-600 dark:text-zinc-400">
            {text ? "Generated by" : "Asking"} {pick.providerName} ·{" "}
            {pick.modelName} · {localeShort(locale)}
            {positionCount > 200 ? ` · top 200 of ${positionCount} holdings` : ""}
            {cached ? ` · ${timeAgo(cached.at)}` : ""}
          </p>
        )}
      </div>
    </div>
  );
}
