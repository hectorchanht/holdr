/**
 * What a backup file may carry: UI settings only. Broker and exchange keys
 * live in the same localStorage, so the allowlist is all that keeps them out
 * of the downloaded file, and keeps an old file from writing them back.
 * Drives the real button handlers; the browser and tRPC are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const h = vi.hoisted(() => ({
  clicks: {} as Record<string, () => unknown>,
  refetch: vi.fn(),
  restore: vi.fn(),
}));

vi.mock("@astryxdesign/core", () => ({
  Button: (p: { label: string; onClick: () => unknown }) => {
    h.clicks[p.label] = p.onClick;
    return null;
  },
}));
vi.mock("~/app/_components/astryx-scope", () => ({
  AstryxScope: (p: { children: unknown }) => p.children,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    portfolio: {
      exportBackup: { useQuery: () => ({ isFetching: false, refetch: h.refetch }) },
      importBackup: { useMutation: () => ({ isPending: false, mutate: h.restore }) },
      clearSnapshots: { useMutation: () => ({ isPending: false, mutate: vi.fn() }) },
    },
  },
}));

import { BackupButtons } from "./backup";

const SETTINGS = { "holdr.currency": "HKD", "holdr.tablesort.holdings": "x" };
const PRIVATE = {
  "holdr.ibkr.creds": "SECRET-ibkr",
  "holdr.qt.refreshToken": "SECRET-qt",
  "holdr.binance.creds": "SECRET-binance",
  "holdr.ibkr.snapshot": "SECRET-positions",
  "holdr.ai-chat-history": "SECRET-chat",
  "other-app": "SECRET-other",
};

let store: Map<string, string>;
let onFile: (e: unknown) => void;
let blob: Blob | undefined;

beforeEach(() => {
  store = new Map();
  blob = undefined;
  h.restore.mockReset();
  h.refetch.mockReset().mockResolvedValue({ data: { version: 3, transactions: [] } });
  vi.stubGlobal("window", {
    localStorage: {
      get length() {
        return store.size;
      },
      key: (i: number) => [...store.keys()][i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    },
    confirm: vi.fn(() => true),
  });
  vi.stubGlobal("document", {
    createElement: () => ({ click: vi.fn(), remove: vi.fn() }),
    body: { appendChild: vi.fn() },
  });
  vi.stubGlobal("FileReader", class {
    result = "";
    onload = () => undefined;
    readAsText(text: string) {
      this.result = text;
      this.onload();
    }
  });
  vi.spyOn(URL, "createObjectURL").mockImplementation((b) => {
    blob = b as Blob;
    return "blob:x";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

  // The file input is a plain element: take its handler from the element tree.
  let tree: unknown;
  const Probe = () => (tree = BackupButtons()) as never;
  renderToStaticMarkup(createElement(Probe));
  // The buttons register their handlers when the tree above is rendered.
  onFile = findInput(tree)!;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type El = { type?: unknown; props?: { children?: unknown; onChange?: (e: unknown) => void } };
function findInput(node: unknown): ((e: unknown) => void) | undefined {
  if (Array.isArray(node)) return node.map(findInput).find(Boolean);
  const el = node as El | null;
  if (!el || typeof el !== "object") return undefined;
  return el.type === "input" ? el.props?.onChange : findInput(el.props?.children);
}
const importFile = (data: unknown) =>
  onFile({ target: { files: [typeof data === "string" ? data : JSON.stringify(data)] } });

describe("export", () => {
  it("carries settings and never a key, snapshot or chat", async () => {
    for (const [k, v] of Object.entries({ ...SETTINGS, ...PRIVATE })) store.set(k, v);
    await h.clicks["Export backup"]!();
    const text = await blob!.text();
    expect(JSON.parse(text)).toEqual({ version: 3, transactions: [], clientPrefs: SETTINGS });
    expect(text).not.toContain("SECRET");
  });

  // KNOWN BUG: the AI chat settings entry is on the allowlist, and the user's
  // own AI provider key is stored inside it, so it lands in the file as text.
  it.fails("leaves out the AI provider key", async () => {
    store.set("holdr.ai-chat-settings", JSON.stringify({ provider: "openai", apiKey: "SECRET-ai" }));
    await h.clicks["Export backup"]!();
    expect(await blob!.text()).not.toContain("SECRET-ai");
  });

  // KNOWN BUG: goals are typed in by hand and exist only in this browser, so
  // nothing can bring them back after a restore.
  it.fails("includes financial-freedom goals", async () => {
    store.set("holdr.fi-goals.v1", "[]");
    await h.clicks["Export backup"]!();
    expect(await blob!.text()).toContain("holdr.fi-goals.v1");
  });

  it("a failed export downloads nothing", async () => {
    h.refetch.mockResolvedValue({ error: new Error("down") });
    await h.clicks["Export backup"]!();
    expect(blob).toBeUndefined();
  });
});

describe("import", () => {
  const file = { version: 2, transactions: [{ symbol: "AAPL" }], clientPrefs: { ...SETTINGS, ...PRIVATE } };

  it("restores settings but refuses keys an old file still carries", () => {
    importFile(file);
    expect(Object.fromEntries(store)).toEqual(SETTINGS);
    expect(h.restore).toHaveBeenCalledWith({ version: 2, transactions: file.transactions, priceAlerts: undefined });
  });

  it("changes nothing when the user declines", () => {
    vi.mocked(window.confirm).mockReturnValue(false);
    importFile(file);
    expect(store.size).toBe(0);
    expect(h.restore).not.toHaveBeenCalled();
  });

  it.each(["not json", { version: 9, transactions: [] }, { version: 3 }])("rejects %j before asking", (data) => {
    importFile(data);
    expect(window.confirm).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
  });
});
