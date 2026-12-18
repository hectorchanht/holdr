/**
 * Dawn T28 seam test: every async button in backup.tsx shows a spinner in
 * place + busy (aria-busy, clicks blocked) and the bottom-edge bar while its
 * request is in flight. Fails if a pending flag stops reaching the button.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

const state = { fetching: false, importing: false, resetting: false };

vi.mock("~/trpc/react", () => ({
  api: {
    portfolio: {
      exportBackup: {
        useQuery: () => ({ isFetching: state.fetching, refetch: vi.fn() }),
      },
      importBackup: {
        useMutation: () => ({ isPending: state.importing, mutate: vi.fn() }),
      },
      clearSnapshots: {
        useMutation: () => ({ isPending: state.resetting, mutate: vi.fn() }),
      },
    },
  },
}));

const { BackupButtons } = await import("./backup");
const { BusyBar } = await import("./busy-bar");

/** The <button> tag carrying the given aria-label. */
function buttonTag(html: string, label: string): string {
  const at = html.indexOf(`aria-label="${label}"`);
  expect(at, `button ${label} rendered`).toBeGreaterThan(-1);
  const start = html.lastIndexOf("<button", at);
  return html.slice(start, html.indexOf(">", at) + 1);
}

describe("T28 slow buttons — backup", () => {
  beforeEach(() => {
    state.fetching = state.importing = state.resetting = false;
  });

  it("idle: no button is busy and no bar runs", () => {
    const html = renderToStaticMarkup(createElement(BackupButtons));
    for (const l of ["Export backup", "Import backup", "Reset snapshots"]) {
      expect(buttonTag(html, l)).not.toContain("aria-busy");
    }
    expect(html).not.toContain('data-testid="busy-bar"');
  });

  it.each([
    ["fetching", "Export backup"],
    ["importing", "Import backup"],
    ["resetting", "Reset snapshots"],
  ] as const)("%s → %s busy + disabled + bar", (flag, label) => {
    state[flag] = true;
    const html = renderToStaticMarkup(createElement(BackupButtons));
    const tag = buttonTag(html, label);
    expect(tag).toContain('aria-busy="true"');
    expect(tag).toContain('aria-disabled="true"');
    expect(html.match(/data-testid="busy-bar"/g)).toHaveLength(1);
  });
});

describe("BusyBar", () => {
  it("renders the bar only while busy", () => {
    const off = renderToStaticMarkup(
      createElement(BusyBar, { busy: false }, "x"),
    );
    const on = renderToStaticMarkup(createElement(BusyBar, { busy: true }, "x"));
    expect(off).not.toContain("busy-bar");
    expect(on).toContain('data-testid="busy-bar"');
    expect(on).toContain("holdr-busy-bar");
  });
});
