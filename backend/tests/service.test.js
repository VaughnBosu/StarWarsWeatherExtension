import { describe, expect, test } from 'bun:test';
import { UpstreamError } from '../src/errors.js';
import { createWeatherService } from '../src/service.js';
import { baseConfig, limiterConfig, MemoryStore, MetricCollector, weatherPayload } from './helpers.js';

const nowMs = Date.parse('2026-08-29T16:10:00Z');
const nowSeconds = Math.floor(nowMs / 1000);
const weatherRequest = { kind: 'weather', route: 'Weather', lat: 42.33, lon: -83.05 };
const WEATHER_KEY = 'WX#42.33#-83.05';
const iso = (epochSeconds) => new Date(epochSeconds * 1000).toISOString();

/** A stored weather item; ages are seconds relative to now (negative means already past). */
const weatherItem = ({ freshFor, staleFor }) => ({
  payload: weatherPayload,
  negative: false,
  freshUntil: nowSeconds + freshFor,
  staleUntil: nowSeconds + staleFor
});
const callsNamed = (store, name) => store.calls.filter(([call]) => call === name).map(([, input]) => input);

const make = ({
  store = new MemoryStore(),
  provider = {},
  config = baseConfig,
  now = () => nowMs,
  sleep = async () => {}
} = {}) => {
  const metrics = new MetricCollector();
  const service = createWeatherService({
    store,
    provider,
    config,
    now,
    sleep,
    owner: () => 'lease-owner'
  });
  return {
    store,
    provider,
    metrics,
    execute: (request, requestContext) => service(request, metrics, requestContext)
  };
};

