import { describe, expect, test } from 'bun:test';
import { ProviderClient } from '../src/provider.js';

const NOW = Date.parse('2026-08-29T16:10:00Z');

const client = (fetchImpl, options = {}) => new ProviderClient({
  fetchImpl,
  apiKeyProvider: async () => 'secret-key',
  baseUrl: 'https://weather.invalid',
  timeoutMs: 50,
  maximumBytes: 1024,
  now: () => NOW,
  ...options
});

const weatherBody = (overrides = {}) => ({
  dt: 1788020000,
  main: { temp: 74.25, humidity: 61, pressure: 1000 },
  weather: [{ id: 800, main: 'Clear', description: 'clear sky', icon: '01d' }],
  wind: { speed: 5.5, deg: 180 },
  sys: { sunrise: 1787990000, sunset: 1788039000, country: 'us' },
  timezone: -14400,
  name: 'Detroit',
  ignored: 'never returned',
  ...overrides
});

/** Runs one request and returns the URL the adapter asked the provider for. */
async function requestedUrl(call, body) {
  let url;
  await call(client(async (requested) => {
    url = requested;
    return Response.json(body);
  }));
  return url;
}

describe('provider adapter', () => {
  test('returns only the app-compatible weather fields in imperial units', async () => {
    const result = await client(async () => Response.json(weatherBody())).weather({ lat: 42.33, lon: -83.05 });

    expect(result).toEqual({
      weather: {
        weather: [{ main: 'Clear', description: 'clear sky' }],
        main: { temp: 74.25, humidity: 61 },
        wind: { speed: 5.5 },
        sys: { sunrise: 1787990000, sunset: 1788039000, country: 'US' },
        timezone: -14400,
        name: 'Detroit'
      },
      location: { name: 'Detroit', state: '', country: 'US' },
      observedAt: new Date(1788020000 * 1000).toISOString()
    });
  });

  test('asks the provider for the right endpoint and parameters', async () => {
    const weather = await requestedUrl((c) => c.weather({ lat: 42.33, lon: -83.05 }), weatherBody());
    expect(weather.origin + weather.pathname).toBe('https://weather.invalid/data/2.5/weather');
    expect(Object.fromEntries(weather.searchParams)).toEqual({
      lat: '42.33', lon: '-83.05', units: 'imperial', appid: 'secret-key'
    });

    const reverse = await requestedUrl((c) => c.reverse({ lat: 45.5, lon: -73.57 }), []);
    expect(reverse.pathname).toBe('/geo/1.0/reverse');
    expect(Object.fromEntries(reverse.searchParams)).toEqual({
      lat: '45.5', lon: '-73.57', limit: '1', appid: 'secret-key'
    });

    const search = await requestedUrl((c) => c.search({ query: 'São Paulo', limit: 3 }), []);
    expect(search.pathname).toBe('/geo/1.0/direct');
    expect(Object.fromEntries(search.searchParams)).toEqual({ q: 'São Paulo', limit: '3', appid: 'secret-key' });
  });

  test('an observation time that is missing or implausible falls back to now', async () => {
    const observedAt = async (dt) => (await client(async () => Response.json(weatherBody({ dt })))
      .weather({ lat: 1, lon: 2 })).observedAt;
    const now = new Date(NOW).toISOString();

    expect(await observedAt(undefined)).toBe(now);
    expect(await observedAt('1788020000')).toBe(now);
    expect(await observedAt(1788020000000)).toBe(now); // milliseconds sent as seconds
    expect(await observedAt(Math.floor(NOW / 1000) + 2 * 86400)).toBe(now);
    expect(await observedAt(900000000)).toBe(now); // before 2000
    expect(await observedAt(Math.floor(NOW / 1000) - 600)).toBe(new Date(NOW - 600000).toISOString());
  });

  test('drops out-of-range optional weather fields instead of forwarding them', async () => {
    const result = await client(async () => Response.json(weatherBody({
      main: { temp: 50, humidity: 140 },
      wind: { speed: -3 },
      sys: {},
      timezone: 'UTC',
      name: ''
    }))).weather({ lat: 1, lon: 2 });
    expect(result.weather).toEqual({
      weather: [{ main: 'Clear', description: 'clear sky' }],
      main: { temp: 50 },
      wind: {},
      sys: {}
    });
    expect(result.location).toBeNull();
  });

  test('maps reverse and search results to a provider-neutral shape', async () => {
    const reverse = await client(async () => Response.json([
      { name: 'Montréal', state: 'Québec', country: 'ca', lat: 45.5, lon: -73.57, local_names: { en: 'Montreal' } }
    ])).reverse({ lat: 45.5, lon: -73.57 });
    expect(reverse).toEqual({ name: 'Montréal', state: 'Québec', country: 'CA', lat: 45.5, lon: -73.57 });

    expect(await client(async () => Response.json([])).reverse({ lat: 0, lon: 0 })).toBeNull();
    expect(await client(async () => Response.json([])).search({ query: 'Atlantis', limit: 5 })).toEqual([]);
  });

  test('a search returns at most the requested number of places', async () => {
    const places = ['A', 'B', 'C', 'D'].map((name, index) => ({ name, country: 'us', lat: index, lon: index }));
    const results = await client(async () => Response.json(places)).search({ query: 'x', limit: 2 });
    expect(results.map((place) => place.name)).toEqual(['A', 'B']);
  });

  test('drops a malformed search candidate instead of failing the whole query', async () => {
    const results = await client(async () => Response.json([
      { name: 'Detroit', state: 'Michigan', country: 'us', lat: 42.33, lon: -83.05 },
      { name: '', lat: 1, lon: 2 },
      { name: 'Detroit Lakes', country: 'us', lat: 'bad', lon: -95.85 },
      { name: 'Nowhere', lat: 91, lon: 0 },
      { name: 'Nowhere', lat: 0, lon: -181 }
    ])).search({ query: 'Detroit', limit: 5 });
    expect(results).toEqual([
      { name: 'Detroit', state: 'Michigan', country: 'US', lat: 42.33, lon: -83.05 }
    ]);
  });

  test.each([
    ['a reverse result with no name', (c) => c.reverse({ lat: 1, lon: 2 }), [{ lat: 1, lon: 2 }]],
    ['a reverse payload that is not a list', (c) => c.reverse({ lat: 1, lon: 2 }), { name: 'x' }],
    ['a search payload that is not a list', (c) => c.search({ query: 'x', limit: 5 }), { name: 'x' }],
    ['weather with no condition', (c) => c.weather({ lat: 1, lon: 2 }), { main: { temp: 70 }, weather: [] }],
    ['weather with no temperature', (c) => c.weather({ lat: 1, lon: 2 }), { main: {}, weather: [{ main: 'Clear' }] }],
    ['weather with a string temperature', (c) => c.weather({ lat: 1, lon: 2 }), { main: { temp: '70' }, weather: [{ main: 'Clear' }] }]
  ])('rejects %s as an invalid response', async (_label, call, body) => {
    await expect(call(client(async () => Response.json(body)))).rejects.toMatchObject({
      name: 'UpstreamError', kind: 'invalid_response'
    });
  });

  test.each([
    [429, 'rate_limited'],
    [503, 'server_error'],
    [401, 'client_error'],
    [404, 'client_error']
  ])('classifies HTTP %s as %s and keeps the provider body and key out of the error', async (status, kind) => {
    let error;
    try {
      await client(async () => new Response('private provider detail', { status })).weather({ lat: 1, lon: 2 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ name: 'UpstreamError', kind, statusCode: status, message: kind });
    const everything = JSON.stringify({ ...error, message: error.message, stack: error.stack });
    expect(everything).not.toContain('private provider detail');
    expect(everything).not.toContain('secret-key');
    expect(everything).not.toContain('weather.invalid');
  });

  test.each([401, 403])('invalidates the rejected cached credential after a %s', async (status) => {
    const apiKeyProvider = async () => 'old-key';
    const rejected = [];
    apiKeyProvider.invalidate = (key) => rejected.push(key);
    await expect(client(async () => new Response('', { status }), { apiKeyProvider })
      .weather({ lat: 1, lon: 2 })).rejects.toMatchObject({ kind: 'client_error', statusCode: status });
    expect(rejected).toEqual(['old-key']);
  });

  test('keeps the credential after an unrelated client error', async () => {
    const apiKeyProvider = async () => 'good-key';
    const rejected = [];
    apiKeyProvider.invalidate = (key) => rejected.push(key);
    await expect(client(async () => new Response('', { status: 404 }), { apiKeyProvider })
      .weather({ lat: 1, lon: 2 })).rejects.toMatchObject({ kind: 'client_error' });
    expect(rejected).toEqual([]);
  });

  test('classifies a missing or failing secret as a configuration error without calling the provider', async () => {
    let calls = 0;
    const fetchImpl = async () => { calls += 1; return Response.json({}); };
    const failing = async () => { throw new Error('secret unavailable'); };
    await expect(client(fetchImpl, { apiKeyProvider: failing }).weather({ lat: 1, lon: 2 }))
      .rejects.toMatchObject({ kind: 'configuration' });
    await expect(client(fetchImpl, { apiKeyProvider: async () => '' }).weather({ lat: 1, lon: 2 }))
      .rejects.toMatchObject({ kind: 'configuration' });
    expect(calls).toBe(0);
  });

  test('a connection failure is a network error, not a timeout', async () => {
    await expect(client(async () => { throw new TypeError('fetch failed'); }).weather({ lat: 1, lon: 2 }))
      .rejects.toMatchObject({ kind: 'network_error' });
  });

  test('rejects unparseable JSON', async () => {
    await expect(client(async () => new Response('{"main":')).weather({ lat: 1, lon: 2 }))
      .rejects.toMatchObject({ kind: 'invalid_response' });
  });

  // Each body is valid weather JSON, so only a size check can refuse it.
  describe('oversized responses', () => {
    const oversized = JSON.stringify(weatherBody({ padding: 'x'.repeat(2000) }));

    test('accepts the same payload when it fits', async () => {
      const result = await client(async () => new Response(oversized), { maximumBytes: 65536 })
        .weather({ lat: 1, lon: 2 });
      expect(result.weather.main.temp).toBe(74.25);
    });

    test('refuses a streamed body once it passes the limit', async () => {
      await expect(client(async () => new Response(oversized)).weather({ lat: 1, lon: 2 }))
        .rejects.toMatchObject({ kind: 'invalid_response' });
    });

    test('refuses on the declared length before reading the body', async () => {
      let bodyRead = false;
      const fetchImpl = async () => ({
        status: 200,
        ok: true,
        headers: { get: (name) => (name === 'content-length' ? '5000' : null) },
        arrayBuffer: async () => { bodyRead = true; return new TextEncoder().encode('{}').buffer; }
      });
      await expect(client(fetchImpl).weather({ lat: 1, lon: 2 })).rejects.toMatchObject({ kind: 'invalid_response' });
      expect(bodyRead).toBe(false);
    });

    test('refuses a buffered body with no readable stream', async () => {
      const fetchImpl = async () => ({
        status: 200,
        ok: true,
        headers: { get: () => null },
        arrayBuffer: async () => new TextEncoder().encode(oversized).buffer
      });
      await expect(client(fetchImpl).weather({ lat: 1, lon: 2 })).rejects.toMatchObject({ kind: 'invalid_response' });
    });
  });

  test('aborts a stalled request and classifies it as a timeout', async () => {
    const fetchImpl = (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    await expect(client(fetchImpl, { timeoutMs: 10 }).weather({ lat: 1, lon: 2 }))
      .rejects.toMatchObject({ kind: 'timeout' });
  });

  test('keeps the timeout active while reading the response body', async () => {
    const fetchImpl = async (_url, { signal }) => ({
      status: 200,
      ok: true,
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: () => new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('body stalled')), { once: true });
          })
        })
      }
    });
    await expect(client(fetchImpl, { timeoutMs: 10 }).weather({ lat: 1, lon: 2 }))
      .rejects.toMatchObject({ kind: 'timeout' });
  });
});
