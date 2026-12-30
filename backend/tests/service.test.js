import { describe, expect, test } from 'bun:test';
import { UpstreamError } from '../src/errors.js';
import { createWeatherService } from '../src/service.js';
import { baseConfig, limiterConfig, MemoryStore, MetricCollector, weatherPayload } from './helpers.js';

const nowMs = Date.parse('2026-08-29T16:10:00Z');
const nowSeconds = Math.floor(nowMs / 1000);
const weatherRequest = { kind: 'weather', lat: 42.33, lon: -83.05 };
const elsewhere = (lat) => ({ ...weatherRequest, lat });
const WEATHER_KEY = 'WX#42.33#-83.05';
const QUOTA_KEY = 'CONTROL#PROVIDER_QUOTA';
const ADDRESS = '203.0.113.10';
const iso = (epochSeconds) => new Date(epochSeconds * 1000).toISOString();

/** A stored weather item; ages are seconds relative to now (negative means already past). */
const weatherItem = ({ freshFor, staleFor }) => ({
  pk: WEATHER_KEY,
  payload: weatherPayload,
  negative: false,
  freshUntil: nowSeconds + freshFor,
  staleUntil: nowSeconds + staleFor,
  expiresAt: nowSeconds + staleFor + 3600
});
const storeWith = (...items) => new MemoryStore(new Map(items.map((item) => [item.pk, item])));
const staleItem = () => weatherItem({ freshFor: -5, staleFor: 500 });
/** The refresh lease as another container holds it, on top of whatever is cached. */
const leasedElsewhere = (item = { pk: WEATHER_KEY, expiresAt: nowSeconds + 65 }) => ({
  ...item, leaseOwner: 'winner', leaseUntil: nowSeconds + 5
});
const spentDay = { pk: QUOTA_KEY, version: 1, dayBucket: '2026-08-29', dayCount: baseConfig.quotaLimits.day };
const callsNamed = (store, name) => store.calls.filter(([call]) => call === name).map(([, input]) => input);
const writes = (store) => store.calls.filter(([name]) => name !== 'get').length;

/** One warm container. `upstream` answers every kind of lookup; `state.upstreamCalls` counts them. */
const make = ({
  store = new MemoryStore(),
  upstream = async () => weatherPayload,
  config = baseConfig,
  now = () => nowMs,
  sleep = async () => {}
} = {}) => {
  const metrics = new MetricCollector();
  const state = { upstreamCalls: 0 };
  const ask = async (request) => { state.upstreamCalls += 1; return upstream(request); };
  const service = createWeatherService({
    store,
    provider: { weather: ask, reverse: ask, search: ask },
    config,
    now,
    sleep,
    owner: () => 'lease-owner'
  });
  return {
    store,
    state,
    metrics,
    execute: (request, requestContext) => service(request, metrics, requestContext)
  };
};
const failing = (...error) => async () => { throw new UpstreamError(...error); };