describe('cache, quota, and upstream orchestration', () => {
  test('serves a fresh shared weather hit without reserving provider quota', async () => {
    const store = new MemoryStore();
    store.items.set(WEATHER_KEY, weatherItem({ freshFor: 600, staleFor: 10000 }));
    const provider = { weather: () => { throw new Error('should not run'); } };
    const context = make({ store, provider });
    const result = await context.execute(weatherRequest);

    expect(result.statusCode).toBe(200);
    // observedAt and freshUntil are required by the extension, which rejects a reply without them
    expect(result.body).toEqual({
      weather: weatherPayload.weather,
      observedAt: weatherPayload.observedAt,
      freshUntil: iso(nowSeconds + 600),
      stale: false,
      cacheStatus: 'fresh-hit',
      location: weatherPayload.location
    });
    expect(result.headers).toEqual({ 'Cache-Control': 'public, max-age=0, s-maxage=600' });
    expect(context.metrics.values).toMatchObject({ CacheFreshHit: 1 });
    expect(store.calls.some(([name]) => name === 'quota')).toBe(false);
  });

  test('reserves quota, refreshes once, and writes a 20-minute weather item', async () => {
    let upstreamCalls = 0;
    const provider = { weather: async () => { upstreamCalls += 1; return weatherPayload; } };
    const context = make({ provider });
    const result = await context.execute(weatherRequest);

    expect(result.statusCode).toBe(200);
    expect(result.body).toEqual({
      weather: weatherPayload.weather,
      observedAt: weatherPayload.observedAt,
      freshUntil: iso(nowSeconds + 1200),
      stale: false,
      cacheStatus: 'refreshed',
      location: weatherPayload.location
    });
    expect(upstreamCalls).toBe(1);
    expect(callsNamed(context.store, 'put')).toEqual([{
      key: WEATHER_KEY,
      owner: 'lease-owner',
      payload: weatherPayload,
      negative: false,
      freshUntil: nowSeconds + 1200,
      staleUntil: nowSeconds + 21600
    }]);
    expect(callsNamed(context.store, 'lease')).toEqual([{
      key: WEATHER_KEY,
      owner: 'lease-owner',
      nowEpochSeconds: nowSeconds,
      leaseSeconds: 5,
      retainUntilEpochSeconds: undefined
    }]);
    expect(callsNamed(context.store, 'quota')).toEqual([{
      limits: baseConfig.quotaLimits,
      nowEpochSeconds: nowSeconds
    }]);
    expect(context.metrics.values).toMatchObject({
      CacheMiss: 1,
      QuotaReservation: 1,
      UpstreamAttempt: 1,
      UpstreamSuccess: 1,
      CacheWriteSuccess: 1
    });
  });

  test.each([
    ['rate_limited', 'UpstreamResponse429'],
    ['server_error', 'UpstreamResponse5xx'],
    ['timeout', 'UpstreamTimeout'],
    ['network_error', 'UpstreamNetworkError'],
    ['invalid_response', 'UpstreamInvalidResponse']
  ])('serves stale weather and records an exact %s provider outcome', async (kind, metric) => {
    const store = new MemoryStore();
    store.items.set(WEATHER_KEY, weatherItem({ freshFor: -1, staleFor: 3600 }));
    const context = make({
      store,
      provider: { weather: async () => { throw new UpstreamError(kind); } }
    });
    const result = await context.execute(weatherRequest);

    expect(result.statusCode).toBe(200);
    expect(result.body).toMatchObject({
      stale: true,
      cacheStatus: 'stale-upstream-error',
      observedAt: weatherPayload.observedAt,
      freshUntil: iso(nowSeconds - 1)
    });
    expect(result.headers.Warning).toContain('stale');
    expect(context.metrics.values).toMatchObject({ UpstreamAttempt: 1, [metric]: 1, CacheStaleServed: 1 });
    // the failed refresh gives the lease back so the next request can try again
    expect(callsNamed(store, 'release')).toEqual([{ key: WEATHER_KEY, owner: 'lease-owner' }]);
  });

  test('returns a sanitized 503 when an upstream failure has no stale value', async () => {
    const context = make({ provider: { weather: async () => { throw new UpstreamError('rate_limited', 429); } } });
    const result = await context.execute(weatherRequest);
    expect(result).toMatchObject({
      statusCode: 503,
      body: { code: 'temporarily_unavailable' },
      headers: { 'Retry-After': '60' }
    });
    expect(JSON.stringify(result)).not.toContain('rate_limited');
    expect(context.store.calls).toContainEqual(['cooldown', {
      nowEpochSeconds: nowSeconds,
      cooldownSeconds: 60
    }]);
    expect(context.metrics.values.ProviderCooldownStarted).toBe(1);
  });

  test('a hard quota denial suppresses upstream and reports its exact window', async () => {
    const store = new MemoryStore();
    store.reservation = { allowed: false, deniedWindow: 'cooldown', retryAfterSeconds: 37 };
    let upstreamCalls = 0;
    const context = make({ store, provider: { weather: async () => { upstreamCalls += 1; } } });
    const result = await context.execute(weatherRequest);
    expect(result).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '37' } });
    expect(upstreamCalls).toBe(0);
    expect(context.metrics.values).toMatchObject({
      UpstreamSuppressedQuota: 1,
      ProviderBudgetRefused: 1,
      QuotaCooldownDenied: 1
    });
  });

  test('lease contention serves stale immediately and never calls upstream', async () => {
    const store = new MemoryStore();
    store.acquire = false;
    store.items.set(WEATHER_KEY, weatherItem({ freshFor: -5, staleFor: 500 }));
    let upstreamCalls = 0;
    const context = make({ store, provider: { weather: async () => { upstreamCalls += 1; } } });
    const result = await context.execute(weatherRequest);
    expect(result.body).toMatchObject({ stale: true, cacheStatus: 'stale-while-refresh' });
    expect(upstreamCalls).toBe(0);
    expect(context.metrics.values.CacheLeaseContended).toBe(1);
  });

  test('lease contention on a cold key waits briefly for the winning refresh', async () => {
    const store = new MemoryStore();
    store.acquire = false;
    store.readSequence.push(null, {
      payload: weatherPayload,
      negative: false,
      freshUntil: nowSeconds + 1200,
      staleUntil: nowSeconds + 21600
    });
    const sleeps = [];
    const context = make({ store, provider: {}, sleep: async (milliseconds) => { sleeps.push(milliseconds); } });
    const result = await context.execute(weatherRequest);
    expect(result.body.cacheStatus).toBe('coalesced-hit');
    expect(result.body.observedAt).toBe(weatherPayload.observedAt);
    expect(context.metrics.values.CacheWaitHit).toBe(1);
    expect(sleeps).toEqual([baseConfig.leaseWaitMs]);
    // the first read may be eventually consistent; the poll after the wait must not be
    expect(store.calls.filter(([name]) => name === 'get').map(([, , consistent]) => consistent)).toEqual([false, true]);
  });

  test('caches empty search results for one day under a hashed key', async () => {
    const context = make({ provider: { search: async () => [] } });
    const request = { kind: 'search', route: 'Search', query: 'Atlantis', normalizedQuery: 'atlantis', limit: 5 };
    const first = await context.execute(request);
    const put = context.store.calls.find(([name]) => name === 'put')[1];
    expect(first.body).toEqual({ locations: [] });
    expect(put.negative).toBe(true);
    expect(put.freshUntil - nowSeconds).toBe(86400);
    expect(put.key.startsWith('SEARCH#')).toBe(true);
    expect(put.key).not.toContain('atlantis');

    const secondMetrics = new MetricCollector();
    const secondService = createWeatherService({
      store: context.store,
      provider: { search: () => { throw new Error('should not run'); } },
      config: baseConfig,
      now: () => nowMs,
      owner: () => 'other'
    });
    expect((await secondService(request, secondMetrics)).body).toEqual({ locations: [] });
    expect(secondMetrics.values).toMatchObject({ CacheFreshHit: 1, CacheNegativeHit: 1 });
  });

  test('returns successful provider data even if the cache write fails', async () => {
    const store = new MemoryStore();
    store.putError = new Error('dynamo unavailable');
    const context = make({ store, provider: { weather: async () => weatherPayload } });
    const result = await context.execute(weatherRequest);
    expect(result.statusCode).toBe(200);
    expect(context.metrics.values.CacheWriteError).toBe(1);
    expect(store.calls.some(([name]) => name === 'release')).toBe(true);
  });

  test('a slow refresh cannot overwrite a newer lease owner', async () => {
    const store = new MemoryStore();
    store.putResult = false;
    const context = make({ store, provider: { weather: async () => weatherPayload } });
    const result = await context.execute(weatherRequest);
    expect(result.statusCode).toBe(200);
    expect(result.body).toMatchObject({ cacheStatus: 'refreshed', weather: weatherPayload.weather });
    expect(context.metrics.values.CacheWriteConflict).toBe(1);
    expect(context.metrics.values.CacheWriteSuccess).toBeUndefined();
  });

  test('records provider credential rejection separately from other 4xx responses', async () => {
    const context = make({
      provider: { weather: async () => { throw new UpstreamError('client_error', 401); } }
    });
    expect((await context.execute(weatherRequest)).statusCode).toBe(503);
    expect(context.metrics.values.UpstreamAuthDenied).toBe(1);
    expect(context.metrics.values.UpstreamResponse4xx).toBeUndefined();
  });

  test('a client cannot monopolize upstream misses, while fresh shared hits bypass the client limiter', async () => {
    const store = new MemoryStore();
    store.clientReservation = { allowed: false, retryAfterSeconds: 41 };
    let upstreamCalls = 0;
    const config = limiterConfig({ clientUpstreamLimit: 30 });
    const context = make({
      store,
      config,
      provider: { weather: async () => { upstreamCalls += 1; return weatherPayload; } }
    });

    const denied = await context.execute(weatherRequest, { clientIp: '203.0.113.10' });
    expect(denied).toMatchObject({
      statusCode: 429,
      body: { code: 'rate_limited' },
      headers: { 'Retry-After': '41' }
    });
    expect(upstreamCalls).toBe(0);
    const reservation = store.calls.find(([name]) => name === 'clientQuota')[1];
    expect(reservation.fingerprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(reservation)).not.toContain('203.0.113.10');
    expect(context.metrics.values.ClientUpstreamRateRefused).toBe(1);
    expect(callsNamed(store, 'release')).toEqual([{ key: WEATHER_KEY, owner: 'lease-owner' }]);

    store.items.set(WEATHER_KEY, weatherItem({ freshFor: 600, staleFor: 10000 }));
    const callCount = store.calls.filter(([name]) => name === 'clientQuota').length;
    expect((await context.execute(weatherRequest, { clientIp: '203.0.113.10' })).statusCode).toBe(200);
    expect(store.calls.filter(([name]) => name === 'clientQuota').length).toBe(callCount);
  });

  test('client rate limiting fails closed for cold misses without exposing the address', async () => {
    const config = limiterConfig({ clientUpstreamLimit: 30 });
    const context = make({ config, provider: { weather: async () => weatherPayload } });
    const result = await context.execute(weatherRequest);
    expect(result).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '5' } });
    expect(context.metrics.values.ClientIdentityMissing).toBe(1);
    expect(context.store.calls.some(([name]) => name === 'quota')).toBe(false);
    expect(callsNamed(context.store, 'clientQuota')).toEqual([]);
    expect(callsNamed(context.store, 'release')).toEqual([{ key: WEATHER_KEY, owner: 'lease-owner' }]);
  });

  test('the limiter counts each address separately and never stores the address', async () => {
    const config = limiterConfig();
    const fingerprintFor = async (clientIp, now = nowMs) => {
      const context = make({ config, now: () => now, provider: { weather: async () => weatherPayload } });
      await context.execute(weatherRequest, { clientIp });
      expect(JSON.stringify(context.store.calls)).not.toContain(clientIp);
      return callsNamed(context.store, 'clientQuota')[0].fingerprint;
    };

    const first = await fingerprintFor('203.0.113.10');
    // same address, same window: one bucket, or the limit would never be reached
    expect(await fingerprintFor('203.0.113.10', nowMs + 1000)).toBe(first);
    // a different address must not share it
    expect(await fingerprintFor('203.0.113.11')).not.toBe(first);
    expect(await fingerprintFor('2001:db8::1')).not.toBe(first);
  });

  test('a rate-limited address still gets stale weather when there is some', async () => {
    const store = new MemoryStore();
    store.clientReservation = { allowed: false, retryAfterSeconds: 41 };
    store.items.set(WEATHER_KEY, weatherItem({ freshFor: -5, staleFor: 500 }));
    const context = make({ store, config: limiterConfig(), provider: { weather: async () => weatherPayload } });
    const result = await context.execute(weatherRequest, { clientIp: '203.0.113.10' });
    expect(result.statusCode).toBe(200);
    expect(result.body).toMatchObject({ stale: true, cacheStatus: 'stale-client-rate-limit' });
  });

  test('with the limiter off no address bucket is touched', async () => {
    const context = make({ provider: { weather: async () => weatherPayload } });
    await context.execute(weatherRequest, { clientIp: '203.0.113.10' });
    expect(callsNamed(context.store, 'clientQuota')).toEqual([]);

    const shortOnly = make({ config: limiterConfig(), provider: { weather: async () => weatherPayload } });
    await shortOnly.execute(weatherRequest, { clientIp: '203.0.113.10' });
    expect(callsNamed(shortOnly.store, 'clientQuota').map((input) => input.windowSeconds)).toEqual([300]);
  });

  test('client fingerprints rotate at the fixed-window boundary', async () => {
    const config = limiterConfig();
    const first = make({
      config,
      now: () => 1001 * 1000,
      provider: { weather: async () => weatherPayload }
    });
    const second = make({
      config,
      now: () => 1201 * 1000,
      provider: { weather: async () => weatherPayload }
    });

    await first.execute(weatherRequest, { clientIp: '203.0.113.10' });
    await second.execute(weatherRequest, { clientIp: '203.0.113.10' });

    const firstFingerprint = first.store.calls.find(([name]) => name === 'clientQuota')[1].fingerprint;
    const secondFingerprint = second.store.calls.find(([name]) => name === 'clientQuota')[1].fingerprint;
    expect(firstFingerprint).not.toBe(secondFingerprint);
  });

  test('an exhausted daily budget is remembered so later misses skip every DynamoDB write', async () => {
    const store = new MemoryStore();
    store.reservation = { allowed: false, deniedWindow: 'day' };
    const context = make({ store, provider: { weather: async () => weatherPayload } });

    const first = await context.execute(weatherRequest);
    expect(first.statusCode).toBe(503);
    const writesAfterFirst = store.calls.filter(([name]) => name !== 'get').length;

    store.items.set(WEATHER_KEY, weatherItem({ freshFor: -5, staleFor: 500 }));
    const second = await context.execute(weatherRequest);
    expect(second.body).toMatchObject({ stale: true, cacheStatus: 'stale-quota-limit' });
    expect(first.headers['Retry-After']).toBe('300');
    const cold = await context.execute({ ...weatherRequest, lat: 10.5 });
    // Retry-After is capped so clients re-check well before the UTC day reopens.
    expect(cold).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '300' } });
    expect(context.metrics.values.ProviderBudgetRefused).toBe(3);
    expect(store.calls.filter(([name]) => name !== 'get').length).toBe(writesAfterFirst);
    expect(context.metrics.values.QuotaKnownBlocked).toBe(2);
  });

  test('the remembered budget refusal ends when the UTC day rolls over', async () => {
    const store = new MemoryStore();
    store.reservation = { allowed: false, deniedWindow: 'day' };
    let clock = Date.parse('2026-08-29T23:59:00Z');
    const context = make({ store, now: () => clock, provider: { weather: async () => weatherPayload } });
    await context.execute(weatherRequest);

    store.reservation = { allowed: true };
    clock = Date.parse('2026-08-30T00:00:01Z');
    const result = await context.execute(weatherRequest);
    expect(result.body).toMatchObject({ cacheStatus: 'refreshed' });
  });

  test('a provider 429 blocks this container for the cooldown without another quota read', async () => {
    const store = new MemoryStore();
    let upstreamCalls = 0;
    const context = make({
      store,
      provider: { weather: async () => { upstreamCalls += 1; throw new UpstreamError('rate_limited', 429); } }
    });
    await context.execute(weatherRequest);
    const quotaReads = store.calls.filter(([name]) => name === 'quota').length;
    const result = await context.execute(weatherRequest);
    expect(result).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '60' } });
    expect(upstreamCalls).toBe(1);
    expect(store.calls.filter(([name]) => name === 'quota').length).toBe(quotaReads);
  });

  test('a short rate-token refusal is not remembered', async () => {
    const store = new MemoryStore();
    store.reservation = { allowed: false, deniedWindow: 'rate', retryAfterSeconds: 2 };
    const context = make({ store, provider: { weather: async () => weatherPayload } });
    await context.execute(weatherRequest);
    store.reservation = { allowed: true };
    expect((await context.execute(weatherRequest)).body).toMatchObject({ cacheStatus: 'refreshed' });
  });

  test('a lease waiter stops polling once the winner releases without writing', async () => {
    const store = new MemoryStore();
    store.acquire = false;
    store.readSequence.push(null, { leaseOwner: 'winner', leaseUntil: nowSeconds + 5 }, { pk: 'WX#42.33#-83.05' });
    const config = { ...baseConfig, leaseWaitAttempts: 8 };
    const context = make({ store, config, provider: {} });
    const result = await context.execute(weatherRequest);
    expect(result.statusCode).toBe(503);
    expect(store.calls.filter(([name]) => name === 'get').length).toBe(3);
    expect(context.metrics.values.CacheWaitAbandoned).toBe(1);
  });

  test('a source IP over its UTC-day miss budget is refused before the provider budget', async () => {
    const store = new MemoryStore();
    const config = limiterConfig({ clientUpstreamDailyLimit: 300 });
    const reservations = [];
    store.reserveClientUpstream = async (input) => {
      reservations.push(input);
      return input.windowSeconds === 86400
        ? { allowed: false, retryAfterSeconds: 50000 }
        : { allowed: true, retryAfterSeconds: 0 };
    };
    const context = make({ store, config, provider: { weather: async () => weatherPayload } });
    const result = await context.execute(weatherRequest, { clientIp: '203.0.113.10' });

    expect(result).toMatchObject({ statusCode: 429, headers: { 'Retry-After': '3600' } });
    expect(reservations.map((input) => [input.windowSeconds, input.limit])).toEqual([[300, 60], [86400, 300]]);
    expect(reservations[0].fingerprint).not.toBe(reservations[1].fingerprint);
    expect(store.calls.some(([name]) => name === 'quota')).toBe(false);
    expect(context.metrics.values).toMatchObject({ ClientUpstreamRateRefused: 1, ClientUpstreamDailyRefused: 1 });
  });
});

