// @vitest-environment jsdom
/**
 * Dawn T42 seam test (conv-696): every popup is placed by the one Floating UI
 * helper, next to its trigger and inside a 320px phone. jsdom has no layout,
 * so the boxes below are the layout; the components and the engine are real.
 */
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Move = (param: unknown) => void;
const chart = vi.hoisted(() => ({
  move: null as Move | null,
  series: [] as object[],
}));

vi.mock("lightweight-charts", () => ({
  AreaSeries: {},
  LineSeries: {},
  ColorType: { Solid: "solid" },
  CrosshairMode: { Normal: 0 },
  LineStyle: { Dashed: 2 },
  createChart: () => ({
    addSeries: () => {
      const s = {
        applyOptions: vi.fn(),
        setData: vi.fn(),
        createPriceLine: vi.fn(),
      };
      chart.series.push(s);
      return s;
    },
    removeSeries: vi.fn(),
    applyOptions: vi.fn(),
    remove: vi.fn(),
    subscribeCrosshairMove: (cb: Move) => {
      chart.move = cb;
    },
    timeScale: () => ({ fitContent: vi.fn() }),
  }),
}));

const { EquityChart } = await import("./equity-chart");
const { InvestedValueChart } = await import("./invested-chart");
const { ReturnChart } = await import("./return-chart");
const { SourceStackChart } = await import("./source-chart");
const { InfoTip } = await import("./ui");

const VIEW = { width: 320, height: 640 };
const HOST = { x: 24, y: 100, width: 272, height: 240 };
const CHART_TIP = { width: 160, height: 60 };
const INFO_TIP = { width: 240, height: 80 };
const TRIGGER = { width: 16, height: 16 };
let trigger = { x: 0, y: 0 };

const isTip = (el: Element) => el.classList.contains("shadow-xl");

/** The rendered popup's corner in viewport px, from its inline style. */
function corner(tip: HTMLElement): { x: number; y: number } {
  const t = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(tip.style.transform);
  const x = parseFloat(tip.style.left) + (t ? Number(t[1]) : 0);
  const y = parseFloat(tip.style.top) + (t ? Number(t[2]) : 0);
  // An absolute popup counts from the chart box, a fixed one from the view.
  const origin = tip.style.position === "fixed" ? { x: 0, y: 0 } : HOST;
  return { x: x + origin.x, y: y + origin.y };
}

function box(el: Element): DOMRect {
  if (isTip(el)) {
    const size = el.tagName === "SPAN" ? INFO_TIP : CHART_TIP;
    return new DOMRect(0, 0, size.width, size.height);
  }
  if (el.classList.contains("h-[240px]"))
    return new DOMRect(HOST.x, HOST.y, HOST.width, HOST.height);
  if (el === document.documentElement || el === document.body)
    return new DOMRect(0, 0, VIEW.width, VIEW.height);
  return new DOMRect(trigger.x, trigger.y, TRIGGER.width, TRIGGER.height);
}

