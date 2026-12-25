// Crypto top-picks sources: CoinGecko, CoinCap and DefiLlama, each a pure
// loader returning Fetched<…> (inject fetchImpl in tests), composed through
// the shared core (topPick ladder + firstOf chain). App-agnostic: ids are
// CoinGecko coin ids ("bitcoin", "avalanche-2"), the de-facto key DefiLlama
// also uses; CoinCap ids are mapped where they differ.
//
// Terms / limits checked 2026-12-19:
// - CoinGecko public/Demo API: no key needed (Demo key optional, header
//   x-cg-demo-api-key), ~30 calls/min, prices refresh ~60s; attribution
//   "Data provided by CoinGecko" required.
// - CoinCap 3.0 (rest.coincap.io/v3): API key required (free tier). The keyless
//   v2 host (api.coincap.io) is gone. Without COINCAP_API_KEY the loader makes
//   no network call and reports "no-key".
// - DefiLlama (coins.llama.fi, api.llama.fi): free, no key, open data.

import {
  firstOf,
  isFail,
  readJson,
  timedGet,
  topPick,
  type FailReason,
  type FetchLike,
  type Fetched,
  type PickResult,
  type PickStore,
} from './core';

export interface CryptoQuote {
  id: string; // CoinGecko id
  price: number; // USD
  change24h: number | null; // percent
}

export interface ChainTvl {
  id: string; // CoinGecko id of the chain's native token
  chain: string; // DefiLlama chain name
  tvl: number; // USD
}

