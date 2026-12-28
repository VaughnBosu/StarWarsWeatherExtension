import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  createFetchMock,
  createLocalizationMock,
  createSpy,
  installDom,
  installNavigator,
  installStorageMock,
  teardownDom
} from './testUtils.js';
import {
  readGeocodeCache,
  STORAGE_KEYS
} from '../storage.js';
import { formatDisplayName, stateToAbbreviation } from '../geo.js';
import { fetchLocationDetails } from '../location-details.js';

globalThis.__SWW_SKIP_INIT__ = true;

const ANN_ARBOR = { name: 'Ann Arbor', state: 'Michigan', country: 'US', lat: 42.2808, lon: -83.743 };
const BACKEND_BASE_URL = 'https://weather.example.test';
const WEATHER_RESPONSE = {
  weather: {
    weather: [{ main: 'Clear', description: 'clear sky' }],
    main: { temp: 72, humidity: 45 },
    wind: { speed: 4 }
  },
  observedAt: '2026-08-29T12:00:00.000Z',
  freshUntil: '2026-08-29T12:20:00.000Z',
  stale: false,
  cacheStatus: 'miss'
};

let app = null;

const realFetch = globalThis.fetch;
const realAlert = globalThis.alert;
const realNavigator = globalThis.navigator;
const realBackendBaseUrl = globalThis.BACKEND_BASE_URL;

beforeAll(async () => {
  app = await import('../app.js');
});

beforeEach(() => {
  installStorageMock();
  installDom();
  installNavigator(globalThis.window, { language: 'en-US' });
  globalThis.BACKEND_BASE_URL = BACKEND_BASE_URL;
});

afterEach(() => {
  teardownDom();
  delete globalThis.localStorage;
  if (realFetch) {
    globalThis.fetch = realFetch;
  } else {
    delete globalThis.fetch;
  }
  if (realAlert) {
    globalThis.alert = realAlert;
  } else {
    delete globalThis.alert;
  }
  if (realNavigator) {
    globalThis.navigator = realNavigator;
  } else {
    delete globalThis.navigator;
  }
  if (realBackendBaseUrl) {
    globalThis.BACKEND_BASE_URL = realBackendBaseUrl;
  } else {
    delete globalThis.BACKEND_BASE_URL;
  }
});

