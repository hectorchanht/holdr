// Holdr wiring for the shared top-picks crypto chain (./core + ./crypto):
// the store (memory → Workers Cache API), the keys, and a ticker-symbol →
// CoinGecko-id map, so exchange balances ("BTC") can fall back to
// CoinGecko → CoinCap → DefiLlama when the exchange's own spot price fails.
import { memoryStore, tieredStore, type PickStore } from "./core";
import { cryptoQuotes, type CryptoEnv, type CryptoQuote } from "./crypto";
import type { PickResult } from "./core";

// Majors + common exchange balances. Symbols outside this map are never
// guessed (a wrong id would price the wrong coin): they stay unpriced.
export const SYMBOL_TO_ID: Readonly<Record<string, string>> = {
  BTC: "bitcoin", ETH: "ethereum", SOL: "solana", BNB: "binancecoin", XRP: "ripple",
  ADA: "cardano", DOGE: "dogecoin", TRX: "tron", DOT: "polkadot", LINK: "chainlink",
  AVAX: "avalanche-2", MATIC: "matic-network", POL: "polygon-ecosystem-token", LTC: "litecoin",
  BCH: "bitcoin-cash", ATOM: "cosmos", XLM: "stellar", UNI: "uniswap", AAVE: "aave",
  NEAR: "near", APT: "aptos", ARB: "arbitrum", OP: "optimism", SUI: "sui", TON: "the-open-network",
  SHIB: "shiba-inu", PEPE: "pepe", ETC: "ethereum-classic", FIL: "filecoin", XMR: "monero",
  ALGO: "algorand", HBAR: "hedera-hashgraph", ICP: "internet-computer", INJ: "injective-protocol",
  MKR: "maker", LDO: "lido-dao", CRV: "curve-dao-token", SAND: "the-sandbox", MANA: "decentraland",
  XTZ: "tezos", EOS: "eos", USDT: "tether", USDC: "usd-coin", DAI: "dai",
};

function cacheApiStore(): PickStore | null {
  const c = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  if (!c) return null;
  const req = (key: string) => new Request(`https://holdr.toppicks.internal/${encodeURIComponent(key)}`);
  return {
    async get<V>(key: string) {
      const hit = await c.match(req(key));
      return hit ? ((await hit.json()) as V) : null;
    },
    async put<V>(key: string, value: V, ttlSec: number) {
      if (ttlSec <= 0) return;
      await c.put(
        req(key),
        new Response(JSON.stringify(value), {
          headers: { "content-type": "application/json", "cache-control": `max-age=${ttlSec}` },
        }),
      );
    },
  };
}

let store: PickStore | null = null;
export const holdrPickStore = (): PickStore => (store ??= tieredStore(memoryStore(), cacheApiStore()));

export function holdrCryptoEnv(env: Record<string, unknown> = process.env): CryptoEnv {
  const v = (k: string) => (typeof env[k] === "string" && env[k] ? env[k] : null);
  return { coingeckoKey: v("COINGECKO_API_KEY"), coincapKey: v("COINCAP_API_KEY") };
}

/** Plain decimal string for a float price (no exponent), as exchanges.parseDecimal expects. */
export function priceToDecimal(n: number): string | null {
  if (!Number.isFinite(n) || n <= 0) return null;
  const s = n.toFixed(12).replace(/\.?0+$/, "");
  return s === "0" ? null : s;
}

/** Quotes for ticker symbols through the shared chain. Unknown symbols are dropped. */
export async function quotesForSymbols(
  symbols: string[],
  opts: { store?: PickStore; env?: CryptoEnv; fetchImpl?: Parameters<typeof cryptoQuotes>[1]["fetchImpl"] } = {},
): Promise<PickResult<CryptoQuote & { symbol: string }>> {
  const bySymbol = new Map<string, string>();
  for (const s of symbols) {
    const id = SYMBOL_TO_ID[s.trim().toUpperCase()];
    if (id) bySymbol.set(s.trim().toUpperCase(), id);
  }
  const pick = await cryptoQuotes([...bySymbol.values()], {
    store: opts.store ?? holdrPickStore(),
    env: opts.env ?? holdrCryptoEnv(),
    fetchImpl: opts.fetchImpl,
  });
  const symOf = new Map([...bySymbol].map(([s, id]) => [id, s]));
  return {
    ...pick,
    items: pick.items.filter((q) => symOf.has(q.id)).map((q) => ({ ...q, symbol: symOf.get(q.id)! })),
  };
}

type Price = { price: string; source: string } | null;

/**
 * Wrap an exchange PriceFetcher: the exchange's own spot price stays first
 * (it is what the account actually trades at); only when it has none does
 * the top-picks chain answer, tagged "top-picks:<source>" so the stored
 * price source stays honest.
 */
export function withTopPicksFallback(
  primary: (asset: string) => Promise<Price>,
  opts: Parameters<typeof quotesForSymbols>[1] = {},
): (asset: string) => Promise<Price> {
  return async (asset) => {
    let p: Price = null;
    try {
      p = await primary(asset);
    } catch {
      p = null;
    }
    if (p) return p;
    if (!SYMBOL_TO_ID[asset.trim().toUpperCase()]) return null;
    const pick = await quotesForSymbols([asset], opts);
    const q = pick.items[0];
    const price = q ? priceToDecimal(q.price) : null;
    return price ? { price, source: `top-picks:${pick.source}:${q!.id}` } : null;
  };
}