export interface SourceOpts {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

const cleanIds = (ids: string[]) =>
  [...new Set(ids.map((i) => i.trim().toLowerCase()).filter((i) => /^[a-z0-9-]{1,64}$/.test(i)))].sort();

type Row = Record<string, unknown>;

/** GET a JSON array of rows; any transport, parse or shape problem is a Fetched failure. */
async function getRows(...args: Parameters<typeof timedGet>): Promise<Row[] | { ok: false; reason: FailReason }> {
  const res = await timedGet(...args);
  if (isFail(res)) return { ok: false, reason: res };
  const body = await readJson(res);
  if (isFail(body)) return { ok: false, reason: body };
  return Array.isArray(body) ? (body as Row[]) : { ok: false, reason: 'bad-response' };
}

/* ------------------------------------------------------------ CoinGecko */

export async function coingeckoQuotes(
  ids: string[],
  { fetchImpl, timeoutMs = 4000, apiKey }: SourceOpts & { apiKey?: string | null } = {}
): Promise<Fetched<CryptoQuote>> {
  const want = cleanIds(ids);
  if (!want.length) return { ok: false, reason: 'empty' };
  const params = new URLSearchParams({ vs_currency: 'usd', ids: want.join(','), price_change_percentage: '24h' });
  const rows = await getRows(`https://api.coingecko.com/api/v3/coins/markets?${params}`, {
    fetchImpl,
    timeoutMs,
    headers: apiKey ? { 'x-cg-demo-api-key': apiKey } : undefined,
  });
  if (!Array.isArray(rows)) return rows;
  const items: CryptoQuote[] = [];
  for (const c of rows) {
    const price = num(c?.current_price);
    if (typeof c?.id !== 'string' || price === null || price <= 0) continue;
    items.push({ id: c.id, price, change24h: num(c.price_change_percentage_24h) });
  }
  return { ok: true, items, source: 'coingecko' };
}

/* -------------------------------------------------------------- CoinCap */

// CoinGecko id → CoinCap id where they differ (most are equal).
export const COINCAP_ID: Record<string, string> = {
  'avalanche-2': 'avalanche',
  'binancecoin': 'binance-coin',
  'matic-network': 'polygon',
  'shiba-inu': 'shiba-inu',
};

export async function coincapQuotes(
  ids: string[],
  { fetchImpl, timeoutMs = 3000, apiKey }: SourceOpts & { apiKey?: string | null } = {}
): Promise<Fetched<CryptoQuote>> {
  if (!apiKey) return { ok: false, reason: 'no-key' };
  const want = cleanIds(ids);
  if (!want.length) return { ok: false, reason: 'empty' };
  const back = new Map(want.map((id) => [COINCAP_ID[id] ?? id, id]));
  const params = new URLSearchParams({ ids: [...back.keys()].join(',') });
  const res = await timedGet(`https://rest.coincap.io/v3/assets?${params}`, {
    fetchImpl,
    timeoutMs,
    headers: { authorization: `Bearer ${apiKey}` },
  });
  if (isFail(res)) return { ok: false, reason: res };
  const body = await readJson(res);
  if (isFail(body)) return { ok: false, reason: body };
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return { ok: false, reason: 'bad-response' };
  const items: CryptoQuote[] = [];
  for (const a of data as Array<Record<string, unknown>>) {
    const id = typeof a?.id === 'string' ? back.get(a.id) : undefined;
    const price = num(a?.priceUsd);
    if (!id || price === null || price <= 0) continue;
    items.push({ id, price, change24h: num(a.changePercent24Hr) });
  }
  return { ok: true, items, source: 'coincap' };
}

/* ------------------------------------------------------------ DefiLlama */

export async function defillamaQuotes(
  ids: string[],
  { fetchImpl, timeoutMs = 4000 }: SourceOpts = {}
): Promise<Fetched<CryptoQuote>> {
  const want = cleanIds(ids);
  if (!want.length) return { ok: false, reason: 'empty' };
  const coins = want.map((id) => `coingecko:${id}`).join(',');
  const [pRes, cRes] = await Promise.all([
    timedGet(`https://coins.llama.fi/prices/current/${coins}`, { fetchImpl, timeoutMs }),
    timedGet(`https://coins.llama.fi/percentage/${coins}?period=24h`, { fetchImpl, timeoutMs }),
  ]);
  if (isFail(pRes)) return { ok: false, reason: pRes };
  const body = await readJson(pRes);
  if (isFail(body)) return { ok: false, reason: body };
  const prices = (body as { coins?: Record<string, { price?: unknown }> })?.coins;
  if (!prices || typeof prices !== 'object') return { ok: false, reason: 'bad-response' };
  // The 24h change is a bonus: its failure leaves change24h null, not the quote.
  let changes: Record<string, unknown> = {};
  if (!isFail(cRes)) {
    const c = await readJson(cRes);
    const map = (c as { coins?: Record<string, unknown> })?.coins;
    if (!isFail(c) && map && typeof map === 'object') changes = map;
  }
  const items: CryptoQuote[] = [];
  for (const id of want) {
    const price = num(prices[`coingecko:${id}`]?.price);
    if (price === null || price <= 0) continue;
    items.push({ id, price, change24h: num(changes[`coingecko:${id}`]) });
  }
  return { ok: true, items, source: 'defillama' };
}

export async function defillamaChainTvl(
  ids: string[],
  { fetchImpl, timeoutMs = 4000 }: SourceOpts = {}
): Promise<Fetched<ChainTvl>> {
  const want = new Set(cleanIds(ids));
  if (!want.size) return { ok: false, reason: 'empty' };
  const rows = await getRows('https://api.llama.fi/v2/chains', { fetchImpl, timeoutMs });
  if (!Array.isArray(rows)) return rows;
  const best = new Map<string, ChainTvl>();
  for (const c of rows) {
    const id = typeof c?.gecko_id === 'string' ? c.gecko_id : null;
    const tvl = num(c?.tvl);
    if (!id || !want.has(id) || tvl === null || tvl <= 0 || typeof c.name !== 'string') continue;
    const prev = best.get(id);
    if (!prev || tvl > prev.tvl) best.set(id, { id, chain: c.name, tvl });
  }
  const items = [...best.values()].sort((a, b) => b.tvl - a.tvl);
  return { ok: true, items, source: 'defillama' };
}

/* --------------------------------------------------------- composed picks */

export const CRYPTO_TTL = { fresh: 300, stale: 86_400 } as const; // CG refreshes ~60s; 5 min fresh
export const TVL_TTL = { fresh: 3600, stale: 7 * 86_400 } as const; // TVL moves slowly

export interface CryptoEnv {
  coingeckoKey?: string | null;
  coincapKey?: string | null;
}

/** Quotes for `ids`: CoinGecko → CoinCap (when keyed) → DefiLlama → last-good. Never throws. */
export function cryptoQuotes(
  ids: string[],
  { store, env = {}, fetchImpl, now }: { store: PickStore; env?: CryptoEnv; fetchImpl?: FetchLike; now?: () => Date }
): Promise<PickResult<CryptoQuote>> {
  const want = cleanIds(ids);
  return topPick({
    source: 'crypto-quotes',
    key: `crypto-quotes:${want.join(',')}`,
    ttl: CRYPTO_TTL.fresh,
    staleTtl: CRYPTO_TTL.stale,
    store,
    now,
    load: () =>
      firstOf<CryptoQuote>([
        { source: 'coingecko', load: () => coingeckoQuotes(want, { fetchImpl, apiKey: env.coingeckoKey }) },
        { source: 'coincap', load: () => coincapQuotes(want, { fetchImpl, apiKey: env.coincapKey }) },
        { source: 'defillama', load: () => defillamaQuotes(want, { fetchImpl }) },
      ]),
  });
}

/** DeFi TVL of the chains behind `ids` (DefiLlama). Never throws. */
export function chainTvl(
  ids: string[],
  { store, fetchImpl, now }: { store: PickStore; fetchImpl?: FetchLike; now?: () => Date }
): Promise<PickResult<ChainTvl>> {
  const want = cleanIds(ids);
  return topPick({
    source: 'defillama',
    key: `chain-tvl:${want.join(',')}`,
    ttl: TVL_TTL.fresh,
    staleTtl: TVL_TTL.stale,
    store,
    now,
    load: () => defillamaChainTvl(want, { fetchImpl }),
  });
}