describe('cached and refreshed weather', () => {
  test('a fresh shared hit is served without a write or a provider call', async () => {
    const context = make({ store: storeWith(weatherItem({ freshFor: 600, staleFor: 10000 })) });
    const result = await context.execute(weatherRequest);

    // the extension rejects a reply without observedAt, and versions up to 2.6 one without freshUntil
    expect(result).toEqual({
      statusCode: 200,
      body: {
        weather: weatherPayload.weather,
        observedAt: weatherPayload.observedAt,
        freshUntil: iso(nowSeconds + 600),
        stale: false,
        cacheStatus: 'fresh-hit',
        location: weatherPayload.location
      },
      headers: { 'Cache-Control': 'public, max-age=0, s-maxage=600' }
    });
    expect(context.metrics.values).toEqual({ CacheFreshHit: 1 });
    expect(writes(context.store)).toBe(0);
    expect(context.state.upstreamCalls).toBe(0);
  });

  test('a miss spends one provider call and is shared for 20 minutes, with a 6-hour stale fallback', async () => {
    const context = make();
    const result = await context.execute(weatherRequest);

    expect(result.body).toEqual({
      weather: weatherPayload.weather,
      observedAt: weatherPayload.observedAt,
      freshUntil: iso(nowSeconds + 1200),
      stale: false,
      cacheStatus: 'refreshed',
      location: weatherPayload.location
    });
    expect(result.headers).toEqual({ 'Cache-Control': 'public, max-age=0, s-maxage=1200' });
    // no lease attributes are left behind
    expect(context.store.items.get(WEATHER_KEY)).toEqual({
      pk: WEATHER_KEY,
      payload: weatherPayload,
      negative: false,
      freshUntil: nowSeconds + 1200,
      staleUntil: nowSeconds + 21600,
      expiresAt: nowSeconds + 25200
    });
    expect(context.store.items.get(QUOTA_KEY)).toMatchObject({ dayCount: 1, monthCount: 1 });
    expect(context.metrics.values).toMatchObject({
      CacheMiss: 1,
      QuotaReservation: 1,
      UpstreamAttempt: 1,
      UpstreamSuccess: 1,
      CacheWriteSuccess: 1
    });

    expect((await context.execute(weatherRequest)).body.cacheStatus).toBe('fresh-hit');
    expect(context.state.upstreamCalls).toBe(1);
  });

  test('freshness runs from when a slow provider answered, not from when it was asked', async () => {
    let clock = nowMs;
    const context = make({ now: () => clock, upstream: async () => { clock += 3000; return weatherPayload; } });
    const result = await context.execute(weatherRequest);
    expect(result.body.freshUntil).toBe(iso(nowSeconds + 1203));
    expect(context.store.items.get(WEATHER_KEY).staleUntil).toBe(nowSeconds + 21603);
    expect(context.metrics.values.UpstreamLatency).toBe(3000);
  });

  // The cache read and the lease condition must agree on this second, or a request in it
  // would neither be served nor be allowed to refresh.
  test('an item is refreshed from the very second it expires', async () => {
    const context = make({ store: storeWith(weatherItem({ freshFor: 0, staleFor: 500 })) });
    expect((await context.execute(weatherRequest)).body.cacheStatus).toBe('refreshed');
  });

  test('weather past its stale window is not served when the refresh fails', async () => {
    const context = make({
      store: storeWith(weatherItem({ freshFor: -20400, staleFor: 0 })),
      upstream: failing('server_error', 502)
    });
    expect(await context.execute(weatherRequest)).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '30' } });
    expect(context.metrics.values.CacheStaleServed).toBeUndefined();
  });

  test('weather for a spot the provider cannot name carries no location', async () => {
    const context = make({ upstream: async () => ({ ...weatherPayload, location: null }) });
    const { body } = await context.execute(weatherRequest);
    expect(body.weather).toEqual(weatherPayload.weather);
    expect(body).not.toHaveProperty('location');
  });
});

