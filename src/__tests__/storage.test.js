import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import {
  buildGeocodeCacheKey,
  buildGeocodeQueryKey,
  clearBackendRetryAt,
  clearWeatherCache,
  defaultUnitForLocale,
  getManualLocation,
  getPinnedLinks,
  getPreferredLanguage,
  getPreferredUnit,
  getShowExtrasInHyperspace,
  getShowGoogleApps,
  getShowHyperspace,
  getShowSearchBar,
  getShowShortcuts,
  getVisitedPlanets,
  hasEarlierUse,
  hasStoredSearchBar,
  hasStoredUnit,
  isOnboardingComplete,
  markOnboardingComplete,
  markPlanetVisited,
  readBackendRetryAt,
  readGeocodeCache,
  readGeocodeQueryCache,
  readLastKnownWeather,
  readTelemetryState,
  readWeatherCache,
  setManualLocation,
  setPinnedLinks,
  setPreferredLanguage,
  setPreferredUnit,
  setShowExtrasInHyperspace,
  setShowGoogleApps,
  setShowHyperspace,
  setShowSearchBar,
  setShowShortcuts,
  STORAGE_KEYS,
  writeBackendRetryAt,
  writeGeocodeCache,
  writeGeocodeQueryCache,
  writeLastKnownWeather,
  writeWeatherCache
} from '../storage.js';
import {
  CACHE_TTL_MS,
  GEOCODE_CACHE_MAX_ENTRIES,
  GEOCODE_CACHE_TTL_MS,
  GEOCODE_NEGATIVE_CACHE_TTL_MS,
  GEOCODE_QUERY_CACHE_MAX_ENTRIES,
  GEOCODING_RESULT_LIMIT
} from '../config.js';
import { searchLocations } from '../backend-client.js';
import { createFetchMock, createSpy, installDom, installStorageMock, setReducedMotion, teardownDom } from './testUtils.js';

const realNavigator = globalThis.navigator;
const realWarn = console.warn;

const MINUTE = 60 * 1000;
const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const isoAt = (time) => new Date(time).toISOString();
const storedJson = (key) => JSON.parse(localStorage.getItem(key));
const fullDisk = () => {
  throw new Error('QuotaExceededError');
};

beforeEach(() => {
  setSystemTime(new Date(NOW));
  installStorageMock();
  globalThis.navigator = { language: 'en-US' };
});

afterEach(() => {
  setSystemTime();
  console.warn = realWarn;
  delete globalThis.localStorage;
  if (realNavigator) {
    globalThis.navigator = realNavigator;
  } else {
    delete globalThis.navigator;
  }
});

