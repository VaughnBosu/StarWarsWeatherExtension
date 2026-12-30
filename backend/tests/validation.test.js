import { describe, expect, test } from 'bun:test';
import { roundCoordinate } from '../src/coordinates.js';
import { parseRequest, routeName } from '../src/validation.js';
import { roundCoordinate as extensionRoundCoordinate } from '../../src/coordinates.js';
import { buildLocationSearchText, normalizeLocationQuery } from '../../src/backend-client.js';

const event = (path, query = '', method = 'GET') => ({
  rawPath: path,
  rawQueryString: query,
  requestContext: { http: { method } }
});

/** The HttpError a request is refused with, as the handler would report it. */
const refusal = (path, query = '', method = 'GET') => {
  try {
    parseRequest(event(path, query, method));
  } catch (error) {
    return { name: error.name, statusCode: error.statusCode, code: error.code };
  }
  return null;
};
const refused = (statusCode, code) => ({ name: 'HttpError', statusCode, code });

describe('request validation', () => {
  test('normalizes weather coordinates to a two-decimal shared cell', () => {
    expect(parseRequest(event('/v1/weather', 'lat=42.3319&lon=-83.0458'))).toEqual({
      kind: 'weather', lat: 42.33, lon: -83.05
    });
  });

  test('keeps reverse geocoding on the two-decimal place-name grid', () => {
    expect(parseRequest(event('/v1/locations/reverse', 'lat=42.3319&lon=-83.0458'))).toEqual({
      kind: 'reverse', lat: 42.33, lon: -83.05
    });
  });

  test.each([
    ['lat=91&lon=0', 'invalid_coordinates'],
    ['lat=-91&lon=0', 'invalid_coordinates'],
    ['lat=0&lon=181', 'invalid_coordinates'],
    ['lat=0&lon=-181', 'invalid_coordinates'],
    ['lat=NaN&lon=0', 'invalid_coordinates'],
    ['lat=1e999&lon=0', 'invalid_coordinates'],
    ['lat=&lon=2', 'invalid_coordinates'],
    ['lat=1&lat=2&lon=3', 'invalid_request'],
    ['lat=1&lon=2&appid=stolen', 'invalid_request'],
    ['lat=1', 'invalid_request']
  ])('rejects invalid coordinate request %s as %s', (query, code) => {
    expect(refusal('/v1/weather', query)).toEqual(refused(400, code));
    expect(refusal('/v1/locations/reverse', query)).toEqual(refused(400, code));
  });

  test('accepts the poles, the antimeridian and longitudes past 90', () => {
    expect(parseRequest(event('/v1/weather', 'lat=90&lon=180'))).toMatchObject({ lat: 90, lon: 180 });
    expect(parseRequest(event('/v1/weather', 'lat=-90&lon=-180'))).toMatchObject({ lat: -90, lon: -180 });
    expect(parseRequest(event('/v1/weather', 'lat=35.68&lon=139.69'))).toMatchObject({ lat: 35.68, lon: 139.69 });
  });

  test('normalizes an international place query without losing the display spelling', () => {
    const result = parseRequest(event('/v1/locations/search', 'q=%20%EF%BC%B3%C3%A3o%20%20Paulo%20&limit=3'));
    expect(result).toEqual({
      kind: 'search', query: 'São Paulo', normalizedQuery: 'são paulo', limit: 3
    });
  });

  test.each([
    ['lat=42.3319123456789&lon=-83.0458123456789', 42.33, -83.05],
    ['lat=4.23319123456789e1&lon=-8.30458123456789e1', 42.33, -83.05],
    ['lat=1e-7&lon=-2e-7', 0, 0]
  ])('accepts finite browser-number coordinate serialization %s', (query, lat, lon) => {
    expect(parseRequest(event('/v1/weather', query))).toMatchObject({ lat, lon });
  });

  test.each([
    ['q=a', 'invalid_query'],
    ['q=Detroit%3F', 'invalid_query'],
    [`q=${'a'.repeat(81)}`, 'invalid_query'],
    ['q=Detroit&limit=0', 'invalid_limit'],
    ['q=Detroit&limit=6', 'invalid_limit'],
    ['q=Detroit&q=Chicago', 'invalid_request'],
    ['q=Detroit&debug=true', 'invalid_request'],
    ['limit=3', 'invalid_request']
  ])('rejects invalid search request %s as %s', (query, code) => {
    expect(refusal('/v1/locations/search', query)).toEqual(refused(400, code));
  });

  test('refuses a query string longer than the gateway should ever forward', () => {
    expect(refusal('/v1/locations/search', `q=${'a'.repeat(1024)}`)).toEqual(refused(414, 'request_too_large'));
  });

  test('supports abbreviations and apostrophes, defaulting to five results', () => {
    expect(parseRequest(event('/v1/locations/search', "q=St.%20John's"))).toMatchObject({
      query: "St. John's", limit: 5
    });
  });

  test.each([
    ['q=10001%2C%20US', '10001, US'],
    ['q=Frankfurt%20(Oder)', 'Frankfurt (Oder)'],
    ['q=District%209', 'District 9'],
    ['q=%E5%8F%B0%E5%8C%97', '台北']
  ])('allows valid numbered, punctuated and two-character place query %s', (query, expected) => {
    expect(parseRequest(event('/v1/locations/search', query)).query).toBe(expected);
  });

  // Characters outside the BMP count once each, and percent-encode to the longest query allowed.
  test.each([
    ['a three-byte UTF-8 script', 'ก'],
    ['a four-byte UTF-8 script', '𠮷']
  ])('accepts an 80-character search in %s', (_label, character) => {
    const query = character.repeat(80);
    const request = parseRequest(event('/v1/locations/search', `q=${encodeURIComponent(query)}&limit=5`));
    expect(request).toMatchObject({ kind: 'search', query, limit: 5 });
    expect(refusal('/v1/locations/search', `q=${encodeURIComponent(query + character)}`))
      .toEqual(refused(400, 'invalid_query'));
  });

  test('rejects control and invisible formatting characters', () => {
    expect(refusal('/v1/locations/search', 'q=Detroit%0AChicago')).toEqual(refused(400, 'invalid_query'));
    expect(refusal('/v1/locations/search', 'q=De%E2%80%8Btroit')).toEqual(refused(400, 'invalid_query'));
    // trimming alone would accept these; only the control-character check refuses them
    expect(refusal('/v1/locations/search', 'q=Detroit%0A')).toEqual(refused(400, 'invalid_query'));
    expect(refusal('/v1/locations/search', 'q=%09Detroit')).toEqual(refused(400, 'invalid_query'));
  });

  test('accepts the zero-width joiners Persian and Indic place names require', () => {
    // U+200C between the two words, as Persian keyboards produce.
    const result = parseRequest(event('/v1/locations/search', 'q=%D8%A8%D9%86%D8%AF%D8%B1%E2%80%8C%D8%B9%D8%A8%D8%A7%D8%B3'));
    expect(result.query).toBe('بندر‌عباس');
  });

  test('rejects unknown paths and non-GET methods with their own statuses', () => {
    expect(refusal('/v1/nope')).toEqual(refused(404, 'not_found'));
    expect(refusal('/v1/nope', '', 'OPTIONS')).toEqual(refused(404, 'not_found'));
    expect(refusal('/v1/weather', 'lat=1&lon=2', 'POST')).toEqual(refused(405, 'method_not_allowed'));
  });

  test('names each route for the logs without echoing an unknown path', () => {
    expect(['/v1/weather', '/v1/locations/reverse', '/v1/locations/search', '/v1/nope'].map((path) => routeName(event(path))))
      .toEqual(['Weather', 'Reverse', 'Search', 'Unknown']);
  });

  test('accepts CORS preflight without inspecting query data', () => {
    expect(parseRequest(event('/v1/weather', 'anything=ignored', 'OPTIONS')))
      .toEqual({ kind: 'preflight' });
  });
});

