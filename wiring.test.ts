/**
 * Wiring that no unit test sees: a route or monitor can pass its own tests
 * while nothing in the deployed Worker ever starts it.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(path.resolve(__dirname, file), "utf8");
const wrangler = read("wrangler.jsonc");
const worker = read("custom-worker.ts");

describe("Worker config", () => {
  it("deploys the entry that has the cron handler, on a 15-minute trigger", () => {
    expect(wrangler).toContain('"main": "./custom-worker.ts"');
    expect(wrangler).toMatch(/"crons":\s*\["\*\/15 \* \* \* \*"\]/);
    expect(worker).toContain("async scheduled(");
  });

  it("binds D1 and AI under the names the code reads", () => {
    expect(wrangler).toMatch(/"binding":\s*"DB"/);
    expect(wrangler).toMatch(/"ai":\s*\{\s*"binding":\s*"AI"\s*\}/);
  });

  it("the cron pings an alert route that exists", () => {
    const routes = [...worker.matchAll(/\$\{base\}(\/api\/[\w/-]+)/g)].map((m) => m[1]);
    expect(routes).toHaveLength(1);
    const route = routes[0]!;
    expect(route).toBe("/api/alerts/check");
    expect(existsSync(path.resolve(__dirname, `src/app${route}/route.ts`))).toBe(true);
  });

  // A hit alert is switched off at once, so a second check route would find nothing.
  it("the one alert route sends both mail and push", () => {
    const route = read("src/app/api/alerts/check/route.ts");
    expect(route).toContain("sendEmail(");
    expect(route).toContain("sendPush(");
    expect(existsSync(path.resolve(__dirname, "src/app/api/alerts/push-check"))).toBe(false);
  });

  // The public key is derived from the VAPID_PRIVATE_KEY secret. A copy here
  // could differ from it, and a deploy writes this file's vars over the dashboard's.
  it("commits no VAPID key and no placeholder", () => {
    expect(wrangler).not.toMatch(/VAPID|REPLACE_WITH/);
  });
});

// KNOWN BUG: @sentry/nextjs 8 runs sentry.server.config.ts only from an
// instrumentation hook, and there is none, so server errors are not reported.
it.fails("server-side Sentry is started by an instrumentation hook", () => {
  const hook = ["src/instrumentation.ts", "instrumentation.ts"].find((f) => existsSync(path.resolve(__dirname, f)));
  expect(hook && read(hook)).toMatch(/sentry\.server\.config|@sentry\/nextjs/);
});