// Raw keys and values as each release's own storage.js wrote them, so renaming a key or
// changing a format without a migration fails here.
describe('storage left by a released version', () => {
  const DETROIT = '{"name":"Detroit","state":"Michigan","country":"US","lat":42.3314,"lon":-83.0457,"displayName":"Detroit, MI"}';
  const DETROIT_KEY = 'manual:42.3314,-83.0457';
  const FETCHED = '2026-12-29T11:40:00.000Z';

  const V2_0 = {
    language: 'es',
    unit: 'celsius',
    manualLocation: DETROIT,
    'sww.cache': `{"planetName":"Hoth","lastUpdated":"${FETCHED}","locationKey":"${DETROIT_KEY}","language":"es","unit":"celsius"}`
  };
  const V2_3 = {
    ...V2_0,
    showSearchBar: 'true',
    showShortcuts: 'true',
    showExtrasInHyperspace: 'true',
    onboardingComplete: 'true'
  };
  const V2_4 = {
    ...V2_3,
    showGoogleApps: 'false',
    'sww.lastKnownWeather': `{"planetName":"Hoth","lastUpdated":"${FETCHED}","locationKey":"${DETROIT_KEY}","language":"es","unit":"celsius","planetId":"hoth","tempF":20,"tempC":-6.5}`,
    'sww.visitedPlanets': '["hoth","naboo"]',
    'sww.geocodeCache': `[{"key":"35.69,0","details":null,"lastUpdated":"${FETCHED}"},{"key":"42.33,-83.05","details":{"name":"Detroit","state":"Michigan","country":"US"},"lastUpdated":"${FETCHED}"}]`,
    'sww.geocodeQueryCache': `[{"key":"detroit mi","results":[{"name":"Detroit","state":"Michigan","country":"US","lat":42.33143,"lon":-83.04575}],"lastUpdated":"${FETCHED}"}]`,
    'sww.telemetry': '{"id":"abc","date":"2026-12-29"}'
  };
  // 2.5 and 2.6 also date the fetch itself, which can be later than the observation
  const V2_6 = {
    ...V2_4,
    'sww.cache': `{"planetName":"Hoth","lastUpdated":"2026-12-29T10:30:00.000Z","locationKey":"${DETROIT_KEY}","language":"es","unit":"celsius","planetId":"hoth","tempF":20,"tempC":-6.5,"cachedAt":"${FETCHED}"}`,
    'sww.backendRetryAt': '1798545660000'
  };
  const RELEASES = [['2.0', V2_0], ['2.3', V2_3], ['2.4', V2_4], ['2.6', V2_6]];

  test.each(RELEASES)('%s: the language, unit and chosen city are kept', (_version, stored) => {
    installStorageMock(stored);
    expect(getPreferredLanguage()).toBe('es');
    expect(getPreferredUnit()).toBe('celsius');
    expect(getManualLocation()).toEqual({
      name: 'Detroit', state: 'Michigan', country: 'US', lat: 42.3314, lon: -83.0457, displayName: 'Detroit, MI'
    });
    expect(hasEarlierUse()).toBe(true);
  });

  test.each(RELEASES)('%s: the cached reading is served for the rest of its hour', (_version, stored) => {
    installStorageMock(stored);
    const wanted = { language: 'es', unit: 'celsius', locationKey: DETROIT_KEY };
    expect(readWeatherCache(wanted)).toMatchObject({ planetName: 'Hoth', cachedAt: FETCHED });

    setSystemTime(new Date(Date.parse(FETCHED) + CACHE_TTL_MS));
    expect(readWeatherCache(wanted)).toBeNull();
  });

  test.each(RELEASES.slice(1))('%s: finished setup and the switches stay as they were', (_version, stored) => {
    installStorageMock(stored);
    expect(isOnboardingComplete()).toBe(true);
    expect([getShowSearchBar(), getShowShortcuts(), getShowExtrasInHyperspace()]).toEqual([true, true, true]);
    expect(getShowGoogleApps()).toBe(stored.showGoogleApps !== 'false');
  });

  test.each(RELEASES.slice(2))('%s: passport stamps, saved places and the last reading are kept', (_version, stored) => {
    installStorageMock(stored);
    expect(getVisitedPlanets()).toEqual(['hoth', 'naboo']);
    expect(readLastKnownWeather({ locationKey: DETROIT_KEY })).toMatchObject({ planetId: 'hoth', tempF: 20 });
    expect(readGeocodeCache(42.3314, -83.0457).details.name).toBe('Detroit');
    expect(readGeocodeCache(35.69, 0)).toMatchObject({ details: null });
    expect(readGeocodeQueryCache('Detroit MI').results[0].name).toBe('Detroit');
    expect(readTelemetryState()).toEqual({ id: 'abc', date: '2026-12-29' });
  });

  test('2.6: a wait after a backend failure still applies', () => {
    installStorageMock(V2_6);
    expect(readBackendRetryAt()).toBe(1798545660000);
  });

  test.each([
    ['saving a reading', () => writeWeatherCache({ planetId: 'hoth' })],
    ['clearing the cache', () => clearWeatherCache()]
  ])('1.x: %s removes the old cache and nothing else', (_name, act) => {
    installStorageMock({
      planet: 'hoth', message: 'old', description: 'old', planetName: 'HOTH', date: '11/29/2026 12:00',
      language: 'es', unit: 'farenheit'
    });
    act();
    localStorage.removeItem(STORAGE_KEYS.cache);

    expect(Object.fromEntries(localStorage._store)).toEqual({ language: 'es', unit: 'farenheit' });
    expect(getPreferredUnit()).toBe('fahrenheit');
    // so the new-install default for the locale does not replace it
    expect(hasStoredUnit()).toBe(true);
  });
});

