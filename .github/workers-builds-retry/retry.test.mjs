// Seam test for the heal route: Cloudflare API shape in, verdict out.
// A broken route (no token, no trigger, failed build) must fail loudly.
import { describe, expect, it } from "vitest";
import { run, verdict } from "./retry.mjs";

const ACCT = "a1";
const TAG = "t".repeat(32);

function fakeCf({ triggers = [{ trigger_uuid: "u1", trigger_name: "prod", branch_includes: ["main"] }], outcome = "success", accounts = [{ id: ACCT }] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const path = url.replace("https://api.cloudflare.com/client/v4", "");
    calls.push(`${init.method} ${path}${init.body ? " " + init.body : ""}`);
    const ok = (result) => ({ ok: true, status: 200, json: async () => ({ success: true, result }) });
    if (path.startsWith("/accounts?")) return ok(accounts);
    if (path === `/accounts/${ACCT}/workers/scripts`) return ok([{ id: "other", tag: "x" }, { id: "holdr", tag: TAG }]);
    if (path === `/accounts/${ACCT}/builds/workers/${TAG}/triggers`) return ok(triggers);
    if (path.startsWith(`/accounts/${ACCT}/builds/workers/${TAG}/builds`)) return ok([{ build_uuid: "b0", status: "stopped", build_outcome: "fail" }]);
    if (path === `/accounts/${ACCT}/builds/triggers/u1/builds`) return ok({ build_uuid: "b1", status: "queued" });
    if (path === `/accounts/${ACCT}/builds/builds/b1`) return ok({ build_uuid: "b1", status: "stopped", build_outcome: outcome });
    return { ok: false, status: 404, json: async () => ({ success: false, errors: [{ code: 404, message: "no route " + path }] }) };
  };
  return { calls, fetchImpl };
}

const env = { CLOUDFLARE_API_TOKEN: "tok", WORKER: "holdr", MODE: "check" };
const quiet = () => {};

describe("workers-builds-retry", () => {
  it("check mode resolves account, tag and trigger and starts nothing", async () => {
    const f = fakeCf();
    const r = await run(env, { fetchImpl: f.fetchImpl, log: quiet });
    expect(r).toMatchObject({ ok: true, mode: "check", tag: TAG, trigger: "u1" });
    expect(f.calls.some((c) => c.startsWith("POST"))).toBe(false);
  });

  it("retry mode starts a build of main on the trigger and passes only on success", async () => {
    const f = fakeCf();
    const r = await run({ ...env, MODE: "retry", CLOUDFLARE_ACCOUNT_ID: ACCT }, { fetchImpl: f.fetchImpl, log: quiet });
    expect(r).toMatchObject({ ok: true, build: "b1", outcome: "success" });
    expect(f.calls).toContain(`POST /accounts/${ACCT}/builds/triggers/u1/builds {"branch":"main"}`);
  });

  it("a failed retry build is a failed run", async () => {
    const f = fakeCf({ outcome: "fail" });
    const r = await run({ ...env, MODE: "retry" }, { fetchImpl: f.fetchImpl, log: quiet });
    expect(r.ok).toBe(false);
  });

  it("no token, no trigger, or an ambiguous account fail loudly", async () => {
    await expect(run({ ...env, CLOUDFLARE_API_TOKEN: "" }, { log: quiet })).rejects.toThrow(/CLOUDFLARE_API_TOKEN/);
    await expect(run(env, { fetchImpl: fakeCf({ triggers: [] }).fetchImpl, log: quiet })).rejects.toThrow(/no Workers Builds trigger/);
    await expect(run(env, { fetchImpl: fakeCf({ accounts: [{ id: "a" }, { id: "b" }] }).fetchImpl, log: quiet })).rejects.toThrow(/CLOUDFLARE_ACCOUNT_ID/);
    await expect(run({ ...env, WORKER: "nope" }, { fetchImpl: fakeCf().fetchImpl, log: quiet })).rejects.toThrow(/not found/);
  });

  it("verdict waits for stopped", () => {
    expect(verdict({ status: "running" })).toEqual({ done: false });
    expect(verdict({ status: "stopped", build_outcome: "success" })).toMatchObject({ done: true, ok: true });
    expect(verdict({ status: "stopped", build_outcome: "cancelled" })).toMatchObject({ done: true, ok: false });
  });
});
