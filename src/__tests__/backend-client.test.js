import { afterEach, beforeEach, describe, expect, jest, setSystemTime, test } from 'bun:test';
import {
  BackendRequestError,
  buildWeatherCoordinateKey,
  getReverseLocation,
  getWeather,
  normalizeLocationQuery,
  searchLocations
} from '../backend-client.js';
import { BACKEND_REQUEST_TIMEOUT_MS } from '../config.js';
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
  test.each([
    ['nothing configured', undefined],
    ['an empty value', '   '],
    ['text that is not a URL', 'weather service'],
    ['plain HTTP on a public host', 'http://weather.example.test'],
    ['plain HTTP on a host that only starts like localhost', 'http://localhost.example.test'],
    ['a user name', 'https://user@weather.example.test'],
    ['a password', 'https://:pass@weather.example.test'],
    ['a query string', 'https://weather.example.test?key=1'],
    ['a fragment', 'https://weather.example.test#x']
  ])('refuses a backend URL with %s before any request', async (_label, url) => {
    globalThis.BACKEND_BASE_URL = url;
    globalThis.fetch = createFetchMock([{ json: VALID_WEATHER_RESPONSE }]);
    const error = await getWeather(42.33, -83.05).catch((caught) => caught);
    expect(error).toBeInstanceOf(BackendRequestError);
    expect(error).toMatchObject({ code: 'backend_not_configured', retryable: false });
    expect(globalThis.fetch.calls).toHaveLength(0);
  });

  test.each([
    ['http://localhost:8787', 'http://localhost:8787/v1/weather'],
    ['http://127.0.0.1:8787/', 'http://127.0.0.1:8787/v1/weather'],
    ['http://[::1]:8787', 'http://[::1]:8787/v1/weather'],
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
      stale: false,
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
      { json: { ...VALID_WEATHER_RESPONSE, stale: undefined, location: undefined } }
    ]);
    expect(await getWeather(42.33, -83.05)).toMatchObject({ stale: true });
    // a different cell, so the second call is not coalesced with the first
    expect(await getWeather(10, 20)).toMatchObject({ stale: false, location: null });
  });

  test.each([
    ['latitude above 90', 90.01, 0],
    ['latitude below -90', -90.01, 0],
    ['longitude above 180', 0, 180.01],
    ['longitude below -180', 0, -180.01],
    ['a string coordinate', '42.33', 0],
    ['NaN', Number.NaN, 0]
  ])('refuses %s without a request', async (_label, lat, lon) => {
    globalThis.fetch = createFetchMock([{ json: VALID_WEATHER_RESPONSE }]);
    await expect(getWeather(lat, lon)).rejects.toMatchObject({ code: 'invalid_request', retryable: false });
    await expect(getReverseLocation(lat, lon)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(globalThis.fetch.calls).toHaveLength(0);
  });

  test.each([[90, 180], [-90, -180]])('accepts the edge of the map at %s, %s', async (lat, lon) => {
    globalThis.fetch = createFetchMock([{ json: VALID_WEATHER_RESPONSE }]);
    await getWeather(lat, lon);
    const { searchParams } = new URL(globalThis.fetch.calls[0]);
    expect([searchParams.get('lat'), searchParams.get('lon')]).toEqual([String(lat), String(lon)]);
  });

  test.each([
    ['an empty response', null],
    ['a list', []],
    ['a missing weather object', { ...VALID_WEATHER_RESPONSE, weather: null }],
    // must not be read as zero degrees
    ['a missing temperature', { ...VALID_WEATHER_RESPONSE, weather: { weather: [{ main: 'Clear' }], main: {} } }],
    ['a temperature sent as text', { ...VALID_WEATHER_RESPONSE, weather: { weather: [{ main: 'Clear' }], main: { temp: '70' } } }],
    ['a missing condition', { ...VALID_WEATHER_RESPONSE, weather: { weather: [], main: { temp: 70 } } }],
    ['a blank condition', { ...VALID_WEATHER_RESPONSE, weather: { weather: [{ main: ' ' }], main: { temp: 70 } } }],
    ['a missing observation time', { ...VALID_WEATHER_RESPONSE, observedAt: undefined }],
    ['an unparseable observation time', { ...VALID_WEATHER_RESPONSE, observedAt: 'soon' }]
  ])('rejects %s as an invalid response, not a retryable outage', async (_label, json) => {
    globalThis.fetch = createFetchMock([{ json }]);
    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({ code: 'invalid_response', retryable: false });
  });

  test('accepts a reading of exactly zero degrees', async () => {
    const weather = { weather: [{ main: 'Snow' }], main: { temp: 0 } };
    globalThis.fetch = createFetchMock([{ json: { ...VALID_WEATHER_RESPONSE, weather } }]);
    expect((await getWeather(42.33, -83.05)).weather).toEqual(weather);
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

  // What json() rejects with here; Firefox tells a closed connection from a reset one.
  test.each([
    ['Chrome, or closed in Firefox', new TypeError('Failed to fetch')],
    ['reset in Firefox', new DOMException('The operation was aborted.', 'AbortError')]
  ])('a connection dropped partway through the body is a retryable network error: %s', async (_label, error) => {
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => { throw error; } });
    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({ code: 'network_error', retryable: true });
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

  describe('Retry-After', () => {
    beforeEach(() => { setSystemTime(new Date('2026-08-29T12:00:00.000Z')); });
    afterEach(() => { setSystemTime(); });

    test.each([
      ['seconds', '300', 300],
      ['a date to come', 'Sat, 29 Aug 2026 12:02:00 GMT', 120],
      ['a date gone by', 'Sat, 29 Aug 2026 11:59:00 GMT', 0],
      ['text that is neither', 'soon', null],
      ['no header', undefined, null]
    ])('is passed on in seconds: %s', async (_label, header, retryAfterSeconds) => {
      globalThis.fetch = createFetchMock([{ ok: false, status: 503, headers: { 'Retry-After': header } }]);
      await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({ status: 503, retryAfterSeconds });
    });
  });

  test.each([
    ['before the headers', (stall) => stall()],
    ['partway through the body', async (stall) => ({ ok: true, status: 200, json: stall })]
  ])('gives up on a request stalled %s at the configured timeout, not before', async (_label, respond) => {
    let signal;
    let onStall;
    const stalled = new Promise((resolve) => { onStall = resolve; });
    globalThis.fetch = (_url, options) => respond(() => new Promise((_resolve, reject) => {
      signal = options.signal;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      onStall();
    }));
    jest.useFakeTimers();
    try {
      const request = getWeather(1, 2).catch((error) => error);
      await Promise.race([stalled, request]);
      jest.advanceTimersByTime(BACKEND_REQUEST_TIMEOUT_MS - 1);
      expect(signal.aborted).toBe(false);
      jest.advanceTimersByTime(1);
      expect(signal.aborted).toBe(true);
      expect(await request).toMatchObject({ code: 'timeout', retryable: true });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('location requests', () => {
  test('names a place, asking on the two-decimal place-name grid', async () => {
    globalThis.fetch = createFetchMock([{
      json: { location: { name: ' Singapore ', country: 'SG', lat: 1.29, lon: 103.85 } }
    }]);

    expect(await getReverseLocation(1.2899, 103.8519))
      .toEqual({ name: 'Singapore', state: '', country: 'SG', lat: 1.29, lon: 103.85 });

    const url = new URL(globalThis.fetch.calls[0]);
    expect(url.pathname).toBe('/v1/locations/reverse');
    expect(url.searchParams.get('lat')).toBe('1.29');
    expect(url.searchParams.get('lon')).toBe('103.85');
  });

  test('a coordinate with no place is null', async () => {
    globalThis.fetch = createFetchMock([{ json: { location: null } }]);
    expect(await getReverseLocation(0, 0)).toBeNull();
  });

  test.each([
    ['is empty', null],
    ['has no location', {}],
    ['has a location without a name', { location: { state: 'Michigan' } }]
  ])('a reverse reply that %s is an error, not "no place here"', async (_label, json) => {
    globalThis.fetch = createFetchMock([{ json }]);
    await expect(getReverseLocation(1, 1)).rejects.toMatchObject({ code: 'invalid_response' });
  });

  test('a finished lookup is not reused, whether it failed or not', async () => {
    globalThis.fetch = createFetchMock([
      { ok: false, status: 503 },
      { json: { location: { name: 'Detroit', state: 'Michigan', country: 'US' } } },
      { json: { location: { name: 'Windsor', state: 'Ontario', country: 'CA' } } }
    ]);
    await expect(getReverseLocation(42.33, -83.05)).rejects.toMatchObject({ status: 503 });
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
    expect(calls).toBe(1);

    resolveFetch({
      ok: true,
      status: 200,
      json: async () => ({ location: { name: 'Detroit', state: 'Michigan', country: 'US' } })
    });

    const [a, b] = await Promise.all([first, second]);
    expect(a.name).toBe('Detroit');
    expect(b).toEqual(a);
  });

  test('lookups of different places at the same time each get their own answer', async () => {
    globalThis.fetch = createFetchMock([
      { json: { location: { name: 'Detroit', country: 'US' } } },
      { json: { location: { name: 'Singapore', country: 'SG' } } }
    ]);
    const places = await Promise.all([getReverseLocation(42.33, -83.05), getReverseLocation(1.29, 103.85)]);
    expect(places.map((place) => place.name)).toEqual(['Detroit', 'Singapore']);
  });

  test('normalizes search text and drops places it could not get weather for', async () => {
    const detroit = { name: 'Detroit', state: 'Michigan', country: 'US', lat: 42.33, lon: -83.05 };
    globalThis.fetch = createFetchMock([{
      json: {
        locations: [
          { ...detroit, lat: undefined },
          { ...detroit, lat: '42.33' },
          { ...detroit, lat: 90.01 },
          { ...detroit, lat: -90.01 },
          { ...detroit, lon: undefined },
          { ...detroit, lon: 180.01 },
          { ...detroit, lon: -180.01 },
          { ...detroit, name: ' ' },
          detroit
        ]
      }
    }]);

    expect(await searchLocations('  Detroit   MI  ')).toEqual([detroit]);
    const url = new URL(globalThis.fetch.calls[0]);
    expect(url.pathname).toBe('/v1/locations/search');
    expect(url.searchParams.get('q')).toBe('Detroit MI');
    expect(url.searchParams.get('limit')).toBe('5');
  });

  test('keeps at most five places', async () => {
    const locations = Array.from({ length: 8 }, (_, index) => ({ name: `City ${index}`, country: 'US', lat: index, lon: index }));
    globalThis.fetch = createFetchMock([{ json: { locations } }]);
    expect((await searchLocations('City')).map((entry) => entry.name))
      .toEqual(['City 0', 'City 1', 'City 2', 'City 3', 'City 4']);
  });

  test('no such city is an empty list', async () => {
    globalThis.fetch = createFetchMock([{ json: { locations: [] } }]);
    expect(await searchLocations('Atlantis')).toEqual([]);
  });

  test.each([
    ['is empty', null],
    ['has no list', { locations: 'none' }],
    ['has only entries without coordinates', { locations: [{ name: 'Detroit' }] }]
  ])('a search reply that %s is an error, not "no such city"', async (_label, json) => {
    globalThis.fetch = createFetchMock([{ json }]);
    await expect(searchLocations('Detroit')).rejects.toMatchObject({ code: 'invalid_response' });
  });

  test.each([
    ['a full-width query in its normal form', 'Ｄｅｔｒｏｉｔ', 'Detroit'],
    ['an ampersand as part of the name', 'Bosnia & Herzegovina', 'Bosnia & Herzegovina'],
    ['a pasted tab as a space', 'Detroit\tMI', 'Detroit MI'],
    ['a pasted line break as a space', 'Detroit,\r\n MI\n', 'Detroit, MI']
  ])('sends %s', async (_label, query, sent) => {
    globalThis.fetch = createFetchMock([{ json: { locations: [] } }]);
    await searchLocations(query);
    expect(new URL(globalThis.fetch.calls[0]).searchParams.get('q')).toBe(sent);
  });

  test('a search the backend would refuse has no results and sends nothing', async () => {
    globalThis.fetch = createFetchMock([]);
    expect(await searchLocations('A')).toEqual([]);
    expect(await searchLocations('New York!')).toEqual([]);
    expect(await searchLocations('A\t')).toEqual([]);
    expect(await searchLocations('Detroit\u0000MI')).toEqual([]);
    expect(await searchLocations('Detroit\vMI')).toEqual([]);
    expect(globalThis.fetch.calls).toHaveLength(0);
  });
});

// backend/tests/validation.test.js checks that the backend draws the same lines.
describe('normalizeLocationQuery', () => {
  test.each([
    ['extra spaces', ' Detroit   MI ', 'Detroit MI'],
    ['two characters', 'Ur', 'Ur'],
    ['eighty characters that take two code units each', '𠮷'.repeat(80), '𠮷'.repeat(80)],
    ['place-name punctuation', "St. John's", "St. John's"],
    ['a zero-width non-joiner, which Persian names need', 'بندر\u200cعباس', 'بندر\u200cعباس']
  ])('accepts %s', (_label, query, normalized) => {
    expect(normalizeLocationQuery(query)).toBe(normalized);
  });

  test.each([
    ['nothing', ''],
    ['a value that is not text', undefined],
    ['one character between spaces', ' A '],
    ['81 characters', 'x'.repeat(81)],
    ['other punctuation', 'Detroit?'],
    ['an invisible character', 'De\u200btroit']
  ])('refuses %s', (_label, query) => {
    expect(() => normalizeLocationQuery(query)).toThrow(BackendRequestError);
  });
});