describe('missing and unreadable values', () => {
  test('a new install reads as empty, with nothing logged', () => {
    console.warn = createSpy();
    expect(readWeatherCache()).toBeNull();
    expect(readLastKnownWeather()).toBeNull();
    expect(readGeocodeCache(1, 2)).toBeNull();
    expect(readGeocodeQueryCache('Detroit')).toBeNull();
    expect(readBackendRetryAt()).toBeNull();
    expect(getManualLocation()).toBeNull();
    expect(getPinnedLinks()).toEqual([]);
    expect(getVisitedPlanets()).toEqual([]);
    expect(readTelemetryState()).toEqual({});
    expect(isOnboardingComplete()).toBe(false);
    expect(hasEarlierUse()).toBe(false);
    expect(console.warn.calls).toEqual([]);
  });

  test.each([
    ['sww.cache', '{bad', readWeatherCache, null],
    ['sww.cache', 'null', readWeatherCache, null],
    ['sww.cache', '{"planetId":"hoth"}', readWeatherCache, null],
    ['sww.cache', '{"planetId":"hoth","lastUpdated":"bad-date"}', readWeatherCache, null],
    ['sww.lastKnownWeather', '{bad', readLastKnownWeather, null],
    ['manualLocation', '{bad', getManualLocation, null],
    ['manualLocation', 'null', getManualLocation, null],
    ['manualLocation', '{"name":"Paris"}', getManualLocation, null],
    ['manualLocation', '{"name":"Paris","lat":"48.85","lon":2.35}', getManualLocation, null],
    ['manualLocation', '{"name":"Paris","lat":48.85,"lon":null}', getManualLocation, null],
    ['sww.pinnedLinks', '{bad', getPinnedLinks, []],
    ['sww.pinnedLinks', '{"url":"https://a.example/"}', getPinnedLinks, []],
    ['sww.visitedPlanets', '{bad', getVisitedPlanets, []],
    ['sww.visitedPlanets', '{"hoth":true}', getVisitedPlanets, []],
    ['sww.telemetry', '{bad', readTelemetryState, {}]
  ])('%s holding %s reads as empty and is removed', (key, raw, read, empty) => {
    localStorage.setItem(key, raw);
    expect(read()).toEqual(empty);
    expect(localStorage.getItem(key)).toBeNull();
  });

  // callers spread the telemetry state and read properties of the last reading
  test.each(['null', '5', '["x"]'])('telemetry state holding %s reads as empty', (raw) => {
    localStorage.setItem('sww.telemetry', raw);
    expect(readTelemetryState()).toEqual({});
  });

  test.each(['null', '5'])('last known weather holding %s reads as none', (raw) => {
    localStorage.setItem('sww.lastKnownWeather', raw);
    expect(readLastKnownWeather()).toBeNull();
  });

  test('blocked storage shows no stamps or pinned links, and a failed save is reported', () => {
    globalThis.localStorage = { getItem: fullDisk, setItem: fullDisk, removeItem: fullDisk };
    expect(getVisitedPlanets()).toEqual([]);
    expect(getPinnedLinks()).toEqual([]);
    expect(setPinnedLinks([])).toBe(false);
  });
});