function withMockedDate(nowIso, fn) {
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(value) {
      if (value) {
        return new RealDate(value);
      }
      return new RealDate(nowIso);
    }
    static now() {
      return new RealDate(nowIso).getTime();
    }
  };
  try {
    return fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

const TIME_LABELS = createLocalizationMock({
  time_of_day_morning: { message: 'Morning' },
  time_of_day_afternoon: { message: 'Afternoon' },
  time_of_day_evening: { message: 'Evening' },
  time_of_day_pre_dawn: { message: 'Late Night' },
  time_of_day_night: { message: 'Night' }
});

describe('app helpers', () => {
  test('buildManualLocationKey formats coordinates', () => {
    expect(app.buildManualLocationKey(null)).toBe('manual:invalid');
    expect(app.buildManualLocationKey({ lat: 12.34567, lon: -98.7654 })).toBe('manual:12.3457,-98.7654');
  });

  describe('selectPlanetRule', () => {
    const calm = { tempF: 60, weatherMain: 'Clouds', weatherDescription: '', humidity: 10, windSpeedMph: 0 };
    const pick = (overrides) => app.selectPlanetRule({ ...calm, ...overrides }).id;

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
    ])('%s°F with no special conditions is %s', (tempF, id) => {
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

    test('an unusable temperature falls back to Coruscant', () => {
      expect(pick({ tempF: Number.NaN })).toBe('coruscant');
    });
  });

  test('selectBackground chooses day or night', () => {
    const rule = { backgrounds: { day: 'day', night: 'night' } };
    expect(app.selectBackground(rule, 'morning')).toBe('day');
    expect(app.selectBackground(rule, 'night')).toBe('night');
    expect(app.selectBackground({ backgrounds: { night: 'night' } }, 'morning')).toBe('night');
    expect(app.selectBackground(rule, 'evening', true)).toBe('day');
    expect(app.selectBackground(rule, 'morning', false)).toBe('night');
  });

  test.each([
    ['04:59', 'night', 'Late Night', false],
    ['05:00', 'morning', 'Morning', true],
    ['11:59', 'morning', 'Morning', true],
    ['12:00', 'afternoon', 'Afternoon', true],
    ['16:59', 'afternoon', 'Afternoon', true],
    ['17:00', 'evening', 'Evening', false],
    ['20:59', 'evening', 'Evening', false],
    ['21:00', 'night', 'Night', false],
    ['00:30', 'night', 'Night', false],
    ['01:00', 'night', 'Late Night', false]
  ])('without sun times, %s is %s (%s)', (time, id, label, isDaytime) => {
    expect(app.resolveTimeOfDay(new Date(`2024-01-01T${time}:00`), TIME_LABELS))
      .toEqual({ id, label, isDaytime });
  });

  test('with sun times, labels follow the sun and the clock together', () => {
    const utc = (time) => new Date(`2024-12-15T${time}:00Z`);
    const sun = (sunrise, sunset) => ({
      sunrise: utc(sunrise).getTime() / 1000,
      sunset: utc(sunset).getTime() / 1000,
      timezoneOffset: 0
    });
    const at = (time, sunTimes) => app.resolveTimeOfDay(utc(time), TIME_LABELS, sunTimes);

    // Boston in December: sunset 16:15
    const boston = sun('07:05', '16:15');
    expect(at('12:30', boston)).toEqual({ id: 'afternoon', label: 'Afternoon', isDaytime: true });
    expect(at('14:59', boston)).toEqual({ id: 'afternoon', label: 'Afternoon', isDaytime: true });
    expect(at('15:10', boston)).toEqual({ id: 'evening', label: 'Evening', isDaytime: true });
    expect(at('16:15', boston)).toEqual({ id: 'night', label: 'Night', isDaytime: false });
    expect(at('02:00', boston)).toEqual({ id: 'night', label: 'Late Night', isDaytime: false });
    expect(at('09:00', boston)).toEqual({ id: 'morning', label: 'Morning', isDaytime: true });

    // Stockholm: sunset 14:48, so only the last 45 minutes of daylight are evening
    const stockholm = sun('08:40', '14:48');
    expect(at('14:02', stockholm).id).toBe('afternoon');
    expect(at('14:04', stockholm).id).toBe('evening');

    // midsummer: still light at 17:00 with sunset hours away
    expect(at('17:00', sun('04:00', '21:30'))).toEqual({ id: 'evening', label: 'Evening', isDaytime: true });
  });

  test('daylight that wraps past midnight, and a payload with no timezone, are handled', () => {
    // sunrise later in the UTC day than sunset: day is everything outside the night window
    const wrapped = {
      sunrise: Date.parse('2024-06-15T20:00:00Z') / 1000,
      sunset: Date.parse('2024-06-15T06:00:00Z') / 1000,
      timezoneOffset: 0
    };
    expect(app.resolveIsDaytime(new Date('2024-06-15T22:00:00Z'), wrapped)).toBe(true);
    expect(app.resolveIsDaytime(new Date('2024-06-15T03:00:00Z'), wrapped)).toBe(true);
    expect(app.resolveIsDaytime(new Date('2024-06-15T12:00:00Z'), wrapped)).toBe(false);

    // no timezone in the payload: the device offset is used, so local noon between a
    // local 06:00 sunrise and 20:00 sunset is day whatever zone the tests run in
    const local = (time) => new Date(`2024-06-15T${time}:00`);
    const deviceZone = {
      sunrise: local('06:00').getTime() / 1000,
      sunset: local('20:00').getTime() / 1000,
      timezoneOffset: null
    };
    expect(app.resolveIsDaytime(local('12:00'), deviceZone)).toBe(true);
    expect(app.resolveIsDaytime(local('23:00'), deviceZone)).toBe(false);
    expect(app.resolveTimeOfDay(local('13:00'), TIME_LABELS, deviceZone).id).toBe('afternoon');
  });

  test('resolveIsDaytime follows sunrise/sunset seconds-of-day', () => {
    // UTC+0 so the assertions are timezone-independent
    const sunTimes = {
      sunrise: Date.parse('2024-06-15T06:00:00Z') / 1000,
      sunset: Date.parse('2024-06-15T20:00:00Z') / 1000,
      timezoneOffset: 0
    };

    expect(app.resolveIsDaytime(new Date('2024-06-15T05:59:00Z'), sunTimes)).toBe(false);
    expect(app.resolveIsDaytime(new Date('2024-06-15T06:00:00Z'), sunTimes)).toBe(true);
    expect(app.resolveIsDaytime(new Date('2024-06-15T12:00:00Z'), sunTimes)).toBe(true);
    expect(app.resolveIsDaytime(new Date('2024-06-15T19:59:00Z'), sunTimes)).toBe(true);
    expect(app.resolveIsDaytime(new Date('2024-06-15T20:00:00Z'), sunTimes)).toBe(false);
    expect(app.resolveIsDaytime(new Date('2024-06-15T23:00:00Z'), sunTimes)).toBe(false);
    expect(app.resolveIsDaytime(new Date('2024-06-15T12:00:00Z'), null)).toBeNull();
  });

  test('day and night art follows sunrise and sunset', () => {
    const localization = createLocalizationMock({
      time_of_day_morning: { message: 'Morning' },
      time_of_day_afternoon: { message: 'Afternoon' },
      time_of_day_evening: { message: 'Evening' },
      time_of_day_pre_dawn: { message: 'Late Night' },
      time_of_day_night: { message: 'Night' }
    });
    const rule = { backgrounds: { day: 'planetDay', night: 'planetNight' } };
    const sunTimes = {
      sunrise: Date.parse('2024-06-15T06:00:00Z') / 1000,
      sunset: Date.parse('2024-06-15T20:00:00Z') / 1000,
      timezoneOffset: 0
    };

    const beforeSunrise = app.resolveTimeOfDay(new Date('2024-06-15T05:00:00Z'), localization, sunTimes);
    expect(beforeSunrise.isDaytime).toBe(false);
    expect(app.selectBackground(rule, beforeSunrise.id, beforeSunrise.isDaytime)).toBe('planetNight');

    const afterSunrise = app.resolveTimeOfDay(new Date('2024-06-15T09:00:00Z'), localization, sunTimes);
    expect(afterSunrise.isDaytime).toBe(true);
    expect(afterSunrise.id).toBe('morning');
    expect(app.selectBackground(rule, afterSunrise.id, afterSunrise.isDaytime)).toBe('planetDay');

    const beforeSunset = app.resolveTimeOfDay(new Date('2024-06-15T18:30:00Z'), localization, sunTimes);
    expect(beforeSunset.isDaytime).toBe(true);
    expect(beforeSunset.id).toBe('evening');
    expect(app.selectBackground(rule, beforeSunset.id, beforeSunset.isDaytime)).toBe('planetDay');

    const afterSunset = app.resolveTimeOfDay(new Date('2024-06-15T21:00:00Z'), localization, sunTimes);
    expect(afterSunset.isDaytime).toBe(false);
    expect(app.selectBackground(rule, afterSunset.id, afterSunset.isDaytime)).toBe('planetNight');
  });

  test('missing sunrise/sunset falls back to hour-based day/night art', () => {
    const localization = createLocalizationMock({
      time_of_day_morning: { message: 'Morning' },
      time_of_day_afternoon: { message: 'Afternoon' },
      time_of_day_evening: { message: 'Evening' },
      time_of_day_pre_dawn: { message: 'Late Night' },
      time_of_day_night: { message: 'Night' }
    });
    const rule = { backgrounds: { day: 'planetDay', night: 'planetNight' } };

    expect(app.extractSunTimes({ sys: {} })).toBeNull();
    expect(app.extractSunTimes({ sunrise: 1 })).toBeNull();

    const morning = app.resolveTimeOfDay(new Date('2024-01-01T08:00:00'), localization, null);
    expect(morning.isDaytime).toBe(true);
    expect(app.selectBackground(rule, morning.id, morning.isDaytime)).toBe('planetDay');

    const evening = app.resolveTimeOfDay(new Date('2024-01-01T18:00:00'), localization, null);
    expect(evening.isDaytime).toBe(false);
    expect(app.selectBackground(rule, evening.id, evening.isDaytime)).toBe('planetNight');
  });

  test('formatLastUpdated handles placeholder and date/time formats', () => {
    const localization = {
      language: 'en',
      getMessage(key, substitutions = []) {
        if (key === 'last_updated_placeholder') return 'Last Updated: --';
        if (key === 'last_updated_time') return `TIME:${substitutions[0]}`;
        if (key === 'last_updated_date_time') return `DATE:${substitutions[0]}|${substitutions[1]}`;
        return '';
      }
    };

    expect(app.formatLastUpdated(null, localization)).toBe('Last Updated: --');
    expect(app.formatLastUpdated('bad-date', localization)).toBe('Last Updated: --');

    const sameDay = withMockedDate('2024-01-02T12:00:00', () => {
      return app.formatLastUpdated('2024-01-02T08:00:00', localization);
    });
    // Intl separates the time and "AM" with a narrow no-break space on newer ICU builds
    expect(sameDay.replace(/\s/g, ' ')).toBe('TIME:8:00 AM');

    const differentDay = withMockedDate('2024-01-02T12:00:00', () => {
      return app.formatLastUpdated('2024-01-01T08:00:00', localization);
    });
    expect(differentDay.replace(/\s/g, ' ')).toBe('DATE:Jan 1|8:00 AM');
  });

  test('formatDisplayName handles US abbreviations', () => {
    expect(stateToAbbreviation('California')).toBe('CA');
    expect(stateToAbbreviation('ca')).toBe('CA');
    expect(formatDisplayName('Los Angeles', 'California', 'US')).toBe('Los Angeles, CA');
    expect(formatDisplayName('Paris', 'Ile-de-France', 'FR')).toBe('Paris, Ile-de-France, FR');
    // a region repeating the city name is dropped; no city means nothing to show
    expect(formatDisplayName('Singapore', 'Singapore', 'SG')).toBe('Singapore, SG');
    expect(formatDisplayName('', 'Texas', 'US')).toBe('');
  });

  test('resolveLocationName prefers fallback', () => {
    expect(app.resolveLocationName({ name: 'X' }, 'Custom Name')).toBe('Custom Name');
    expect(app.resolveLocationName({ name: 'X', sys: { country: 'US', state: 'California' } }, '')).toBe('X, CA');
  });

  test('buildViewModel builds temperature and labels', () => {
    const localization = createLocalizationMock({
      planet_coruscant_summary: { message: 'Summary $1 $2' },
      planet_coruscant_description: { message: 'Desc' },
      planet_coruscant_name: { message: 'Coruscant' },
      center_heading_prefix: { message: "IT'S LIKE" },
      center_heading_suffix: { message: 'OUTSIDE' },
      time_of_day_morning: { message: 'Morning' },
      planet_reason_coruscant_mild: { message: 'Matched: 55–79°F → Coruscant' }
    });

    const viewModel = withMockedDate('2024-01-02T06:00:00', () => {
      return app.buildViewModel({
        weather: {
          weather: [{ main: 'Clear', description: 'clear sky' }],
          main: { temp: 68, humidity: 20 },
          wind: { speed: 5 },
          name: 'Austin',
          sys: { country: 'US', state: 'Texas' }
        },
        localization,
        language: 'en',
        unit: 'celsius',
        locationKey: 'auto',
        fallbackLocationName: ''
      });
    });

    expect(viewModel.planetClass).toBe('coruscant');
    expect(viewModel.planetId).toBe('coruscant');
    expect(viewModel.message).toBe('Summary 20\u00B0C Morning');
    expect(viewModel.timeOfDayLabel).toBe('Morning');
    expect(viewModel.planetName).toBe('Coruscant');
    expect(viewModel.description).toBe('Desc');
    expect(viewModel.headingPrefix).toBe("IT'S LIKE");
    expect(viewModel.headingSuffix).toBe('OUTSIDE');
    expect(viewModel.locationName).toBe('Austin, TX');
    expect(viewModel.unit).toBe('celsius');
    expect(viewModel.matchReason).toBe('Matched: 55–79°F → Coruscant');
    expect(viewModel.tempF).toBe(68);
    expect(viewModel.tempC).toBe(20);
    expect(viewModel.sunrise).toBeNull();
    expect(viewModel.sunset).toBeNull();
  });

  test.each([
    [68, 68, 20],
    [69, 69, 20.5],
    [71.6, 72, 22],
    [71.4, 71, 21.5],
    [90, 90, 32],
    [-40, -40, -40]
  ])('buildViewModel rounds %s°F to %s°F and %s°C', (temp, tempF, tempC) => {
    const viewModel = app.buildViewModel({
      weather: { weather: [{ main: 'Clouds' }], main: { temp } },
      localization: TIME_LABELS,
      language: 'en',
      unit: 'fahrenheit',
      locationKey: 'auto',
      fallbackLocationName: ''
    });
    expect([viewModel.tempF, viewModel.tempC]).toEqual([tempF, tempC]);
  });

  test('buildViewModel carries the stale flag and refuses a payload with no condition', () => {
    const build = (weather, stale) => app.buildViewModel({
      weather, stale, localization: TIME_LABELS, language: 'en', unit: 'fahrenheit', locationKey: 'auto', fallbackLocationName: ''
    });
    const weather = { weather: [{ main: 'Clouds' }], main: { temp: 60 } };
    expect(build(weather, true).stale).toBe(true);
    expect(build(weather, false)).not.toHaveProperty('stale');
    expect(() => build({ weather: [], main: { temp: 60 } }, false)).toThrow('no valid condition');
  });

  test('buildViewModel uses the backend observation time and rejects a missing temperature', () => {
    const localization = createLocalizationMock({
      time_of_day_morning: { message: 'Morning' }
    });
    const weather = {
      weather: [{ main: 'Clear', description: 'clear sky' }],
      main: { temp: 68 }
    };

    const viewModel = app.buildViewModel({
      weather,
      observedAt: '2026-08-29T11:42:00.000Z',
      freshUntil: '2026-08-29T12:02:00.000Z',
      localization,
      language: 'en',
      unit: 'fahrenheit',
      locationKey: 'auto',
      fallbackLocationName: '',
      weatherLocation: {
        cell: '42.33,-83.05',
        accuracyMeters: 75,
        positionAt: '2026-08-29T11:41:59.000Z'
      }
    });
    expect(viewModel.lastUpdated).toBe('2026-08-29T11:42:00.000Z');
    expect(viewModel.freshUntil).toBe('2026-08-29T12:02:00.000Z');
    expect(viewModel.weatherLocation.cell).toBe('42.33,-83.05');

    expect(() => app.buildViewModel({
      weather: { weather: [{ main: 'Clear' }], main: {} },
      localization,
      language: 'en',
      unit: 'fahrenheit',
      locationKey: 'auto',
      fallbackLocationName: ''
    })).toThrow('no valid temperature');
  });

  test('buildViewModel persists sunrise/sunset and selects night art before sunrise', () => {
    const localization = createLocalizationMock({
      planet_coruscant_summary: { message: 'Summary $1 $2' },
      planet_coruscant_description: { message: 'Desc' },
      planet_coruscant_name: { message: 'Coruscant' },
      center_heading_prefix: { message: "IT'S LIKE" },
      center_heading_suffix: { message: 'OUTSIDE' },
      time_of_day_night: { message: 'Night' },
      time_of_day_pre_dawn: { message: 'Late Night' },
      planet_reason_coruscant_mild: { message: 'Matched: 55–79°F → Coruscant' }
    });

    const sunrise = Date.parse('2024-06-15T06:00:00Z') / 1000;
    const sunset = Date.parse('2024-06-15T20:00:00Z') / 1000;

    const viewModel = withMockedDate('2024-06-15T05:00:00Z', () => {
      return app.buildViewModel({
        weather: {
          weather: [{ main: 'Clear', description: 'clear sky' }],
          main: { temp: 68, humidity: 20 },
          wind: { speed: 5 },
          name: 'Austin',
          timezone: 0,
          sys: { country: 'US', state: 'Texas', sunrise, sunset }
        },
        localization,
        language: 'en',
        unit: 'fahrenheit',
        locationKey: 'auto',
        fallbackLocationName: ''
      });
    });

    expect(viewModel.sunrise).toBe(sunrise);
    expect(viewModel.sunset).toBe(sunset);
    expect(viewModel.timezoneOffset).toBe(0);
    expect(viewModel.planetClass).toBe('coruscantNight');
  });

  test('buildViewModel includes match reason for Bespin', () => {
    const localization = createLocalizationMock({
      planet_bespin_summary: { message: 'Windy $1 $2' },
      planet_bespin_description: { message: 'Clouds' },
      planet_bespin_name: { message: 'Bespin' },
      center_heading_prefix: { message: "IT'S LIKE" },
      center_heading_suffix: { message: 'OUTSIDE' },
      time_of_day_morning: { message: 'Morning' },
      planet_reason_bespin_wind: { message: 'Matched: wind ≥ 35 mph → Bespin' }
    });

    const viewModel = withMockedDate('2024-01-02T06:00:00', () => {
      return app.buildViewModel({
        weather: {
          weather: [{ main: 'Clouds', description: 'overcast clouds' }],
          main: { temp: 60, humidity: 20 },
          wind: { speed: 40 },
          name: 'Chicago',
          sys: { country: 'US', state: 'Illinois' }
        },
        localization,
        language: 'en',
        unit: 'fahrenheit',
        locationKey: 'auto',
        fallbackLocationName: ''
      });
    });

    expect(viewModel.planetId).toBe('bespin');
    expect(viewModel.matchReason).toBe('Matched: wind ≥ 35 mph → Bespin');
  });

  test('getOppositeUnit flips fahrenheit and celsius', () => {
    expect(app.getOppositeUnit('fahrenheit')).toBe('celsius');
    expect(app.getOppositeUnit('celsius')).toBe('fahrenheit');
    expect(app.getOppositeUnit('other')).toBe('celsius');
  });

  test('rebuildViewModelForUnit rebuilds message from stored temps', () => {
    const localization = createLocalizationMock({
      planet_coruscant_summary: { message: 'Summary $1 $2' }
    });

    const rebuilt = app.rebuildViewModelForUnit({
      planetId: 'coruscant',
      tempF: 68,
      tempC: 20,
      timeOfDayLabel: 'Morning',
      unit: 'fahrenheit',
      message: 'Summary 68\u00B0F Morning'
    }, 'celsius', localization);

    expect(rebuilt.unit).toBe('celsius');
    expect(rebuilt.message).toBe('Summary 20\u00B0C Morning');
  });
});

describe('network helpers', () => {
  test('fetchWeather builds request and handles response', async () => {
    globalThis.fetch = createFetchMock([
      { json: WEATHER_RESPONSE }
    ]);

    const response = await app.fetchWeather(10, 20);
    const calledUrl = globalThis.fetch.calls[0];
    expect(calledUrl.includes('lat=10')).toBe(true);
    expect(calledUrl.includes('lon=20')).toBe(true);
    expect(calledUrl.includes('/v1/weather')).toBe(true);
    expect(calledUrl.includes('appid=')).toBe(false);
    expect(response.weather.main.temp).toBe(72);
  });

  test('fetchWeather counts a backend weather call', async () => {
    globalThis.fetch = createFetchMock([{ json: WEATHER_RESPONSE }]);

    await app.fetchWeather(10, 20);

    const telemetry = JSON.parse(localStorage.getItem(STORAGE_KEYS.telemetry));
    expect(telemetry.weatherCalls).toBe(1);
    expect(telemetry.geocodeCalls).toBe(0);
  });

  test('fetchLocationDetails counts a geocode call only when it misses the cache', async () => {
    globalThis.fetch = createFetchMock([{ json: { location: ANN_ARBOR } }]);

    await fetchLocationDetails(ANN_ARBOR.lat, ANN_ARBOR.lon);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.telemetry)).geocodeCalls).toBe(1);

    // second lookup hits the geocode cache, so no new count
    await fetchLocationDetails(ANN_ARBOR.lat, ANN_ARBOR.lon);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.telemetry)).geocodeCalls).toBe(1);
    expect(globalThis.fetch.calls).toHaveLength(1);
  });

  test('fetchLocationDetails caches a successful lookup', async () => {
    globalThis.fetch = createFetchMock([
      { json: { location: ANN_ARBOR } }
    ]);

    const result = await fetchLocationDetails(42.2808, -83.743);
    expect(result).toEqual(ANN_ARBOR);
    expect(globalThis.fetch.calls.length).toBe(1);
    expect(readGeocodeCache(42.2808, -83.743).details).toEqual(ANN_ARBOR);
  });

  test('fetchLocationDetails reuses the cache for a nearby coordinate', async () => {
    globalThis.fetch = createFetchMock([
      { json: { location: ANN_ARBOR } }
    ]);

    await fetchLocationDetails(42.2808, -83.743);
    const nearby = await fetchLocationDetails(42.2812, -83.7434);
    expect(nearby).toEqual(ANN_ARBOR);
    expect(globalThis.fetch.calls.length).toBe(1);
  });

  test('fetchLocationDetails negatively caches an empty lookup', async () => {
    globalThis.fetch = createFetchMock([
      { json: { location: null } }
    ]);

    expect(await fetchLocationDetails(0, 0)).toBeNull();
    expect(await fetchLocationDetails(0, 0)).toBeNull();
    expect(globalThis.fetch.calls.length).toBe(1);
  });

  test('fetchLocationDetails does not cache a failed lookup', async () => {
    globalThis.fetch = createFetchMock([
      { ok: false, status: 500, json: {} }
    ]);

    await expect(fetchLocationDetails(42.2808, -83.743)).rejects.toThrow();
    expect(localStorage.getItem(STORAGE_KEYS.geocodeCache)).toBeNull();
  });
});

