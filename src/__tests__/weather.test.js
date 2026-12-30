import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createLocalizationMock, installNavigator, installStorageMock } from './testUtils.js';
import {
  getVisitedPlanets,
  readBackendRetryAt,
  readLastKnownWeather,
  readWeatherCache,
  setManualLocation,
  STORAGE_KEYS
} from '../storage.js';
import { resetTelemetryForTests } from '../telemetry.js';
import {
  buildManualLocationKey,
  buildViewModel,
  buildWeatherLocation,
  currentLocationKey,
  fetchAutomaticWeatherViewModel,
  fetchManualWeatherViewModel,
  fetchWeather,
  formatLastUpdated,
  localizeViewModel,
  positionAccuracyMeters,
  rebuildViewModelForUnit,
  resolveTimeOfDay,
  saveWeather,
  selectPlanetRule
} from '../weather.js';

function loadLocale(directory, language) {
  const path = join(import.meta.dir, '..', '..', '_locales', directory, 'messages.json');
  return createLocalizationMock(JSON.parse(readFileSync(path, 'utf8')), language);
}

const EN = loadLocale('en', 'en');
// its words differ from the English fallbacks in weather.js, so a wrong message key shows
const ES = loadLocale('es', 'es');
const ZH = loadLocale('zh_TW', 'zh');

const realFetch = globalThis.fetch;
const realNavigator = globalThis.navigator;
const realBackendBaseUrl = globalThis.BACKEND_BASE_URL;

beforeEach(() => {
  installStorageMock();
  installNavigator(null, { language: 'en-US', onLine: true });
  globalThis.BACKEND_BASE_URL = 'https://weather.example.test';
});

afterEach(() => {
  setSystemTime();
  resetTelemetryForTests();
  delete globalThis.localStorage;
  globalThis.fetch = realFetch;
  globalThis.navigator = realNavigator;
  if (realBackendBaseUrl === undefined) {
    delete globalThis.BACKEND_BASE_URL;
  } else {
    globalThis.BACKEND_BASE_URL = realBackendBaseUrl;
  }
});

const unixSeconds = (iso) => Date.parse(iso) / 1000;

/** bun runs tests in UTC, which hides a mix-up between the device clock and a city's. */
function withDeviceTimezone(timezone, run) {
  const testTimezone = process.env.TZ;
  process.env.TZ = timezone;
  try {
    return run();
  } finally {
    process.env.TZ = testTimezone ?? 'Etc/UTC';
  }
}

/** `weather` overrides parts of a mild, cloudy payload that has no sun times. */
function build(weather = {}, options = {}) {
  return buildViewModel({
    weather: { weather: [{ main: 'Clouds' }], main: { temp: 60 }, ...weather },
    localization: EN,
    language: 'en',
    unit: 'fahrenheit',
    locationKey: 'auto',
    fallbackLocationName: '',
    ...options
  });
}

describe('which place a reading is for', () => {
  test('a chosen city is keyed by its coordinates, anything else is automatic', () => {
    expect(currentLocationKey()).toBe('auto');
    setManualLocation({ name: 'Tokyo', lat: 35.68949, lon: 139.69171 });
    expect(currentLocationKey()).toBe('manual:35.6895,139.6917');
  });

  test.each([[null], [{ lat: 12.3 }], [{ lon: 12.3 }]])('%p has no usable key', (location) => {
    expect(buildManualLocationKey(location)).toBe('manual:invalid');
  });
});