describe('weather cache', () => {
  const CITY = 'manual:1.0000,2.0000';
  const saved = { planetId: 'hoth', language: 'en', unit: 'fahrenheit', locationKey: 'auto' };

  test.each([
    ['the same language, unit and location', {}, {}, true],
    ['another language', {}, { language: 'es' }, false],
    ['another unit', {}, { unit: 'celsius' }, false],
    ['a chosen city, from an automatic reading', {}, { locationKey: CITY }, false],
    ['automatic location, from a chosen city\'s reading', { locationKey: CITY }, {}, false],
    ['another chosen city', { locationKey: CITY }, { locationKey: 'manual:3.0000,4.0000' }, false],
    ['the same chosen city', { locationKey: CITY }, { locationKey: CITY }, true],
    ['only a location, whatever the language and unit', { language: 'es', unit: 'celsius' }, { language: undefined, unit: undefined }, true],
    // a record can lack any of these; its text is in an unknown language, and it was automatic
    ['a language, from a record without one', { language: undefined }, {}, false],
    ['a unit, from a record without one', { unit: undefined }, { unit: 'celsius' }, true],
    ['automatic location, from a record without one', { locationKey: undefined }, {}, true],
    ['a chosen city, from a record without one', { locationKey: undefined }, { locationKey: CITY }, false]
  ])('asked for %s', (_name, recordChange, queryChange, served) => {
    localStorage.setItem('sww.cache', JSON.stringify({ ...saved, lastUpdated: isoAt(NOW), ...recordChange }));
    const { planetId, ...query } = saved;
    expect(readWeatherCache({ ...query, ...queryChange })?.planetId).toBe(served ? planetId : undefined);
  });

  test('a new reading is kept for an hour from the fetch, however old the observation', () => {
    const observed = isoAt(NOW - 90 * MINUTE);
    writeWeatherCache({ planetId: 'hoth', lastUpdated: observed });

    setSystemTime(new Date(NOW + CACHE_TTL_MS - 1));
    expect(readWeatherCache({ locationKey: 'auto' })).toEqual({
      planetId: 'hoth', locationKey: 'auto', lastUpdated: observed, cachedAt: isoAt(NOW)
    });

    setSystemTime(new Date(NOW + CACHE_TTL_MS));
    expect(readWeatherCache({ locationKey: 'auto' })).toBeNull();
    expect(localStorage.getItem('sww.cache')).toBeNull();
  });

  test('saving a cached reading again does not give it another hour', () => {
    writeWeatherCache(saved);
    setSystemTime(new Date(NOW + 50 * MINUTE));
    writeWeatherCache({ ...readWeatherCache(), unit: 'celsius' });
    expect(readWeatherCache().unit).toBe('celsius');

    setSystemTime(new Date(NOW + CACHE_TTL_MS));
    expect(readWeatherCache()).toBeNull();
  });

  // A fallback written into the cache would be served as a hit: "Sensors offline"
  // and a stale planet for a user who is back online, with no refresh attempted.
  test('never serves a stored offline fallback as a cache hit', () => {
    writeWeatherCache({ ...saved, offline: true });
    expect(readWeatherCache()).toBeNull();
    expect(localStorage.getItem('sww.cache')).toBeNull();
  });

  test('an expired reading that cannot be removed is still a miss, not an error', () => {
    writeWeatherCache(saved);
    setSystemTime(new Date(NOW + CACHE_TTL_MS));
    localStorage.removeItem = fullDisk;
    expect(readWeatherCache()).toBeNull();
  });
});

// Both caches are capped newest-first lists that also remember "nothing found", for less time.
describe.each([
  ['places by coordinates', {
    key: 'sww.geocodeCache',
    max: GEOCODE_CACHE_MAX_ENTRIES,
    write: (i, name = `City ${i}`) => writeGeocodeCache(40 + i, -83.74, name && { name, country: 'US' }),
    read: (i) => readGeocodeCache(40 + i, -83.74),
    nameIn: (entry) => entry.details?.name ?? null
  }],
  ['places by search', {
    key: 'sww.geocodeQueryCache',
    max: GEOCODE_QUERY_CACHE_MAX_ENTRIES,
    write: (i, name = `City ${i}`) => writeGeocodeQueryCache(`city ${i}`, name ? [{ name, country: 'US', lat: 40 + i, lon: -80 }] : []),
    read: (i) => readGeocodeQueryCache(`city ${i}`),
    nameIn: (entry) => entry.results[0]?.name ?? null
  }]
])('cache of %s', (_name, { key, max, write, read, nameIn }) => {
  test('is capped, dropping the one saved longest ago', () => {
    for (let i = 0; i < max; i += 1) write(i);
    write(0, 'Renamed');
    write(max);

    expect(read(1)).toBeNull();
    expect(nameIn(read(0))).toBe('Renamed');
    expect(nameIn(read(2))).toBe('City 2');
    expect(nameIn(read(max))).toBe(`City ${max}`);
    expect(storedJson(key)).toHaveLength(max);
  });

  test.each([
    ['a place', undefined, GEOCODE_CACHE_TTL_MS],
    ['"nothing found"', null, GEOCODE_NEGATIVE_CACHE_TTL_MS]
  ])('forgets %s after its own time', (_kind, name, ttl) => {
    write(1, name);
    setSystemTime(new Date(NOW + ttl - 1));
    expect(nameIn(read(1))).toBe(name === null ? null : 'City 1');

    setSystemTime(new Date(NOW + ttl));
    expect(read(1)).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
  });

  // A read that prunes must not fail for the write it chose to do: this threw
  // QuotaExceededError out of fetchLocationDetails, discarding a fetched place name.
  test.each([['', false], [', even when the disk is full', true]])('an expired entry goes without taking a live one%s', (_case, full) => {
    write(1);
    setSystemTime(new Date(NOW + 10 * MINUTE));
    write(2);
    setSystemTime(new Date(NOW + GEOCODE_CACHE_TTL_MS));
    if (full) localStorage.setItem = fullDisk;

    expect(read(1)).toBeNull();
    expect(nameIn(read(2))).toBe('City 2');
    expect(storedJson(key)).toHaveLength(full ? 2 : 1);
  });

  test('a full disk does not lose the result that was just fetched', () => {
    localStorage.setItem = fullDisk;
    expect(nameIn(write(1))).toBe('City 1');
  });

  test.each(['{not-json}', '{"key":"city 1"}'])('an unreadable list is removed: %s', (raw) => {
    localStorage.setItem(key, raw);
    expect(read(1)).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
  });

  test('junk entries are dropped from beside a good one', () => {
    write(1);
    const [good] = storedJson(key);
    const { key: _key, ...unkeyed } = good;
    const { lastUpdated: _lastUpdated, ...undated } = good;
    localStorage.setItem(key, JSON.stringify([null, 'junk', unkeyed, undated, good]));
    expect(nameIn(read(1))).toBe('City 1');
    expect(storedJson(key)).toEqual([good]);
  });
});