describe('offline fallback and hyperspace', () => {
  test('waitForMinimumHyperspace resolves immediately when elapsed', async () => {
    const startedAt = Date.now() - 5000;
    const before = Date.now();
    await app.waitForMinimumHyperspace(startedAt, 100);
    expect(Date.now() - before).toBeLessThan(50);
  });

  test('waitForMinimumHyperspace waits remaining time', async () => {
    const startedAt = Date.now();
    const before = Date.now();
    await app.waitForMinimumHyperspace(startedAt, 40);
    expect(Date.now() - before).toBeGreaterThanOrEqual(35);
  });

  test('isNavigatorOffline detects navigator.onLine === false', () => {
    installNavigator(globalThis.window, { language: 'en-US', onLine: false });
    expect(app.isNavigatorOffline()).toBe(true);
    installNavigator(globalThis.window, { language: 'en-US', onLine: true });
    expect(app.isNavigatorOffline()).toBe(false);
  });

  test('buildOfflineRandomViewModel picks any planet at random and never claims a reading', () => {
    const localization = createLocalizationMock({
      offline_random_planet: { message: 'Random offline' },
      last_updated_placeholder: { message: 'Last Updated: --' },
      time_of_day_morning: { message: 'Morning' },
      planet_hoth_name: { message: 'Hoth (localized)' },
      planet_hoth_description: { message: 'Cold' }
    });
    const realRandom = Math.random;
    const pickAt = (value) => {
      Math.random = () => value;
      try {
        return withMockedDate('2024-01-02T06:00:00', () => app.buildOfflineRandomViewModel(localization, 'en', 'fahrenheit'));
      } finally {
        Math.random = realRandom;
      }
    };

    const first = pickAt(0);
    expect(first).toMatchObject({
      planetId: 'hoth',
      planetName: 'Hoth (localized)',
      planetClass: 'hoth',
      description: 'Cold',
      message: 'Random offline',
      offline: true,
      locationKey: 'offline',
      lastUpdated: null,
      // a random pick was never a reading, so it must not be labelled "last known"
      lastUpdatedLabel: 'Last Updated: --',
      timeOfDay: 'morning'
    });
    // the whole list is in play, and a planet with no localized name uses the rule's own
    expect(pickAt(0.9999)).toMatchObject({ planetId: 'mustafar', planetName: 'Mustafar' });
    expect(pickAt(0.5).planetId).toBe('scarif');
  });

  test('rehydrateLastKnownViewModel marks offline and prefers planetId', () => {
    const localization = createLocalizationMock({
      offline_signal_lost: { message: 'Sensors offline — last known: $1' },
      center_heading_prefix: { message: "IT'S LIKE" },
      center_heading_suffix: { message: 'OUTSIDE' },
      planet_tatooine_name: { message: 'Tatooine' },
      planet_tatooine_description: { message: 'Desert world' },
      time_of_day_morning: { message: 'Morning' },
      time_of_day_afternoon: { message: 'Afternoon' },
      time_of_day_evening: { message: 'Evening' },
      time_of_day_night: { message: 'Night' },
      time_of_day_pre_dawn: { message: 'Late Night' }
    });

    const viewModel = withMockedDate('2024-01-02T06:00:00', () => {
      return app.rehydrateLastKnownViewModel({
        planetId: 'tatooine',
        planetName: 'Old Name',
        planetClass: 'tatooineNight',
        message: 'Hot afternoon',
        description: 'Old desc',
        language: 'en',
        unit: 'fahrenheit',
        lastUpdated: '2024-01-01T00:00:00.000Z'
      }, localization, 'en', 'fahrenheit');
    });

    expect(viewModel.offline).toBe(true);
    expect(viewModel.planetName).toBe('Tatooine');
    expect(viewModel.description).toBe('Desert world');
    expect(viewModel.message).toBe('Hot afternoon');
    expect(viewModel.planetClass).toBe('tatooine');
    expect(viewModel.lastUpdatedLabel).toBe('Sensors offline — last known: Tatooine');
  });

  test('rehydrateLastKnownViewModel uses persisted sunrise/sunset for background', () => {
    const localization = createLocalizationMock({
      offline_signal_lost: { message: 'Sensors offline — last known: $1' },
      center_heading_prefix: { message: "IT'S LIKE" },
      center_heading_suffix: { message: 'OUTSIDE' },
      planet_tatooine_name: { message: 'Tatooine' },
      planet_tatooine_description: { message: 'Desert world' },
      time_of_day_morning: { message: 'Morning' },
      time_of_day_afternoon: { message: 'Afternoon' },
      time_of_day_evening: { message: 'Evening' },
      time_of_day_night: { message: 'Night' },
      time_of_day_pre_dawn: { message: 'Late Night' }
    });

    const sunrise = Date.parse('2024-06-15T06:00:00Z') / 1000;
    const sunset = Date.parse('2024-06-15T20:00:00Z') / 1000;

    const nightView = withMockedDate('2024-06-16T21:00:00Z', () => {
      return app.rehydrateLastKnownViewModel({
        planetId: 'tatooine',
        planetName: 'Tatooine',
        planetClass: 'tatooine',
        message: 'Hot',
        description: 'Desert',
        language: 'en',
        unit: 'fahrenheit',
        sunrise,
        sunset,
        timezoneOffset: 0,
        lastUpdated: '2024-06-15T12:00:00.000Z'
      }, localization, 'en', 'fahrenheit');
    });

    expect(nightView.planetClass).toBe('tatooineNight');
    expect(nightView.sunrise).toBe(sunrise);
    expect(nightView.sunset).toBe(sunset);

    const dayView = withMockedDate('2024-06-16T10:00:00Z', () => {
      return app.rehydrateLastKnownViewModel({
        planetId: 'tatooine',
        planetName: 'Tatooine',
        planetClass: 'tatooineNight',
        message: 'Hot',
        description: 'Desert',
        language: 'en',
        unit: 'fahrenheit',
        sunrise,
        sunset,
        timezoneOffset: 0,
        lastUpdated: '2024-06-15T12:00:00.000Z'
      }, localization, 'en', 'fahrenheit');
    });

    expect(dayView.planetClass).toBe('tatooine');
  });
});