describe('choosing the planet', () => {
  const calm = { tempF: 60, weatherMain: 'Clouds', weatherDescription: '', humidity: 10, windSpeedMph: 0 };
  const pick = (overrides) => selectPlanetRule({ ...calm, ...overrides }).id;

  test.each([
    ['Snow', 'hoth'],
    ['Rain', 'kamino'], ['Drizzle', 'kamino'], ['Thunderstorm', 'kamino'],
    ['Fog', 'endor'], ['Mist', 'endor'],
    ['Squall', 'ahchTo'],
    ['Sand', 'geonosis'], ['Dust', 'geonosis'],
    ['Ash', 'nevarro'], ['Smoke', 'nevarro'], ['Haze', 'nevarro'],
    ['Clouds', 'coruscant'], ['Tornado', 'coruscant']
  ])('%s at a mild temperature is %s', (weatherMain, id) => {
    expect(pick({ weatherMain })).toBe(id);
  });

  test.each([
    [32, 'hoth'], [33, 'naboo'], [54, 'naboo'], [55, 'coruscant'], [79, 'coruscant'],
    [80, 'tatooine'], [95, 'tatooine'], [96, 'mustafar'], [-40, 'hoth'], [130, 'mustafar']
  ])('%p degrees F with no special conditions is %s', (tempF, id) => {
    expect(pick({ tempF })).toBe(id);
  });

  test('wind, humidity and the Scarif band switch exactly at their thresholds', () => {
    expect(pick({ windSpeedMph: 34 })).toBe('coruscant');
    expect(pick({ windSpeedMph: 35 })).toBe('bespin');

    expect(pick({ tempF: 80, humidity: 92 })).toBe('tatooine');
    expect(pick({ tempF: 80, humidity: 93 })).toBe('dagobah');
    expect(pick({ tempF: 79, humidity: 99 })).toBe('coruscant');

    const clear = { weatherMain: 'Clear' };
    expect(pick({ ...clear, tempF: 69 })).toBe('coruscant');
    expect(pick({ ...clear, tempF: 70 })).toBe('scarif');
    expect(pick({ ...clear, tempF: 85 })).toBe('scarif');
    expect(pick({ ...clear, tempF: 86 })).toBe('tatooine');
    expect(pick({ tempF: 75, weatherDescription: 'Few Clouds' })).toBe('scarif');
    expect(pick({ tempF: 75, weatherDescription: 'overcast clouds' })).toBe('coruscant');
  });

  test('the documented precedence between overlapping rules holds', () => {
    // cold beats everything; a squall is not swallowed by the wind rule; a windy
    // sandstorm stays Bespin; humid haze stays Dagobah
    expect(pick({ weatherMain: 'Rain', tempF: 30 })).toBe('hoth');
    expect(pick({ weatherMain: 'Squall', windSpeedMph: 50 })).toBe('ahchTo');
    expect(pick({ weatherMain: 'Sand', windSpeedMph: 40 })).toBe('bespin');
    expect(pick({ weatherMain: 'Haze', tempF: 85, humidity: 95 })).toBe('dagobah');
    expect(pick({ weatherMain: 'Rain', windSpeedMph: 50 })).toBe('kamino');
  });

  describe('overcast skies', () => {
    const overcast = { weatherDescription: 'overcast clouds', isDaytime: true };

    test.each([
      [39, 'naboo', 'naboo'], [40, 'ahchTo', 'naboo'], [54, 'ahchTo', 'naboo'],
      [55, 'ahchTo', 'coruscant'], [64, 'ahchTo', 'coruscant'], [65, 'coruscant', 'coruscant']
    ])('%p degrees F is %s by day and %s at night', (tempF, day, night) => {
      expect(pick({ ...overcast, tempF })).toBe(day);
      expect(pick({ ...overcast, tempF, isDaytime: false })).toBe(night);
    });

    test('yield to Bespin once the wind reaches its threshold', () => {
      expect(pick({ ...overcast, windSpeedMph: 34 })).toBe('ahchTo');
      expect(pick({ ...overcast, windSpeedMph: 35 })).toBe('bespin');
    });

    test.each([['broken clouds'], ['scattered clouds'], ['few clouds'], ['']])('%p is not overcast', (weatherDescription) => {
      expect(pick({ ...overcast, weatherDescription, tempF: 50 })).toBe('naboo');
      expect(pick({ ...overcast, weatherDescription, tempF: 60 })).toBe('coruscant');
    });
  });
});

