import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config.js';
import { createHandler } from '../src/handler.js';
import { RequestMetrics } from '../src/metrics.js';
import { ProviderClient } from '../src/provider.js';
import { createWeatherService } from '../src/service.js';
import { MemoryStore } from './helpers.js';

const START = Date.parse('2026-08-29T16:10:00Z');
const MINUTE = 60000;
const HOUR = 60 * MINUTE;

const providerReply = (url) => {
  if (url.pathname === '/data/2.5/weather') {
    return Response.json({
      dt: START / 1000,
      main: { temp: 74.25, humidity: 61 },
      weather: [{ main: 'Clear', description: 'clear sky' }],
      sys: { country: 'US' },
      name: 'Detroit'
    });
  }
  return Response.json([{ name: 'Detroit', state: 'Michigan', country: 'US', lat: 42.33, lon: -83.05 }]);
};

/**
 * The deployed request path with only the network, the table and the clock faked.
 * Every container shares the table; each has its own service, as in Lambda.
 */
function backend(env = {}, { realClock = false } = {}) {
  const world = { now: START, reply: providerReply, asked: [], logs: [], store: new MemoryStore() };
  const now = realClock ? undefined : () => world.now;
  const config = loadConfig({ CACHE_TABLE_NAME: 'cache', PROVIDER_API_KEY: 'secret-key', ...env });
  world.container = () => {
    const provider = new ProviderClient({
      apiKeyProvider: async () => config.inlineApiKey,
      baseUrl: config.providerBaseUrl,
      fetchImpl: async (url) => { world.asked.push(url); return world.reply(url); },
      now
    });
    const service = createWeatherService({ store: world.store, provider, config, now });
    const handler = createHandler({
      configProvider: () => config,
      serviceProvider: async () => service,
      metricsFactory: (options) => new RequestMetrics({ ...options, logger: (line) => world.logs.push(line), now })
    });
    return async (rawPath, rawQueryString, sourceIp = '203.0.113.10') => {
      const { statusCode, headers, body } = await handler({
        rawPath, rawQueryString, requestContext: { http: { method: 'GET', sourceIp } }
      });
      return { statusCode, headers, body: JSON.parse(body) };
    };
  };
  return world;
}
const DETROIT = ['/v1/weather', 'lat=42.33&lon=-83.05'];

