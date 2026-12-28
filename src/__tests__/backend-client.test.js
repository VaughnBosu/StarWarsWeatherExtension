import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  BackendRequestError,
  buildWeatherCoordinateKey,
  getReverseLocation,
  getWeather,
  normalizeLocationQuery,
  searchLocations
} from '../backend-client.js';
import { createFetchMock } from './testUtils.js';

const realFetch = globalThis.fetch;
const realBackendBaseUrl = globalThis.BACKEND_BASE_URL;

const VALID_WEATHER_RESPONSE = Object.freeze({
  weather: {
    weather: [{ main: 'Clear', description: 'clear sky' }],
    main: { temp: 74, humidity: 40 },
    wind: { speed: 6 },
    name: 'Detroit',
    sys: { country: 'US' }
  },
  observedAt: '2026-08-29T12:00:00.000Z',
  freshUntil: '2026-08-29T12:20:00.000Z',
  stale: false,
  cacheStatus: 'miss',
  location: { name: 'Detroit', state: 'Michigan', country: 'US' }
});

beforeEach(() => {
  globalThis.BACKEND_BASE_URL = 'https://weather.example.test';
});

afterEach(() => {
  if (realFetch) globalThis.fetch = realFetch; else delete globalThis.fetch;
  if (realBackendBaseUrl) {
    globalThis.BACKEND_BASE_URL = realBackendBaseUrl;
  } else {
    delete globalThis.BACKEND_BASE_URL;
  }
});

describe('backend configuration', () => {
  test('requires a configured backend and never falls back to a provider key', async () => {
    delete globalThis.BACKEND_BASE_URL;
    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({
      code: 'backend_not_configured'
    });
  });

  test.each([
    ['plain HTTP on a public host', 'http://weather.example.test', 'must use HTTPS'],
    ['embedded credentials', 'https://user:pass@weather.example.test', 'configuration is invalid'],
    ['a query string', 'https://weather.example.test?key=1', 'configuration is invalid'],
    ['a fragment', 'https://weather.example.test#x', 'configuration is invalid'],
    ['text that is not a URL', 'weather service', 'configuration is invalid'],
    ['an empty value', '   ', 'not configured']
  ])('refuses a backend URL with %s before any request', async (_label, url, message) => {
    globalThis.BACKEND_BASE_URL = url;
    globalThis.fetch = createFetchMock([{ json: VALID_WEATHER_RESPONSE }]);
    const error = await getWeather(42.33, -83.05).catch((caught) => caught);
    expect(error).toBeInstanceOf(BackendRequestError);
    expect(error.message).toContain(message);
    expect(error.code).toBe('backend_not_configured');
    expect(globalThis.fetch.calls).toHaveLength(0);
  });

  test.each([
    ['http://localhost:8787', 'http://localhost:8787/v1/weather'],
    ['http://127.0.0.1:8787/', 'http://127.0.0.1:8787/v1/weather'],
    ['https://weather.example.test/prod/', 'https://weather.example.test/prod/v1/weather']
  ])('accepts %s for local development or a stage path', async (base, expected) => {
    globalThis.BACKEND_BASE_URL = base;
    globalThis.fetch = createFetchMock([{ json: VALID_WEATHER_RESPONSE }]);
    await getWeather(42.33, -83.05);
    const url = new URL(globalThis.fetch.calls[0]);
    expect(url.origin + url.pathname).toBe(expected);
  });
});