describe('place lookups', () => {
  const reverseRequest = { kind: 'reverse', lat: 45.5, lon: -73.57 };
  const searchRequest = { kind: 'search', query: 'Paris', normalizedQuery: 'paris', limit: 5 };
  const DAY = 86400;

  test('reverse lookups use their own key, the 30-day place lifetime and a bare location envelope', async () => {
    const place = { name: 'Montréal', state: 'Québec', country: 'CA', lat: 45.5, lon: -73.57 };
    const context = make({ upstream: async () => place });
    expect((await context.execute(reverseRequest)).body).toEqual({ location: place });
    expect(context.store.items.get('REV#45.50#-73.57')).toMatchObject({
      payload: place, negative: false, freshUntil: nowSeconds + 30 * DAY, staleUntil: nowSeconds + 30 * DAY
    });
  });

  test.each([
    ['a coordinate with no place', { kind: 'reverse', lat: 0, lon: 0 }, null, { location: null }],
    ['a search with no match', { ...searchRequest, query: 'Atlantis', normalizedQuery: 'atlantis' }, [], { locations: [] }]
  ])('%s is remembered for one day, then asked again', async (_label, request, nothing, body) => {
    let clock = nowMs;
    const context = make({ now: () => clock, upstream: async () => nothing });
    expect((await context.execute(request)).body).toEqual(body);
    // the table drops it soon after, too
    expect(callsNamed(context.store, 'put')[0]).toMatchObject({ negative: true, staleUntil: nowSeconds + DAY });

    clock += (DAY - 1) * 1000;
    expect((await context.execute(request)).body).toEqual(body);
    expect(context.metrics.values).toMatchObject({ CacheFreshHit: 1, CacheNegativeHit: 1 });
    expect(context.state.upstreamCalls).toBe(1);

    clock += 1000;
    await context.execute(request);
    expect(context.state.upstreamCalls).toBe(2);
  });

  test('a successful search is kept for 30 days, keyed by normalized query and limit', async () => {
    const places = [{ name: 'Paris', state: '', country: 'FR', lat: 48.86, lon: 2.35 }];
    const context = make({ upstream: async () => places });
    expect((await context.execute(searchRequest)).body).toEqual({ locations: places });
    const [stored] = callsNamed(context.store, 'put');
    expect(stored).toMatchObject({ negative: false, freshUntil: nowSeconds + 30 * DAY });

    // spelling variants share one entry
    await context.execute({ ...searchRequest, query: 'PARIS' });
    expect(context.state.upstreamCalls).toBe(1);
    // a 3-result answer must not be served to a 5-result request
    await context.execute({ ...searchRequest, limit: 3 });
    expect(context.state.upstreamCalls).toBe(2);
  });

  test('what people search for is not readable in the table keys', async () => {
    const context = make({ upstream: async () => [] });
    await context.execute(searchRequest);
    const [key] = [...context.store.items.keys()].filter((pk) => pk !== QUOTA_KEY);
    expect(key).toMatch(/^SEARCH#[0-9a-f]{64}$/);
  });
});

describe('one refresh at a time', () => {
  test('while another container refreshes, stale weather is served at once', async () => {
    const context = make({
      store: storeWith(leasedElsewhere(staleItem())),
      sleep: async () => { throw new Error('should not wait'); }
    });
    expect((await context.execute(weatherRequest)).body).toMatchObject({ stale: true, cacheStatus: 'stale-while-refresh' });
    expect(context.state.upstreamCalls).toBe(0);
    expect(context.metrics.values.CacheLeaseContended).toBe(1);
  });

  test('with nothing cached it waits for the winner and shares its answer', async () => {
    const store = storeWith(leasedElsewhere());
    let clock = nowMs;
    const sleeps = [];
    const context = make({
      store,
      now: () => clock,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
        clock += 1000;
        store.items.set(WEATHER_KEY, weatherItem({ freshFor: 1200, staleFor: 21600 }));
      }
    });
    const result = await context.execute(weatherRequest);
    expect(result.body).toMatchObject({ cacheStatus: 'coalesced-hit', observedAt: weatherPayload.observedAt });
    // the time spent waiting comes off the lifetime
    expect(result.headers).toEqual({ 'Cache-Control': 'public, max-age=0, s-maxage=1199' });
    expect(context.metrics.values.CacheWaitHit).toBe(1);
    expect(context.state.upstreamCalls).toBe(0);
    expect(sleeps).toEqual([baseConfig.leaseWaitMs]);
    // the first read may be eventually consistent; the poll after the wait must not be
    expect(store.calls.filter(([name]) => name === 'get').map(([, , consistent]) => consistent)).toEqual([false, true]);
  });

  test('a refresh that finished just before the lease was asked for is used, not repeated', async () => {
    const store = storeWith(weatherItem({ freshFor: 1200, staleFor: 21600 }));
    store.readSequence.push(null); // the first, eventually consistent read misses it
    const context = make({ store });
    expect((await context.execute(weatherRequest)).body.cacheStatus).toBe('coalesced-hit');
    expect(context.state.upstreamCalls).toBe(0);
  });

  test('a waiter that never sees the refresh answers 503 for the lease length', async () => {
    const context = make({ store: storeWith(leasedElsewhere()) });
    expect(await context.execute(weatherRequest)).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '5' } });
    expect(callsNamed(context.store, 'get')).toHaveLength(1 + baseConfig.leaseWaitAttempts);
    expect(context.metrics.values.RefreshInProgressResponse).toBe(1);
  });

  // Polling on would only hold a concurrency slot.
  test.each([
    ['the winner gives up without an answer', (store) => store.releaseLease({ key: WEATHER_KEY, owner: 'winner' }), 0, 'CacheWaitAbandoned'],
    ['the winner dies and its lease runs out', () => {}, 6000, 'CacheWaitAbandoned'],
    ['the cache cannot be read', (store) => { store.readError = new Error('dynamo unavailable'); }, 0, 'CacheReadError']
  ])('a waiter stops polling once %s', async (_label, event, elapsedMs, metric) => {
    const store = storeWith(leasedElsewhere());
    let clock = nowMs;
    const context = make({
      store,
      config: { ...baseConfig, leaseWaitAttempts: 8 },
      now: () => clock,
      sleep: async () => { clock += elapsedMs; await event(store); }
    });
    expect((await context.execute(weatherRequest)).statusCode).toBe(503);
    expect(callsNamed(store, 'get')).toHaveLength(2);
    expect(context.metrics.values[metric]).toBe(1);
  });

  test('a refresh that outlives its lease cannot overwrite the newer one', async () => {
    const store = new MemoryStore();
    let clock = nowMs;
    const newer = { ...weatherPayload, observedAt: '2026-08-29T16:10:06.000Z' };
    const context = make({
      store,
      now: () => clock,
      upstream: async () => {
        clock += 6000;
        const lease = { key: WEATHER_KEY, owner: 'another', nowEpochSeconds: nowSeconds + 6 };
        expect(await store.tryAcquireLease({ ...lease, leaseSeconds: 5 })).toBe(true);
        await store.putCache({
          ...lease, payload: newer, negative: false, freshUntil: nowSeconds + 1206, staleUntil: nowSeconds + 21606
        });
        return weatherPayload;
      }
    });
    const result = await context.execute(weatherRequest);
    // the caller still gets the answer it waited for
    expect(result.body).toMatchObject({ cacheStatus: 'refreshed', observedAt: weatherPayload.observedAt });
    expect(store.items.get(WEATHER_KEY).payload).toEqual(newer);
    expect(context.metrics.values.CacheWriteConflict).toBe(1);
    expect(context.metrics.values.CacheWriteSuccess).toBeUndefined();
  });

  test('a failed refresh gives the lease back and leaves the stored item as it was', async () => {
    const context = make({ store: storeWith(staleItem()), upstream: failing('server_error', 502) });
    await context.execute(weatherRequest);
    // including expiresAt: a lease must not shorten how long the table keeps the item
    expect(context.store.items.get(WEATHER_KEY)).toEqual(staleItem());
  });

  test('provider data is still returned, and the lease released, when the cache write fails', async () => {
    const store = new MemoryStore();
    store.putError = new Error('dynamo unavailable');
    const context = make({ store });
    expect(await context.execute(weatherRequest)).toMatchObject({ statusCode: 200, body: { weather: weatherPayload.weather } });
    expect(context.metrics.values.CacheWriteError).toBe(1);
    expect(store.items.get(WEATHER_KEY)).not.toHaveProperty('leaseOwner');
  });
});