describe('the whole backend request path', () => {
  test('each route asks the provider its own question and answers in its own shape', async () => {
    const world = backend();
    const get = world.container();
    const weather = await get(...DETROIT);
    const reverse = await get('/v1/locations/reverse', 'lat=42.33&lon=-83.05');
    const search = await get('/v1/locations/search', 'q=Detroit&limit=3');

    const place = { name: 'Detroit', state: 'Michigan', country: 'US', lat: 42.33, lon: -83.05 };
    expect(weather.body).toMatchObject({
      weather: { main: { temp: 74.25 } }, observedAt: '2026-08-29T16:10:00.000Z', stale: false
    });
    expect(reverse.body).toEqual({ location: place });
    expect(search.body).toEqual({ locations: [place] });
    expect(world.asked.map((url) => url.pathname)).toEqual(['/data/2.5/weather', '/geo/1.0/reverse', '/geo/1.0/direct']);
    const [weatherQuery, reverseQuery, searchQuery] = world.asked.map((url) => Object.fromEntries(url.searchParams));
    expect(weatherQuery).toMatchObject({ lat: '42.33', lon: '-83.05' });
    expect(reverseQuery).toMatchObject({ lat: '42.33', lon: '-83.05' });
    expect(searchQuery).toMatchObject({ q: 'Detroit', limit: '3' });
  });

  test('neighbours and spelling variants share one provider call', async () => {
    const world = backend();
    const get = world.container();
    await get('/v1/weather', 'lat=42.3301&lon=-83.0499');
    const neighbour = await get('/v1/weather', 'lat=42.3344&lon=-83.0512');
    expect(neighbour.body.cacheStatus).toBe('fresh-hit');

    await get('/v1/locations/search', 'q=Detroit');
    await get('/v1/locations/search', 'q=%20DETROIT%20&limit=5');
    expect(world.asked).toHaveLength(2);
  });

  // Runs on the default clock, lease owner and wait between polls, as deployed.
  test('two containers missing at once make one provider call and both answer', async () => {
    const world = backend({ CACHE_LEASE_WAIT_MS: '10' }, { realClock: true });
    world.reply = async (url) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return providerReply(url);
    };
    const replies = await Promise.all([world.container()(...DETROIT), world.container()(...DETROIT)]);
    expect(replies.map((reply) => reply.statusCode)).toEqual([200, 200]);
    expect(replies.map((reply) => reply.body.cacheStatus).sort()).toEqual(['coalesced-hit', 'refreshed']);
    expect(replies[0].body.weather).toEqual(replies[1].body.weather);
    expect(world.asked).toHaveLength(1);
  });

  test('an outage is bridged with stale weather for six hours, then admitted, then recovered from', async () => {
    const world = backend();
    const get = world.container();
    await get(...DETROIT);

    world.reply = () => new Response('down', { status: 503 });
    world.now = START + 20 * MINUTE - 1000;
    expect((await get(...DETROIT)).body.stale).toBe(false);
    world.now = START + 20 * MINUTE;
    const bridged = await get(...DETROIT);
    expect(bridged.body).toMatchObject({ stale: true, observedAt: '2026-08-29T16:10:00.000Z' });
    expect(bridged.headers.Warning).toContain('stale');
    world.now = START + 6 * HOUR - 1000;
    expect((await get(...DETROIT)).body.stale).toBe(true);
    world.now = START + 6 * HOUR;
    expect(await get(...DETROIT)).toMatchObject({ statusCode: 503, body: { code: 'temporarily_unavailable' } });

    world.reply = providerReply;
    expect((await get(...DETROIT)).body).toMatchObject({ stale: false, cacheStatus: 'refreshed' });
  });

  test('a provider 429 seen by one container holds back the others until the cooldown ends', async () => {
    const world = backend();
    world.reply = () => new Response('', { status: 429 });
    expect((await world.container()(...DETROIT)).statusCode).toBe(503);

    world.reply = providerReply;
    world.now = START + 59000;
    const other = world.container();
    expect(await other(...DETROIT)).toMatchObject({ statusCode: 503, headers: { 'Retry-After': '1' } });
    expect(world.asked).toHaveLength(1);
    world.now = START + 60000;
    expect((await other(...DETROIT)).statusCode).toBe(200);
  });

  test('the daily provider budget is shared by all containers and reopens at UTC midnight', async () => {
    const world = backend({ PROVIDER_DAILY_LIMIT: '1' });
    const [first, second] = [world.container(), world.container()];
    expect((await first(...DETROIT)).statusCode).toBe(200);
    expect((await second('/v1/weather', 'lat=1&lon=1')).statusCode).toBe(503);
    expect(world.asked).toHaveLength(1);

    world.now = Date.parse('2026-08-30T00:00:00Z');
    expect((await second('/v1/weather', 'lat=1&lon=1')).statusCode).toBe(200);
  });

  test('one address cannot drain the budget, and neither who asked nor what for is logged', async () => {
    const world = backend({ CLIENT_UPSTREAM_LIMIT: '1', CLIENT_RATE_PEPPER: '0123456789abcdef0123456789abcdef' });
    // the limit holds across containers
    expect((await world.container()('/v1/locations/search', 'q=Detroit')).statusCode).toBe(200);
    expect(await world.container()(...DETROIT))
      .toMatchObject({ statusCode: 429, body: { code: 'rate_limited' }, headers: { 'Retry-After': '300' } });
    expect((await world.container()(...DETROIT, '203.0.113.11')).statusCode).toBe(200);

    expect(world.logs).toHaveLength(3);
    expect(world.logs.join()).not.toMatch(/203\.0\.113|Detroit|42\.33|83\.05/i);
    // the table holds a digest of the address, and of the search text in its key
    const keys = [...world.store.items.keys()].join();
    expect(keys).toContain('CONTROL#CLIENT_UPSTREAM');
    expect(JSON.stringify([...world.store.items])).not.toContain('203.0.113');
    expect(keys).not.toMatch(/detroit/i);
  });
});
