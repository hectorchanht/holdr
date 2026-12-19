// Top-picks crypto seam: CoinGecko / CoinCap / DefiLlama loaders, the
// fallback chain, the fresh → stale → fallback ladder, TTLs, and the Neon
// store tiers. Same suite as pennyvest tests/toppicks.test.ts (shared lib);
// the Neon store case lives only in pennyvest. Every upstream is a fake fetch.

import { describe, expect, it } from 'vitest';
import { FAIL_TTL, memoryStore, tieredStore, topPick, type FetchLike, type PickStore } from './core';
import {
  CRYPTO_TTL,
  TVL_TTL,
  chainTvl,
  coincapQuotes,
  coingeckoQuotes,
  cryptoQuotes,
  defillamaChainTvl,
  defillamaQuotes,
} from './crypto';

type Route = (url: string, init?: RequestInit) => Response | Promise<Response> | 'hang' | 'throw';

function fakeFetch(route: Route) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const f: FetchLike = async (url, init) => {
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const r = await route(url, init);
    if (r === 'hang') return new Promise<Response>(() => undefined);
    if (r === 'throw') throw new TypeError('fetch failed');
    return r;
  };
  return { f, calls };
}
const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

const CG_OK = [
  { id: 'bitcoin', current_price: 47161, price_change_percentage_24h: 4.25 },
  { id: 'ethereum', current_price: 1561.08, price_change_percentage_24h: null },
  { id: 'junk', current_price: 'n/a' },
];
const CC_OK = { data: [{ id: 'bitcoin', priceUsd: '47000.5', changePercent24Hr: '1.5' }, { id: 'avalanche', priceUsd: '6.1', changePercent24Hr: null }] };
const DL_PRICES = { coins: { 'coingecko:bitcoin': { price: 47206.3 }, 'coingecko:ethereum': { price: 1563.1 } } };
const DL_PCT = { coins: { 'coingecko:bitcoin': 4.31 } };
const DL_CHAINS = [
  { name: 'Ethereum', gecko_id: 'ethereum', tvl: 33e9 },
  { name: 'Solana', gecko_id: 'solana', tvl: 4.1e9 },
  { name: 'Tron', gecko_id: 'tron', tvl: 5e9 },
  { name: 'NoId', gecko_id: null, tvl: 1e9 },
];

// The four failure shapes every source must map to a reason, not a throw.
const FAILS: Array<[string, Route, string]> = [
  ['timeout', () => 'hang', 'timeout'],
  ['429', () => json({}, 429), 'rate-limited'],
  ['500', () => json({ error: 'x' }, 500), 'http'],
  ['network', () => 'throw', 'network'],
  ['junk body', () => new Response('<html>', { status: 200 }), 'bad-response'],
];

describe('CoinGecko loader', () => {
  it('parses markets, drops junk rows, sends the demo key header only when set', async () => {
    const { f, calls } = fakeFetch(() => json(CG_OK));
    const got = await coingeckoQuotes(['Ethereum', 'bitcoin', 'bitcoin'], { fetchImpl: f, apiKey: 'k1' });
    expect(got).toEqual({
      ok: true,
      source: 'coingecko',
      items: [
        { id: 'bitcoin', price: 47161, change24h: 4.25 },
        { id: 'ethereum', price: 1561.08, change24h: null },
      ],
    });
    expect(calls[0]!.url).toContain('ids=bitcoin%2Cethereum');
    expect(calls[0]!.headers['x-cg-demo-api-key']).toBe('k1');
    await coingeckoQuotes(['bitcoin'], { fetchImpl: f });
    expect(calls[1]!.headers['x-cg-demo-api-key']).toBeUndefined();
  });
  it('no results → ok with no items', async () => {
    const { f } = fakeFetch(() => json([]));
    expect(await coingeckoQuotes(['bitcoin'], { fetchImpl: f })).toEqual({ ok: true, items: [], source: 'coingecko' });
  });
  it.each(FAILS)('%s → reason', async (_n, route, reason) => {
    const { f } = fakeFetch(route);
    expect(await coingeckoQuotes(['bitcoin'], { fetchImpl: f, timeoutMs: 20 })).toEqual({ ok: false, reason });
  });
  it('rejects unsafe ids before any call', async () => {
    const { f, calls } = fakeFetch(() => json(CG_OK));
    expect(await coingeckoQuotes(['../x', 'a b'], { fetchImpl: f })).toEqual({ ok: false, reason: 'empty' });
    expect(calls).toHaveLength(0);
  });
});

