#!/usr/bin/env node
// Platform-separation D1 checks (todo holdr-platform-separation-unblend-2026-12-19).
// Runs read-only queries through wrangler against the local D1 copy or the remote
// database and prints COUNTS ONLY (this repo is public: no symbols, no amounts).
//
//   node scripts/d1-platform-separation.mjs pre  --local|--remote  > pre.json
//   node scripts/d1-platform-separation.mjs post --local|--remote --pre pre.json
//   node scripts/d1-platform-separation.mjs migrated --remote   (exit 0 yes, 3 no)
//
// post exits 1 when the migration dropped a row, left a platform blank, or a
// Holding row still has no single platform (gate R2).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const DB = "stonk-go-db";
const [cmd, ...rest] = process.argv.slice(2);
const where = rest.includes("--remote") ? "--remote" : "--local";
const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : null; };

function q(sql) {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", DB, where, "--json", "--command", sql], {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 << 20,
  });
  const parsed = JSON.parse(out);
  return (Array.isArray(parsed) ? parsed[0] : parsed).results ?? [];
}
const one = (sql) => Object.values(q(sql)[0] ?? { v: null })[0];
const hasCol = (table, col) => q(`PRAGMA table_info("${table}")`).some((c) => c.name === col);
const notice = (msg) => console.error(`::notice title=d1-platform-separation ${cmd} ${where}::${msg}`);

const TABLES = ["Transaction", "DeletedTransaction", "BrokerPosition", "BrokerTrade", "BrokerCashFlow", "BrokerCashFlowHistory"];

// Average-cost walk per (source, symbol): groups whose running quantity ever goes
// below zero would make recomputeHolding(source, symbol) throw "Cannot sell".
const OVERSELL = `WITH RECURSIVE ordered AS (
  SELECT "source","symbol","type","quantity",
         ROW_NUMBER() OVER (PARTITION BY "source","symbol" ORDER BY "executedAt","externalId","id") rn
  FROM "Transaction"),
walk("source","symbol",rn,q,neg) AS (
  SELECT DISTINCT "source","symbol",0,0.0,0 FROM ordered
  UNION ALL
  SELECT w."source",w."symbol",o.rn,
         CASE WHEN o."type"='BUY' THEN w.q+o."quantity" ELSE w.q-o."quantity" END,
         CASE WHEN o."type"<>'BUY' AND o."quantity">w.q+1e-9 THEN 1 ELSE w.neg END
  FROM walk w JOIN ordered o ON o."source"=w."source" AND o."symbol"=w."symbol" AND o.rn=w.rn+1)
SELECT COUNT(*) n FROM (SELECT "source","symbol" FROM walk GROUP BY "source","symbol" HAVING MAX(neg)=1)`;

function snapshot() {
  const s = { counts: {}, migrated: hasCol("BrokerPosition", "broker") };
  for (const t of TABLES) s.counts[t] = Number(one(`SELECT COUNT(*) n FROM "${t}"`));
  s.counts.HoldingActive = Number(one(`SELECT COUNT(*) n FROM "Holding" WHERE "deletedAt" IS NULL`));
  s.sources = q(`SELECT "source", COUNT(*) n FROM "Transaction" GROUP BY "source" ORDER BY "source"`);
  s.mixedSymbols = Number(one(`SELECT COUNT(*) n FROM (SELECT "symbol" FROM "Transaction" GROUP BY "symbol" HAVING COUNT(DISTINCT "source") > 1)`));
  s.perSourceOversellGroups = Number(one(OVERSELL));
  s.brokerPrefixes = q(`SELECT CASE WHEN instr("accountId", ':') > 0 THEN substr("accountId", 1, instr("accountId", ':') - 1) ELSE '(bare)' END p, COUNT(*) n FROM "BrokerPosition" GROUP BY p ORDER BY p`);
  return s;
}

if (cmd === "migrated") {
  process.exit(hasCol("BrokerPosition", "broker") ? 0 : 3);
} else if (cmd === "pre") {
  const s = snapshot();
  notice(JSON.stringify(s));
  console.log(JSON.stringify(s));
} else if (cmd === "post") {
  const pre = JSON.parse(readFileSync(opt("--pre"), "utf8"));
  const s = snapshot();
  const fail = [];
  if (!s.migrated) fail.push("BrokerPosition.broker missing");
  for (const t of TABLES) if (s.counts[t] !== pre.counts[t]) fail.push(`${t} rows ${pre.counts[t]} -> ${s.counts[t]}`);
  for (const [t, c] of [["Transaction", "source"], ["DeletedTransaction", "source"], ["Holding", "source"], ["BrokerPosition", "broker"], ["BrokerTrade", "broker"], ["BrokerCashFlow", "broker"]]) {
    const n = Number(one(`SELECT COUNT(*) n FROM "${t}" WHERE "${c}" IS NULL OR TRIM("${c}") = ''`));
    if (n) fail.push(`${t}.${c} blank on ${n} rows`);
  }
  // R2: a Holding row must map to Transaction rows of exactly its own platform.
  s.holdingWithoutLog = Number(one(`SELECT COUNT(*) n FROM "Holding" h WHERE NOT EXISTS (SELECT 1 FROM "Transaction" t WHERE t."source"=h."source" AND t."symbol"=h."symbol")`));
  if (s.holdingWithoutLog) fail.push(`${s.holdingWithoutLog} Holding rows have no log rows of their platform`);
  s.holdingRows = Number(one(`SELECT COUNT(*) n FROM "Holding"`));
  s.fail = fail;
  notice(JSON.stringify(s));
  console.log(JSON.stringify(s));
  if (fail.length) { console.error(`::error title=d1-platform-separation::${fail.join("; ")}`); process.exit(1); }
} else {
  console.error("usage: d1-platform-separation.mjs pre|post|migrated --local|--remote [--pre f]");
  process.exit(2);
}