describe('time of day', () => {
  test.each([
    ['04:59', 'night', 'Madrugada', false],
    ['05:00', 'morning', 'Mañana', true],
    ['11:59', 'morning', 'Mañana', true],
    ['12:00', 'afternoon', 'Tarde', true],
    ['16:59', 'afternoon', 'Tarde', true],
    ['17:00', 'evening', 'Atardecer', false],
    ['20:59', 'evening', 'Atardecer', false],
    ['21:00', 'night', 'Noche', false],
    ['00:30', 'night', 'Noche', false],
    ['01:00', 'night', 'Madrugada', false]
  ])('without sun times, %s on the device clock is %s (%s)', (time, id, label, isDaytime) => {
    expect(resolveTimeOfDay(new Date(`2024-01-01T${time}:00`), ES)).toEqual({ id, label, isDaytime });
  });

  // Local sun times for one day. `utcOffset` is the city's; the device is far from all of them.
  const at = (time, { date, utcOffset, hours, sunrise, sunset }) => withDeviceTimezone(
    'Pacific/Honolulu',
    () => resolveTimeOfDay(new Date(`${date}T${time}:00${utcOffset}`), ES, {
      sunrise: unixSeconds(`${date}T${sunrise}:00${utcOffset}`),
      sunset: unixSeconds(`${date}T${sunset}:00${utcOffset}`),
      timezoneOffset: hours * 3600
    })
  );
  const boston = { date: '2024-12-15', utcOffset: '-05:00', hours: -5, sunrise: '07:05', sunset: '16:15' };
  const stockholm = { date: '2024-12-15', utcOffset: '+01:00', hours: 1, sunrise: '08:40', sunset: '14:48' };
  const tokyo = { date: '2024-06-15', utcOffset: '+09:00', hours: 9, sunrise: '04:25', sunset: '18:58' };

  test.each([
    ['Boston', '00:59', boston, 'night', 'Noche', false],
    ['Boston', '01:00', boston, 'night', 'Madrugada', false],
    ['Boston', '04:59', boston, 'night', 'Madrugada', false],
    ['Boston', '05:00', boston, 'night', 'Noche', false],
    ['Boston', '07:04', boston, 'night', 'Noche', false],
    ['Boston', '07:05', boston, 'morning', 'Mañana', true],
    ['Boston', '12:00', boston, 'afternoon', 'Tarde', true],
    // sunset is under three hours away from 13:15, but it is not evening before 15:00
    ['Boston', '14:59', boston, 'afternoon', 'Tarde', true],
    ['Boston', '15:00', boston, 'evening', 'Atardecer', true],
    ['Boston', '16:14', boston, 'evening', 'Atardecer', true],
    ['Boston', '16:15', boston, 'night', 'Noche', false],
    // where the sun sets before 15:00, the last 45 minutes of daylight are evening anyway
    ['Stockholm', '14:02', stockholm, 'afternoon', 'Tarde', true],
    ['Stockholm', '14:03', stockholm, 'evening', 'Atardecer', true],
    ['Tokyo', '04:25', tokyo, 'morning', 'Mañana', true],
    ['Tokyo', '15:57', tokyo, 'afternoon', 'Tarde', true],
    ['Tokyo', '15:58', tokyo, 'evening', 'Atardecer', true]
  ])('in %s, %s is told by its own sun and clock', (_city, time, city, id, label, isDaytime) => {
    expect(at(time, city)).toEqual({ id, label, isDaytime });
  });

  test('on a long summer day it is evening from 17:00, with sunset still hours away', () => {
    const london = { date: '2024-06-21', utcOffset: '+01:00', hours: 1, sunrise: '04:43', sunset: '21:21' };
    expect(at('16:59', london).id).toBe('afternoon');
    expect(at('17:00', london)).toMatchObject({ id: 'evening', isDaytime: true });
  });

  test('daylight can run past midnight', () => {
    // Reykjavik in June (UTC+0): up at 02:55, down at 00:04 the next day
    const sun = {
      sunrise: unixSeconds('2024-06-21T02:55:00Z'),
      sunset: unixSeconds('2024-06-22T00:04:00Z'),
      timezoneOffset: 0
    };
    const reykjavik = (iso) => resolveTimeOfDay(new Date(iso), ES, sun);

    expect(reykjavik('2024-06-21T13:00:00Z')).toMatchObject({ id: 'afternoon', isDaytime: true });
    expect(reykjavik('2024-06-22T00:03:00Z')).toMatchObject({ id: 'evening', isDaytime: true });
    expect(reykjavik('2024-06-22T01:30:00Z')).toMatchObject({ id: 'night', isDaytime: false });
  });

  test('sun times with no timezone are read on the device clock', () => {
    withDeviceTimezone('Asia/Tokyo', () => {
      const local = (time) => new Date(`2024-06-15T${time}:00`);
      const sun = {
        sunrise: local('06:00').getTime() / 1000,
        sunset: local('20:00').getTime() / 1000,
        timezoneOffset: null
      };
      expect(local('11:00').toISOString()).toBe('2024-06-15T02:00:00.000Z');
      expect(resolveTimeOfDay(local('11:00'), ES, sun)).toMatchObject({ id: 'morning', isDaytime: true });
      expect(resolveTimeOfDay(local('13:00'), ES, sun)).toMatchObject({ id: 'afternoon', isDaytime: true });
      expect(resolveTimeOfDay(local('23:00'), ES, sun)).toMatchObject({ id: 'night', isDaytime: false });
    });
  });
});

