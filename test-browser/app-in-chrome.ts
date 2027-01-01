/**
 * Builds test-browser/main.tsx with Vite, serves it on localhost beside a real
 * tRPC server with fixed answers, and opens it in the installed Chrome (CI's
 * ubuntu runner ships one). No Chrome is a red test, never a skip.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { initTRPC } from "@trpc/server";
import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import { chromium, type Browser } from "playwright-core";
import superjson from "superjson";
import { build } from "vite";

const HERE = __dirname;
const TYPES: Record<string, string> = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html" };

const row = (symbol: string, marketValue: number | null) => ({
  id: `manual-${symbol}`, symbol, name: `${symbol} Inc`, source: "manual", ledger: "manual", brokerLabel: null,
  quantity: 10, avgCost: 90, costBasis: 900, price: marketValue && marketValue / 10, marketValue,
  dayPL: 5, dayChangePct: 1, totalPL: 100, totalPLPct: 11, weightPct: 50,
});
const txn = (id: string, symbol: string, source: string) => ({
  id, symbol, type: "BUY", quantity: 10, price: 90, fees: 1.5, note: "why", source, externalId: null,
  executedAt: new Date("2026-03-02T02:30:00Z"),
});
const day = (date: string, value: number) => ({ date, value, invested: 900, bySource: { manual: value } });

const t = initTRPC.create({ transformer: superjson });
const router = t.router({
  portfolio: t.router({
    summary: t.procedure.query(() => ({
      rows: [row("AAPL", 1000), row("GONE", null)],
      totals: {
        marketValue: 1000, costBasis: 1800, dayPL: 10, totalPL: 200, totalPLPct: 11, brokerMissingBasis: 0,
        byPlatform: [], holdingsCount: 2, pricedCount: 1,
      },
    })),
    transactions: t.procedure.query(() => [txn("t1", "AAPL", "manual"), txn("t2", "MSFT", "ibkr")]),
    equityCurve: t.procedure.query(() => ({
      source: "true",
      points: [day("2026-11-01", 900), day("2026-11-02", 950), day("2026-11-03", 1000)],
      missingSymbols: [{ symbol: "GONE", name: "Gone Inc" }],
      estimatedSymbols: [{ symbol: "OLD", name: null }],
    })),
  }),
});

export async function startApp() {
  const outDir = mkdtempSync(path.join(tmpdir(), "holdr-app-"));
  let server: Server | undefined;
  let browser: Browser | undefined;
  const stop = async () => {
    await browser?.close();
    server?.close();
    rmSync(outDir, { recursive: true, force: true });
  };
  try {
    await build({
      root: HERE,
      configFile: false,
      logLevel: "error",
      resolve: { alias: { "~": path.resolve(HERE, "../src") } },
      oxc: { jsx: { runtime: "automatic" } },
      define: { "process.env": { NODE_ENV: "production" } },
      build: { outDir, emptyOutDir: true },
    });
    const trpc = createHTTPHandler({ router });
    server = createServer((req, res) => {
      const { pathname } = new URL(req.url!, "http://x");
      if (pathname.startsWith("/api/trpc/")) {
        req.url = req.url!.slice("/api/trpc".length);
        return void trpc(req, res);
      }
      const asset = path.join(outDir, pathname);
      const file = path.extname(pathname) && existsSync(asset) ? asset : path.join(outDir, "index.html");
      res.setHeader("content-type", TYPES[path.extname(file)] ?? "application/octet-stream");
      res.end(readFileSync(file));
    });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    browser = await chromium.launch({ channel: "chrome" });
  } catch (e) {
    await stop();
    throw e;
  }
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const chrome = browser;

  /** A fresh visit; the page can reach only this server. */
  async function open({ width = 320, height = 844 } = {}) {
    const ctx = await chrome.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);
    await page.route((url) => url.origin !== origin, (r) => r.abort());
    await page.goto(origin);
    return page;
  }
  return { open, stop };
}
