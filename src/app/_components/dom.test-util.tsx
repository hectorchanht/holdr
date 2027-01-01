/**
 * Test-only: mounts a real component in jsdom on the real tRPC React client.
 * Only the network is replaced: `server` maps "router.procedure" to a handler,
 * and every call is kept in `calls`. A query with no handler stays loading; a
 * mutation with no handler fails the test that sent it.
 */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TRPCClientError, type TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { SessionProvider } from "next-auth/react";
import { vi } from "vitest";
import type { AppRouter } from "~/server/api/root";
import { api } from "~/trpc/react";

export const server: Record<string, (input: never) => unknown> = {};
export const calls: { path: string; input: unknown }[] = [];
export const inputsOf = (path: string) => calls.filter((c) => c.path === path).map((c) => c.input);

const link: TRPCLink<AppRouter> = () => ({ op }) =>
  observable((o) => {
    calls.push({ path: op.path, input: op.input });
    const handler = server[op.path];
    if (!handler) {
      if (op.type === "mutation") o.error(TRPCClientError.from(new Error(`no handler for ${op.path}`)));
      return;
    }
    void (async () => handler(op.input as never))().then(
      (data) => {
        o.next({ result: { type: "data", data } });
        o.complete();
      },
      (e: Error) => o.error(TRPCClientError.from(e)),
    );
  });

// jsdom has <dialog> but not its modal methods; kit-controls.test.ts has the real ones.
if (typeof HTMLDialogElement !== "undefined" && !("showModal" in HTMLDialogElement.prototype)) {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
}

let root: Root | undefined;
let client: QueryClient | undefined;

/** Let promises, effects and zero-delay timers settle. */
export async function settle() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1);
      else await new Promise((r) => setTimeout(r, 0));
    });
  }
}

/** A signed-in user; `mount` without one is a visitor. */
export const USER = { id: "u1", email: "u1@example.com" };

export async function mount(node: ReactNode, user?: { id: string; email: string }) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.body.appendChild(document.createElement("div"));
  const queryClient = (client = new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  root = createRoot(host);
  const session = user ? { user, expires: "2099-01-01" } : null;
  await act(async () =>
    root!.render(
      <SessionProvider session={session as never} refetchOnWindowFocus={false}>
        <QueryClientProvider client={queryClient}>
          <api.Provider client={api.createClient({ links: [link] })} queryClient={queryClient}>
            {node}
          </api.Provider>
        </QueryClientProvider>
      </SessionProvider>,
    ),
  );
  await settle();
  return host;
}

/** Close the page. localStorage stays, so mounting again is a reload. */
export async function unmount() {
  await act(async () => root?.unmount());
  client?.clear();
  root = undefined;
  document.body.innerHTML = "";
}

export async function resetDom() {
  await unmount();
  localStorage.clear();
  for (const k of Object.keys(server)) delete server[k];
  calls.length = 0;
}

const nameOf = (el: Element) => {
  const shown = el.cloneNode(true) as Element;
  shown.querySelectorAll("[aria-hidden=true]").forEach((e) => e.remove());
  return (el.getAttribute("aria-label") ?? shown.textContent ?? "").trim();
};

/** The first button (or tab, radio, switch) with this accessible name. */
export function button(name: string | RegExp, within: ParentNode = document): HTMLElement {
  const all = [...within.querySelectorAll<HTMLElement>("button, [role=radio], [role=switch], input[type=checkbox]")];
  const labelled = (el: HTMLElement) =>
    [nameOf(el), ...[...((el as HTMLInputElement).labels ?? [])].map((l) => l.textContent?.trim() ?? "")];
  const hit = all.find((el) => labelled(el).some((n) => (typeof name === "string" ? n === name : name.test(n))));
  if (!hit) throw new Error(`no button ${String(name)}; have: ${all.map(nameOf).join(" | ")}`);
  return hit;
}

export async function click(target: string | RegExp | HTMLElement, within?: ParentNode) {
  const el = typeof target === "string" || target instanceof RegExp ? button(target, within) : target;
  await act(async () => el.click());
  await settle();
}

/** The input whose <label> or aria-label is this text. */
export function field(label: string, within: ParentNode = document): HTMLInputElement {
  const all = [...within.querySelectorAll<HTMLInputElement>("input, select, textarea")];
  const hit = all.find(
    (el) => el.getAttribute("aria-label") === label || [...(el.labels ?? [])].some((l) => l.textContent?.trim() === label),
  );
  if (!hit) throw new Error(`no field ${label}`);
  return hit;
}

export async function type(target: string | HTMLInputElement, value: string, within?: ParentNode) {
  const el = typeof target === "string" ? field(target, within) : target;
  const proto = Object.getPrototypeOf(el) as object;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
  await settle();
}

export async function submit(el: Element) {
  await act(async () => {
    el.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
}

/** A promise settled by hand, for "while the request is in flight". */
export function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}