describe('the "Last Updated" line', () => {
  // Intl separates the time and "AM" with a narrow no-break space on newer ICU builds
  const label = (timestamp, localization) => formatLastUpdated(timestamp, localization).replace(/\s/g, ' ');

  beforeEach(() => {
    setSystemTime(new Date('2024-01-02T12:00:00'));
  });

  test('a time today stands alone, an earlier day is named', () => {
    expect(label('2024-01-02T00:00:00', EN)).toBe('Last Updated: 12:00 AM');
    expect(label('2024-01-01T23:59:00', EN)).toBe('Last Updated: Jan 1 11:59 PM');
  });

  test('dates and times follow the chosen language', () => {
    expect(label('2024-01-01T20:05:00', ES)).toBe('Última actualización: 1 ene 20:05');
  });

  test.each([[null], ['bad-date']])('%p shows the placeholder', (timestamp) => {
    expect(label(timestamp, ES)).toBe('Última actualización: --');
  });
});

describe('building a reading', () => {
  test('a payload becomes everything the page shows, in the chosen unit', () => {
    setSystemTime(new Date('2024-01-02T06:00:00'));
    const observedAt = new Date('2024-01-02T05:42:00').toISOString();

    const viewModel = build({
      weather: [{ main: 'Clear', description: 'clear sky' }],
      main: { temp: 68, humidity: 20 },
      wind: { speed: 5 },
      name: 'Austin',
      sys: { country: 'US', state: 'Texas' }
    }, { localization: ES, language: 'es', unit: 'celsius', observedAt });

    expect(viewModel).toMatchObject({
      planetId: 'coruscant',
      planetClass: 'coruscant',
      planetName: ES.getMessage('planet_coruscant_name'),
      headingPrefix: 'SE SIENTE COMO',
      headingSuffix: 'AFUERA',
      message: ES.getMessage('planet_coruscant_summary', ['20°C', 'Mañana']),
      description: ES.getMessage('planet_coruscant_description'),
      lastUpdatedLabel: 'Última actualización: 5:42',
      locationKey: 'auto',
      locationName: 'Austin, TX',
      language: 'es',
      unit: 'celsius',
      tempF: 68,
      tempC: 20,
      timeOfDay: 'morning',
      timeOfDayLabel: 'Mañana',
      sunrise: null,
      sunset: null,
      timezoneOffset: null
    });
    // no message key leaked through as an empty string
    expect(viewModel.description).not.toBe('');
    expect(viewModel.message).toContain('20°C');
  });

  test.each([
    [68, 68, 20],
    [69, 69, 20.5],
    [71.6, 72, 22],
    [71.4, 71, 21.5],
    [90, 90, 32],
    [-40, -40, -40]
  ])('%p degrees F is shown as %pF or %pC', (temp, tempF, tempC) => {
    expect(build({ main: { temp } })).toMatchObject({ tempF, tempC });
  });

  test.each([
    ['wind', { wind: { speed: 40 } }, 'bespin', 'planet_reason_bespin_wind'],
    ['humidity', { main: { temp: 85, humidity: 95 } }, 'dagobah', 'planet_reason_dagobah_humid'],
    ['description', { weather: [{ main: 'Clouds', description: 'few clouds' }], main: { temp: 75 } }, 'scarif', 'planet_reason_scarif_tropical']
  ])("the payload's %s decides the planet and the reason given", (_label, weather, planetId, reasonKey) => {
    expect(build(weather)).toMatchObject({ planetId, reasonKey });
  });

  test('an overcast reading is Ahch-To only while the sun is up, a squall at any hour', () => {
    const sys = { sunrise: unixSeconds('2024-11-15T07:00:00Z'), sunset: unixSeconds('2024-11-15T16:30:00Z') };
    const artAt = (iso, main, description) => {
      setSystemTime(new Date(iso));
      return build({ weather: [{ main, description }], main: { temp: 50 }, timezone: 0, sys }).planetClass;
    };

    const day = '2024-11-15T16:29:00Z';
    const night = '2024-11-15T16:30:00Z';
    expect(artAt(day, 'Clouds', 'overcast clouds')).toBe('ahchTo');
    expect(artAt(night, 'Clouds', 'overcast clouds')).toBe('nabooNight');
    expect(artAt(day, 'Squall', 'squalls')).toBe('ahchTo');
    expect(artAt(night, 'Squall', 'squalls')).toBe('ahchToNight');
  });

  test('sun times are kept for later renders; a pair that cannot be real is not', () => {
    const sunrise = unixSeconds('2024-06-15T06:00:00Z');
    const sunset = unixSeconds('2024-06-15T20:00:00Z');

    expect(build({ timezone: -18000, sys: { sunrise, sunset } }))
      .toMatchObject({ sunrise, sunset, timezoneOffset: -18000 });
    // what the provider sends where the sun does not rise or set that day
    expect(build({ timezone: 7200, sys: { sunrise: 0, sunset: 0 } })).toMatchObject({ sunrise: null, sunset: null });
    expect(build({ sys: { sunrise } })).toMatchObject({ sunrise: null, sunset: null });
  });

  test('the age shown is the observation, the age that expires is the fetch', () => {
    setSystemTime(new Date('2026-08-29T12:30:00Z'));
    expect(build({}, { observedAt: '2026-08-29T11:42:00.000Z' })).toMatchObject({
      lastUpdated: '2026-08-29T11:42:00.000Z',
      cachedAt: '2026-08-29T12:30:00.000Z'
    });
    expect(build({}, { observedAt: 'unknown' }).lastUpdated).toBe('2026-08-29T12:30:00.000Z');
  });

  test('a reading the backend served stale says so, a fresh one has no flag', () => {
    expect(build({}, { stale: true }).stale).toBe(true);
    expect(build({}, { stale: false })).not.toHaveProperty('stale');
  });

  test.each([
    ['missing', {}],
    ['null', { temp: null }],
    ['text', { temp: '68' }]
  ])('a %s temperature is refused, never shown as zero', (_label, main) => {
    expect(() => build({ main })).toThrow('no valid temperature');
  });

  test.each([[[]], [[{ main: ' ' }]]])('a payload with no condition is refused: %j', (weather) => {
    expect(() => build({ weather })).toThrow('no valid condition');
  });

  test('a language file with nothing in it still gives a readable page', () => {
    setSystemTime(new Date('2024-01-02T06:00:00'));
    expect(build({}, { localization: createLocalizationMock({}) })).toMatchObject({
      planetName: 'Coruscant',
      headingPrefix: "IT'S LIKE",
      headingSuffix: 'OUTSIDE',
      message: '60°F',
      description: '',
      timeOfDayLabel: 'Morning',
      lastUpdatedLabel: 'Last Updated: --'
    });
  });
});