describe('stale window, place lookups and cache keys', () => {
  test('weather past its stale window is not served when the refresh fails', async () => {
    const store = new MemoryStore();
    store.items.set(WEATHER_KEY, weatherItem({ freshFor: -30000, staleFor: -1 }));
    const context = make({ store, provider: { weather: async () => { throw new UpstreamError('server_error', 502); } } });
    const result = await context.execute(weatherRequest);
    expect(result).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '30' } });
    expect(context.metrics.values.CacheStaleServed).toBeUndefined();
  });

  test('a refresh keeps the stored item alive while the lease is held', async () => {
    const store = new MemoryStore();
    store.items.set(WEATHER_KEY, { ...weatherItem({ freshFor: -5, staleFor: 500 }), expiresAt: nowSeconds + 4100 });
    const context = make({ store, provider: { weather: async () => weatherPayload } });
    await context.execute(weatherRequest);
    expect(callsNamed(store, 'lease')[0].retainUntilEpochSeconds).toBe(nowSeconds + 4100);
  });

  test('the provider is asked for exactly the validated request', async () => {
    const seen = [];
    const provider = {
      weather: async (request) => { seen.push(['weather', request]); return weatherPayload; },
      reverse: async (request) => { seen.push(['reverse', request]); return null; },
      search: async (request) => { seen.push(['search', request]); return []; }
    };
    const reverseRequest = { kind: 'reverse', route: 'Reverse', lat: 45.5, lon: -73.57 };
    const searchRequest = { kind: 'search', route: 'Search', query: 'Paris', normalizedQuery: 'paris', limit: 3 };
    const context = make({ provider });
    await context.execute(weatherRequest);
    await context.execute(reverseRequest);
    await context.execute(searchRequest);
    expect(seen).toEqual([['weather', weatherRequest], ['reverse', reverseRequest], ['search', searchRequest]]);
  });

  test('reverse lookups use their own key, the 30-day place lifetime and a bare location envelope', async () => {
    const place = { name: 'Montréal', state: 'Québec', country: 'CA', lat: 45.5, lon: -73.57 };
    const context = make({ provider: { reverse: async () => place } });
    const result = await context.execute({ kind: 'reverse', route: 'Reverse', lat: 45.5, lon: -73.57 });

    expect(result.body).toEqual({ location: place });
    expect(callsNamed(context.store, 'put')).toEqual([{
      key: 'REV#45.50#-73.57',
      owner: 'lease-owner',
      payload: place,
      negative: false,
      freshUntil: nowSeconds + 2592000,
      staleUntil: nowSeconds + 2592000
    }]);
  });

  test('a coordinate with no place is cached as a one-day negative result', async () => {
    const context = make({ provider: { reverse: async () => null } });
    const request = { kind: 'reverse', route: 'Reverse', lat: 0, lon: 0 };
    expect((await context.execute(request)).body).toEqual({ location: null });
    expect(callsNamed(context.store, 'put')[0]).toMatchObject({
      key: 'REV#0.00#0.00', negative: true, freshUntil: nowSeconds + 86400, staleUntil: nowSeconds + 86400
    });

    // served from the cache afterwards, with no second provider call
    const second = make({ store: context.store, provider: { reverse: () => { throw new Error('should not run'); } } });
    expect((await second.execute(request)).body).toEqual({ location: null });
    expect(second.metrics.values.CacheNegativeHit).toBe(1);
  });

  test('a successful search is kept for 30 days and keyed by query and limit', async () => {
    const places = [{ name: 'Paris', state: '', country: 'FR', lat: 48.86, lon: 2.35 }];
    const context = make({ provider: { search: async () => places } });
    const request = { kind: 'search', route: 'Search', query: 'Paris', normalizedQuery: 'paris', limit: 5 };
    expect((await context.execute(request)).body).toEqual({ locations: places });
    await context.execute({ ...request, limit: 3 });
    await context.execute({ ...request, query: 'PARIS' });

    const puts = callsNamed(context.store, 'put');
    expect(puts[0]).toMatchObject({ negative: false, freshUntil: nowSeconds + 2592000 });
    // a 3-result answer must not be served to a 5-result request
    expect(puts[1].key).not.toBe(puts[0].key);
    // spelling variants share one entry: only the first asked the provider
    expect(puts).toHaveLength(2);
  });
});