describe('CoinCap loader', () => {
  it('no key → no network call, reason no-key', async () => {
    const { f, calls } = fakeFetch(() => json(CC_OK));
    expect(await coincapQuotes(['bitcoin'], { fetchImpl: f })).toEqual({ ok: false, reason: 'no-key' });
    expect(calls).toHaveLength(0);
  });
  it('keyed: maps CoinGecko ids both ways, bearer header, key never in the URL', async () => {
    const { f, calls } = fakeFetch(() => json(CC_OK));
    const got = await coincapQuotes(['bitcoin', 'avalanche-2'], { fetchImpl: f, apiKey: 'secret' });
    expect(got).toEqual({
      ok: true,
      source: 'coincap',
      items: [
        { id: 'bitcoin', price: 47000.5, change24h: 1.5 },
        { id: 'avalanche-2', price: 6.1, change24h: null },
      ],
    });
    expect(calls[0]!.url).toContain('ids=avalanche%2Cbitcoin');
    expect(calls[0]!.url).not.toContain('secret');
    expect(calls[0]!.headers.authorization).toBe('Bearer secret');
  });
  it('no results → ok with no items; missing data → bad-response', async () => {
    expect(await coincapQuotes(['bitcoin'], { fetchImpl: fakeFetch(() => json({ data: [] })).f, apiKey: 'k' })).toEqual({ ok: true, items: [], source: 'coincap' });
    expect(await coincapQuotes(['bitcoin'], { fetchImpl: fakeFetch(() => json({ error: 'x' })).f, apiKey: 'k' })).toEqual({ ok: false, reason: 'bad-response' });
  });
  it.each(FAILS)('%s → reason', async (_n, route, reason) => {
    expect(await coincapQuotes(['bitcoin'], { fetchImpl: fakeFetch(route).f, apiKey: 'k', timeoutMs: 20 })).toEqual({ ok: false, reason });
  });
});

describe('DefiLlama loaders', () => {
  const dl = (pct: Route = () => json(DL_PCT)): Route => (url, init) =>
    url.includes('/percentage/') ? pct(url, init) : json(DL_PRICES);

  it('prices + 24h change by coingecko: ids', async () => {
    const got = await defillamaQuotes(['bitcoin', 'ethereum', 'solana'], { fetchImpl: fakeFetch(dl()).f });
    expect(got).toEqual({
      ok: true,
      source: 'defillama',
      items: [
        { id: 'bitcoin', price: 47206.3, change24h: 4.31 },
        { id: 'ethereum', price: 1563.1, change24h: null },
      ],
    });
  });
  it('a failing 24h-change call keeps the prices', async () => {
    const got = await defillamaQuotes(['bitcoin'], { fetchImpl: fakeFetch(dl(() => json({}, 500))).f });
    expect(got).toEqual({ ok: true, source: 'defillama', items: [{ id: 'bitcoin', price: 47206.3, change24h: null }] });
  });
  it('no results → ok with no items', async () => {
    const got = await defillamaQuotes(['bitcoin'], { fetchImpl: fakeFetch(() => json({ coins: {} })).f });
    expect(got).toEqual({ ok: true, items: [], source: 'defillama' });
  });
  it.each(FAILS)('prices %s → reason', async (_n, route, reason) => {
    expect(await defillamaQuotes(['bitcoin'], { fetchImpl: fakeFetch(route).f, timeoutMs: 20 })).toEqual({ ok: false, reason });
  });
  it('chain TVL: matches gecko_id, keeps only wanted chains, largest first', async () => {
    const got = await defillamaChainTvl(['solana', 'ethereum', 'polkadot'], { fetchImpl: fakeFetch(() => json(DL_CHAINS)).f });
    expect(got).toEqual({
      ok: true,
      source: 'defillama',
      items: [
        { id: 'ethereum', chain: 'Ethereum', tvl: 33e9 },
        { id: 'solana', chain: 'Solana', tvl: 4.1e9 },
      ],
    });
  });
  it.each(FAILS)('chain TVL %s → reason', async (_n, route, reason) => {
    expect(await defillamaChainTvl(['ethereum'], { fetchImpl: fakeFetch(route).f, timeoutMs: 20 })).toEqual({ ok: false, reason });
  });
});

// A recording store that also exposes the TTL each key was written with.
function spyStore(): PickStore & { ttls: Map<string, number> } {
  const inner = memoryStore();
  const ttls = new Map<string, number>();
  return {
    ttls,
    get: (k) => inner.get(k),
    put: async (k, v, t) => {
      ttls.set(k, t);
      await inner.put(k, v, t);
    },
  };
}

