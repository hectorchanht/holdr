/**
 * conv-676: a choice button is visible in both states and lives in one file.
 * Fails if a tone loses its border or a caller paints its own copy again.
 */
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChoiceButton, InfoButton, SourceChip } from "./buttons";

const html = (tone: "emerald" | "violet" | "sky" | "red", selected: boolean) =>
  renderToStaticMarkup(createElement(ChoiceButton, { tone, selected }, "x"));

describe("SourceChip", () => {
  it.each([true, false])("shown=%s: a bordered chip that says its state", (shown) => {
    const out = renderToStaticMarkup(createElement(SourceChip, { shown }, "IBKR"));
    expect(out).toMatch(/class="[^"]*\bborder [^"]*\bborder-zinc-/);
    expect(out).toContain(`aria-pressed="${shown}"`);
    expect(out.includes("opacity-50")).toBe(!shown);
  });
});

describe("InfoButton", () => {
  it("is a named, bordered dot with an icon", () => {
    const out = renderToStaticMarkup(createElement(InfoButton));
    expect(out).toContain('aria-label="What is this?"');
    expect(out).toMatch(/class="[^"]*\bborder border-zinc-/);
    expect(out).toContain("<svg");
  });
});

describe("the one button source", () => {
  it.each([
    ["source-chart", "<SourceChip"],
    ["ui", "<InfoButton"],
  ])("%s paints no <button> of its own", (file, tag) => {
    const src = readFileSync(new URL(`./${file}.tsx`, import.meta.url), "utf8");
    // a bare sort header (text and arrow) is fine; a border, fill or shadow of its own is not
    const painted = src.split("<button").slice(1).filter((t) => /className=.*[\s"`](border|bg-|shadow)/.test(t.split(/\n\s*>/)[0]!));
    expect(painted).toEqual([]);
    expect(src).toContain(tag);
  });
});

describe("ChoiceButton", () => {
  it.each(["emerald", "violet", "sky", "red"] as const)("%s: bordered, and says when picked", (tone) => {
    for (const selected of [true, false]) {
      const out = html(tone, selected);
      expect(out).toMatch(/class="[^"]*\bborder\b/);
      expect(out).toContain(`aria-pressed="${selected}"`);
    }
    expect(html(tone, true)).toContain(`border-${tone}-`);
    expect(html(tone, false)).not.toContain(`border-${tone}-`);
  });

  it("no caller keeps its own copy of a choice or floating button", () => {
    for (const file of ["ai-chat", "dashboard"]) {
      const src = readFileSync(new URL(`./${file}.tsx`, import.meta.url), "utf8");
      const painted = [...src.matchAll(/<button\b[\s\S]*?>/g)].filter((m) =>
        /rounded-(lg|full) border |fixed bottom-5/.test(m[0]),
      );
      expect(painted.map((m) => m[0])).toEqual([]);
      expect(src).toContain("<ChoiceButton");
    }
  });
});
