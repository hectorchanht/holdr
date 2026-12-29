// @vitest-environment jsdom
/** The chat panel: what one question sends, and how a streamed answer, an error and Stop end up on screen. */
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { button, click, field, mount, resetDom, server, settle, type, unmount } from "./dom.test-util";
import { AiChat } from "./ai-chat";

const HISTORY = "holdr.ai-chat-history";
const position = (symbol: string, marketValue: number | null) => ({ symbol, marketValue, totalPL: 1, totalPLPct: 1, dayPL: 1 });
let bodies: Record<string, unknown>[];
let push: (text: string) => Promise<void>;
let end: () => Promise<void>;
let signal: AbortSignal;
let httpStatus: number;

beforeEach(() => {
  bodies = [];
  httpStatus = 200;
  Element.prototype.scrollIntoView = vi.fn();
  server["portfolio.transactions"] = () => [];
  server["ai.meta"] = () => ({
    providers: [{ id: "cloudflare", name: "Cloudflare", description: "", needsKey: false, defaultModel: "cf-1" }],
    skills: [{ id: "risk", name: "Risk", defaultOn: true }], tones: [], lengths: [],
  });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url !== "/api/ai/chat-stream") return new Response(JSON.stringify({ models: [{ id: "cf-1", name: "Llama" }] }));
    bodies.push(JSON.parse(init.body as string) as Record<string, unknown>);
    signal = init.signal!;
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        signal.addEventListener("abort", () => c.error(new DOMException("stop", "AbortError")));
        push = async (t) => { c.enqueue(enc.encode(t)); await settle(); };
        end = async () => { c.close(); await settle(); };
      },
    });
    return new Response(stream, { status: httpStatus });
  });
});
afterEach(async () => {
  await resetDom();
  vi.unstubAllGlobals();
});

const open = () =>
  mount(<AiChat rows={[position("AAPL", 300), position("GONE", null), position("TSLA", 700)] as never} totals={{ marketValue: 1000 } as never} />);
const ask = async (q: string) => {
  await type("Ask about your portfolio", q);
  await click("Send");
};
const token = (t: string) => `data: ${JSON.stringify(t)}\n\n`;
const history = () => JSON.parse(localStorage.getItem(HISTORY)!) as { role: string; content: string }[];
const text = () => document.body.textContent!;

describe("AiChat", () => {
  it("sends the question with priced positions, largest first, and earlier turns as history", async () => {
    localStorage.setItem(HISTORY, JSON.stringify([{ role: "user", content: "before" }]));
    await open();
    await ask(" what now? ");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ question: "what now?", history: [{ role: "user", content: "before" }], skills: ["risk"], apiKey: null });
    const { positions } = bodies[0]!.portfolio as { positions: { symbol: string; weightPct: number }[] };
    expect(positions.map((p) => [p.symbol, p.weightPct])).toEqual([["TSLA", 70], ["AAPL", 30]]);
  });

  it("joins tokens cut at any byte into one answer and keeps it over a reload", async () => {
    await open();
    await ask("q");
    const whole = token("Hold ") + token("tight");
    await push(whole.slice(0, 9));
    await push(whole.slice(9));
    await push("data: [DONE]\n\n");
    expect(history()).toEqual([{ role: "user", content: "q" }, { role: "assistant", content: "Hold tight" }]);
    await unmount();
    await open();
    expect(text()).toContain("Hold tight");
  });

  it("shows the provider's own error and lets the user ask again", async () => {
    await open();
    await ask("q");
    await push(`data: ${JSON.stringify({ error: "quota used up" })}\n\n`);
    expect(text()).toContain("quota used up");
    await ask("again");
    expect(bodies).toHaveLength(2);
  });

  it.each([["an empty answer", 200, "empty"], ["an HTTP failure", 502, "502"]])("%s is an error, never a blank reply", async (_, status, message) => {
    httpStatus = status;
    await open();
    await ask("q");
    await end();
    expect(text()).toContain(message);
    expect(history()).toEqual([{ role: "user", content: "q" }]);
  });

  it("Stop cancels the request and keeps what had arrived", async () => {
    await open();
    await ask("q");
    await push(token("Partial"));
    await click("Stop generating");
    expect(signal.aborted).toBe(true);
    expect(history().at(-1)).toEqual({ role: "assistant", content: "Partial" });
    expect(button("Send")).toBeTruthy();
  });

  it("a question handed over by an alert is asked once", async () => {
    localStorage.setItem("holdr.ai-chat-prefill", "Why is TSLA down?");
    await open();
    expect(bodies.map((b) => b.question)).toEqual(["Why is TSLA down?"]);
    expect(localStorage.getItem("holdr.ai-chat-prefill")).toBeNull();
  });

  // KNOWN BUG: the hand-over is cleared before `send` is tried, and `send` does nothing while an answer is streaming.
  it.fails("a question handed over during an answer is not lost", async () => {
    await open();
    await ask("first");
    localStorage.setItem("holdr.ai-chat-prefill", "Why is TSLA down?");
    await act(async () => void (await new Promise((r) => setTimeout(r, 1100))));
    await push(token("ok") + "data: [DONE]\n\n");
    await act(async () => void (await new Promise((r) => setTimeout(r, 1100))));
    const kept = localStorage.getItem("holdr.ai-chat-prefill") ?? field("Ask about your portfolio").value;
    expect([...bodies.map((b) => b.question), kept]).toContain("Why is TSLA down?");
  });
});