describe('per-address miss limits', () => {
  test('each address has its own budget, which cache hits do not spend', async () => {
    const context = make({ config: limiterConfig({ clientUpstreamLimit: 2 }) });
    const ask = (lat, clientIp = ADDRESS) => context.execute(elsewhere(lat), { clientIp });
    await ask(1);
    await ask(2);
    expect(await ask(3)).toEqual({
      statusCode: 429,
      body: { code: 'rate_limited' },
      // 16:10 opens a five-minute window
      headers: { 'Cache-Control': 'private, no-store', 'Retry-After': '300' }
    });
    expect(context.metrics.values).toMatchObject({ ClientUpstreamReservation: 2, ClientUpstreamRateRefused: 1 });
    // a refused address costs the shared provider budget nothing and does not block the place
    expect(context.store.items.get(QUOTA_KEY).dayCount).toBe(2);
    expect(context.store.items.get('WX#3.00#-83.05')).not.toHaveProperty('leaseOwner');

    expect((await ask(1)).body.cacheStatus).toBe('fresh-hit');
    expect((await ask(3, '203.0.113.11')).body.cacheStatus).toBe('refreshed');
  });

  test('an address over its UTC-day budget is refused, and told to check back within the hour', async () => {
    const context = make({ config: limiterConfig({ clientUpstreamDailyLimit: 1 }) });
    await context.execute(elsewhere(1), { clientIp: ADDRESS });
    expect(context.metrics.values).toMatchObject({ ClientUpstreamReservation: 1 });
    expect(context.metrics.values.ClientUpstreamDailyRefused).toBeUndefined();

    expect(await context.execute(elsewhere(2), { clientIp: ADDRESS }))
      .toMatchObject({ statusCode: 429, headers: { 'Retry-After': '3600' } });
    expect(context.metrics.values).toMatchObject({ ClientUpstreamRateRefused: 1, ClientUpstreamDailyRefused: 1 });
    expect(context.state.upstreamCalls).toBe(1);
  });

  test('near midnight a daily refusal names the seconds left in the day', async () => {
    const context = make({
      config: limiterConfig({ clientUpstreamDailyLimit: 1 }),
      now: () => Date.parse('2026-08-29T23:50:00Z')
    });
    await context.execute(elsewhere(1), { clientIp: ADDRESS });
    expect((await context.execute(elsewhere(2), { clientIp: ADDRESS })).headers['Retry-After']).toBe('600');
  });

  test('a short-window refusal is not reported as a daily one', async () => {
    const context = make({ config: limiterConfig({ clientUpstreamLimit: 1, clientUpstreamDailyLimit: 300 }) });
    await context.execute(elsewhere(1), { clientIp: ADDRESS });
    await context.execute(elsewhere(2), { clientIp: ADDRESS });
    expect(context.metrics.values.ClientUpstreamRateRefused).toBe(1);
    expect(context.metrics.values.ClientUpstreamDailyRefused).toBeUndefined();
  });

  test('a request with no usable address is refused before any budget is touched', async () => {
    const context = make({ config: limiterConfig() });
    expect(await context.execute(weatherRequest, { clientIp: null }))
      .toMatchObject({ statusCode: 503, headers: { 'Retry-After': '5' } });
    expect(context.metrics.values.ClientIdentityMissing).toBe(1);
    expect([...context.store.items.keys()]).toEqual([WEATHER_KEY]);
    expect(context.state.upstreamCalls).toBe(0);
  });

  test('the address is only ever stored as a keyed digest that changes with every window', async () => {
    const digests = async ({ at = nowMs, clientIp = ADDRESS, ...overrides } = {}) => {
      const context = make({ config: limiterConfig({ clientUpstreamDailyLimit: 300, ...overrides }), now: () => at });
      await context.execute(weatherRequest, { clientIp });
      expect(JSON.stringify([...context.store.items, context.store.calls])).not.toContain(clientIp);
      const found = callsNamed(context.store, 'clientQuota').map((input) => input.fingerprint);
      expect(found).toHaveLength(2);
      return found;
    };
    const [short, daily] = await digests();
    expect(short).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // or the two windows of one address could be linked
    expect(daily).not.toBe(short);

    // one bucket for the whole window, or the limit would never be reached
    expect(await digests({ at: nowMs + 299000 })).toEqual([short, daily]);
    const [nextWindow, sameDay] = await digests({ at: nowMs + 300000 });
    expect(nextWindow).not.toBe(short);
    expect(sameDay).toBe(daily);
    expect((await digests({ at: nowMs + 86400000 }))[1]).not.toBe(daily);

    // without the secret, hashing every IPv4 address would reveal who asked
    expect((await digests({ clientRatePepper: 'another-pepper-another-pepper-xx' }))[0]).not.toBe(short);
  });

  test('a limit of 0 switches that window off', async () => {
    const windows = async (config) => {
      const context = make({ config });
      await context.execute(weatherRequest, { clientIp: ADDRESS });
      return callsNamed(context.store, 'clientQuota').map((input) => input.windowSeconds);
    };
    expect(await windows(baseConfig)).toEqual([]);
    expect(await windows(limiterConfig())).toEqual([300]);
    expect(await windows(limiterConfig({ clientUpstreamDailyLimit: 300 }))).toEqual([300, 86400]);
  });
});