describe('looking up a place by coordinates', () => {
  const ANN_ARBOR = { name: 'Ann Arbor', state: 'Michigan', country: 'US' };

  test('nearby positions share an entry and distant ones do not', () => {
    writeGeocodeCache(42.2808, -83.7430, ANN_ARBOR);
    // ~40m away, same 2-decimal bucket
    expect(readGeocodeCache(42.2812, -83.7434).details).toEqual(ANN_ARBOR);
    expect(readGeocodeCache(42.35, -83.74)).toBeNull();
  });

  test.each([
    [42.28083, -83.74304, '42.28,-83.74'],
    [42.3, -83.7, '42.3,-83.7'],
    // 1.005 is stored just below the tie, which the backend rounds up
    [1.005, -0.001, '1.01,0']
  ])('buildGeocodeCacheKey(%p, %p) is %s', (latitude, longitude, key) => {
    expect(buildGeocodeCacheKey(latitude, longitude)).toBe(key);
  });

  test.each([[undefined, 10], [10, Number.NaN]])('no entry is kept for %p, %p', (latitude, longitude) => {
    expect(buildGeocodeCacheKey(latitude, longitude)).toBeNull();
    expect(writeGeocodeCache(latitude, longitude, ANN_ARBOR)).toBeNull();
    expect(localStorage.getItem('sww.geocodeCache')).toBeNull();
  });
});

