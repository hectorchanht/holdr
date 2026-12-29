"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MessageCircle, Send, Settings2, Square, Trash2 } from "lucide-react";

import { Button, IconButton, Selector, TextInput } from "@astryxdesign/core";

import { api, type RouterOutputs } from "~/trpc/react";
import { useTrades } from "~/app/_components/signed-in";
import { AstryxScope } from "~/app/_components/astryx-scope";
import { ChoiceButton } from "~/app/_components/buttons";
import {
  aiErrorMessage,
  aiPick,
  setAiSettings as setSettings,
  useAiSettings,
} from "~/app/_components/ai-settings";
import {
  ModelListState,
  modelOptions,
  useAiProviders,
} from "~/app/_components/ai-models";
import { useLocale } from "~/app/_components/locale";
import { InfoTip, TypingDots } from "~/app/_components/ui";

type Summary = RouterOutputs["portfolio"]["summary"];

interface ChatMsg {
  role: "user" | "assistant";
  content: string;
}

const HISTORY_KEY = "holdr.ai-chat-history";

function loadHistory(): ChatMsg[] {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    if (raw) {
      const h = JSON.parse(raw) as ChatMsg[];
      if (Array.isArray(h)) return h.slice(-20);
    }
  } catch {
    /* ignore */
  }
  return [];
}

