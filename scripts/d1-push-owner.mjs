#!/usr/bin/env node
// Push-owner D1 checks (todo holdr-push-alerts-not-per-user-2026-12-29). Same
// interface as the other d1-*.mjs scripts so holdr-d1-migrate runs any of them:
//
//   node scripts/d1-push-owner.mjs pre  --local|--remote  > pre.json
//   node scripts/d1-push-owner.mjs post --local|--remote --pre pre.json
//
// COUNTS ONLY (public repo). pre exits 1 when a push subscription exists: it has
// no owner and the migration would drop it. post exits 1 when a credential was
// lost or changed hands, or a table lacks its new column.
import { readFileSync } from "node:fs";
import { cmd, hasCol, notice as annotate, one, opt } from "./d1-check.mjs";

const notice = (msg) => annotate("d1-push-owner", msg);
const stop = (msg) => { console.error(`::error title=d1-push-owner::${msg}`); process.exit(1); };
const count = (sql) => Number(one(`SELECT COUNT(*) n FROM ${sql}`));

function snapshot() {
  const migrated = hasCol("BrokerCredential", "broker") && hasCol("PushSubscription", "userId");
  const ibkr = migrated ? `"broker" = 'ibkr'` : `instr("userId", ':') = 0`;
  return {
    migrated,
    subscriptions: count(`"PushSubscription"`),
    credentials: count(`"BrokerCredential"`),
    ibkr: count(`"BrokerCredential" WHERE ${ibkr}`),
    ibkrWithUser: count(`"BrokerCredential" WHERE ${ibkr} AND "userId" IN (SELECT "id" FROM "User")`),
  };
}

if (cmd === "pre") {
  const s = snapshot();
  notice(JSON.stringify(s));
  console.log(JSON.stringify(s));
  if (!s.migrated && s.subscriptions) stop(`${s.subscriptions} push subscriptions have no owner and would be dropped`);
} else if (cmd === "post") {
  const pre = JSON.parse(readFileSync(opt("--pre"), "utf8"));
  const s = snapshot();
  const fail = [];
  if (!s.migrated) fail.push("new columns missing");
  for (const k of ["credentials", "ibkr", "ibkrWithUser"]) if (s[k] !== pre[k]) fail.push(`${k} ${pre[k]} -> ${s[k]}`);
  notice(JSON.stringify({ ...s, fail }));
  console.log(JSON.stringify(s));
  if (fail.length) stop(fail.join("; "));
} else {
  console.error("usage: d1-push-owner.mjs pre|post --local|--remote [--pre f]");
  process.exit(2);
}