describe('showing a saved reading again', () => {
  const noonReading = (main, description) => {
    setSystemTime(new Date('2024-11-15T12:30:00Z'));
    return build({
      weather: [{ main, description }],
      main: { temp: 50 },
      timezone: 0,
      sys: { sunrise: unixSeconds('2024-11-15T07:00:00Z'), sunset: unixSeconds('2024-11-15T16:30:00Z') }
    }, { observedAt: '2024-11-15T12:20:00.000Z', fallbackLocationName: 'London, GB' });
  };

  test('another language and unit change the words, not the reading', () => {
    const original = noonReading('Clouds', 'overcast clouds');
    const translated = localizeViewModel(original, { localization: ZH, language: 'zh', unit: 'celsius' });

    expect(translated).toEqual({
      ...original,
      language: 'zh',
      unit: 'celsius',
      planetName: ZH.getMessage('planet_ahchTo_name'),
      headingPrefix: ZH.getMessage('center_heading_prefix'),
      headingSuffix: ZH.getMessage('center_heading_suffix'),
      message: ZH.getMessage('planet_ahchTo_summary', ['10°C', '下午']),
      description: ZH.getMessage('planet_ahchTo_description'),
      timeOfDayLabel: '下午',
      lastUpdatedLabel: formatLastUpdated('2024-11-15T12:20:00.000Z', ZH)
    });
  });

  test('after sunset the art turns to night, except for the overcast trigger that has none', () => {
    const settings = { localization: EN, language: 'en', unit: 'fahrenheit' };
    const overcast = noonReading('Clouds', 'overcast clouds');
    const squall = noonReading('Squall', 'squalls');
    expect([overcast.planetClass, squall.planetClass]).toEqual(['ahchTo', 'ahchTo']);

    setSystemTime(new Date('2024-11-15T21:00:00Z'));
    expect(localizeViewModel(squall, settings)).toMatchObject({ planetClass: 'ahchToNight', timeOfDayLabel: 'Night' });
    expect(localizeViewModel(overcast, settings)).toMatchObject({ planetClass: 'ahchTo', timeOfDayLabel: 'Night' });
  });

  test('a unit switch rewrites the message from the stored temperatures', () => {
    const saved = {
      planetId: 'tatooine',
      tempF: 68,
      tempC: 20,
      timeOfDayLabel: 'Morning',
      unit: 'fahrenheit',
      message: "68°F, It's a Hot Morning",
      locationName: 'Austin, TX'
    };
    expect(rebuildViewModelForUnit(saved, 'celsius', EN))
      .toEqual({ ...saved, unit: 'celsius', message: "20°C, It's a Hot Morning" });
  });

  test('a reading saved before temperatures were stored cannot be converted', () => {
    // null is what makes the unit toggle fetch a new one
    expect(rebuildViewModelForUnit({ planetId: 'hoth', message: '10°F' }, 'celsius', EN)).toBeNull();
  });
});