describe('weather requests', () => {
  test('uses the provider-neutral route and validates the response', async () => {
    globalThis.fetch = createFetchMock([{ json: VALID_WEATHER_RESPONSE }]);

    const result = await getWeather(42.33, -83.05);

    const url = new URL(globalThis.fetch.calls[0]);
    expect(url.pathname).toBe('/v1/weather');
    expect(url.searchParams.get('lat')).toBe('42.33');
    expect(url.searchParams.get('lon')).toBe('-83.05');
    expect(url.searchParams.has('appid')).toBe(false);
    expect(result).toEqual({
      weather: VALID_WEATHER_RESPONSE.weather,
      observedAt: '2026-08-29T12:00:00.000Z',
      freshUntil: '2026-08-29T12:20:00.000Z',
      stale: false,
      cacheStatus: 'miss',
      location: { name: 'Detroit', state: 'Michigan', country: 'US' }
    });
  });

  test('sends an anonymous GET: no cookies, JSON only', async () => {
    const seen = [];
    globalThis.fetch = async (url, options) => {
      seen.push(options);
      return { ok: true, status: 200, json: async () => VALID_WEATHER_RESPONSE };
    };
    await getWeather(42.33, -83.05);
    expect(seen[0]).toMatchObject({ method: 'GET', credentials: 'omit', headers: { Accept: 'application/json' } });
  });

  test('reports whether the backend served the reading stale', async () => {
    globalThis.fetch = createFetchMock([
      { json: { ...VALID_WEATHER_RESPONSE, stale: true, cacheStatus: 'stale-upstream-error' } },
      { json: { ...VALID_WEATHER_RESPONSE, stale: undefined, cacheStatus: undefined, location: undefined } }
    ]);
    expect(await getWeather(42.33, -83.05)).toMatchObject({ stale: true, cacheStatus: 'stale-upstream-error' });
    // a different cell, so the second call is not coalesced with the first
    expect(await getWeather(10, 20)).toMatchObject({ stale: false, cacheStatus: 'unknown', location: null });
  });

  test.each([
    ['latitude above 90', 91, 0],
    ['latitude below -90', -91, 0],
    ['longitude past 180', 0, 181],
    ['a string coordinate', '42.33', 0],
    ['NaN', Number.NaN, 0]
  ])('refuses %s without a request', async (_label, lat, lon) => {
    globalThis.fetch = createFetchMock([{ json: VALID_WEATHER_RESPONSE }]);
    await expect(getWeather(lat, lon)).rejects.toMatchObject({ code: 'invalid_request', retryable: false });
    await expect(getReverseLocation(lat, lon)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(globalThis.fetch.calls).toHaveLength(0);
  });

  test.each([
    ['a response that is not an object', []],
    ['a missing weather object', { ...VALID_WEATHER_RESPONSE, weather: null }],
    ['a missing condition', { ...VALID_WEATHER_RESPONSE, weather: { weather: [], main: { temp: 70 } } }],
    ['a missing observation time', { ...VALID_WEATHER_RESPONSE, observedAt: undefined }],
    ['an unparseable freshness time', { ...VALID_WEATHER_RESPONSE, freshUntil: 'soon' }]
  ])('rejects %s as an invalid response, not a retryable outage', async (_label, json) => {
    globalThis.fetch = createFetchMock([{ json }]);
    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({ code: 'invalid_response', retryable: false });
  });

  test('classifies an unreachable service and an unreadable body differently', async () => {
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({
      code: 'network_error', retryable: true, status: null
    });

    globalThis.fetch = async () => ({
      ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); }
    });
    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({ code: 'invalid_response', retryable: false });
  });

  test.each([
    [400, false], [404, false], [429, true], [500, true], [503, true]
  ])('an HTTP %s is retryable: %s', async (status, retryable) => {
    globalThis.fetch = createFetchMock([{ ok: false, status }]);
    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({ code: 'http_error', status, retryable });
  });

  test('canonicalizes high-precision coordinates to the two-decimal weather grid', async () => {
    globalThis.fetch = createFetchMock([{ json: VALID_WEATHER_RESPONSE }]);

    await getWeather(42.331234567891, 1e-7);

    const url = new URL(globalThis.fetch.calls[0]);
    expect(url.searchParams.get('lat')).toBe('42.33');
    expect(url.searchParams.get('lon')).toBe('0');
    expect(buildWeatherCoordinateKey(42.331234567891, 1e-7)).toBe('42.33,0.00');
  });

  test('rejects a payload without temperature instead of interpreting it as zero', async () => {
    globalThis.fetch = createFetchMock([{
      json: {
        ...VALID_WEATHER_RESPONSE,
        weather: { weather: [{ main: 'Clear' }], main: {} }
      }
    }]);

    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({
      code: 'invalid_response'
    });
  });

  test('preserves retryable HTTP status details for stale fallback decisions', async () => {
    globalThis.fetch = createFetchMock([{ ok: false, status: 429 }]);

    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({
      status: 429,
      retryable: true,
      code: 'http_error'
    });
  });

  test('carries a delta-seconds Retry-After so clients can back off', async () => {
    globalThis.fetch = createFetchMock([{ ok: false, status: 503, headers: { 'Retry-After': '300' } }]);

    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({
      status: 503,
      retryable: true,
      retryAfterSeconds: 300
    });
  });

  test('reads an HTTP-date Retry-After and ignores a missing one', async () => {
    const inTwoMinutes = new Date(Date.now() + 120000).toUTCString();
    globalThis.fetch = createFetchMock([
      { ok: false, status: 429, headers: { 'Retry-After': inTwoMinutes } },
      { ok: false, status: 429 }
    ]);

    const first = await getWeather(42.33, -83.05).catch((error) => error);
    expect(first.retryAfterSeconds).toBeGreaterThanOrEqual(118);
    expect(first.retryAfterSeconds).toBeLessThanOrEqual(120);
    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({ retryAfterSeconds: null });
  });

  test('a Retry-After in the past is zero, and an unreadable one is ignored', async () => {
    globalThis.fetch = createFetchMock([
      { ok: false, status: 429, headers: { 'Retry-After': new Date(Date.now() - 60000).toUTCString() } },
      { ok: false, status: 429, headers: { 'Retry-After': 'soon' } }
    ]);
    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({ retryAfterSeconds: 0 });
    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({ retryAfterSeconds: null });
  });

  test('aborts a stalled request at the configured eight seconds', async () => {
    globalThis.fetch = (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    });
    // run the abort timer at once, but record how long it was set for
    const realSetTimeout = globalThis.setTimeout;
    const delays = [];
    globalThis.setTimeout = (callback, delay) => {
      delays.push(delay);
      return realSetTimeout(callback, 0);
    };

    try {
      await expect(getWeather(1, 2)).rejects.toMatchObject({ code: 'timeout', retryable: true });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(delays).toEqual([8000]);
  });
});