describe('looking up a place by search', () => {
  // The popup dies on blur, so the second search only avoids a /geo call if the
  // answer outlived the page, and typing it differently must still hit.
  test.each(['  ann   arbor  ', 'ANN ARBOR', 'Ａnn Ａrbor'])('%p hits the entry for "Ann Arbor"', (query) => {
    writeGeocodeQueryCache('Ann Arbor', [{ name: 'Ann Arbor', lat: 42.2808, lon: -83.743 }]);
    expect(readGeocodeQueryCache(query)?.results[0].name).toBe('Ann Arbor');
    expect(readGeocodeQueryCache('Ypsilanti')).toBeNull();
  });

  // Refused before sending, so its empty answer says nothing about the city.
  test.each(['Detroit\ufeffMI', 'Detroit\vMI', 'Detroit\u2028MI'])('%j, which is never sent, leaves "Detroit MI" to be searched', (query) => {
    writeGeocodeQueryCache(query, []);
    expect(readGeocodeQueryCache('Detroit MI')).toBeNull();
  });

  test('the key is the text the search is sent as, in lower case', async () => {
    const realFetch = globalThis.fetch;
    const realBackendBaseUrl = globalThis.BACKEND_BASE_URL;
    globalThis.BACKEND_BASE_URL = 'https://weather.example.test';
    try {
      for (const query of ['Detroit\tMI', ' Detroit,\r\n MI ', 'Ａnn\u3000Ａrbor', 'São Paulo', 'بندر\u200cعباس']) {
        globalThis.fetch = createFetchMock([{ json: { locations: [] } }]);
        await searchLocations(query);
        const sent = new URL(globalThis.fetch.calls[0]).searchParams.get('q');
        expect(buildGeocodeQueryKey(query)).toBe(sent.toLowerCase());
      }
    } finally {
      globalThis.fetch = realFetch;
      if (realBackendBaseUrl === undefined) {
        delete globalThis.BACKEND_BASE_URL;
      } else {
        globalThis.BACKEND_BASE_URL = realBackendBaseUrl;
      }
    }
  });

  test.each(['', '   ', undefined, 42])('no entry is kept for the query %p', (query) => {
    expect(buildGeocodeQueryKey(query)).toBeNull();
    expect(writeGeocodeQueryCache(query, [{ name: 'Ann Arbor', lat: 42.2808, lon: -83.743 }])).toBeNull();
    expect(localStorage.getItem('sww.geocodeQueryCache')).toBeNull();
  });

  test('stores only the fields the suggestions use, of results that have coordinates', () => {
    writeGeocodeQueryCache('Paris', [
      { name: 'Paris', state: 'Ile-de-France', country: 'FR', lat: 48.8566, lon: 2.3522, local_names: { ja: 'パリ' } },
      { name: 'Nowhere', country: 'US', lat: 'nope', lon: 2 },
      null,
      { name: 7, lat: 33.66, lon: -95.55 }
    ]);

    expect(readGeocodeQueryCache('Paris').results).toEqual([
      { name: 'Paris', state: 'Ile-de-France', country: 'FR', lat: 48.8566, lon: 2.3522 },
      { name: '', state: '', country: '', lat: 33.66, lon: -95.55 }
    ]);
  });

  test('caps the stored suggestions at the geocoding result limit', () => {
    const many = Array.from({ length: GEOCODING_RESULT_LIMIT + 3 }, (_, i) => ({ name: `Springfield ${i}`, lat: 40 + i, lon: -80 }));
    writeGeocodeQueryCache('Springfield', many);
    expect(readGeocodeQueryCache('Springfield').results.map(({ name }) => name))
      .toEqual(many.slice(0, GEOCODING_RESULT_LIMIT).map(({ name }) => name));
  });

  test('an entry whose results are not a list is dropped', () => {
    localStorage.setItem('sww.geocodeQueryCache', JSON.stringify([
      { key: 'ann arbor', results: 'not-a-list', lastUpdated: isoAt(NOW) }
    ]));
    expect(readGeocodeQueryCache('Ann Arbor')).toBeNull();
  });
});

describe('last known weather', () => {
  test('outlives the hour the cache keeps the same reading', () => {
    const reading = { planetId: 'coruscant', locationKey: 'manual:1.0000,2.0000', lastUpdated: isoAt(NOW - 90 * MINUTE) };
    writeWeatherCache(reading);
    writeLastKnownWeather(reading);

    setSystemTime(new Date(NOW + 30 * 24 * 60 * MINUTE));
    expect(readWeatherCache()).toBeNull();
    expect(readLastKnownWeather()).toEqual(reading);
  });

  // The language and unit can be redone from the stored temperatures; a location
  // mismatch cannot be fixed, the payload is another city's weather.
  test.each([
    ['auto', 'auto', true],
    ['auto', 'manual:35.6895,139.6917', false],
    ['manual:35.6895,139.6917', 'auto', false],
    ['manual:35.6895,139.6917', 'manual:35.6895,139.6917', true],
    ['manual:35.6895,139.6917', 'manual:48.8566,2.3522', false],
    // no locationKey asked for means no location filtering
    ['manual:35.6895,139.6917', undefined, true],
    // a record without one was automatic
    [undefined, 'auto', true],
    [undefined, 'manual:35.6895,139.6917', false]
  ])('saved for %p and asked for %p', (locationKey, wanted, served) => {
    localStorage.setItem('sww.lastKnownWeather', JSON.stringify({ planetId: 'naboo', locationKey }));
    expect(readLastKnownWeather({ locationKey: wanted })?.planetId).toBe(served ? 'naboo' : undefined);
  });
});