describe('store and provider failures degrade instead of throwing', () => {
  const failure = new Error('dynamo unavailable');

  test.each([
    ['the cache read', 'readError', 'CacheReadError', '5'],
    ['the lease write', 'leaseError', 'CacheLeaseError', '5'],
    ['the provider budget', 'quotaError', 'QuotaStoreError', '30']
  ])('%s failing answers 503 with a retry time and never reaches the provider', async (_label, hook, metric, retryAfter) => {
    const store = new MemoryStore();
    store[hook] = failure;
    let upstreamCalls = 0;
    const context = make({ store, provider: { weather: async () => { upstreamCalls += 1; return weatherPayload; } } });
    const result = await context.execute(weatherRequest);
    expect(result).toMatchObject({
      statusCode: 503,
      body: { code: 'temporarily_unavailable' },
      headers: { 'Cache-Control': 'private, no-store', 'Retry-After': retryAfter }
    });
    expect(context.metrics.values[metric]).toBe(1);
    expect(upstreamCalls).toBe(0);
  });

  test('the address limiter failing closes the request and releases the lease', async () => {
    const store = new MemoryStore();
    store.clientQuotaError = failure;
    const context = make({ store, config: limiterConfig(), provider: { weather: async () => weatherPayload } });
    const result = await context.execute(weatherRequest, { clientIp: '203.0.113.10' });
    expect(result).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '5' } });
    expect(context.metrics.values.ClientRateStoreError).toBe(1);
    expect(callsNamed(store, 'quota')).toEqual([]);
    expect(callsNamed(store, 'release')).toHaveLength(1);
  });

  test('a lease or budget failure still serves stale weather', async () => {
    for (const [hook, cacheStatus] of [['leaseError', 'stale-cache-error'], ['quotaError', 'stale-quota-error']]) {
      const store = new MemoryStore();
      store[hook] = failure;
      store.items.set(WEATHER_KEY, weatherItem({ freshFor: -5, staleFor: 500 }));
      const result = await make({ store, provider: { weather: async () => weatherPayload } }).execute(weatherRequest);
      expect(result.body).toMatchObject({ stale: true, cacheStatus });
    }
  });

  test('a failed lease release or cooldown write is counted, not thrown', async () => {
    const store = new MemoryStore();
    store.releaseError = failure;
    store.cooldownError = failure;
    const context = make({ store, provider: { weather: async () => { throw new UpstreamError('rate_limited', 429); } } });
    const result = await context.execute(weatherRequest);
    expect(result.statusCode).toBe(503);
    expect(context.metrics.values).toMatchObject({ CacheLeaseReleaseError: 1, ProviderCooldownWriteError: 1 });
    expect(context.metrics.values.ProviderCooldownStarted).toBeUndefined();
  });

  test('a cooldown another container already opened is not counted as started', async () => {
    const store = new MemoryStore();
    store.cooldownResult = false;
    const context = make({ store, provider: { weather: async () => { throw new UpstreamError('rate_limited', 429); } } });
    await context.execute(weatherRequest);
    expect(context.metrics.values.ProviderCooldownStarted).toBeUndefined();
    expect(context.metrics.values.UpstreamResponse429).toBe(1);
  });

  test('a waiter that never sees the refresh answers 503 for the lease length', async () => {
    const store = new MemoryStore();
    store.acquire = false;
    store.readSequence.push(null);
    store.getCache = async function getCache(key, consistent) {
      this.calls.push(['get', key, consistent]);
      return this.readSequence.length ? this.readSequence.shift() : { leaseOwner: 'winner', leaseUntil: nowSeconds + 5 };
    };
    const context = make({ store, provider: {} });
    const result = await context.execute(weatherRequest);
    expect(result).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '5' } });
    expect(store.calls.filter(([name]) => name === 'get')).toHaveLength(1 + baseConfig.leaseWaitAttempts);
    expect(context.metrics.values.RefreshInProgressResponse).toBe(1);
  });
});

