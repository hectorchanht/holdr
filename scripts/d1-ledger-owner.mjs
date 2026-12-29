#!/usr/bin/env node
// Trade-log owner D1 checks (todo holdr-public-trades-no-signin-2026-12-29). Same
// interface as the other d1-*.mjs scripts so holdr-d1-migrate runs any of them:
//
//   node scripts/d1-ledger-owner.mjs pre  --local|--remote  > pre.json
//   node scripts/d1-ledger-owner.mjs post --local|--remote --pre pre.json
//
// Annotations are COUNTS ONLY (public repo). The money totals that prove no row
// was altered go to stdout alone, which the workflow keeps in a runner file.
// pre exits 1 when the owner cannot be told; post exits 1 when a row was dropped,
// altered, left without an owner or given to more than one.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const DB = "stonk-go-db";
const [cmd, ...rest] = process.argv.slice(2);
const where = rest.includes("--remote") ? "--remote" : "--local";
const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : null; };

// Every query here only reads, so one that fails in transit is safe to repeat.
function q(sql) {
  try { return read(sql); } catch { return read(sql); }
}
function read(sql) {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", DB, where, "--json", "--command", sql], {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 << 20,
  });
  const parsed = JSON.parse(out);
  return (Array.isArray(parsed) ? parsed[0] : parsed).results ?? [];
}
const row = (sql) => q(sql)[0] ?? {};
const notice = (msg) => console.error(`::notice title=d1-ledger-owner ${cmd} ${where}::${msg}`);
const stop = (msg) => { console.error(`::error title=d1-ledger-owner::${msg}`); process.exit(1); };

const LOG = { Transaction: `"quantity" * "price" + "fees"`, DeletedTransaction: `"quantity" * "price"`, Holding: `"quantity" * "avgCost"`, PortfolioSnapshot: `"marketValue"` };
const BROKER = ["BrokerPosition", "BrokerTrade", "BrokerCashFlow"];

function snapshot() {
  const migrated = q(`PRAGMA table_info("Transaction")`).some((c) => c.name === "userId");
  const counts = {}, sums = {}, owners = {};
  for (const [t, sum] of Object.entries(LOG)) {
    const r = row(`SELECT COUNT(*) n, TOTAL(${sum}) s FROM "${t}"`);
    counts[t] = r.n;
    sums[t] = r.s;
    if (migrated) owners[t] = row(`SELECT COUNT(DISTINCT "userId") n FROM "${t}" WHERE "userId" IN (SELECT "id" FROM "User")`).n;
  }
  const bare = {};
  for (const t of BROKER) {
    counts[t] = row(`SELECT COUNT(*) n FROM "${t}"`).n;
    bare[t] = row(`SELECT COUNT(*) n FROM "${t}" WHERE "broker" = 'ibkr' AND "accountId" NOT LIKE 'ibkr:%'`).n;
  }
  const ibkrUsers = row(`SELECT COUNT(*) n FROM (SELECT "userId" FROM "BrokerBackfill" UNION SELECT "userId" FROM "BrokerCredential" WHERE instr("userId", ':') = 0)`).n;
  // Is the person taking the log over the one who writes this repo? The author's
  // address is already public in the commit; only yes/no leaves this script.
  const author = execFileSync("git", ["log", "-1", "--format=%ae"], { encoding: "utf8" }).trim().replaceAll("'", "''");
  const owner = migrated
    ? `SELECT "userId" FROM "Transaction"`
    : `SELECT "userId" FROM "BrokerBackfill" UNION SELECT "userId" FROM "BrokerCredential" WHERE instr("userId", ':') = 0`;
  const ownerIsAuthor = row(`SELECT COUNT(*) n FROM "User" WHERE lower("email") = lower('${author}') AND "id" IN (${owner})`).n === 1;
  const bareQuestrade = row(`SELECT COUNT(*) n FROM "BrokerPosition" WHERE "broker" = 'questrade' AND "accountId" NOT LIKE 'questrade:%:%'`).n;
  const soleAccount = row(`SELECT COUNT(*) = 1 n FROM "User"`).n === 1;
  return { migrated, counts, owners, bare, ibkrUsers, ownerIsAuthor, bareQuestrade, soleAccount, sums };
}
const show = ({ sums: _private, ...s }) => JSON.stringify(s);

if (cmd === "pre") {
  const s = snapshot();
  notice(show(s));
  console.log(JSON.stringify(s));
  const rows = Object.keys(LOG).some((t) => s.counts[t] > 0);
  if (!s.migrated && rows && s.ibkrUsers !== 1 && !s.soleAccount) {
    stop(`cannot tell whose log this is: ${s.ibkrUsers} users synced IBKR`);
  }
} else if (cmd === "post") {
  const pre = JSON.parse(readFileSync(opt("--pre"), "utf8"));
  const s = snapshot();
  const fail = [];
  if (!s.migrated) fail.push("Transaction.userId missing");
  for (const t of Object.keys(s.counts)) if (s.counts[t] !== pre.counts[t]) fail.push(`${t} rows ${pre.counts[t]} -> ${s.counts[t]}`);
  for (const t of Object.keys(LOG)) {
    if (Math.abs(s.sums[t] - pre.sums[t]) > 1e-6 * Math.max(1, Math.abs(pre.sums[t]))) fail.push(`${t} total changed`);
    if (s.counts[t] > 0 && s.owners[t] !== 1) fail.push(`${t} has ${s.owners[t]} owners`);
  }
  for (const t of BROKER) if (s.bare[t]) fail.push(`${t}: ${s.bare[t]} IBKR rows without an owner`);
  notice(JSON.stringify({ ...JSON.parse(show(s)), fail }));
  console.log(JSON.stringify(s));
  if (fail.length) stop(fail.join("; "));
} else {
  console.error("usage: d1-ledger-owner.mjs pre|post --local|--remote [--pre f]");
  process.exit(2);
}