describe('language and unit', () => {
  test.each([
    ['es-MX', 'es'], ['zh-TW', 'zh'], ['fr-FR', 'en'], [undefined, 'en']
  ])('with no language chosen, a browser in %p gets %s', (browserLanguage, language) => {
    globalThis.navigator = { language: browserLanguage };
    expect(getPreferredLanguage()).toBe(language);
  });

  test('a chosen language beats the browser\'s, in any case', () => {
    globalThis.navigator = { language: 'zh-TW' };
    setPreferredLanguage('ES');
    expect(getPreferredLanguage()).toBe('es');
    localStorage.setItem('language', 'EN');
    expect(getPreferredLanguage()).toBe('en');
  });

  test('an unset unit stays Fahrenheit whatever the locale, so updates change nobody', () => {
    globalThis.navigator = { language: 'de-DE' };
    expect(getPreferredUnit()).toBe('fahrenheit');
    expect(hasStoredUnit()).toBe(false);
  });

  test.each([
    ['CELSIUS', 'celsius'],
    ['Fahrenheit', 'fahrenheit'],
    // anything unrecognised is stored as the default, never verbatim
    ['kelvin', 'fahrenheit']
  ])('choosing %s stores %s', (choice, stored) => {
    setPreferredUnit(choice);
    expect(localStorage.getItem('unit')).toBe(stored);
    expect(getPreferredUnit()).toBe(stored);
  });

  test.each([
    'US', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM', 'BS', 'BZ', 'KY', 'PW', 'FM', 'MH', 'LR'
  ])('defaultUnitForLocale starts region %s on Fahrenheit', (region) => {
    expect(defaultUnitForLocale(`en-${region}`)).toBe('fahrenheit');
  });

  test.each([
    ['en-us', 'fahrenheit'],
    ['es-PR', 'fahrenheit'],
    ['en', 'fahrenheit'],
    ['en-GB', 'celsius'],
    ['en-CA', 'celsius'],
    ['ja', 'celsius'],
    ['es', 'celsius'],
    ['es-419', 'celsius'],
    ['zh-Hant-TW', 'celsius'],
    // missing or malformed keeps the old default
    [undefined, 'fahrenheit'],
    [null, 'fahrenheit'],
    ['', 'fahrenheit'],
    ['not a locale', 'fahrenheit']
  ])('defaultUnitForLocale(%p) is %s', (locale, unit) => {
    expect(defaultUnitForLocale(locale)).toBe(unit);
  });
});

describe('switches', () => {
  test.each([
    ['showSearchBar', getShowSearchBar, setShowSearchBar, false],
    ['showShortcuts', getShowShortcuts, setShowShortcuts, false],
    ['showExtrasInHyperspace', getShowExtrasInHyperspace, setShowExtrasInHyperspace, false],
    ['showGoogleApps', getShowGoogleApps, setShowGoogleApps, true]
  ])('%s has its default until set, then keeps the choice under its own key', (key, get, set, initial) => {
    expect(get()).toBe(initial);
    set(true);
    expect(get()).toBe(true);
    set(false);
    expect(get()).toBe(false);
    expect(Object.fromEntries(localStorage._store)).toEqual({ [key]: 'false' });
  });

  test('the hyperspace animation follows reduced motion until a choice is stored', () => {
    // no page at all, as in the background worker
    expect(getShowHyperspace()).toBe(true);

    installDom();
    try {
      setReducedMotion(false);
      expect(getShowHyperspace()).toBe(true);
      setReducedMotion(true);
      expect(getShowHyperspace()).toBe(false);
      // reading the default never stores it
      expect(localStorage.getItem(STORAGE_KEYS.showHyperspace)).toBeNull();

      setShowHyperspace(true);
      expect(getShowHyperspace()).toBe(true);
      setReducedMotion(false);
      setShowHyperspace(false);
      expect(getShowHyperspace()).toBe(false);
    } finally {
      teardownDom();
    }
  });

  test('hasStoredSearchBar tells switched off from never touched', () => {
    expect(hasStoredSearchBar()).toBe(false);
    setShowSearchBar(false);
    expect(hasStoredSearchBar()).toBe(true);
  });

  test('finishing setup is remembered', () => {
    markOnboardingComplete();
    expect(isOnboardingComplete()).toBe(true);
  });
});