const AUSTIN = { latitude: 30.2672, longitude: -97.7431 };
const SETTINGS = { localization: EN, language: 'en', unit: 'fahrenheit' };

function weatherReply(overrides = {}) {
  return {
    // the reading carries the weather station's own name, as the real one does
    weather: {
      weather: [{ main: 'Clear' }],
      main: { temp: 90 },
      name: 'Austin',
      sys: { state: 'Texas', country: 'US' }
    },
    observedAt: '2026-08-29T12:00:00.000Z',
    stale: false,
    location: { name: 'Austin', state: 'Texas', country: 'US' },
    ...overrides
  };
}

/** Answers each backend route with JSON, an HTTP error status, or a thrown error; records what was asked for. */
function installBackend({ weather = weatherReply(), reverse, retryAfter = null } = {}) {
  const requests = [];
  globalThis.fetch = async (input) => {
    const { pathname, search } = new URL(String(input));
    requests.push(pathname + search);
    const reply = pathname === '/v1/weather' ? weather : reverse;
    if (reply === undefined || reply instanceof Error) {
      throw reply ?? new TypeError('Failed to fetch');
    }
    return {
      ok: typeof reply !== 'number',
      status: typeof reply === 'number' ? reply : 200,
      headers: { get: (name) => (name === 'Retry-After' ? retryAfter : null) },
      json: async () => reply
    };
  };
  return requests;
}

