import { getCloudflareContext } from "@opennextjs/cloudflare";

import { holdrCryptoEnv, quotesForSymbols, SYMBOL_TO_ID } from "~/server/toppicks/holdr";

// GET /api/top-picks/crypto?symbols=BTC,ETH — USD quotes through the shared
// top-picks chain (CoinGecko → CoinCap when keyed → DefiLlama → last-good).
// Only symbols in SYMBOL_TO_ID are served (no open proxy). Always 200 with a
// PickResult: status fresh | stale | fallback (items []).
export async function GET(req: Request) {
  const raw = new URL(req.url).searchParams.get("symbols") ?? "BTC,ETH";
  const symbols = raw
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s in SYMBOL_TO_ID)
    .slice(0, 25);
  let env: Record<string, unknown> = {};
  try {
    env = getCloudflareContext().env as unknown as Record<string, unknown>;
  } catch {
    env = process.env;
  }
  const pick = await quotesForSymbols(symbols, { env: holdrCryptoEnv(env) });
  return Response.json(pick, { headers: { "cache-control": "public, max-age=60" } });
}