// The extension rounds and normalizes before it sends, and keys its local caches on the
// result. If either side drifts, requests miss the shared cache or are answered 400.
describe('contract with the extension client', () => {
  test('both sides round a coordinate to the same cell, including ties and negatives', () => {
    const values = [
      0.005, -0.005, 1.005, -1.005, 42.335, -42.335, 42.3349999, 89.995, -89.995,
      179.995, -179.995, 0.004999, 1e-7, -2e-7, 35.685, 139.6917
    ];
    for (const value of values) {
      expect([value, roundCoordinate(value, 2)]).toEqual([value, extensionRoundCoordinate(value, 2)]);
    }
    expect(roundCoordinate(0.005, 2)).toBe(0.01);
    expect(roundCoordinate(1.005, 2)).toBe(1.01);
    expect(roundCoordinate(42.335, 2)).toBe(42.34);
    expect(Object.is(roundCoordinate(-0.001, 2), 0)).toBe(true);
  });

  test('the backend accepts every search the extension would send, unchanged', () => {
    const queries = [
      'Detroit', '  São   Paulo ', 'Ｓão Paulo', "St. John's", 'Frankfurt (Oder)', '10001, US',
      'بندر‌عباس', 'ก'.repeat(80), 'A&W', 'Winston-Salem', 'Detroit\tMI\r\n'
    ];
    for (const raw of queries) {
      const sent = buildLocationSearchText(raw);
      const parsed = parseRequest(event('/v1/locations/search', `q=${encodeURIComponent(sent)}&limit=5`));
      expect(parsed.query).toBe(sent);
    }
  });

  test('the extension refuses locally every search the backend would answer 400', () => {
    for (const raw of ['a', 'Detroit?', 'De​troit', 'Detroit\nChicago', 'x'.repeat(81), '', '<script>']) {
      expect(() => normalizeLocationQuery(raw)).toThrow(expect.objectContaining({ code: 'invalid_request' }));
      expect(refusal('/v1/locations/search', `q=${encodeURIComponent(raw)}`)?.statusCode).toBe(400);
    }
  });
});
