#!/usr/bin/env node
// Workers Builds retry: the heal route for a Worker that Cloudflare Workers
// Builds deploys on push. The agent-board surface-paths watchdog dispatches
// .github/workflows/workers-builds-retry.yml (mode=retry) when the newest
// "Workers Builds" check on main failed; the workflow runs this file.
//
//   mode=check  read-only: says which route is live and proves it can run.
//               Deploys nothing.
//   mode=retry  rebuilds BRANCH with Workers Builds (the repo's own build and
//               deploy commands, same gates as any push).
//
// Two routes, best first:
//   api   the Workers Builds API starts a build on the Worker's trigger and
//         this waits for it; a non-success outcome fails the run. Needs a
//         CLOUDFLARE_API_TOKEN carrying Workers CI Write.
//   push  fallback when no token carries Workers CI: an empty commit pushed
//         to BRANCH with the workflow's GITHUB_TOKEN. The Cloudflare GitHub
//         App sees the push and Workers Builds rebuilds; its check on the new
//         commit is the proof the watchdog reads next sweep.
//
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (optional), WORKER,
//      BRANCH (default main), MODE (check|retry). No dependencies: Node 22.

import { execFileSync } from "node:child_process";

const API = "https://api.cloudflare.com/client/v4";

export function makeCf(token, fetchImpl = globalThis.fetch) {
  return async function cf(method, path, body) {
    const res = await fetchImpl(API + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* non-JSON error body */
    }
    if (!res.ok || !json || json.success === false) {
      const errs = (json && json.errors ? json.errors.map((e) => `${e.code} ${e.message}`).join("; ") : "") || `HTTP ${res.status}`;
      throw new Error(`${method} ${path}: ${errs}`);
    }
    return json;
  };
}

export async function resolveAccount(cf, given) {
  if (given) return given;
  const { result } = await cf("GET", "/accounts?per_page=5");
  if (!result || result.length !== 1) throw new Error(`CLOUDFLARE_ACCOUNT_ID unset and the token reaches ${result ? result.length : 0} accounts; set the secret`);
  return result[0].id;
}

export async function resolveTag(cf, account, worker) {
  const { result } = await cf("GET", `/accounts/${account}/workers/scripts`);
  const s = (result || []).find((x) => x.id === worker);
  if (!s) throw new Error(`Worker "${worker}" not found in account ${account}`);
  if (!s.tag) throw new Error(`Worker "${worker}" has no script tag`);
  return s.tag;
}

export async function findTrigger(cf, account, tag, branch) {
  const { result } = await cf("GET", `/accounts/${account}/builds/workers/${tag}/triggers`);
  const live = (result || []).filter((t) => !t.deleted_on);
  if (!live.length) throw new Error(`Worker has no Workers Builds trigger: the heal route needs one (connect the repo in Workers Builds)`);
  // the production trigger: one whose branch filter covers BRANCH, else the first
  return live.find((t) => (t.branch_includes || []).includes(branch)) || live[0];
}

export function verdict(build) {
  if (!build || build.status !== "stopped") return { done: false };
  return { done: true, ok: build.build_outcome === "success", outcome: build.build_outcome };
}

export async function waitBuild(cf, account, uuid, { timeoutMs = 25 * 60e3, everyMs = 15e3, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  const end = now() + timeoutMs;
  for (;;) {
    const { result } = await cf("GET", `/accounts/${account}/builds/builds/${uuid}`);
    const v = verdict(result);
    if (v.done) return { ...v, build: result };
    if (now() > end) return { done: false, ok: false, outcome: `timeout (status ${result && result.status})`, build: result };
    await sleep(everyMs);
  }
}

// Cloudflare answers a token without the needed permission with an auth error
const AUTH = /\b(12006|10000|9109|10001)\b|Invalid token|Authentication error|Unauthorized/i;

async function apiRoute(env, branch, { fetchImpl, log }) {
  const cf = makeCf(env.CLOUDFLARE_API_TOKEN, fetchImpl);
  const account = await resolveAccount(cf, env.CLOUDFLARE_ACCOUNT_ID);
  const tag = await resolveTag(cf, account, env.WORKER);
  const trigger = await findTrigger(cf, account, tag, branch);
  log(`api route: worker=${env.WORKER} tag=${tag} trigger=${trigger.trigger_uuid} (${trigger.trigger_name || "?"}) branch=${branch}`);
  return { cf, account, tag, trigger };
}

export function gitShell(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function pushRebuild(branch, git = gitShell) {
  git(["config", "user.name", "github-actions[bot]"]);
  git(["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"]);
  git(["commit", "--allow-empty", "-m", "chore(heal): rebuild via Workers Builds [surface-paths watchdog]"]);
  try {
    git(["push", "origin", `HEAD:refs/heads/${branch}`]);
    return { pushed: git(["rev-parse", "HEAD"]) };
  } catch (e) {
    // main moved since checkout: that newer push already starts its own build
    if (/non-fast-forward|fetch first|rejected/i.test(String(e.stderr || e.message))) return { pushed: null, note: `${branch} moved; its newer push already rebuilds` };
    throw e;
  }
}

export async function run(env, { fetchImpl, log = console.log, wait, git = gitShell } = {}) {
  const mode = env.MODE || "check";
  if (!["check", "retry"].includes(mode)) throw new Error(`MODE must be check or retry, got "${mode}"`);
  if (!env.WORKER) throw new Error("WORKER is unset");
  const branch = env.BRANCH || "main";
  let api = null;
  if (env.CLOUDFLARE_API_TOKEN) {
    try {
      api = await apiRoute(env, branch, { fetchImpl, log });
      // reading the builds list proves the token carries Workers CI
      const { result: builds } = await api.cf("GET", `/accounts/${api.account}/builds/workers/${api.tag}/builds?per_page=1`);
      const last = builds && builds[0];
      log(`last build: ${last ? `${last.build_uuid} ${last.status}/${last.build_outcome}` : "none"}`);
    } catch (e) {
      if (!AUTH.test(e.message)) throw e; // a real fault (no trigger, unknown Worker) stays loud
      log(`api route unavailable (${e.message}); using the push route`);
      api = null;
    }
  } else log("no CLOUDFLARE_API_TOKEN; using the push route");

  if (!api) {
    // the push route needs a checkout of BRANCH the job may push to
    const head = git(["rev-parse", "HEAD"]);
    log(`push route: ${branch} at ${head.slice(0, 7)}`);
    if (mode === "check") return { ok: true, mode, route: "push", head };
    const r = pushRebuild(branch, git);
    log(r.pushed ? `pushed ${r.pushed.slice(0, 7)} to ${branch}` : r.note);
    return { ok: true, mode, route: "push", ...r };
  }
  if (mode === "check") return { ok: true, mode, route: "api", tag: api.tag, trigger: api.trigger.trigger_uuid };
  const { result: build } = await api.cf("POST", `/accounts/${api.account}/builds/triggers/${api.trigger.trigger_uuid}/builds`, { branch });
  log(`started build ${build.build_uuid}`);
  const v = await (wait || waitBuild)(api.cf, api.account, build.build_uuid);
  log(`build ${build.build_uuid}: ${v.outcome}`);
  return { ok: !!v.ok, mode, route: "api", tag: api.tag, trigger: api.trigger.trigger_uuid, build: build.build_uuid, outcome: v.outcome };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run(process.env).then(
    (r) => {
      console.log(JSON.stringify(r));
      process.exit(r.ok ? 0 : 1);
    },
    (e) => {
      console.error(`::error::${e.message}`);
      process.exit(1);
    },
  );
}
