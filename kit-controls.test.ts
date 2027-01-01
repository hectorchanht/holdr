/**
 * Dialogs and tabs come from the kit (@astryxdesign/core), never hand-made. The
 * old sheets were a <div role="dialog">: Tab walked out into the dimmed page
 * and closing dropped the focus; the old tabs ignored the arrow keys (WAI-ARIA
 * APG modal dialog and tabs). Drives the real dashboard in Chrome.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { Locator, Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";

import { startApp } from "./test-browser/app-in-chrome";

let app: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => {
  app = await startApp();
}, 90_000);
afterAll(() => app?.stop());

const SRC = path.resolve(__dirname, "src");
const visible = (page: Page, name: string) => page.locator(`button[aria-label="${name}"]:visible`).first();
const isFocused = (l: Locator) => l.evaluate((e) => e === document.activeElement);

const SHEETS: [name: string, opener: (page: Page) => Promise<Locator>][] = [
  ["Positions without a price", async (page) => page.getByRole("button", { name: "1 no price" })],
  ["Choose holdings columns", async (page) => visible(page, "Choose columns")],
  ["Symbols without price history", async (page) => page.getByRole("button", { name: /lacks price history/ })],
  ["Clear manual data", async (page) => {
    await page.getByRole("button", { name: "Manual holdings" }).click();
    return visible(page, "Clear manual holdings");
  }],
  ["Edit trade AAPL", async (page) => {
    await visible(page, "Review AAPL trades").click();
    return visible(page, "Edit trade t1");
  }],
];

it("src has no hand-made dialog or tab markup", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx") && !f.includes("test"));
  expect(files.length).toBeGreaterThan(30);
  const bad = files.filter((f) =>
    /<dialog\b|<(?!TabList\b)\w+(?=[^<>]*\srole=["'{]+(dialog|alertdialog|tablist|tab)\b)/.test(readFileSync(path.join(SRC, f), "utf8")),
  );
  expect(bad).toEqual([]);
});

it.each(SHEETS)("sheet %s holds the focus, closes three ways and fits a small phone", async (name, opener) => {
  const page = await app.open();
  const from = await opener(page);
  const sheet = page.getByRole("dialog", { name });
  const holdsFocus = () => sheet.evaluate((e) => e.contains(document.activeElement));

  // The app pins its dark look, so a light device must get the same sheet.
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    await from.click();
    await sheet.waitFor();
    expect(await holdsFocus()).toBe(true);
    const look = await sheet.evaluate((e) => {
      const s = getComputedStyle(e);
      const b = e.getBoundingClientRect();
      return {
        paint: [s.backgroundColor, s.color, s.fontFamily === getComputedStyle(document.body).fontFamily],
        edges: [b.left, b.right, b.bottom].map(Math.round),
        cut: [...e.querySelectorAll("button, input, p")].filter((c) => c.getBoundingClientRect().right > innerWidth).length,
      };
    });
    expect(look).toEqual({ paint: ["rgb(24, 24, 27)", "rgb(244, 244, 245)", true], edges: [0, 320, 844], cut: 0 });
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    expect(await isFocused(from)).toBe(true);
  }

  await from.click();
  await sheet.click({ position: { x: 8, y: 8 } });
  expect(await sheet.isVisible()).toBe(true);
  await page.mouse.click(160, 30);
  await sheet.waitFor({ state: "detached" });
  await from.click();
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press(i < 14 ? "Tab" : "Shift+Tab");
    expect(await holdsFocus(), `Tab ${i + 1} left the sheet`).toBe(true);
  }
  await sheet.getByRole("button", { name: /^Close/ }).click();
  await sheet.waitFor({ state: "detached" });

  await page.setViewportSize({ width: 320, height: 420 });
  await from.click();
  const last = sheet.locator(":is(p, button, span):visible").last();
  await last.scrollIntoViewIfNeeded();
  const [box, end] = [(await sheet.boundingBox())!, (await last.boundingBox())!];
  expect(box.y).toBeGreaterThan(0);
  expect(end.y + end.height).toBeLessThanOrEqual(box.y + box.height + 0.5);
  await page.context().close();
}, 60_000);

it.each([
  ["Transaction source", ["Manual · 1", "IBKR · 1"]],
  ["Stock broker", ["Interactive Brokers", "Questrade", "Futu 富途", "Longbridge 長橋", "Webull"]],
])("tabs %s: one Tab stop; arrows, Home and End move; Enter shows the panel it names", async (name, labels) => {
  const page = await app.open();
  const list = page.getByRole("tablist", { name });
  const tab = (label: string) => list.getByRole("tab", { name: label });
  await tab(labels[0]!).click();
  expect(await list.locator('[role="tab"][tabindex="0"]').count()).toBe(1);
  for (const label of labels.slice(1)) {
    await page.keyboard.press("ArrowRight");
    expect(await isFocused(tab(label)), label).toBe(true);
    const [t, l] = [(await tab(label).boundingBox())!, (await list.boundingBox())!];
    expect(t.x >= l.x - 1 && t.x + t.width <= l.x + l.width + 1, `${label} is out of sight`).toBe(true);
  }
  await page.keyboard.press("Home");
  expect(await isFocused(tab(labels[0]!))).toBe(true);
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  const last = tab(labels.at(-1)!);
  expect(await last.getAttribute("aria-selected")).toBe("true");
  const panel = page.locator(`[id="${await last.getAttribute("aria-controls")}"]`);
  expect([await panel.getAttribute("role"), await panel.isVisible()]).toEqual(["tabpanel", true]);
  await page.context().close();
}, 60_000);

it("a changed accent reaches the controls in a sheet", async () => {
  const page = await app.open();
  await page.addStyleTag({ content: ".astryx-scope { --color-accent: rgb(120, 160, 255) !important }" });
  await visible(page, "Choose columns").click();
  await page.waitForFunction(() =>
    [...document.querySelectorAll("dialog *")].some((e) => getComputedStyle(e).backgroundColor === "rgb(120, 160, 255)"),
  );
  await page.context().close();
}, 30_000);
