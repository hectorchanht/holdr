// Seam: holdr wears the ONE shared Dawn chrome (lib/dawn-chrome v1).
// `node scripts/dawn-chrome.mjs check` covers drift from the component; these fail
// if the app stops rendering a region, loses a slot, or hand-rolls chrome again.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { FOOTER, HEADER, STYLE, region } from "./dawn-chrome-regions";

const src = (p: string) => readFileSync(path.resolve(__dirname, "..", "..", p), "utf8");

describe("dawn chrome", () => {
  it("ships all three regions with their markers (checkable in the SSR HTML)", () => {
    for (const [name, html] of [["style", STYLE], ["header", HEADER], ["footer", FOOTER]] as const) {
      expect(html.startsWith(`<!--dawn-chrome:${name}-->`)).toBe(true);
      expect(html.endsWith(`<!--/dawn-chrome:${name}-->`)).toBe(true);
      expect(html).toContain(`data-dawn-chrome="${name}"`);
    }
    expect(HEADER).toContain('data-dawn-slot="actions"');
    for (const href of ["https://dawnstudio.app/", "https://dawnstudio.app/apps", "https://dawnstudio.app/privacy"])
      expect(FOOTER).toContain(`href="${href}"`);
  });

  it("a missing region fails loudly, never renders nothing", () => {
    expect(() => region("<!--dawn-chrome:header--><!--/dawn-chrome:header-->", "footer")).toThrow(/footer region missing/);
    expect(() => region("<!--dawn-chrome:footer--><!--/dawn-chrome:footer-->", "footer")).toThrow(/footer region missing/);
  });

  it("layout, dashboard and page mount the shared chrome; no hand-rolled header/footer", () => {
    expect(src("app/layout.tsx")).toMatch(/<DawnStyle \/>/);
    expect(src("app/page.tsx")).toMatch(/<DawnFooter \/>/);
    const dash = src("app/_components/dashboard.tsx");
    expect(dash).toMatch(/<DawnHeader\b/);
    expect(dash).not.toMatch(/<(header|footer)\b/);
  });

  it("keeps the __html objects stable (React 19 re-assigns innerHTML on a new object and would wipe the actions portal)", () => {
    expect(src("app/_components/dawn-chrome.tsx")).not.toMatch(/\{\{\s*__html:/);
  });
});