describe('geolocation flow', () => {
  test('resolveLocation rejects without geolocation', async () => {
    globalThis.navigator = { language: 'en-US' };
    await expect(app.resolveLocation()).rejects.toThrow('Geolocation API is not available');
  });

  test('resolveLocation retries a timeout with any cached position and counts the retry', async () => {
    const alertSpy = createSpy();
    globalThis.alert = alertSpy;

    const optionsSeen = [];
    globalThis.navigator = {
      language: 'en-US',
      geolocation: {
        getCurrentPosition(success, error, options) {
          optionsSeen.push(options);
          if (optionsSeen.length === 1) {
            error({ code: 3, message: 'Timeout expired' });
          } else {
            success({ coords: { latitude: 1, longitude: 2 } });
          }
        }
      }
    };

    const result = await app.resolveLocation();
    expect(result.coords.latitude).toBe(1);
    expect(optionsSeen.map((options) => [options.timeout, options.maximumAge]))
      .toEqual([[10000, 3600000], [5000, Infinity]]);
    // a recovered lookup is not a failure: no alert, no error, one retry
    expect(alertSpy.calls.length).toBe(0);
    const telemetry = JSON.parse(localStorage.getItem(STORAGE_KEYS.telemetry));
    expect(telemetry.locationRetries).toBe(1);
    expect(telemetry.errors).toBe(0);
  });

  test('resolveLocation rejects with the retry error, without a pop-up, when both attempts fail', async () => {
    const alertSpy = createSpy();
    globalThis.alert = alertSpy;

    let calls = 0;
    globalThis.navigator = {
      language: 'en-US',
      geolocation: {
        getCurrentPosition(_success, error) {
          calls += 1;
          error({ code: calls === 1 ? 3 : 2, message: 'fail' });
        }
      }
    };

    await expect(app.resolveLocation()).rejects.toMatchObject({ code: 2 });
    expect(calls).toBe(2);
    // the in-page city link covers this; a pop-up would block the page
    expect(alertSpy.calls.length).toBe(0);
    expect(localStorage.getItem(STORAGE_KEYS.telemetry)).toBeNull();
  });

  test('resolveLocation gives up at once when location is blocked', async () => {
    const alertSpy = createSpy();
    globalThis.alert = alertSpy;

    let calls = 0;
    globalThis.navigator = {
      language: 'en-US',
      geolocation: {
        getCurrentPosition(_success, error) {
          calls += 1;
          error({ code: 1, message: 'User denied Geolocation' });
        }
      }
    };

    await expect(app.resolveLocation()).rejects.toMatchObject({ code: 1 });
    expect(calls).toBe(1);
    expect(alertSpy.calls.length).toBe(0);
  });
});