describe('cryptoQuotes chain + ladder', () => {
  const NOW = () => new Date('2026-12-19T12:00:00Z');
  const byHost = (m: Record<string, Route>): Route => (url, init) => {
    for (const [k, r] of Object.entries(m)) if (url.includes(k)) return r(url, init);
    return json({}, 404);
  };

  it('CoinGecko up → fresh from coingecko, written with exact TTLs', async () => {
    const store = spyStore();
    const r = await cryptoQuotes(['bitcoin'], { store, now: NOW, fetchImpl: fakeFetch(() => json(CG_OK)).f });
    expect(r.status).toBe('fresh');
    expect(r.source).toBe('coingecko');
    expect(r.fetchedAt).toBe('2026-12-19T12:00:00.000Z');
    expect(store.ttls.get('crypto-quotes:bitcoin#fresh')).toBe(CRYPTO_TTL.fresh);
    expect(store.ttls.get('crypto-quotes:bitcoin#last')).toBe(CRYPTO_TTL.stale);
  });

  it('CoinGecko 429 + CoinCap keyed → coincap', async () => {
    const { f } = fakeFetch(byHost({ 'api.coingecko.com': () => json({}, 429), 'rest.coincap.io': () => json(CC_OK) }));
    const r = await cryptoQuotes(['bitcoin'], { store: memoryStore(), env: { coincapKey: 'k' }, fetchImpl: f });
    expect([r.status, r.source, r.items[0]?.price]).toEqual(['fresh', 'coincap', 47000.5]);
  });

  it('CoinGecko down, CoinCap unkeyed → defillama, without calling CoinCap', async () => {
    const { f, calls } = fakeFetch(byHost({ 'api.coingecko.com': () => json({}, 500), 'llama.fi': (u) => (u.includes('/percentage/') ? json(DL_PCT) : json(DL_PRICES)) }));
    const r = await cryptoQuotes(['bitcoin'], { store: memoryStore(), fetchImpl: f });
    expect([r.status, r.source]).toEqual(['fresh', 'defillama']);
    expect(calls.some((c) => c.url.includes('coincap'))).toBe(false);
  });

  it('all down after a good run → last-good copy as stale, with the primary reason', async () => {
    const store = memoryStore();
    let up = true;
    const { f } = fakeFetch(() => (up ? json(CG_OK) : json({}, 429)));
    const good = await cryptoQuotes(['bitcoin'], { store, fetchImpl: f });
    // expire only the fresh copy
    await store.put('crypto-quotes:bitcoin#fresh', null as never, -1);
    up = false;
    const r = await cryptoQuotes(['bitcoin'], { store, fetchImpl: f });
    expect(r.status).toBe('stale');
    expect(r.reason).toBe('rate-limited');
    expect(r.items).toEqual(good.items);
    expect(r.source).toBe('coingecko');
  });

  it('all down, never good → fallback with empty items, memoised for FAIL_TTL', async () => {
    const store = spyStore();
    const { f, calls } = fakeFetch(() => 'throw');
    const r = await cryptoQuotes(['bitcoin'], { store, fetchImpl: f });
    expect(r).toEqual({ source: 'crypto-quotes', status: 'fallback', items: [], reason: 'network', fetchedAt: null });
    expect(store.ttls.get('crypto-quotes:bitcoin#fresh')).toBe(FAIL_TTL);
    const n = calls.length;
    await cryptoQuotes(['bitcoin'], { store, fetchImpl: f });
    expect(calls.length).toBe(n); // the outage costs no second upstream round
  });

  it('a fresh hit makes no upstream call', async () => {
    const store = memoryStore();
    const { f, calls } = fakeFetch(() => json(CG_OK));
    await cryptoQuotes(['bitcoin'], { store, fetchImpl: f });
    await cryptoQuotes(['bitcoin'], { store, fetchImpl: f });
    expect(calls).toHaveLength(1);
  });

  it('chainTvl: fresh with TVL TTLs; empty upstream → fallback "empty"', async () => {
    const store = spyStore();
    const r = await chainTvl(['ethereum'], { store, fetchImpl: fakeFetch(() => json(DL_CHAINS)).f });
    expect([r.status, r.source, r.items.length]).toEqual(['fresh', 'defillama', 1]);
    expect(store.ttls.get('chain-tvl:ethereum#fresh')).toBe(TVL_TTL.fresh);
    expect(store.ttls.get('chain-tvl:ethereum#last')).toBe(TVL_TTL.stale);
    const e = await chainTvl(['polkadot'], { store, fetchImpl: fakeFetch(() => json(DL_CHAINS)).f });
    expect([e.status, e.reason]).toEqual(['fallback', 'empty']);
  });
});

describe('stores', () => {
  it('memoryStore expires by TTL', async () => {
    let t = 0;
    const s = memoryStore(() => t);
    await s.put('k', 1, 10);
    t = 9_999;
    expect(await s.get('k')).toBe(1);
    t = 10_000;
    expect(await s.get('k')).toBeNull();
  });

  it('tieredStore: shared failure never fails the pick', async () => {
    const broken: PickStore = { get: async () => { throw new Error('neon down'); }, put: async () => { throw new Error('neon down'); } };
    const s = tieredStore(memoryStore(), broken);
    await s.put('k', 'v', 60);
    expect(await s.get('k')).toBe('v');
    expect(await s.get('missing')).toBeNull();
    const r = await topPick({ source: 's', key: 'x', ttl: 1, staleTtl: 1, store: s, load: async () => ({ ok: true, items: [1] }) });
    expect(r.status).toBe('fresh');
  });

});