describe('location requests', () => {
  test('keeps reverse lookups on the two-decimal place-name grid', async () => {
    globalThis.fetch = createFetchMock([{
      json: { location: { name: 'Detroit', state: 'Michigan', country: 'US' } }
    }]);

    await getReverseLocation(42.3319, -83.0458);

    const url = new URL(globalThis.fetch.calls[0]);
    expect(url.pathname).toBe('/v1/locations/reverse');
    expect(url.searchParams.get('lat')).toBe('42.33');
    expect(url.searchParams.get('lon')).toBe('-83.05');
  });

  test('a coordinate with no place is null; a malformed reverse reply is an error', async () => {
    globalThis.fetch = createFetchMock([
      { json: { location: null } },
      { json: {} },
      { json: { location: { state: 'Michigan' } } }
    ]);
    expect(await getReverseLocation(0, 0)).toBeNull();
    await expect(getReverseLocation(1, 1)).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(getReverseLocation(2, 2)).rejects.toMatchObject({ code: 'invalid_response' });
  });

  test('a finished lookup is not reused: the next call asks again', async () => {
    globalThis.fetch = createFetchMock([
      { json: { location: { name: 'Detroit', state: 'Michigan', country: 'US' } } },
      { json: { location: { name: 'Windsor', state: 'Ontario', country: 'CA' } } }
    ]);
    expect((await getReverseLocation(42.33, -83.05)).name).toBe('Detroit');
    expect((await getReverseLocation(42.33, -83.05)).name).toBe('Windsor');
  });

  test('coalesces two identical in-flight reverse lookups', async () => {
    let resolveFetch;
    let calls = 0;
    globalThis.fetch = () => {
      calls += 1;
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    };

    const first = getReverseLocation(42.33, -83.05);
    const second = getReverseLocation(42.33, -83.05);
    await Promise.resolve();
    expect(calls).toBe(1);

    resolveFetch({
      ok: true,
      status: 200,
      json: async () => ({ location: { name: 'Detroit', state: 'Michigan', country: 'US' } })
    });

    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a.name).toBe('Detroit');
  });

  test('normalizes search text and ignores malformed location entries', async () => {
    globalThis.fetch = createFetchMock([{
      json: {
        locations: [
          { name: 'Detroit', state: 'Michigan', country: 'US', lat: 42.33, lon: -83.05 },
          { name: 'Missing coordinates', country: 'US' }
        ]
      }
    }]);

    const results = await searchLocations('  Detroit   MI  ');
    const url = new URL(globalThis.fetch.calls[0]);
    expect(url.pathname).toBe('/v1/locations/search');
    expect(url.searchParams.get('q')).toBe('Detroit MI');
    expect(url.searchParams.get('limit')).toBe('5');
    expect(results).toEqual([{ name: 'Detroit', state: 'Michigan', country: 'US', lat: 42.33, lon: -83.05 }]);
  });

  test('keeps at most five places and rejects replies it cannot use', async () => {
    const place = (index) => ({ name: `City ${index}`, country: 'US', lat: index, lon: index });
    globalThis.fetch = createFetchMock([
      { json: { locations: Array.from({ length: 8 }, (_, index) => place(index)) } },
      { json: { locations: 'none' } },
      { json: { locations: [{ name: 'No coordinates' }, { lat: 1, lon: 2 }] } },
      { json: { locations: [] } }
    ]);
    expect((await searchLocations('City')).map((entry) => entry.name))
      .toEqual(['City 0', 'City 1', 'City 2', 'City 3', 'City 4']);
    await expect(searchLocations('Town')).rejects.toMatchObject({ code: 'invalid_response' });
    // every entry unusable is a broken reply, not "no such city"
    await expect(searchLocations('Village')).rejects.toMatchObject({ code: 'invalid_response' });
    expect(await searchLocations('Atlantis')).toEqual([]);
  });

  test('a full-width query is sent in its normal form', async () => {
    globalThis.fetch = createFetchMock([{ json: { locations: [] } }]);
    await searchLocations('Ｄｅｔｒｏｉｔ');
    expect(new URL(globalThis.fetch.calls[0]).searchParams.get('q')).toBe('Detroit');
  });

  test('bounds location queries before issuing a request', () => {
    expect(normalizeLocationQuery(' Detroit   MI ')).toBe('Detroit MI');
    expect(() => normalizeLocationQuery(' A ')).toThrow(BackendRequestError);
    expect(() => normalizeLocationQuery('')).toThrow(BackendRequestError);
    expect(() => normalizeLocationQuery('x'.repeat(81))).toThrow(BackendRequestError);
  });
});

describe('search queries the backend would reject', () => {
  test('resolve to no results without issuing a request', async () => {
    globalThis.fetch = createFetchMock([]);
    expect(await searchLocations('A')).toEqual([]);
    expect(await searchLocations('New York!')).toEqual([]);
    expect(globalThis.fetch.calls).toHaveLength(0);
  });

  test('normalizeLocationQuery applies the backend character contract', () => {
    expect(normalizeLocationQuery("St. John's")).toBe("St. John's");
    expect(normalizeLocationQuery('\u0628\u0646\u062f\u0631\u200c\u0639\u0628\u0627\u0633')).toContain('\u200c');
    expect(() => normalizeLocationQuery('Detroit?')).toThrow(BackendRequestError);
    expect(() => normalizeLocationQuery('De\u200btroit')).toThrow(BackendRequestError);
  });
});
