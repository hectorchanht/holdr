#!/usr/bin/env node
// Workers Builds retry: the heal route for a Worker that Cloudflare Workers
// Builds deploys on push. The agent-board surface-paths watchdog dispatches
// .github/workflows/workers-builds-retry.yml (mode=retry) when the newest
// "Workers Builds" check on main failed; the workflow runs this file.
//
//   mode=check  read-only: token reaches the account, the Worker exists and
//               has a build trigger. Proves the heal route works, deploys nothing.
//   mode=retry  starts a new Workers Build of BRANCH (the repo's own build and
//               deploy commands, same gates as a push), waits for it, and
//               exits non-zero unless the build outcome is success.
//
// Env: CLOUDFLARE_API_TOKEN (Workers Scripts Read + Workers CI Read/Write),
//      CLOUDFLARE_ACCOUNT_ID (optional: falls back to the token's only account),
//      WORKER (script name), BRANCH (default main), MODE (check|retry).
// No dependencies: Node 22 fetch.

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

export async function run(env, { fetchImpl, log = console.log, wait } = {}) {
  const mode = env.MODE || "check";
  if (!["check", "retry"].includes(mode)) throw new Error(`MODE must be check or retry, got "${mode}"`);
  if (!env.CLOUDFLARE_API_TOKEN) throw new Error("CLOUDFLARE_API_TOKEN secret is missing: no heal route");
  if (!env.WORKER) throw new Error("WORKER is unset");
  const branch = env.BRANCH || "main";
  const cf = makeCf(env.CLOUDFLARE_API_TOKEN, fetchImpl);
  const account = await resolveAccount(cf, env.CLOUDFLARE_ACCOUNT_ID);
  const tag = await resolveTag(cf, account, env.WORKER);
  const trigger = await findTrigger(cf, account, tag, branch);
  log(`worker=${env.WORKER} tag=${tag} trigger=${trigger.trigger_uuid} (${trigger.trigger_name || "?"}) branch=${branch}`);
  // read access to the builds list proves the token carries Workers CI
  const { result: builds } = await cf("GET", `/accounts/${account}/builds/workers/${tag}/builds?per_page=1`);
  const last = builds && builds[0];
  log(`last build: ${last ? `${last.build_uuid} ${last.status}/${last.build_outcome} ${last.build_trigger_metadata?.commit_hash?.slice(0, 7) || ""}` : "none"}`);
  if (mode === "check") return { ok: true, mode, tag, trigger: trigger.trigger_uuid };
  const { result: build } = await cf("POST", `/accounts/${account}/builds/triggers/${trigger.trigger_uuid}/builds`, { branch });
  log(`started build ${build.build_uuid}`);
  const v = await (wait || waitBuild)(cf, account, build.build_uuid);
  log(`build ${build.build_uuid}: ${v.outcome}`);
  return { ok: !!v.ok, mode, tag, trigger: trigger.trigger_uuid, build: build.build_uuid, outcome: v.outcome };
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
