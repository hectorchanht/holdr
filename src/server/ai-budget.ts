import type { D1Database } from "@cloudflare/workers-types";
import { getCloudflareContext } from "@opennextjs/cloudflare";

import { AiError } from "~/server/ai-errors";
import type { Price } from "~/server/ai-models";

/**
 * What picked Workers AI models may cost this account per UTC day, all visitors
 * together. The catalog lists models of any price and the chat needs no login,
 * so the full price of an answer is set aside before the model runs. $0.10 is
 * under the $0.11 (10,000 neurons) Cloudflare gives free each day. The default
 * model is not counted: it stays available when the budget is spent.
 */
export const DAILY_BUDGET_USD = 0.1;

const KEY = "ai-budget:workers-ai";
/** The counter holds millionths of a dollar: tokens × USD per million tokens. */
const LIMIT = DAILY_BUDGET_USD * 1e6;
const DAY_MS = 86_400_000;

export interface Tokens {
  input: number;
  output: number;
}

const cost = (t: Tokens, price: Price) =>
  Math.ceil(t.input * price.input + t.output * price.output);

function counterDb(): D1Database {
  const db = (getCloudflareContext().env as { DB?: D1Database }).DB;
  // No count, no call.
  if (!db) throw new AiError("The daily AI budget cannot be read, so only the default model can answer.");
  return db;
}

/**
 * Set aside the most this answer can cost. Refuses when that does not fit in
 * what is left of today. Returns `settle`, which gives back what was not used.
 */
export async function reserveBudget(most: Tokens, price: Price) {
  const reserved = Math.max(1, cost(most, price));
  const db = counterDb();
  const day = new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS).toISOString();
  // One statement, so two requests cannot both take the last of the budget.
  const row =
    reserved > LIMIT
      ? null
      : await db
          .prepare(
            `INSERT INTO "AuthRateLimit" ("key", "count", "windowStart") VALUES (?1, ?2, ?3)
             ON CONFLICT("key") DO UPDATE SET
               "count" = excluded."count" +
                 CASE WHEN "windowStart" = excluded."windowStart" THEN "count" ELSE 0 END,
               "windowStart" = excluded."windowStart"
             WHERE "windowStart" <> excluded."windowStart" OR "count" + excluded."count" <= ?4
             RETURNING "count"`,
          )
          .bind(KEY, reserved, day, LIMIT)
          .first();
  if (!row)
    throw new AiError(
      "Today's shared budget for the free models is used up. The default model still answers; the others are back at 00:00 UTC.",
    );

  return async function settle(used: Tokens) {
    const unused = reserved - cost(used, price);
    if (unused <= 0) return;
    try {
      await db
        .prepare(
          `UPDATE "AuthRateLimit" SET "count" = MAX(0, "count" - ?1) WHERE "key" = ?2 AND "windowStart" = ?3`,
        )
        .bind(unused, KEY, day)
        .run();
    } catch (e) {
      // The answer is already there; the budget only stays tighter than needed.
      console.warn("[ai] could not settle the budget:", e instanceof Error ? e.message : e);
    }
  };
}