describe('remembered provider refusals', () => {
  test('an exhausted month is remembered until the first of the next month', async () => {
    const store = new MemoryStore();
    store.reservation = { allowed: false, deniedWindow: 'month' };
    let clock = Date.parse('2026-08-29T16:10:00Z');
    const context = make({ store, now: () => clock, provider: { weather: async () => weatherPayload } });
    await context.execute(weatherRequest);
    expect(context.metrics.values.QuotaMonthDenied).toBe(1);

    store.reservation = { allowed: true };
    clock = Date.parse('2026-08-31T23:59:00Z');
    expect((await context.execute(weatherRequest)).statusCode).toBe(503);
    expect(callsNamed(store, 'quota')).toHaveLength(1);

    clock = Date.parse('2026-09-01T00:00:01Z');
    expect((await context.execute(weatherRequest)).body).toMatchObject({ cacheStatus: 'refreshed' });
  });

  test('a cooldown reported by the store is remembered until it ends', async () => {
    const store = new MemoryStore();
    store.reservation = { allowed: false, deniedWindow: 'cooldown', cooldownUntil: nowSeconds + 40, retryAfterSeconds: 40 };
    let clock = nowMs;
    const context = make({ store, now: () => clock, provider: { weather: async () => weatherPayload } });
    await context.execute(weatherRequest);

    store.reservation = { allowed: true };
    clock = nowMs + 39000;
    const blocked = await context.execute(weatherRequest);
    expect(blocked).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '1' } });
    expect(callsNamed(store, 'quota')).toHaveLength(1);

    clock = nowMs + 41000;
    expect((await context.execute(weatherRequest)).body).toMatchObject({ cacheStatus: 'refreshed' });
  });
});