describe('the shared provider budget', () => {
  test.each([
    ['the rate bucket is empty', { rateTokens: 0, rateUpdatedAt: nowSeconds }, 'QuotaRateDenied', '2'],
    ['a provider cooldown is running', { cooldownUntil: nowSeconds + 37 }, 'QuotaCooldownDenied', '37'],
    ['the day is spent', { dayBucket: '2026-08-29', dayCount: 25000 }, 'QuotaDayDenied', '300'],
    ['the month is spent', { monthBucket: '2026-08', monthCount: 800000 }, 'QuotaMonthDenied', '300']
  ])('when %s the provider is not called and the reason is counted', async (_label, quota, metric, retryAfter) => {
    const context = make({ store: storeWith({ pk: QUOTA_KEY, version: 1, ...quota }) });
    expect(await context.execute(weatherRequest)).toMatchObject({ statusCode: 503, headers: { 'Retry-After': retryAfter } });
    expect(context.state.upstreamCalls).toBe(0);
    expect(context.metrics.values).toMatchObject({ UpstreamSuppressedQuota: 1, ProviderBudgetRefused: 1, [metric]: 1 });
    expect(context.store.items.get(WEATHER_KEY)).not.toHaveProperty('leaseOwner');
  });

  test('a spent day is remembered so later misses skip every DynamoDB write', async () => {
    const context = make({ store: storeWith(spentDay, staleItem()) });
    await context.execute(elsewhere(1));
    const writesAfterFirst = writes(context.store);

    expect((await context.execute(weatherRequest)).body).toMatchObject({ stale: true, cacheStatus: 'stale-quota-limit' });
    // capped, so clients re-check well before the UTC day reopens
    expect(await context.execute(elsewhere(2))).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '300' } });
    expect(writes(context.store)).toBe(writesAfterFirst);
    expect(context.metrics.values).toMatchObject({
      UpstreamSuppressedQuota: 3, ProviderBudgetRefused: 3, QuotaKnownBlocked: 2
    });
  });

  test.each([
    ['day', spentDay, '2026-08-29T23:59:59Z', '2026-08-30T00:00:00Z'],
    ['month', { pk: QUOTA_KEY, version: 1, monthBucket: '2026-08', monthCount: 800000 }, '2026-08-31T23:59:59Z', '2026-09-01T00:00:00Z'],
    ['cooldown', { pk: QUOTA_KEY, version: 1, cooldownUntil: nowSeconds + 40 }, '2026-08-29T16:10:39Z', '2026-08-29T16:10:40Z']
  ])('a remembered %s refusal ends exactly when the budget reopens', async (_window, quota, lastBlocked, reopened) => {
    let clock = nowMs;
    const context = make({ store: storeWith(quota), now: () => clock });
    await context.execute(weatherRequest);

    clock = Date.parse(lastBlocked);
    expect(await context.execute(weatherRequest)).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '1' } });
    expect(callsNamed(context.store, 'quota')).toHaveLength(1);

    clock = Date.parse(reopened);
    expect((await context.execute(weatherRequest)).body.cacheStatus).toBe('refreshed');
  });

  test('an empty rate bucket is not remembered, because it refills within seconds', async () => {
    let clock = nowMs;
    const store = storeWith({ pk: QUOTA_KEY, version: 1, rateTokens: 0, rateUpdatedAt: nowSeconds });
    const context = make({ store, now: () => clock });
    expect((await context.execute(weatherRequest)).statusCode).toBe(503);
    clock += 2000;
    expect((await context.execute(weatherRequest)).body.cacheStatus).toBe('refreshed');
  });
});