export function AiChat({
  rows,
  totals,
  hideTitle = false,
}: {
  rows: Summary["rows"];
  totals: Summary["totals"];
  /** When embedded in a Widget (which renders the title), skip the inner h2. */
  hideTitle?: boolean;
}) {
  const { aiLocale: globalAiLocale } = useLocale();
  const { data: txns } = useTrades(10);
  const { data: meta } = api.ai.meta.useQuery();

  const defaultSkills = useMemo(
    () => (meta?.skills ?? []).filter((s) => s.defaultOn).map((s) => s.id),
    [meta],
  );
  const settings = useAiSettings();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMsg[]>(() => loadHistory());
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  // Per-section locale: settings override, else global AI locale.
  const locale = settings.locale || globalAiLocale;

  // Sync defaults once meta loads.
  useEffect(() => {
    if (meta && defaultSkills.length > 0) {
      setSettings((s) =>
        s.skills.length === 0 ? { ...s, skills: defaultSkills } : s,
      );
    }
  }, [meta, defaultSkills]);

  useEffect(() => {
    try {
      window.localStorage.setItem(HISTORY_KEY, JSON.stringify(messages.slice(-20)));
    } catch {
      /* ignore */
    }
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  const snapshot = useMemo(() => {
    const mv = totals.marketValue > 0 ? totals.marketValue : 1;
    const topPositions = rows
      .filter((r) => (r.marketValue ?? 0) > 0)
      .sort((a, b) => (b.marketValue ?? 0) - (a.marketValue ?? 0));
    return {
      positions: topPositions.slice(0, 30).map((r) => ({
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
      locale,
    };
  }, [rows, totals, txns, locale]);

  const providers = useAiProviders();
  const pick = aiPick(settings, providers);
  const providerMeta = providers.find((p) => p.id === pick?.provider);
  const needsKey = pick?.needsKey && !pick.apiKey;

  // Streaming state: tokens append to the last assistant message live.
  // requestIdRef invalidates a superseded stream; abortRef cancels it.
  const requestIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const [streaming, setStreaming] = useState(false);

  /** True while waiting for / streaming a response. */
  const isLoading = streaming;

  const send = useCallback((question?: string) => {
    const q = (question ?? input).trim();
    // Outcome guard: isDisabled is aria-only.
    if (!q || streaming) return;
    setError(null);
    setInput("");
    const history = messages.slice(-10);
    const reqId = ++requestIdRef.current;
    const ac = new AbortController();
    abortRef.current = ac;
    setStreaming(true);
    setMessages((m) => [...m, { role: "user", content: q }]);

    const body = {
      question: q,
      history,
      portfolio: snapshot,
      locale,
      provider: pick?.provider ?? settings.provider,
      apiKey: pick?.apiKey ? pick.apiKey : null,
      skills: settings.skills,
      tone: settings.tone,
      length: settings.length,
      temperature: settings.temperature,
      maxTokens: settings.maxTokens,
      model: pick?.model ?? null,
      emojis: settings.emojis,
      followUps: settings.followUps,
    };

    void (async () => {
      let full = "";
      let addedAssistant = false;
      const appendToken = (token: string) => {
        full += token;
        const snap = full;
        if (!addedAssistant) {
          addedAssistant = true;
          setMessages((m) => [...m, { role: "assistant", content: snap }]);
        } else {
          setMessages((m) => {
            const last = m[m.length - 1];
            return last && last.role === "assistant"
              ? [...m.slice(0, -1), { ...last, content: snap }]
              : [...m, { role: "assistant", content: snap }];
          });
        }
      };
      try {
        const res = await fetch("/api/ai/chat-stream", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: ac.signal,
        });
        if (!res.ok || !res.body) throw new Error(`Holdr did not answer (HTTP ${res.status})`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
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
                if (reqId !== requestIdRef.current) return; // stopped
                if (!full.trim()) throw new Error("The answer came back empty");
                setStreaming(false);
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
                if (reqId !== requestIdRef.current) return; // stopped
                appendToken(payload);
              }
            }
          }
        }
        // Stream ended without [DONE].
        if (reqId !== requestIdRef.current) return;
        if (!full.trim()) throw new Error("The answer came back empty");
        setStreaming(false);
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") return;
        if (reqId !== requestIdRef.current) return; // stopped
        const msg = e instanceof Error ? e.message : String(e);
        setError(aiErrorMessage(msg));
        setStreaming(false);
      }
    })();
  }, [input, streaming, messages, snapshot, locale, settings, pick]);

  /** Stop button: abort the in-flight stream; a partial reply stays. */
  const stop = useCallback(() => {
    requestIdRef.current++;
    abortRef.current?.abort();
    setStreaming(false);
  }, []);

  const toggleSkill = (id: string) =>
    setSettings((s) => ({
      ...s,
      skills: s.skills.includes(id)
        ? s.skills.filter((x) => x !== id)
        : [...s.skills, id],
    }));

  // Alerts can hand off a question via localStorage — auto-send it.
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    const check = () => {
      try {
        const q = window.localStorage.getItem("holdr.ai-chat-prefill");
        if (q) {
          window.localStorage.removeItem("holdr.ai-chat-prefill");
          sendRef.current(q);
        }
      } catch {
        /* ignore */
      }
    };
    check();
    const t = window.setInterval(check, 1000);
    return () => window.clearInterval(t);
  }, []);

  return (
    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/60 p-4 sm:p-5">
      <div className="flex items-center justify-between">
        {!hideTitle && (
          <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-500">
            <MessageCircle size={14} className="mr-1.5 inline text-zinc-600 dark:text-zinc-400" />
            AI Chat
            <InfoTip text="Ask anything about your portfolio — the AI sees your holdings, P/L and recent trades. Your API keys stay in this browser and are sent only with your chat requests." />
          </h2>
        )}
        <AstryxScope className={`flex items-center gap-2 ${hideTitle ? "ml-auto" : ""}`}>
          {messages.length > 0 && (
            <IconButton
              variant="ghost"
              size="sm"
              label="Clear chat"
              tooltip="Clear chat"
              icon={<Trash2 size={14} />}
              onClick={() => setMessages([])}
            />
          )}
          <IconButton
            variant="ghost"
            size="sm"
            label="Chat settings"
            tooltip="Provider, API key & skills"
            icon={<Settings2 size={16} />}
            onClick={() => setSettingsOpen((o) => !o)}
          />
        </AstryxScope>
      </div>

      {settingsOpen && (
        <div className="mt-3 space-y-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-950/60 p-3">
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-zinc-500">
              Provider
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {providers.map((p) => (
                <ChoiceButton
                  key={p.id}
                  tone="emerald"
                  selected={settings.provider === p.id}
                  onClick={() =>
                    setSettings((s) => ({ ...s, provider: p.id, model: "" }))
                  }
                  title={p.description}
                >
                  {p.name}
                </ChoiceButton>
              ))}
            </div>
            {providerMeta && (
              <div className="mt-3">
                <label
                  htmlFor="ai-chat-model"
                  className="text-xs font-semibold uppercase tracking-wide text-zinc-500"
                >
                  Model
                </label>
                <AstryxScope className="mt-1">
                  <Selector
                    id="ai-chat-model"
                    label="Model"
                    isLabelHidden
                    options={modelOptions(providerMeta, pick?.model)}
                    hasSearch={!!providerMeta.models}
                    searchPlaceholder="Search models"
                    emptySearchText="No model matches"
                    value={pick?.model}
                    onChange={(v) =>
                      setSettings((s) => ({
                        ...s,
                        model: v === providerMeta.defaultModel ? "" : v,
                      }))
                    }
                    width="100%"
                  />
                </AstryxScope>
                <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
                  {providerMeta.models &&
                    `${providerMeta.models.length} models from ${providerMeta.name} now. `}
                  {!providerMeta.needsKey
                    ? "Free for you: the default has no limit, the others share a daily budget."
                    : pick?.apiKey
                      ? "Billed to your API key."
                      : "Add your API key to see every model."}
                </p>
                <div className="mt-1">
                  <ModelListState providers={[providerMeta]} />
                </div>
              </div>
            )}
          </div>
          {providerMeta?.needsKey && (
            <div>
              <label className="text-xs font-semibold uppercase tracking-wide text-zinc-500">
                {providerMeta.name} API key
              </label>
              <AstryxScope className="mt-1">
                <TextInput
                  type="password"
                  label={`${providerMeta.name} API key`}
                  isLabelHidden
                  value={pick?.apiKey ?? ""}
                  onChange={(v) =>
                    setSettings((s) => ({
                      ...s,
                      apiKeys: { ...s.apiKeys, [providerMeta.id]: v.trim() },
                    }))
                  }
                  placeholder="sk-…"
                  autoComplete="off"
                  width="100%"
                />
              </AstryxScope>
              <p className="mt-1 text-xs text-zinc-600">
                Stored only in this browser. Sent with your AI requests,
                never saved on the server.
              </p>
            </div>
          )}
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-zinc-500">
              Language <span className="normal-case text-zinc-600">(per-section)</span>
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {[
                { id: "", name: "Global" },
                { id: "en", name: "EN" },
                { id: "zh-Hant", name: "繁" },
                { id: "zh-Hans", name: "简" },
              ].map((l) => (
                <ChoiceButton
                  key={l.id}
                  tone="violet"
                  selected={settings.locale === l.id}
                  onClick={() => setSettings((s) => ({ ...s, locale: l.id }))}
                  title={l.id ? `Reply in ${l.name}` : `Use global AI language (${globalAiLocale})`}
                >
                  {l.name}
                </ChoiceButton>
              ))}
            </div>
          </div>
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-zinc-500">
              Tone
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {(meta?.tones ?? []).map((t) => (
                <ChoiceButton
                  key={t.id}
                  tone="violet"
                  selected={settings.tone === t.id}
                  onClick={() => setSettings((s) => ({ ...s, tone: t.id }))}
                  title={t.description}
                >
                  {t.name}
                </ChoiceButton>
              ))}
            </div>
          </div>
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-zinc-500">
              Length
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {(meta?.lengths ?? []).map((l) => (
                <ChoiceButton
                  key={l.id}
                  tone="violet"
                  selected={settings.length === l.id}
                  onClick={() => setSettings((s) => ({ ...s, length: l.id }))}
                  title={l.description}
                >
                  {l.name}
                </ChoiceButton>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-zinc-600 dark:text-zinc-400">
                Creativity: <b className="text-zinc-800 dark:text-zinc-200">{settings.temperature.toFixed(1)}</b>
              </label>
              <input
                type="range"
                min={0}
                max={1}
                step={0.1}
                value={settings.temperature}
                onChange={(e) =>
                  setSettings((s) => ({ ...s, temperature: Number(e.target.value) }))
                }
                className="mt-1 w-full accent-violet-500"
              />
              <p className="text-[11px] text-zinc-600">{providerMeta?.needsKey ? "Workers AI models only" : "0 = precise, 1 = creative"}</p>
            </div>
            <div>
              <label className="text-xs text-zinc-600 dark:text-zinc-400">
                Max length: <b className="text-zinc-800 dark:text-zinc-200">{settings.maxTokens}</b>
              </label>
              <input
                type="range"
                min={300}
                max={2000}
                step={100}
                value={settings.maxTokens}
                onChange={(e) =>
                  setSettings((s) => ({ ...s, maxTokens: Number(e.target.value) }))
                }
                className="mt-1 w-full accent-violet-500"
              />
              <p className="text-[11px] text-zinc-600">tokens per reply</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <ChoiceButton
              tone="violet"
              selected={settings.emojis}
              onClick={() => setSettings((s) => ({ ...s, emojis: !s.emojis }))}
            >
              {settings.emojis ? "✓ " : ""}Emojis
            </ChoiceButton>
            <ChoiceButton
              tone="violet"
              selected={settings.followUps}
              onClick={() => setSettings((s) => ({ ...s, followUps: !s.followUps }))}
              title="End replies with suggested follow-up questions"
            >
              {settings.followUps ? "✓ " : ""}Follow-up suggestions
            </ChoiceButton>
          </div>
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-zinc-500">
              Skills
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {(meta?.skills ?? []).map((s) => {
                return (
                  <ChoiceButton
                    key={s.id}
                    tone="sky"
                    selected={settings.skills.includes(s.id)}
                    onClick={() => toggleSkill(s.id)}
                    title={s.description}
                  >
                    {s.name}
                  </ChoiceButton>
                );
              })}
            </div>
          </div>
        </div>
      )}

      <div className="mt-3 max-h-80 space-y-3 overflow-y-auto pr-1">
        {messages.length === 0 && (
          <p className="text-sm text-zinc-500">
            Try: “Why am I down today?” · “My riskiest position?” · “How did
            my NVDA trade do?”
          </p>
        )}
        {messages.map((m, i) => {
          const isLive =
            streaming && i === messages.length - 1 && m.role === "assistant";
          return (
            <div
              key={i}
              className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}
            >
              <div
                className={`max-w-[85%] whitespace-pre-wrap rounded-xl px-3 py-2 text-sm leading-relaxed ${
                  m.role === "user"
                    ? "bg-emerald-800/60 text-emerald-50"
                    : "bg-zinc-200/80 dark:bg-zinc-800/80 text-zinc-900 dark:text-zinc-100"
                }`}
              >
                {m.content}
                {isLive && (
                  <span className="ml-0.5 inline-block h-4 w-[7px] translate-y-[3px] animate-pulse rounded-[1px] bg-emerald-500" />
                )}
              </div>
            </div>
          );
        })}
        {streaming && messages[messages.length - 1]?.role !== "assistant" && (
          <div className="flex justify-start">
            <div className="rounded-xl bg-zinc-200/80 dark:bg-zinc-800/80 px-4 py-3">
              <TypingDots />
            </div>
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      {error && (
        <p role="alert" className="mt-2 text-sm text-rose-600 [overflow-wrap:anywhere] dark:text-rose-400">
          {error}
        </p>
      )}

      <div className="mt-3 flex items-center gap-2 rounded-2xl border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 py-2 pl-4 pr-2 transition focus-within:border-emerald-600">
        <AstryxScope className="flex flex-1 items-center gap-2">
          <div className="min-w-0 flex-1">
            <TextInput
              label="Ask about your portfolio"
              isLabelHidden
              value={input}
              onChange={(v) => setInput(v)}
              onEnter={() => send()}
              placeholder={
                needsKey
                  ? `Add your ${providerMeta?.name} API key in settings first…`
                  : "Ask about your portfolio…"
              }
              isDisabled={isLoading}
              width="100%"
            />
          </div>
          {isLoading ? (
            <IconButton
              variant="secondary"
              label="Stop generating"
              tooltip="Stop generating"
              icon={<Square size={15} fill="currentColor" />}
              onClick={stop}
            />
          ) : (
            <Button
              variant="primary"
              isIconOnly
              label="Send"
              tooltip="Send"
              icon={<Send size={16} />}
              isDisabled={!input.trim()}
              onClick={() => send()}
            />
          )}
        </AstryxScope>
      </div>
    </div>
  );
}