describe('asking the backend for weather', () => {
  test('every request is counted, whether or not it is answered', async () => {
    installBackend();
    await fetchWeather(10, 20);
    installBackend({ weather: 500 });
    await expect(fetchWeather(10, 20)).rejects.toMatchObject({ status: 500 });

    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.telemetry)).weatherCalls).toBe(2);
  });

  const dropped = new TypeError('Failed to fetch');
  const timedOut = Object.assign(new Error('aborted'), { name: 'AbortError' });
  test.each([
    ['a dropped connection', 'online', 'holds', dropped],
    ['a dropped connection', 'offline', 'does not hold', dropped],
    ['a timeout', 'online', 'holds', timedOut],
    ['a timeout', 'offline', 'does not hold', timedOut],
    // the service answered, so the browser is wrong about being offline
    ['a server error', 'offline', 'holds', 503],
    ['a bad request', 'online', 'does not hold', 400]
  ])('%s while %s %s other tabs back', async (_failure, network, outcome, reply) => {
    installNavigator(null, { onLine: network === 'online' });
    installBackend({ weather: reply });

    await expect(fetchWeather(10, 20)).rejects.toThrow();

    expect(readBackendRetryAt() !== null).toBe(outcome === 'holds');
  });

  test('the wait is the one the service asked for plus up to half again, until a request succeeds', async () => {
    setSystemTime(new Date('2026-08-29T12:00:00Z'));
    const secondsHeldBack = async (random) => {
      const realRandom = Math.random;
      Math.random = () => random;
      try {
        installBackend({ weather: 503, retryAfter: '120' });
        await expect(fetchWeather(10, 20)).rejects.toThrow();
        return (readBackendRetryAt() - Date.now()) / 1000;
      } finally {
        Math.random = realRandom;
      }
    };

    expect(await secondsHeldBack(0)).toBe(120);
    expect(await secondsHeldBack(1)).toBe(180);

    installBackend();
    await fetchWeather(10, 20);
    expect(readBackendRetryAt()).toBeNull();
  });

  test('a full disk loses neither the weather nor the original error', async () => {
    localStorage.setItem(STORAGE_KEYS.backendRetryAt, '1');
    localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
    localStorage.removeItem = () => { throw new Error('QuotaExceededError'); };

    installBackend();
    expect((await fetchWeather(10, 20)).weather.main.temp).toBe(90);
    installBackend({ weather: 503 });
    await expect(fetchWeather(10, 20)).rejects.toMatchObject({ status: 503 });
  });
});

describe('weather for a chosen city', () => {
  const city = { name: 'Paris', displayName: 'Paris, TX', lat: 33.6609, lon: -95.5555 };

  test('is asked for at the city, keyed to it, and never looks its name up', async () => {
    const requests = installBackend({ weather: weatherReply({ stale: true }) });

    expect(await fetchManualWeatherViewModel(city, SETTINGS)).toMatchObject({
      planetId: 'tatooine',
      locationKey: 'manual:33.6609,-95.5555',
      lastUpdated: '2026-08-29T12:00:00.000Z',
      stale: true
    });
    expect(requests).toEqual(['/v1/weather?lat=33.66&lon=-95.56']);
  });

  test.each([
    ['the name it was chosen by', city, 'Paris, TX'],
    ['its bare name when saved without one', { ...city, displayName: '' }, 'Paris'],
    ['the place the weather is for when saved with neither', { ...city, displayName: '', name: '' }, 'Austin, TX']
  ])('is labelled with %s', async (_label, location, expected) => {
    installBackend();
    expect((await fetchManualWeatherViewModel(location, SETTINGS)).locationName).toBe(expected);
  });
});