describe('provider failures', () => {
  test('a 429 is answered with a plain 503 and stops all provider calls for the cooldown', async () => {
    let clock = nowMs;
    let limited = true;
    const context = make({
      now: () => clock,
      upstream: async () => {
        clock += 2000;
        if (limited) throw new UpstreamError('rate_limited', 429);
        return weatherPayload;
      }
    });
    expect(await context.execute(weatherRequest)).toEqual({
      statusCode: 503,
      body: { code: 'temporarily_unavailable' },
      headers: { 'Cache-Control': 'private, no-store', 'Retry-After': '60' }
    });
    // counted from the 429, and shared with the other containers through the table
    expect(context.store.items.get(QUOTA_KEY).cooldownUntil).toBe(nowSeconds + 62);
    expect(context.metrics.values).toMatchObject({ UpstreamResponse429: 1, ProviderCooldownStarted: 1 });

    limited = false;
    clock = nowMs + 61000;
    expect(await context.execute(weatherRequest)).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '1' } });
    expect(context.state.upstreamCalls).toBe(1);
    expect(callsNamed(context.store, 'quota')).toHaveLength(1);

    clock = nowMs + 62000;
    expect((await context.execute(weatherRequest)).body.cacheStatus).toBe('refreshed');
  });

  test('any other failure does not stop the next attempt', async () => {
    let failures = 1;
    const context = make({
      upstream: async () => {
        if (failures > 0) { failures -= 1; throw new UpstreamError('timeout'); }
        return weatherPayload;
      }
    });
    expect(await context.execute(weatherRequest)).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '30' } });
    expect(context.store.items.get(QUOTA_KEY)).not.toHaveProperty('cooldownUntil');
    expect((await context.execute(weatherRequest)).body.cacheStatus).toBe('refreshed');
  });

  test('a rejected provider key is counted under the metric its alarm watches', async () => {
    const context = make({ upstream: failing('client_error', 401) });
    expect((await context.execute(weatherRequest)).statusCode).toBe(503);
    expect(context.metrics.values.UpstreamAuthDenied).toBe(1);
    expect(context.metrics.values.UpstreamResponse4xx).toBeUndefined();
  });

  test('a cooldown another container opened first is not counted as started here', async () => {
    const store = new MemoryStore();
    const context = make({
      store,
      upstream: async () => {
        await store.startProviderCooldown({ nowEpochSeconds: nowSeconds, cooldownSeconds: 60 });
        throw new UpstreamError('rate_limited', 429);
      }
    });
    await context.execute(weatherRequest);
    expect(context.metrics.values.ProviderCooldownStarted).toBeUndefined();
    expect(context.metrics.values.UpstreamResponse429).toBe(1);
  });
});

