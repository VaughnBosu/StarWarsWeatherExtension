import { afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import {
  createLocalizationMock,
  createSpy,
  installDom,
  installNavigator,
  installStorageMock,
  teardownDom
} from './testUtils.js';
import { STORAGE_KEYS } from '../storage.js';
import { resetTelemetryForTests } from '../telemetry.js';
import { PLANET_RULES } from '../planets.js';
import { buildViewModel } from '../weather.js';

globalThis.__SWW_SKIP_INIT__ = true;

let app = null;

const realNavigator = globalThis.navigator;

beforeAll(async () => {
  app = await import('../app.js');
});

beforeEach(() => {
  installStorageMock();
  installDom();
  installNavigator(globalThis.window, { language: 'en-US' });
});

afterEach(() => {
  setSystemTime();
  teardownDom();
  resetTelemetryForTests();
  delete globalThis.localStorage;
  globalThis.navigator = realNavigator;
});

const LOCALIZATION = createLocalizationMock({
  offline_signal_lost: { message: 'Last known: $1' },
  offline_random_planet: { message: 'Random offline' },
  last_updated_placeholder: { message: 'Never updated' },
  time_of_day_morning: { message: 'Early' },
  time_of_day_night: { message: 'Dark' },
  planet_hoth_name: { message: 'Hoth (localized)' },
  planet_hoth_description: { message: 'Cold' },
  planet_tatooine_name: { message: 'Tatooine (localized)' },
  planet_tatooine_description: { message: 'Desert world' },
  planet_tatooine_summary: { message: '$1, hot $2' }
});

describe('minimum hyperspace time', () => {
  const realSetTimeout = globalThis.setTimeout;

  afterEach(() => {
    globalThis.setTimeout = realSetTimeout;
  });

  test('holds only for what is left of it, and not at all once it has passed', async () => {
    globalThis.setTimeout = createSpy((callback) => callback());
    const now = Date.parse('2026-08-29T12:00:00Z');
    setSystemTime(new Date(now));

    await app.waitForMinimumHyperspace(now - 1200, 3000);
    expect(globalThis.setTimeout.calls.map(([, ms]) => ms)).toEqual([1800]);

    await app.waitForMinimumHyperspace(now - 5000, 3000);
    expect(globalThis.setTimeout.calls).toHaveLength(1);
  });
});

describe('the random planet shown with no reading', () => {
  const realRandom = Math.random;

  afterEach(() => {
    Math.random = realRandom;
  });

  const pickAt = (value) => {
    Math.random = () => value;
    return app.buildOfflineRandomViewModel(LOCALIZATION, 'en', 'fahrenheit');
  };

  test('never claims to be a reading', () => {
    setSystemTime(new Date('2024-01-02T06:00:00'));
    expect(pickAt(0)).toMatchObject({
      planetId: 'hoth',
      planetName: 'Hoth (localized)',
      planetClass: 'hoth',
      description: 'Cold',
      message: 'Random offline',
      offline: true,
      locationKey: 'offline',
      lastUpdated: null,
      // it was never a reading, so it must not be labelled "last known"
      lastUpdatedLabel: 'Never updated',
      timeOfDay: 'morning'
    });

    setSystemTime(new Date('2024-01-02T22:00:00'));
    expect(pickAt(0).planetClass).toBe('hothNight');
  });

  test('can be any planet', () => {
    const count = PLANET_RULES.length;
    const picked = PLANET_RULES.map((_rule, index) => pickAt((index + 0.5) / count).planetId);
    expect(picked).toEqual(PLANET_RULES.map(({ id }) => id));
  });
});

describe('the last reading shown when a new one cannot be had', () => {
  const sun = (time) => Date.parse(`2024-06-15T${time}:00Z`) / 1000;
  const STORED = {
    planetId: 'tatooine',
    planetName: 'Old name',
    planetClass: 'tatooine',
    message: '90°F, as saved',
    description: 'Old description',
    language: 'en',
    unit: 'fahrenheit',
    tempF: 90,
    tempC: 32,
    sunrise: sun('06:00'),
    sunset: sun('20:00'),
    timezoneOffset: 0,
    lastUpdated: '2024-06-15T12:00:00.000Z'
  };
  const showAt = (iso, stored, unit = 'fahrenheit') => {
    setSystemTime(new Date(iso));
    return app.rehydrateLastKnownViewModel(stored, LOCALIZATION, 'en', unit);
  };

  test('is marked offline, and names its planet in the current language', () => {
    expect(showAt('2024-06-15T13:00:00Z', STORED)).toMatchObject({
      offline: true,
      planetId: 'tatooine',
      planetName: 'Tatooine (localized)',
      description: 'Desert world',
      message: '90°F, as saved',
      lastUpdatedLabel: 'Last known: Tatooine (localized)',
      lastUpdated: '2024-06-15T12:00:00.000Z'
    });
  });

  test('takes day or night art from the stored sun times, on later days too', () => {
    expect(showAt('2024-06-16T21:00:00Z', STORED)).toMatchObject({ planetClass: 'tatooineNight', timeOfDay: 'night' });
    expect(showAt('2024-06-17T10:00:00Z', { ...STORED, planetClass: 'tatooineNight' }))
      .toMatchObject({ planetClass: 'tatooine', timeOfDay: 'morning' });
  });

  test.each([
    ['unit', STORED, 'celsius', '32°C, hot Early'],
    ['language', { ...STORED, language: 'es', message: '90°F, Tarde con calor' }, 'fahrenheit', '90°F, hot Early']
  ])('rewrites its message when the %s has changed since', (_label, stored, unit, message) => {
    expect(showAt('2024-06-16T10:00:00Z', stored, unit)).toMatchObject({ message, unit, language: 'en' });
  });

  test('shows no temperature in the wrong unit when none was stored to convert', () => {
    const { tempF, tempC, ...withoutTemperatures } = STORED;
    expect(showAt('2024-06-16T10:00:00Z', withoutTemperatures, 'celsius').message)
      .toBe('Last known: Tatooine (localized)');
  });

  test.each([
    ['an overcast reading keeps its day artwork', 'Clouds', 'overcast clouds', 'ahchTo'],
    ['a squall still gets the night artwork', 'Squall', 'squalls', 'ahchToNight']
  ])('Ahch-To after sunset: %s', (_label, main, description, planetClass) => {
    setSystemTime(new Date('2024-06-15T14:00:00Z'));
    const stored = buildViewModel({
      weather: {
        weather: [{ main, description }],
        main: { temp: 50, humidity: 60 },
        wind: { speed: 5 },
        timezone: 0,
        sys: { sunrise: sun('06:00'), sunset: sun('20:00') }
      },
      localization: LOCALIZATION,
      language: 'en',
      unit: 'fahrenheit',
      locationKey: 'auto',
      fallbackLocationName: ''
    });
    expect(stored.planetClass).toBe('ahchTo');

    // storage keeps it as JSON
    expect(showAt('2024-06-15T21:00:00Z', JSON.parse(JSON.stringify(stored))))
      .toMatchObject({ planetId: 'ahchTo', planetClass, timeOfDay: 'night' });
  });
});

describe('finding the device position', () => {
  /** Answers each attempt in turn with a position or an error code, and records what was asked for. */
  function installGeolocation(...answers) {
    const requests = [];
    installNavigator(globalThis.window, {
      geolocation: {
        getCurrentPosition(success, error, options) {
          requests.push(options);
          const answer = answers.shift();
          if (typeof answer === 'number') {
            error({ code: answer, message: 'failed' });
          } else {
            success(answer);
          }
        }
      }
    });
    return requests;
  }

  test('fails at once in a browser without geolocation', async () => {
    globalThis.navigator = { language: 'en-US' };
    await expect(app.resolveLocation()).rejects.toThrow('Geolocation API is not available');
  });

  test.each([['a timeout', 3], ['an unavailable fix', 2]])('%s is retried with any position the browser still holds', async (_label, code) => {
    const position = { coords: { latitude: 1, longitude: 2 } };
    const requests = installGeolocation(code, position);

    expect(await app.resolveLocation()).toBe(position);

    expect(requests).toHaveLength(2);
    expect(requests[0].maximumAge).toBeLessThan(Infinity);
    expect(requests[1].maximumAge).toBe(Infinity);
    // a recovered lookup is a retry, not a failure
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.telemetry))).toMatchObject({ locationRetries: 1, errors: 0 });
  });

  test('when both attempts fail the second error is reported, and no retry is counted', async () => {
    const requests = installGeolocation(3, 2);

    await expect(app.resolveLocation()).rejects.toMatchObject({ code: 2 });

    expect(requests).toHaveLength(2);
    expect(localStorage.getItem(STORAGE_KEYS.telemetry)).toBeNull();
  });

  test('a blocked location is not asked for twice', async () => {
    const requests = installGeolocation(1);

    await expect(app.resolveLocation()).rejects.toMatchObject({ code: 1 });

    expect(requests).toHaveLength(1);
  });
});