describe('visited planets', () => {
  test('each planet is stamped once, in the order visited', () => {
    expect(markPlanetVisited('hoth')).toEqual(['hoth']);
    expect(markPlanetVisited(' hoth ')).toEqual(['hoth']);
    expect(markPlanetVisited('bespin')).toEqual(['hoth', 'bespin']);
    expect(getVisitedPlanets()).toEqual(['hoth', 'bespin']);
  });

  test.each(['', '  ', null, 7])('the id %p is not stamped', (id) => {
    markPlanetVisited('hoth');
    expect(markPlanetVisited(id)).toEqual(['hoth']);
    expect(getVisitedPlanets()).toEqual(['hoth']);
  });

  test('duplicates and junk in a stored list are ignored', () => {
    localStorage.setItem('sww.visitedPlanets', JSON.stringify(['hoth', 'hoth', '', 7, null, '  ', 'naboo']));
    expect(getVisitedPlanets()).toEqual(['hoth', 'naboo']);
  });
});

describe('pinned links', () => {
  const store = (value) => localStorage.setItem(STORAGE_KEYS.pinnedLinks, JSON.stringify(value));

  test('round-trip in order, and a missing key means none', () => {
    expect(getPinnedLinks()).toEqual([]);
    const links = [{ title: 'Beta', url: 'https://b.example/' }, { title: '', url: 'https://a.example/' }];
    expect(setPinnedLinks(links)).toBe(true);
    expect(getPinnedLinks()).toEqual(links);
  });

  test('stored junk is dropped, titles are trimmed and capped, and repeats go', () => {
    store([
      { title: `  ${'x'.repeat(60)}`, url: 'https://a.example' },
      { title: 'again', url: 'https://a.example/' },
      { title: 'script', url: 'javascript:alert(1)' },
      { title: 7, url: 'https://b.example/' },
      { title: 'no address' },
      null,
      'https://c.example/'
    ]);
    expect(getPinnedLinks()).toEqual([
      { title: 'x'.repeat(40), url: 'https://a.example/' },
      { title: '', url: 'https://b.example/' }
    ]);
  });

  test('two pages of one app that differ only after the # are both kept', () => {
    const links = ['work', 'home'].map((label) => ({ title: label, url: `https://mail.google.com/mail/u/0/#label/${label}` }));
    store(links);
    expect(getPinnedLinks()).toEqual(links);
  });

  test('the first seven usable links are read', () => {
    const links = Array.from({ length: 9 }, (_, i) => ({ title: '', url: `https://site${i}.example/` }));
    // neither the junk nor the repeat uses up a place
    store([null, links[0], ...links]);
    expect(getPinnedLinks()).toEqual(links.slice(0, 7));
  });
});

describe('manual location', () => {
  test('a chosen city is kept to four decimals, about ten metres', () => {
    const city = { name: 'Paris', state: 'Ile-de-France', country: 'FR', displayName: 'Paris, FR' };
    setManualLocation({ ...city, lat: 48.85663, lon: '2.35222' });
    expect(getManualLocation()).toEqual({ ...city, lat: 48.8566, lon: 2.3522 });
  });

  test.each([
    ['nothing but coordinates', {}, { name: '', displayName: '' }],
    ['a name', { name: 'Paris' }, { name: 'Paris', displayName: 'Paris' }]
  ])('a place with %s has blanks for the rest', (_case, given, expected) => {
    const whole = { state: '', country: '', lat: 1, lon: 2, ...expected };
    setManualLocation({ ...given, lat: 1, lon: 2 });
    expect(getManualLocation()).toEqual(whole);
    localStorage.setItem('manualLocation', JSON.stringify({ ...given, lat: 1, lon: 2 }));
    expect(getManualLocation()).toEqual(whole);
  });

  test.each([
    ['clearing it', null],
    ['a latitude that is not a number', { name: 'Bad', lat: 'nope', lon: 2 }],
    ['a missing longitude', { name: 'Bad', lat: 1 }]
  ])('%s goes back to automatic location', (_case, value) => {
    setManualLocation({ name: 'Paris', lat: 48.8566, lon: 2.3522 });
    setManualLocation(value);
    // checked first, because reading a bad one removes it too
    expect(localStorage.getItem('manualLocation')).toBeNull();
    expect(getManualLocation()).toBeNull();
  });
});

describe('backend retry time', () => {
  test('is kept as a whole millisecond until cleared', () => {
    writeBackendRetryAt(1790000000000.4);
    expect(readBackendRetryAt()).toBe(1790000000000);
    clearBackendRetryAt();
    expect(readBackendRetryAt()).toBeNull();
  });

  test('an unreadable time means no wait', () => {
    localStorage.setItem('sww.backendRetryAt', 'soon');
    expect(readBackendRetryAt()).toBeNull();
  });
});
