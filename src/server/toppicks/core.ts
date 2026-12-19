// Top-picks API core: the one shape every third-party "top picks" source
// (CoinGecko, CoinCap, DefiLlama, …) is served through, so each source degrades
// the same way. Same contract as realufo `worker/lib/toppicks/core.ts`
// (PickResult / Fetched / topPick ladder). This file and ./crypto.ts are kept
// byte-identical in pennyvest (src/lib/toppicks/) and holdr
// (src/server/toppicks/); only each app's store wiring differs (PennyVest:
// memory → Neon data_cache; Holdr: memory → Workers Cache API).
// Nothing here knows about either app: callers pass the key, TTLs and loader.
//
// Degradation ladder (never a blank screen, never a slow page):
//   1. fresh cache hit            → the cached verdict (fresh / stale / fallback)
//   2. live call succeeds         → status "fresh", stored as fresh + last-good
//   3. live call fails / is empty → last-good copy → status "stale"
//   4. no last-good copy          → status "fallback", items [] (the UI hides the block)
// A failed call is memoised for FAIL_TTL so an outage costs one upstream hit
// per minute, not one per visitor; every call has a hard timeout.

export type PickStatus = 'fresh' | 'stale' | 'fallback';
export type FailReason =
  | 'timeout'
  | 'rate-limited'
  | 'http'
  | 'network'
  | 'bad-response'
  | 'empty'
  | 'no-key';
export type Fetched<T> =
  | { ok: true; items: T[]; source?: string }
  | { ok: false; reason: FailReason };
export type PickResult<T> = {
  source: string;
  status: PickStatus;
  items: T[];
  reason?: FailReason;
  fetchedAt: string | null; // when the items were fetched upstream (ISO); null = never
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface PickStore {
  get<V>(key: string): Promise<V | null>;
  put<V>(key: string, value: V, ttlSec: number): Promise<void>;
}

export const FAIL_TTL = 60;

/** Per-instance memory store: the floor when no shared store is reachable. */
export function memoryStore(now: () => number = Date.now): PickStore {
  const m = new Map<string, { until: number; value: unknown }>();
  return {
    async get<V>(key: string) {
      const hit = m.get(key);
      if (!hit) return null;
      if (hit.until <= now()) {
        m.delete(key);
        return null;
      }
      return hit.value as V;
    },
    async put<V>(key: string, value: V, ttlSec: number) {
      m.set(key, { until: now() + ttlSec * 1000, value });
    },
  };
}

/**
 * Two-tier store: memory first (cheap, per instance), then a shared store
 * (Neon) so a last-good copy survives cold starts and is seen by every
 * instance. A shared-store failure never fails the pick.
 */
export function tieredStore(local: PickStore, shared: PickStore | null): PickStore {
  return {
    async get<V>(key: string) {
      const hit = await local.get<V>(key).catch(() => null);
      if (hit !== null || !shared) return hit;
      return shared.get<V>(key).catch(() => null);
    },
    async put<V>(key: string, value: V, ttlSec: number) {
      await Promise.all([
        local.put(key, value, ttlSec).catch(() => undefined),
        shared ? shared.put(key, value, ttlSec).catch(() => undefined) : Promise.resolve(),
      ]);
    },
  };
}

// GET with a hard timeout. Returns the Response for 2xx, else the failure reason.
export async function timedGet(
  url: string,
  {
    fetchImpl = fetch,
    timeoutMs = 3000,
    headers,
  }: { fetchImpl?: FetchLike; timeoutMs?: number; headers?: Record<string, string> } = {}
): Promise<Response | FailReason> {
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  try {
    // Race too: an injected fetch may ignore the signal.
    const res = await Promise.race([
      fetchImpl(url, {
        headers: { accept: 'application/json', ...headers },
        signal: ctl.signal,
        cache: 'no-store',
      }),
      new Promise<never>((_, rej) =>
        ctl.signal.addEventListener('abort', () => rej(new Error('timeout')))
      ),
    ]);
    if (res.status === 429) return 'rate-limited';
    if (!res.ok) return 'http';
    return res;
  } catch {
    return timedOut ? 'timeout' : 'network';
  } finally {
    clearTimeout(timer);
  }
}

export async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return 'bad-response';
  }
}

export const isFail = (v: unknown): v is FailReason =>
  typeof v === 'string' &&
  ['timeout', 'rate-limited', 'http', 'network', 'bad-response', 'empty', 'no-key'].includes(v);

/**
 * Try loaders in order; the first one with items wins and names the source.
 * When all fail, the first real failure reason is kept (a missing key on a
 * later source never hides an outage on the primary).
 */
export async function firstOf<T>(
  loaders: Array<{ source: string; load: () => Promise<Fetched<T>> }>
): Promise<Fetched<T>> {
  let reason: FailReason | null = null;
  for (const { source, load } of loaders) {
    let got: Fetched<T>;
    try {
      got = await load();
    } catch {
      got = { ok: false, reason: 'network' };
    }
    if (got.ok && got.items.length) return { ok: true, items: got.items, source: got.source ?? source };
    const r: FailReason = got.ok ? 'empty' : got.reason;
    if (reason === null || (reason === 'no-key' && r !== 'no-key')) reason = r;
  }
  return { ok: false, reason: reason ?? 'empty' };
}

export async function topPick<T>(opts: {
  source: string;
  key: string; // unique per source + query
  ttl: number; // fresh lifetime (s)
  staleTtl: number; // how long a last-good copy may stand in (s)
  load: () => Promise<Fetched<T>>;
  store: PickStore;
  now?: () => Date;
}): Promise<PickResult<T>> {
  const { store } = opts;
  const now = opts.now ?? (() => new Date());
  const freshKey = `${opts.key}#fresh`;
  const lastKey = `${opts.key}#last`;

  const hit = await store.get<PickResult<T>>(freshKey).catch(() => null);
  if (hit) return hit;

  let got: Fetched<T>;
  try {
    got = await opts.load();
  } catch {
    got = { ok: false, reason: 'network' };
  }
  if (got.ok && got.items.length) {
    const result: PickResult<T> = {
      source: got.source ?? opts.source,
      status: 'fresh',
      items: got.items,
      fetchedAt: now().toISOString(),
    };
    await Promise.all([
      store.put(freshKey, result, opts.ttl),
      store.put(lastKey, result, opts.staleTtl),
    ]).catch(() => undefined);
    return result;
  }
  const reason: FailReason = got.ok ? 'empty' : got.reason;
  const last = await store.get<PickResult<T>>(lastKey).catch(() => null);
  const result: PickResult<T> = last
    ? { ...last, status: 'stale', reason }
    : { source: opts.source, status: 'fallback', items: [], reason, fetchedAt: null };
  await store.put(freshKey, result, FAIL_TTL).catch(() => undefined);
  return result;
}