describe('weather for the device position', () => {
  const position = { coords: { ...AUSTIN, accuracy: 50 } };
  const ROUND_ROCK = { name: 'Round Rock', state: 'Texas', country: 'US' };

  test('is asked for where the device is, and labelled with the looked-up place, not the weather station', async () => {
    const requests = installBackend({ reverse: { location: ROUND_ROCK } });
    expect(await fetchAutomaticWeatherViewModel(position, SETTINGS)).toMatchObject({
      planetId: 'tatooine',
      locationKey: 'auto',
      locationName: 'Round Rock, TX',
      weatherLocation: { cell: '30.27,-97.74' }
    });
    expect(requests).toContain('/v1/weather?lat=30.27&lon=-97.74');
  });

  test('keeps the time it was observed and whether it was served stale', async () => {
    installBackend({ weather: weatherReply({ stale: true }), reverse: { location: ROUND_ROCK } });
    expect(await fetchAutomaticWeatherViewModel(position, SETTINGS)).toMatchObject({
      lastUpdated: '2026-08-29T12:00:00.000Z',
      stale: true
    });
  });

  test.each([
    ['fails', 500],
    ['finds no place', { location: null }]
  ])('uses the name in the weather reply when the lookup %s', async (_label, reverse) => {
    installBackend({ reverse });
    expect((await fetchAutomaticWeatherViewModel(position, SETTINGS)).locationName).toBe('Austin, TX');
  });

  test('fails when the weather does, even with a place name', async () => {
    installBackend({ weather: 503, reverse: { location: ROUND_ROCK } });
    await expect(fetchAutomaticWeatherViewModel(position, SETTINGS)).rejects.toMatchObject({ status: 503 });
  });

  test('uses a lookup the caller already started instead of a second one', async () => {
    const requests = installBackend({ reverse: { location: null } });
    const viewModel = await fetchAutomaticWeatherViewModel(position, {
      ...SETTINGS,
      placeLookup: Promise.resolve(ROUND_ROCK)
    });
    expect(viewModel.locationName).toBe('Round Rock, TX');
    expect(requests).toEqual(['/v1/weather?lat=30.27&lon=-97.74']);
  });

  test('a GPS check still counts in the same cell and is forgotten in another', async () => {
    const earlier = '2026-08-29T11:30:00.000Z';
    const checkedAfter = async (options) => {
      installBackend({ reverse: { location: null } });
      const { weatherLocation } = await fetchAutomaticWeatherViewModel(position, { ...SETTINGS, ...options });
      return weatherLocation.highAccuracyCheckedAt;
    };
    const previous = (cell) => ({ previousWeatherLocation: { cell, highAccuracyCheckedAt: earlier } });

    expect(await checkedAfter(previous('30.27,-97.74'))).toBe(earlier);
    expect(await checkedAfter(previous('40.71,-74.01'))).toBeUndefined();

    const now = '2026-08-29T12:00:00.000Z';
    expect(await checkedAfter({ ...previous('30.27,-97.74'), highAccuracyCheckedAt: now })).toBe(now);
  });

  test('an unreadable GPS check time is dropped', () => {
    expect(buildWeatherLocation(position, { highAccuracyCheckedAt: 'yesterday' })).toEqual({ cell: '30.27,-97.74' });
  });

  test.each([[12.6, 13], [0, 0], [-1, null], [undefined, null]])('an accuracy of %p metres reads as %p', (accuracy, expected) => {
    expect(positionAccuracyMeters({ coords: { ...AUSTIN, accuracy } })).toBe(expected);
  });
});

describe('saving a reading', () => {
  const reading = () => ({
    ...build({ weather: [{ main: 'Rain' }] }),
    weatherLocation: { cell: '30.27,-97.74' }
  });

  test('stamps the passport, and only the first visit is new', () => {
    expect(saveWeather(reading())).toBe(true);
    expect(getVisitedPlanets()).toEqual(['kamino']);
    expect(saveWeather(reading())).toBe(false);
  });

  test('keeps the location cell in the one-hour cache but not in the copy that never expires', () => {
    saveWeather(reading());
    expect(readWeatherCache()).toMatchObject({ planetId: 'kamino', weatherLocation: { cell: '30.27,-97.74' } });
    expect(readLastKnownWeather()).toMatchObject({ planetId: 'kamino', tempF: 60 });
    expect(readLastKnownWeather()).not.toHaveProperty('weatherLocation');
  });

  test.each([
    ['passport stamp', STORAGE_KEYS.visitedPlanets, false],
    ['one-hour cache', STORAGE_KEYS.cache, true],
    ['last-known copy', STORAGE_KEYS.lastKnownWeather, true]
  ])('a %s that cannot be written does not stop the others', (_label, blockedKey, isNewStamp) => {
    const write = localStorage.setItem;
    localStorage.setItem = (key, value) => {
      if (key === blockedKey) {
        throw new Error('QuotaExceededError');
      }
      write(key, value);
    };

    expect(saveWeather(reading())).toBe(isNewStamp);

    const keys = [STORAGE_KEYS.visitedPlanets, STORAGE_KEYS.cache, STORAGE_KEYS.lastKnownWeather];
    expect(keys.filter((key) => localStorage.getItem(key) === null)).toEqual([blockedKey]);
  });
});