let root: Root;
const stubbed: Array<[object, string, PropertyDescriptor | undefined]> = [];
function stub(proto: object, key: string, read: (el: Element) => unknown) {
  stubbed.push([proto, key, Object.getOwnPropertyDescriptor(proto, key)]);
  Object.defineProperty(proto, key, {
    configurable: true,
    get(this: Element) {
      return read(this);
    },
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  class Observer {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  }
  vi.stubGlobal("ResizeObserver", Observer);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("innerWidth", VIEW.width);
  vi.stubGlobal("innerHeight", VIEW.height);
  stub(Element.prototype, "getBoundingClientRect", (el) => () => box(el));
  for (const side of ["Width", "Height"] as const) {
    const key = side === "Width" ? "width" : "height";
    stub(Element.prototype, `client${side}`, (el) => box(el)[key]);
    stub(HTMLElement.prototype, `offset${side}`, (el) => box(el)[key]);
  }
  chart.move = null;
  chart.series = [];
  const mount = document.body.appendChild(document.createElement("div"));
  root = createRoot(mount);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  for (const [proto, key, before] of stubbed.splice(0).reverse()) {
    if (before) Object.defineProperty(proto, key, before);
    else Reflect.deleteProperty(proto, key);
  }
  vi.unstubAllGlobals();
});

const render = (el: ReactElement) => act(async () => root.render(el));
const tipEl = () => document.querySelector<HTMLElement>(".shadow-xl");
const shown = (tip: HTMLElement) =>
  tip.style.display !== "none" &&
  (tip.style.display !== "" || !tip.classList.contains("hidden"));

const points = [
  { date: "2026-12-01", value: 10, invested: 8 },
  { date: "2026-12-02", value: 12, invested: 9 },
];
const money = (v: number) => `$${v}`;
const charts: Array<[string, () => ReactElement]> = [
  ["equity", () => createElement(EquityChart, { points, formatMoney: money })],
  [
    "invested",
    () => createElement(InvestedValueChart, { points, formatMoney: money }),
  ],
  ["return", () => createElement(ReturnChart, { points })],
  [
    "source",
    () =>
      createElement(SourceStackChart, {
        formatMoney: money,
        layers: [{ key: "ibkr", label: "IBKR", color: "#34d399", points }],
      }),
  ],
];

const hover = (x: number, y: number) =>
  act(async () =>
    chart.move!({
      point: { x, y },
      time: { year: 2026, month: 12, day: 2 },
      seriesData: new Map(chart.series.map((s) => [s, { value: 12 }])),
    }),
  );

describe.each(charts)("T42 %s chart tooltip", (_name, el) => {
  it("sits 12px up and right of the pointer when there is room", async () => {
    await render(el());
    await hover(40, 150);
    const tip = tipEl()!;
    expect(shown(tip)).toBe(true);
    expect(tip.textContent).toContain("2026-12-02");
    expect(corner(tip)).toEqual({
      x: HOST.x + 40 + 12,
      y: HOST.y + 150 - 12 - CHART_TIP.height,
    });
  });

  it("flips to the left of the pointer near the right edge", async () => {
    await render(el());
    await hover(260, 150);
    expect(corner(tipEl()!).x).toBe(HOST.x + 260 - 12 - CHART_TIP.width);
  });

  it.each([
    [130, 150],
    [150, 5],
    [5, 5],
    [270, 235],
  ])("stays inside the chart with the pointer at %i,%i", async (x, y) => {
    await render(el());
    await hover(x, y);
    const at = corner(tipEl()!);
    expect(at.x).toBeGreaterThanOrEqual(HOST.x);
    expect(at.x + CHART_TIP.width).toBeLessThanOrEqual(HOST.x + HOST.width);
    expect(at.y).toBeGreaterThanOrEqual(HOST.y);
    expect(at.y + CHART_TIP.height).toBeLessThanOrEqual(HOST.y + HOST.height);
  });

  it("follows the pointer, then hides when it leaves", async () => {
    await render(el());
    await hover(20, 150);
    const first = corner(tipEl()!);
    await hover(50, 170);
    const second = corner(tipEl()!);
    expect(second).toEqual({ x: first.x + 30, y: first.y + 20 });
    await act(async () => chart.move!({ seriesData: new Map() }));
    expect(shown(tipEl()!)).toBe(false);
  });
});

describe("T42 InfoTip", () => {
  const open = async (at: { x: number; y: number }) => {
    trigger = at;
    await render(createElement(InfoTip, { text: "why" }));
    expect(tipEl()).toBeNull();
    await act(async () => document.querySelector("button")!.focus());
    return corner(tipEl()!);
  };

  it("opens 6px under its trigger, centred", async () => {
    expect(await open({ x: 152, y: 200 })).toEqual({ x: 40, y: 222 });
  });

  it.each([2, 300])("stays 8px inside the view, trigger at x=%i", async (x) => {
    const at = await open({ x, y: 200 });
    expect(at.x).toBeGreaterThanOrEqual(8);
    expect(at.x + INFO_TIP.width).toBeLessThanOrEqual(VIEW.width - 8);
    expect(at.y).toBe(222);
  });

  it("opens above its trigger at the bottom of the view", async () => {
    const at = await open({ x: 152, y: 610 });
    expect(at.y).toBe(610 - 6 - INFO_TIP.height);
  });

  it("closes on blur", async () => {
    await open({ x: 152, y: 200 });
    await act(async () => document.querySelector("button")!.blur());
    expect(tipEl()).toBeNull();
  });
});