describe('store failures and refusals degrade instead of throwing', () => {
  const failure = new Error('dynamo unavailable');

  test.each([
    ['the cache read', 'readError', 'CacheReadError', '5'],
    ['the lease write', 'leaseError', 'CacheLeaseError', '5'],
    ['the address limiter', 'clientQuotaError', 'ClientRateStoreError', '5'],
    ['the provider budget', 'quotaError', 'QuotaStoreError', '30']
  ])('%s failing answers 503 with a retry time and never reaches the provider', async (_label, hook, metric, retryAfter) => {
    const store = new MemoryStore();
    store[hook] = failure;
    const context = make({ store, config: limiterConfig() });
    expect(await context.execute(weatherRequest, { clientIp: ADDRESS })).toEqual({
      statusCode: 503,
      body: { code: 'temporarily_unavailable' },
      headers: { 'Cache-Control': 'private, no-store', 'Retry-After': retryAfter }
    });
    expect(context.metrics.values[metric]).toBe(1);
    expect(context.state.upstreamCalls).toBe(0);
    expect(store.items.get(WEATHER_KEY)?.leaseOwner).toBeUndefined();
  });

  test.each([
    ['the lease write fails', { leaseError: failure }, {}, 'stale-cache-error'],
    ['the address limiter fails', { clientQuotaError: failure }, {}, 'stale-client-rate-error'],
    ['the address is unknown', {}, { clientIp: null }, 'stale-client-identity-error'],
    ['the address is over its limit', {}, { spent: 1 }, 'stale-client-rate-limit'],
    ['the provider budget cannot be read', { quotaError: failure }, {}, 'stale-quota-error'],
    ['the provider budget is spent', {}, { quota: spentDay }, 'stale-quota-limit'],
    ['the provider fails', {}, { upstream: failing('server_error', 502) }, 'stale-upstream-error']
  ])('stale weather is still served when %s', async (_label, hooks, { clientIp = ADDRESS, spent = 0, quota, upstream }, cacheStatus) => {
    const store = Object.assign(storeWith(staleItem(), ...(quota ? [quota] : [])), hooks);
    const context = make({ store, upstream, config: limiterConfig({ clientUpstreamLimit: 1 }) });
    for (let miss = 0; miss < spent; miss += 1) await context.execute(elsewhere(miss), { clientIp });

    expect(await context.execute(weatherRequest, { clientIp })).toEqual({
      statusCode: 200,
      body: {
        weather: weatherPayload.weather,
        observedAt: weatherPayload.observedAt,
        freshUntil: iso(nowSeconds - 5),
        stale: true,
        cacheStatus,
        location: weatherPayload.location
      },
      // shared caches may hold it only briefly, so a recovery shows quickly
      headers: { 'Cache-Control': 'public, max-age=0, s-maxage=30', Warning: '110 - "Response is stale"' }
    });
    expect(context.metrics.values.CacheStaleServed).toBe(1);
    // the next request can try the refresh again
    expect(store.items.get(WEATHER_KEY)).toEqual(staleItem());
  });

  test('a failed lease release or cooldown write is counted, not thrown', async () => {
    const store = Object.assign(new MemoryStore(), { releaseError: failure, cooldownError: failure });
    const context = make({ store, upstream: failing('rate_limited', 429) });
    expect((await context.execute(weatherRequest)).statusCode).toBe(503);
    expect(context.metrics.values).toMatchObject({ CacheLeaseReleaseError: 1, ProviderCooldownWriteError: 1 });
    expect(context.metrics.values.ProviderCooldownStarted).toBeUndefined();
  });
});
