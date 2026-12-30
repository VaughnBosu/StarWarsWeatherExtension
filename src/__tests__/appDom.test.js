import { afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { HYPERSPACE_MIN_MS } from '../config.js';
import {
  createLocalizationMock,
  createSpy,
  installDom,
  installNavigator,
  installRuntimeMock,
  installStorageMock,
  setReducedMotion,
  teardownDom
} from './testUtils.js';
import {
  getPreferredUnit,
  setManualLocation,
  setPreferredLanguage,
  setPreferredUnit,
  writeWeatherCache,
  writeLastKnownWeather,
  writeTelemetryState,
  STORAGE_KEYS
} from '../storage.js';
import { resetTelemetryForTests } from '../telemetry.js';
import { Moderok } from '../vendor/moderok.js';

globalThis.__SWW_SKIP_INIT__ = true;

const ROOT = join(import.meta.dir, '..', '..');
// the real page and strings, so a renamed id or key fails here
const NEW_TAB = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8')
  .match(/<body[^>]*>([\s\S]*)<\/body>/)[1].replace(/<script[\s\S]*?<\/script>/g, '');
const [ENGLISH, SPANISH] = ['en', 'es'].map((locale) => (
  JSON.parse(readFileSync(join(ROOT, '_locales', locale, 'messages.json'), 'utf8'))
));

const realSetTimeout = globalThis.setTimeout;

let app = null;
let applyHyperspaceHidden = null;

beforeAll(async () => {
  app = await import('../app.js');
  ({ applyHyperspaceHidden } = await import('../newtab.js'));
});

beforeEach(() => {
  installStorageMock();
  installDom(NEW_TAB);
});

afterEach(() => {
  teardownDom();
  delete globalThis.localStorage;
});

const text = (id) => document.getElementById(id).innerText;
const stored = (key) => JSON.parse(localStorage.getItem(key));
const video = () => document.querySelector('#test video');

/** Lets every settled promise chain run to its end, for work that nothing awaits. */
function flushAsync() {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('app DOM updates', () => {
  test('applyWeatherToUi fills in the page and ends the loading state', () => {
    document.getElementById('loading').innerText = 'Loading your weather…';

    app.applyWeatherToUi({
      planetClass: 'tatooine',
      planetName: 'Tatooine',
      headingPrefix: 'before',
      headingSuffix: 'after',
      message: 'Hot',
      description: 'Dry',
      lastUpdated: new Date().toISOString(),
      lastUpdatedLabel: 'Last Updated: now',
      locationName: 'Austin'
    }, createLocalizationMock(ENGLISH));

    expect(document.getElementById('background').className).toBe('tatooine');
    expect(text('planet')).toBe('TATOOINE');
    expect(text('center1Text')).toBe('before');
    expect(text('center3Text')).toBe('after');
    expect(text('message')).toBe('Hot');
    expect(text('description')).toBe('Dry');
    expect(text('LastUpdated')).toBe('Last Updated: now');
    expect(text('locationLabel')).toBe('Showing weather in: Austin');
    expect(text('loading')).toBe('');
    expect(document.getElementById('test').style.display).toBe('none');
  });

  test('updateMessage makes only the temperature a labelled button', () => {
    app.updateMessage("90°F, It's a Hot Afternoon", {
      tempF: 90,
      tempC: 32,
      unit: 'fahrenheit'
    }, createLocalizationMock({ temp_toggle_hint: { message: 'Switch' } }));

    const toggle = document.querySelector('#message .temp-toggle');
    expect(toggle.textContent).toBe('90°F');
    expect(toggle.getAttribute('title')).toBe('Switch');
    expect(toggle.getAttribute('aria-label')).toBe('Switch');
    expect(document.getElementById('message').textContent).toBe("90°F, It's a Hot Afternoon");
  });

  test('showLoadingState names the place and plays one muted, looping video', () => {
    const localization = createLocalizationMock(ENGLISH);
    document.getElementById('loading').innerText = 'leftover';

    app.showLoadingState(localization, 'Paris');
    app.showLoadingState(localization, 'Paris');

    expect(text('loading')).toBe('');
    expect(text('locationLabel')).toBe('Showing weather in: Paris');
    expect(text('LastUpdated')).toBe('Last Updated: --');

    expect(document.querySelectorAll('#test video')).toHaveLength(1);
    // browsers only autoplay a muted video
    const { autoplay, loop, muted, playsInline } = video();
    expect({ autoplay, loop, muted, playsInline })
      .toEqual({ autoplay: true, loop: true, muted: true, playsInline: true });
    const source = video().querySelector('source').getAttribute('src');
    expect(source).toStartWith('/public/');
    expect(existsSync(join(ROOT, source))).toBe(true);
  });

  test('a calm load shows a line of text and no video', () => {
    const localization = createLocalizationMock({ newtab_loading: { message: 'Loading your weather…' } });

    app.showLoadingState(localization, null, { calm: true });
    expect(text('loading')).toBe('Loading your weather…');
    expect(video()).toBeNull();
    // a hidden wrapper would read as a rendered reading
    expect(document.getElementById('test').style.display).toBe('');

    app.showLoadingState(localization, null, { quiet: true, calm: true });
    expect(text('loading')).toBe('');
  });

  test('stopHyperspaceVideo removes the video and leaves its wrapper displayed', () => {
    app.showLoadingState(createLocalizationMock(), null);
    const playing = video();
    playing.pause = createSpy();

    app.stopHyperspaceVideo();

    expect(playing.pause.calls).toHaveLength(1);
    expect(video()).toBeNull();
    // an open tab that never played it hears the setting change too
    app.stopHyperspaceVideo();
    expect(document.getElementById('test').style.display).toBe('');
  });

  test('showErrorState ends hyperspace, so what it hides comes back', async () => {
    const background = document.getElementById('background');
    const extras = document.querySelector('.newtab-extras');
    applyHyperspaceHidden(extras, background);
    const covered = [extras, ...['googleAppsLauncher', 'kessillion', 'exploreMenu'].map((id) => document.getElementById(id))];
    const hidden = () => covered.map((element) => element.classList.contains('hyperspace-hidden'));
    expect(hidden()).toEqual([true, true, true, true]);

    app.showErrorState(createLocalizationMock(ENGLISH), null);
    // the observer that reveals them reports on a later frame
    for (let frame = 0; frame < 100 && hidden().includes(true); frame += 1) {
      await new Promise((resolve) => window.requestAnimationFrame(resolve));
    }

    expect(hidden()).toEqual([false, false, false, false]);
  });

  test('showErrorState leaves nothing that reads as the current sky', () => {
    const leftovers = ['planet', 'center1Text', 'center3Text', 'description', 'loading'];
    leftovers.forEach((id) => { document.getElementById(id).innerText = 'leftover'; });

    app.showErrorState(createLocalizationMock(ENGLISH), null);

    expect(text('message')).toBe('Unable to retrieve weather data right now.');
    expect(leftovers.map(text)).toEqual(['', '', '', '', '']);
    expect(document.getElementById('test').style.display).toBe('none');
    expect(text('LastUpdated')).toBe('Last Updated: --');
    expect(text('locationLabel')).toBe('Showing weather in: your area');
  });
});

const AUSTIN = [30.2672, -97.7431];
const DALLAS = [32.7767, -96.797];
const TOKYO = { name: 'Tokyo', displayName: 'Tokyo, JP', lat: 35.6895, lon: 139.6917, country: 'JP' };
const TOKYO_KEY = 'manual:35.6895,139.6917';

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60 * 1000).toISOString();

/** A browser position. `accuracy` over 250 m is poor enough to ask for a GPS fix. */
function fix([latitude, longitude], { accuracy = 50, ageMinutes = 0 } = {}) {
  return { coords: { latitude, longitude, accuracy }, timestamp: Date.now() - ageMinutes * 60 * 1000 };
}

const TIMEOUT = { code: 3, message: 'Timeout expired' };
const BLOCKED = { code: 1, message: 'User denied Geolocation' };

/**
 * `answer(options, nth)` returns a fix(), an error with a `code`, or nothing to leave the
 * request open. Returns the requests seen, with the planet on screen as each was made.
 */
function installLocation(answer, { onLine = true } = {}) {
  const requests = [];
  installNavigator(globalThis.window, {
    language: 'en-US',
    onLine,
    geolocation: {
      getCurrentPosition(success, error, options) {
        requests.push({ success, error, options, planet: text('planet') });
        const reply = answer(options, requests.length);
        if (reply?.code) {
          error(reply);
        } else if (reply) {
          success(reply);
        }
      }
    }
  });
  return requests;
}

const gpsRequests = (requests) => requests.filter(({ options }) => options.enableHighAccuracy);

/** Planet rules match this to Tatooine. */
const HOT_WEATHER = {
  weather: [{ main: 'Clear', description: 'clear sky' }],
  main: { temp: 90, humidity: 10 },
  wind: { speed: 5 },
  name: 'Austin',
  sys: { country: 'US', state: 'Texas' }
};
/** And this to Hoth. */
const COLD_WEATHER = { ...HOT_WEATHER, weather: [{ main: 'Snow', description: 'snow' }], main: { temp: 20, humidity: 60 } };

const weatherRoute = (weather, extra = {}) => ({
  match: '/v1/weather',
  json: {
    weather,
    observedAt: new Date().toISOString(),
    freshUntil: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
    stale: false,
    cacheStatus: 'miss',
    ...extra
  }
});

const SPANISH_ROUTE = { match: '_locales/es', json: SPANISH };
const LOCALE_ROUTE = { match: '_locales/en', json: ENGLISH };
const GEOCODE_ROUTE = {
  match: '/v1/locations/reverse',
  json: { location: { name: 'Austin', state: 'Texas', country: 'US' } }
};
const WEATHER_OK = weatherRoute(HOT_WEATHER);
const DALLAS_COLD = { ...weatherRoute(COLD_WEATHER), match: '/v1/weather?lat=32.78&lon=-96.8' };
const weatherStatus = (status, headers) => ({ match: '/v1/weather', ok: false, status, headers });
const WEATHER_UNREACHABLE = { match: '/v1/weather', error: new TypeError('Failed to fetch') };

/**
 * The first matching route answers, `weather` routes before the usual ones. Routed by URL
 * because refreshWeather()'s request order shifts with the caches each test seeds.
 * `weatherCalls` holds the coordinates asked for.
 */
function installBackend(...weather) {
  const routes = [...weather, WEATHER_OK, GEOCODE_ROUTE, SPANISH_ROUTE, LOCALE_ROUTE];
  const backend = { calls: [], weatherCalls: [] };
  globalThis.fetch = async (input) => {
    const url = String(input);
    backend.calls.push(url);
    if (url.includes('/v1/weather')) {
      const { searchParams } = new URL(url);
      backend.weatherCalls.push([Number(searchParams.get('lat')), Number(searchParams.get('lon'))]);
    }

    const route = routes.find((entry) => url.includes(entry.match));
    await route?.gate;
    if (!route || route.error) {
      throw route?.error ?? new TypeError('Failed to fetch');
    }

    return {
      ok: route.ok !== false,
      status: route.status ?? 200,
      headers: { get: (name) => route.headers?.[name] ?? null },
      json: async () => route.json ?? {}
    };
  };
  return backend;
}

/** `route` answers only once `open()` is called. */
function gated(route) {
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  return { route: { ...route, gate }, open };
}

function cachedHoth(overrides = {}) {
  return {
    planetId: 'hoth',
    planetClass: 'hoth',
    planetName: 'Hoth',
    headingPrefix: "IT'S LIKE",
    headingSuffix: 'OUTSIDE',
    message: 'Cold',
    description: 'Ice',
    lastUpdated: new Date().toISOString(),
    lastUpdatedLabel: 'Last Updated: now',
    locationKey: 'auto',
    locationName: 'Austin, TX',
    weatherLocation: { cell: '30.27,-97.74' },
    language: 'en',
    unit: 'fahrenheit',
    timeOfDay: 'afternoon',
    timeOfDayLabel: 'Afternoon',
    ...overrides
  };
}

/** A cached reading for the chosen city, old enough and stale, so the next tab re-checks it. */
const staleTokyo = () => cachedHoth({
  locationKey: TOKYO_KEY,
  locationName: 'Tokyo, JP',
  weatherLocation: undefined,
  stale: true,
  cachedAt: minutesAgo(16)
});

function seedLastKnownHoth(overrides = {}) {
  writeLastKnownWeather({
    planetId: 'hoth',
    planetName: 'Hoth',
    planetClass: 'hoth',
    message: "10°F, It's a Very Cold Afternoon",
    description: 'Ice',
    language: 'en',
    unit: 'fahrenheit',
    locationKey: 'auto',
    locationName: 'Austin, TX',
    tempF: 10,
    tempC: -12,
    timeOfDayLabel: 'Afternoon',
    lastUpdated: new Date().toISOString(),
    ...overrides
  });
}

describe('new tab render', () => {
  const realFetch = globalThis.fetch;
  const realNavigator = globalThis.navigator;
  const realBackendBaseUrl = globalThis.BACKEND_BASE_URL;
  const realTrack = Moderok.track;

  beforeEach(() => {
    installRuntimeMock();
    resetTelemetryForTests();
    globalThis.BACKEND_BASE_URL = 'https://weather.example.test';
    // The hyperspace hold is a UX floor, so it passes at once unless a test holds it.
    // Longer timers, the request timeout above all, must stay real or every request aborts.
    globalThis.setTimeout = (callback, ms, ...args) => {
      if (ms > HYPERSPACE_MIN_MS) {
        return realSetTimeout(callback, ms, ...args);
      }
      callback();
      return 0;
    };
    Moderok.track = createSpy();
    installLocation(() => fix(AUSTIN));
  });

  afterEach(() => {
    setSystemTime();
    globalThis.setTimeout = realSetTimeout;
    Moderok.track = realTrack;
    resetTelemetryForTests();
    delete globalThis.browser;
    if (realFetch) {
      globalThis.fetch = realFetch;
    } else {
      delete globalThis.fetch;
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

  const trackedEvents = (name) => Moderok.track.calls.filter(([event]) => event === name).map(([, properties]) => properties);

  /** A fresh page over the same storage, so nothing on screen is left from the last one. */
  function openNewTab() {
    installDom(NEW_TAB);
    return app.refreshWeather();
  }

  /** Runs app.js's own page start-up. The random query makes a copy nothing has imported yet. */
  async function withPageStartUp(run) {
    globalThis.__SWW_SKIP_INIT__ = false;
    try {
      await import(`../app.js?${crypto.randomUUID()}`);
      await flushAsync();
      await run();
    } finally {
      globalThis.__SWW_SKIP_INIT__ = true;
    }
  }

  function changeSetting(key, value) {
    localStorage.setItem(key, value);
    const event = new globalThis.window.Event('storage');
    event.key = key;
    globalThis.window.dispatchEvent(event);
    return flushAsync();
  }

  /** Keeps the hyperspace hold waiting until release(). */
  function holdHyperspace() {
    const held = [];
    globalThis.setTimeout = (callback, ms, ...args) => {
      if (ms > HYPERSPACE_MIN_MS) {
        return realSetTimeout(callback, ms, ...args);
      }
      held.push({ callback, ms });
      return 0;
    };
    return {
      waits: () => held.map(({ ms }) => ms),
      release: () => held.splice(0).forEach(({ callback }) => callback())
    };
  }

  /** The window events the page starts listening for from here on. */
  function recordListeners() {
    const registered = [];
    const realAddEventListener = globalThis.window.addEventListener.bind(globalThis.window);
    globalThis.window.addEventListener = (type, ...rest) => {
      registered.push(type);
      return realAddEventListener(type, ...rest);
    };
    return registered;
  }

  async function isSettled(promise) {
    let settled = false;
    promise.then(() => { settled = true; });
    await flushAsync();
    return settled;
  }

  test('a live load fills the heading, the observation time and the place name', async () => {
    installBackend({
      match: '/v1/locations/reverse',
      json: { location: { name: 'Round Rock', state: 'Texas', country: 'US' } }
    });

    await app.refreshWeather();

    expect(text('center1Text')).toBe(ENGLISH.center_heading_prefix.message);
    expect(text('center3Text')).toBe(ENGLISH.center_heading_suffix.message);
    // the reverse-geocoded place wins over the weather station's own name
    expect(text('locationLabel')).toBe('Showing weather in: Round Rock, TX');
    expect(text('LastUpdated')).toMatch(/\d{1,2}:\d{2}/);

    const cached = stored(STORAGE_KEYS.cache);
    expect(cached).toMatchObject({ planetId: 'tatooine', tempF: 90, tempC: 32, locationName: 'Round Rock, TX' });
    expect(cached).not.toHaveProperty('stale');
  });

  test('a failed place lookup does not fail the weather', async () => {
    installBackend({ match: '/v1/locations/reverse', error: new TypeError('Failed to fetch') });

    await app.refreshWeather();

    expect(text('planet')).toBe('TATOOINE');
    expect(text('locationLabel')).toContain('Austin, TX');
    expect(stored(STORAGE_KEYS.telemetry).errors).toBe(0);
  });

  test('a Spanish tab is Spanish throughout, whether it loads, fails or cannot find you', async () => {
    setPreferredLanguage('es');
    const backend = installBackend();
    await openNewTab();

    expect(text('center1Text')).toBe(SPANISH.center_heading_prefix.message);
    expect(text('locationLabel')).toBe('Mostrando el clima en: Austin, TX');
    expect(text('LastUpdated')).toStartWith('Última actualización: ');
    expect(document.querySelector('.temp-toggle').title).toBe(SPANISH.temp_toggle_hint.message);
    document.querySelector('.temp-toggle').click();
    expect(document.getElementById('message').textContent).toMatch(/^32°C, .+ con calor$/);
    expect(backend.weatherCalls).toHaveLength(1);

    localStorage.removeItem(STORAGE_KEYS.cache);
    installBackend(WEATHER_UNREACHABLE);
    await openNewTab();
    expect(text('LastUpdated')).toBe('Sensores fuera de línea — último conocido: Tatooine');

    localStorage.removeItem(STORAGE_KEYS.lastKnownWeather);
    localStorage.removeItem(STORAGE_KEYS.backendRetryAt);
    installBackend(weatherStatus(400));
    await openNewTab();
    expect(text('message')).toBe(SPANISH.error_weather_unavailable.message);
    expect(text('locationLabel')).toBe(SPANISH.location_display_unknown.message);
    expect(text('LastUpdated')).toBe(SPANISH.last_updated_placeholder.message);

    for (const [error, label] of [[BLOCKED, SPANISH.location_blocked_label], [TIMEOUT, SPANISH.location_not_found_label]]) {
      installLocation(() => error);
      await openNewTab();
      expect(text('message')).toBe(SPANISH.offline_random_planet.message);
      expect(document.getElementById('locationLabel').textContent)
        .toBe(`${label.message} · ${SPANISH.location_blocked_choose_city.message}`);
    }
  });

  // 15:30, 13:45 and 15:00 local. On a UTC clock the first two would be Morning and Evening.
  test.each([
    ['Tokyo in the evening', 9, ['06:47', '16:31'], '2026-12-21T06:30:00Z', 'Evening', 'tatooine'],
    ['Boston in the early afternoon', -5, ['07:13', '16:15'], '2026-12-21T18:45:00Z', 'Afternoon', 'tatooine'],
    ['Stockholm just after its 14:48 sunset', 1, ['08:44', '14:48'], '2026-12-21T14:00:00Z', 'Night', 'tatooineNight']
  ])('the label and artwork follow the clock and sun of the place shown: %s', async (_label, offsetHours, [sunrise, sunset], now, label, artwork) => {
    const utcSeconds = (local) => Date.parse(`2026-12-21T${local}:00Z`) / 1000 - offsetHours * 3600;
    setSystemTime(new Date(now));
    installBackend(weatherRoute({
      ...HOT_WEATHER,
      timezone: offsetHours * 3600,
      sys: { sunrise: utcSeconds(sunrise), sunset: utcSeconds(sunset) }
    }));

    await app.refreshWeather();

    expect(document.getElementById('message').textContent).toBe(`90°F, It's a Hot ${label}`);
    expect(document.getElementById('background').className).toBe(artwork);
  });

  describe('cached readings', () => {
    test('a fresh cache hit renders with no video and no weather request', async () => {
      writeWeatherCache(cachedHoth());
      const backend = installBackend();

      await app.refreshWeather();

      expect(text('planet')).toBe('HOTH');
      expect(video()).toBeNull();
      expect(backend.weatherCalls).toEqual([]);
    });

    test.each([
      ['an automatic location', () => {}, { locationKey: 'auto' }],
      ['a chosen city', () => setManualLocation(TOKYO), { locationKey: TOKYO_KEY, weatherLocation: undefined }]
    ])('a reading for %s is kept for the local hour, whatever its age at the backend', async (_label, arrange, overrides) => {
      arrange();
      writeWeatherCache(cachedHoth({ ...overrides, lastUpdated: minutesAgo(90), cachedAt: minutesAgo(40) }));
      const backend = installBackend();

      await app.refreshWeather();

      expect(text('planet')).toBe('HOTH');
      expect(backend.weatherCalls).toEqual([]);
    });

    test.each([
      ['an automatic location', () => {}, {}],
      ['a chosen city', () => setManualLocation(TOKYO), { locationKey: TOKYO_KEY, weatherLocation: undefined }]
    ])('a reading the backend served stale for %s is re-checked after 15 minutes, not before', async (_label, arrange, overrides) => {
      arrange();
      const backend = installBackend();
      writeWeatherCache(cachedHoth({ ...overrides, stale: true, cachedAt: minutesAgo(14) }));
      await openNewTab();
      expect(text('planet')).toBe('HOTH');
      expect(backend.weatherCalls).toEqual([]);

      writeWeatherCache(cachedHoth({ ...overrides, stale: true, cachedAt: minutesAgo(16) }));
      await openNewTab();
      expect(backend.weatherCalls).toHaveLength(1);
      expect(text('planet')).toBe('TATOOINE');
      expect(video()).toBeNull();
      expect(stored(STORAGE_KEYS.cache)).not.toHaveProperty('stale');
    });

    test('a reading the backend served stale is cached as stale', async () => {
      installBackend(weatherRoute(HOT_WEATHER, { stale: true, cacheStatus: 'stale-upstream-error' }));

      await app.refreshWeather();

      // the flag is what makes the next tab re-check after 15 minutes instead of an hour
      expect(stored(STORAGE_KEYS.cache).stale).toBe(true);
    });

    test('a v2.4 cache entry without a recorded cell adopts the current one without a request', async () => {
      // v2.4 wrote neither a cell nor cachedAt; its lastUpdated was the fetch time.
      const fetchedAt = minutesAgo(10);
      const { weatherLocation, ...v24Record } = cachedHoth({ lastUpdated: fetchedAt });
      localStorage.setItem(STORAGE_KEYS.cache, JSON.stringify(v24Record));
      const backend = installBackend();

      await app.refreshWeather();

      expect(backend.weatherCalls).toEqual([]);
      expect(stored(STORAGE_KEYS.cache)).toMatchObject({ weatherLocation: { cell: '30.27,-97.74' }, cachedAt: fetchedAt });
    });

    test('an overcast daytime reading keeps its planet when it is re-rendered after sunset', async () => {
      const at = (time) => new Date(`2026-11-15T${time}:00Z`);
      const backend = installBackend(weatherRoute({
        weather: [{ main: 'Clouds', description: 'overcast clouds' }],
        main: { temp: 50, humidity: 60 },
        wind: { speed: 5 },
        timezone: 0,
        sys: { sunrise: at('07:00').getTime() / 1000, sunset: at('16:30').getTime() / 1000 }
      }));

      setSystemTime(at('16:10'));
      await app.refreshWeather();
      expect(document.getElementById('background').className).toBe('ahchTo');

      // without a cell, the next tab's location check rewrites the cached metadata
      const { weatherLocation, ...withoutCell } = stored(STORAGE_KEYS.cache);
      localStorage.setItem(STORAGE_KEYS.cache, JSON.stringify(withoutCell));
      setSystemTime(at('16:50'));
      await openNewTab();
      expect(stored(STORAGE_KEYS.cache)).toMatchObject({ planetId: 'ahchTo', weatherLocation });
      expect(document.getElementById('background').className).toBe('ahchTo');

      await app.handleTempToggle();
      expect(stored(STORAGE_KEYS.cache)).toMatchObject({ planetId: 'ahchTo', planetClass: 'ahchTo', unit: 'celsius' });
      expect(document.getElementById('background').className).toBe('ahchTo');
      expect(backend.weatherCalls).toHaveLength(1);
    });
  });

  describe('travel', () => {
    test('renders cached weather before checking location, then refreshes after movement', async () => {
      writeWeatherCache(cachedHoth());
      const requests = installLocation(() => fix(DALLAS));
      const backend = installBackend();

      await app.refreshWeather();

      expect(requests).toHaveLength(1);
      expect(requests[0].planet).toBe('HOTH');
      expect(requests[0].options).toMatchObject({ enableHighAccuracy: false, maximumAge: 120000 });
      expect(backend.weatherCalls).toEqual([[32.78, -96.8]]);
      expect(text('planet')).toBe('TATOOINE');
      expect(video()).toBeNull();
    });

    // A cell is 0.01° wide. A fix counts as travel once it is past the edge by its own
    // accuracy, held between 500 m and 2 km (0.0045° and 0.018° of latitude).
    test.each([
      ['just across the edge', '30.27,-97.74', [30.2611, -97.74], 30, false],
      ['past the 500 m margin', '30.27,-97.74', [30.2600, -97.74], 30, true],
      ['just across the edge, longitude', '30.27,-97.74', [30.27, -97.7501], 30, false],
      ['past the margin, longitude', '30.27,-97.74', [30.27, -97.7505], 30, true],
      ['near in latitude only', '30.27,-97.74', [30.27, -96.74], 30, true],
      ['the same offset from a rougher fix', '30.27,-97.74', [30.2600, -97.74], 1000, false],
      ['a very rough fix inside 2 km', '30.27,-97.74', [30.2475, -97.74], 9000, false],
      ['a very rough fix past 2 km', '30.27,-97.74', [30.2465, -97.74], 9000, true],
      ['a fix with no accuracy', '30.27,-97.74', [30.2611, -97.74], undefined, false],
      ['far north, where longitude degrees are short', '69.65,18.96', [69.65, 18.977], 30, false],
      ['far north, past the margin', '69.65,18.96', [69.65, 18.979], 30, true],
      ['across the antimeridian', '-16.80,180.00', [-16.8, -179.996], 30, false]
    ])('only a fix clearly outside the cached cell refetches: %s', async (_label, cell, position, accuracy, travelled) => {
      writeWeatherCache(cachedHoth({ weatherLocation: { cell } }));
      installLocation((options) => (options.enableHighAccuracy
        ? TIMEOUT
        : { coords: { latitude: position[0], longitude: position[1], accuracy }, timestamp: Date.now() }));
      const backend = installBackend();

      await app.refreshWeather();

      expect(backend.weatherCalls).toHaveLength(travelled ? 1 : 0);
      expect(text('planet')).toBe(travelled ? 'TATOOINE' : 'HOTH');
      if (!travelled) {
        // the cell stays put, or small steps would add up to an unnoticed journey
        expect(stored(STORAGE_KEYS.cache).weatherLocation.cell).toBe(cell);
      }
    });

    test('an old fast position is replaced by a fresh standard fix after first paint', async () => {
      const requests = installLocation(({ maximumAge }) => (
        maximumAge === 120000 ? fix(DALLAS) : fix(AUSTIN, { ageMinutes: 9 })));
      const backend = installBackend(DALLAS_COLD);

      await app.refreshWeather();

      expect(requests.map(({ options, planet }) => [options.enableHighAccuracy, options.maximumAge, planet]))
        .toEqual([[false, 3600000, ''], [false, 120000, 'TATOOINE']]);
      expect(backend.weatherCalls).toEqual([[30.27, -97.74], [32.78, -96.8]]);
      expect(text('planet')).toBe('HOTH');
      expect(stored(STORAGE_KEYS.cache).weatherLocation.cell).toBe('32.78,-96.80');
    });

    test('a fresh fix near the old one keeps the reading and its cell', async () => {
      installLocation(({ maximumAge }) => (
        maximumAge === 120000 ? fix([30.2649, -97.7431]) : fix(AUSTIN, { ageMinutes: 9 })));
      const backend = installBackend();

      await app.refreshWeather();

      expect(backend.weatherCalls).toHaveLength(1);
      expect(stored(STORAGE_KEYS.cache).weatherLocation.cell).toBe('30.27,-97.74');
    });

    test('a fresh fix that is itself poor is refined where it landed', async () => {
      const requests = installLocation(({ enableHighAccuracy, maximumAge }) => {
        if (enableHighAccuracy) {
          return fix(DALLAS, { accuracy: 20 });
        }
        return maximumAge === 120000 ? fix([32.76, -96.797], { accuracy: 2000 }) : fix(AUSTIN, { ageMinutes: 9 });
      });
      installBackend();

      await app.refreshWeather();

      expect(gpsRequests(requests)).toHaveLength(1);
      expect(stored(STORAGE_KEYS.cache).weatherLocation.cell).toBe('32.78,-96.80');
    });

    test('an old position with no fresh fix falls back to GPS even when it looked accurate', async () => {
      const requests = installLocation(({ enableHighAccuracy, maximumAge }) => {
        if (enableHighAccuracy) {
          return fix(DALLAS, { accuracy: 20 });
        }
        return maximumAge === 120000 ? TIMEOUT : fix(AUSTIN, { ageMinutes: 9 });
      });
      installBackend(DALLAS_COLD);

      await app.refreshWeather();

      expect(gpsRequests(requests)).toHaveLength(1);
      expect(text('planet')).toBe('HOTH');
    });
  });

  describe('GPS refinement', () => {
    const NEARBY = [30.2578, -97.7525];
    const gpsAnswers = (answer, accuracy = 2000) => installLocation((options) => (
      options.enableHighAccuracy ? answer : fix(AUSTIN, { accuracy })));

    test('a poor fast fix is refined only after weather is visible', async () => {
      const requests = gpsAnswers(fix(NEARBY, { accuracy: 100 }));
      const backend = installBackend();

      await app.refreshWeather();

      expect(requests.map(({ options, planet }) => [options.enableHighAccuracy, planet]))
        .toEqual([[false, ''], [true, 'TATOOINE']]);
      expect(backend.weatherCalls).toEqual([[30.27, -97.74], [30.26, -97.75]]);
      const { weatherLocation } = stored(STORAGE_KEYS.cache);
      expect(weatherLocation.cell).toBe('30.26,-97.75');
      expect(Date.now() - Date.parse(weatherLocation.highAccuracyCheckedAt)).toBeLessThan(5000);
      // coordinates stay out of the copy that never expires
      expect(stored(STORAGE_KEYS.lastKnownWeather)).not.toHaveProperty('weatherLocation');
    });

    test('a cached reading checked with a poor fix is refined too', async () => {
      writeWeatherCache(cachedHoth());
      const requests = gpsAnswers(fix(NEARBY, { accuracy: 100 }));
      const backend = installBackend();

      await app.refreshWeather();

      expect(requests.map(({ options, planet }) => [options.enableHighAccuracy, options.maximumAge, planet]))
        .toEqual([[false, 120000, 'HOTH'], [true, 0, 'HOTH']]);
      expect(backend.weatherCalls).toEqual([[30.26, -97.75]]);
      expect(text('planet')).toBe('TATOOINE');
      expect(video()).toBeNull();
      expect(stored(STORAGE_KEYS.cache).weatherLocation.cell).toBe('30.26,-97.75');
    });

    test.each([
      ['a fix within 250 m', 1000, 250, true],
      ['twice as accurate', 2000, 1000, true],
      ['not twice as accurate', 2000, 1001, false],
      ['of unknown accuracy', 2000, undefined, false],
      ['within 250 m, after one of unknown accuracy', undefined, 250, true],
      ['over 250 m, after one of unknown accuracy', undefined, 251, false]
    ])('a GPS position replaces the fast one only if clearly better: %s', async (_label, fast, gps, moves) => {
      installLocation(({ enableHighAccuracy }) => {
        const [[latitude, longitude], accuracy] = enableHighAccuracy ? [NEARBY, gps] : [AUSTIN, fast];
        return { coords: { latitude, longitude, accuracy }, timestamp: Date.now() };
      });
      const backend = installBackend();

      await app.refreshWeather();

      expect(backend.weatherCalls).toHaveLength(moves ? 2 : 1);
      expect(stored(STORAGE_KEYS.cache).weatherLocation.cell).toBe(moves ? '30.26,-97.75' : '30.27,-97.74');
    });

    test('a fast fix within 250 m never turns on GPS', async () => {
      const requests = gpsAnswers(fix(NEARBY, { accuracy: 10 }), 250);
      installBackend();

      await app.refreshWeather();

      expect(gpsRequests(requests)).toEqual([]);
    });

    test.each([
      ['found nothing', TIMEOUT],
      ['was no better', fix(AUSTIN, { accuracy: 2000 })],
      ['landed in the same cell', fix(AUSTIN, { accuracy: 20 })]
    ])('after a GPS check that %s, tabs leave GPS off for an hour', async (_label, answer) => {
      const requests = gpsAnswers(answer);
      const backend = installBackend();
      await openNewTab();
      expect(gpsRequests(requests)).toHaveLength(1);
      expect(backend.weatherCalls).toHaveLength(1);

      setSystemTime(new Date(Date.now() + 58 * 60 * 1000));
      await openNewTab();
      expect(gpsRequests(requests)).toHaveLength(1);

      setSystemTime(new Date(Date.now() + 3 * 60 * 1000));
      await openNewTab();
      expect(gpsRequests(requests)).toHaveLength(2);
    });

    test('weather that fails for the refined position keeps the fast result and the cooldown', async () => {
      const requests = gpsAnswers(fix(NEARBY, { accuracy: 100 }));
      installBackend({ ...weatherStatus(400), match: '/v1/weather?lat=30.26&lon=-97.75' });

      await openNewTab();
      expect(text('planet')).toBe('TATOOINE');
      expect(text('LastUpdated')).not.toContain('Sensors offline');
      expect(stored(STORAGE_KEYS.cache).weatherLocation.cell).toBe('30.27,-97.74');

      await openNewTab();
      expect(gpsRequests(requests)).toHaveLength(1);
    });

    test('unusable GPS coordinates are recorded and never repaint the result as offline', async () => {
      gpsAnswers(fix(['north', 'west'], { accuracy: 10 }));
      const backend = installBackend();

      await app.refreshWeather();

      expect(text('planet')).toBe('TATOOINE');
      expect(text('LastUpdated')).not.toContain('offline');
      expect(backend.weatherCalls).toHaveLength(1);
      expect(stored(STORAGE_KEYS.cache).weatherLocation.cell).toBe('30.27,-97.74');
      expect(trackedEvents('weather_failure')).toMatchObject([{ errorType: 'refine_auto_fetch', fallback: 'none' }]);
    });
  });

  describe('waiting on the backend', () => {
    test('after a 503 with Retry-After, new tabs use last-known weather until the wait ends', async () => {
      seedLastKnownHoth();
      installBackend(weatherStatus(503, { 'Retry-After': '120' }));
      await openNewTab();
      expect(text('LastUpdated')).toContain('Sensors offline');

      const backend = installBackend();
      await openNewTab();
      expect(backend.weatherCalls).toEqual([]);
      expect(text('planet')).toBe('HOTH');
      expect(text('LastUpdated')).toContain('Sensors offline');

      // 120 s plus at most half as much jitter
      setSystemTime(new Date(Date.now() + 181 * 1000));
      await openNewTab();
      expect(backend.weatherCalls).toHaveLength(1);
      expect(text('planet')).toBe('TATOOINE');
      expect(localStorage.getItem(STORAGE_KEYS.backendRetryAt)).toBeNull();
    });

    test('a refresh the user asked for does not wait', async () => {
      localStorage.setItem(STORAGE_KEYS.backendRetryAt, String(Date.now() + 60 * 1000));
      const backend = installBackend();

      await app.refreshWeather({ isNewTab: false });

      expect(backend.weatherCalls).toHaveLength(1);
      expect(text('planet')).toBe('TATOOINE');
    });

    test.each([
      ['a cached reading after travel', () => {
        writeWeatherCache(cachedHoth());
        installLocation(() => fix(DALLAS));
      }],
      ['a stale reading for a chosen city', () => {
        setManualLocation(TOKYO);
        writeWeatherCache(staleTokyo());
      }]
    ])('%s is kept while the wait lasts', async (_label, arrange) => {
      arrange();
      localStorage.setItem(STORAGE_KEYS.backendRetryAt, String(Date.now() + 60 * 1000));
      const backend = installBackend();

      await app.refreshWeather();

      expect(backend.weatherCalls).toEqual([]);
      expect(text('planet')).toBe('HOTH');
      expect(text('LastUpdated')).toBe('Last Updated: now');
    });

    test.each([
      ['no Retry-After', undefined, 120, 180],
      ['a Retry-After shorter than the floor', '1', 30, 45],
      ['a Retry-After longer than the ceiling', '86400', 1800, 2700],
      ['a Retry-After inside the bounds', '600', 600, 900]
    ])('a 429 with %s backs every tab off for a bounded, jittered time', async (_label, retryAfter, minSeconds, maxSeconds) => {
      installBackend(weatherStatus(429, retryAfter === undefined ? {} : { 'Retry-After': retryAfter }));
      const before = Date.now();

      await openNewTab();

      const waitSeconds = (Number(localStorage.getItem(STORAGE_KEYS.backendRetryAt)) - before) / 1000;
      expect(waitSeconds).toBeGreaterThanOrEqual(minSeconds);
      expect(waitSeconds).toBeLessThanOrEqual(maxSeconds + 1);

      // even the longest wait is one the next new tab honours
      const backend = installBackend();
      await openNewTab();
      expect(backend.weatherCalls).toEqual([]);
    });

    test('a client error does not start a backoff', async () => {
      installBackend(weatherStatus(400));
      await app.refreshWeather();
      expect(localStorage.getItem(STORAGE_KEYS.backendRetryAt)).toBeNull();
    });

    test('a retry time further ahead than any backoff can write is ignored', async () => {
      localStorage.setItem(STORAGE_KEYS.backendRetryAt, String(Date.now() + 24 * 60 * 60 * 1000));
      const backend = installBackend();

      await app.refreshWeather();

      expect(backend.weatherCalls).toHaveLength(1);
      expect(text('planet')).toBe('TATOOINE');
    });

    test('a network failure while the device is offline does not hold back other tabs', async () => {
      installLocation(() => fix(AUSTIN), { onLine: false });
      installBackend(WEATHER_UNREACHABLE);

      await app.refreshWeather();

      expect(text('message')).toBe(ENGLISH.offline_random_planet.message);
      expect(localStorage.getItem(STORAGE_KEYS.backendRetryAt)).toBeNull();
    });
  });

  describe('a setting changed while a refresh is running', () => {
    test('a unit changed during a background check is not overwritten by its result', async () => {
      writeWeatherCache(cachedHoth());
      installLocation(() => {
        setPreferredUnit('celsius');
        return fix(DALLAS);
      });
      installBackend();

      await app.refreshWeather();

      expect(text('planet')).toBe('HOTH');
      expect(stored(STORAGE_KEYS.cache).planetId).toBe('hoth');
    });

    test('a unit changed as a cached tab opens is shown, not lost to the background check', async () => {
      writeWeatherCache(cachedHoth());
      installBackend();

      const opening = app.refreshWeather();
      setPreferredUnit('celsius');
      app.refreshWeather({ isNewTab: false });
      await opening;

      expect(document.querySelector('.temp-toggle').textContent).toBe('32°C');
    });

    const old = () => fix(AUSTIN, { ageMinutes: 9 });
    const poor = () => fix(AUSTIN, { accuracy: 2000 });

    test.each([
      ['the location check behind a cached reading', { cached: true, hold: 'location', nth: 1 }],
      ['the weather for a place travelled to', { cached: true, hold: 'weather' }],
      ['the fresh fix after an old position', { first: old, hold: 'location', nth: 2 }],
      ['the weather for that fresh fix', { first: old, hold: 'weather' }],
      ['the GPS fix', { first: poor, hold: 'location', nth: 2 }],
      ['the weather for the GPS position', { first: poor, hold: 'weather' }]
    ])('a city chosen during %s shows at once, and the late answer is dropped', async (_label, { cached, first, hold, nth }) => {
      if (cached) {
        writeWeatherCache(cachedHoth());
      }
      const requests = installLocation((_options, count) => {
        if (hold === 'location' && count === nth) {
          return undefined;
        }
        return count === 1 && first ? first() : fix(DALLAS);
      });
      const dallas = gated(DALLAS_COLD);
      const backend = installBackend(dallas.route);
      const registered = recordListeners();

      const opening = app.refreshWeather();
      try {
        await flushAsync();
        expect(text('planet')).toBe(cached ? 'HOTH' : 'TATOOINE');
        expect(await isSettled(opening)).toBe(false);

        setManualLocation(TOKYO);
        expect(await isSettled(app.refreshWeather({ isNewTab: false }))).toBe(true);
        expect(text('locationLabel')).toBe('Showing weather in: Tokyo, JP');
        const callsBefore = backend.weatherCalls.length;

        if (hold === 'location') {
          requests[nth - 1].success(fix(DALLAS));
        }
        dallas.open();
        await flushAsync();

        expect(backend.weatherCalls).toHaveLength(callsBefore);
        expect(text('planet')).toBe('TATOOINE');
        expect(text('locationLabel')).toBe('Showing weather in: Tokyo, JP');
        expect(stored(STORAGE_KEYS.cache).locationKey).toBe(TOKYO_KEY);
        expect(stored(STORAGE_KEYS.lastKnownWeather).locationKey).toBe(TOKYO_KEY);
        expect(registered).not.toContain('online');
      } finally {
        // nothing may stay open, or a failure here would hang the shared refresh queue
        requests.forEach(({ error }) => error(TIMEOUT));
        dallas.open();
        await opening;
      }
    });

    test('a city chosen during the first load does not wait for that load\'s GPS check', async () => {
      const requests = installLocation(({ enableHighAccuracy }) => (enableHighAccuracy ? undefined : poor()));
      const austin = gated({ ...WEATHER_OK, match: '/v1/weather?lat=30.27' });
      installBackend(austin.route);

      const opening = app.refreshWeather();
      try {
        await flushAsync();
        setManualLocation(TOKYO);
        const change = app.refreshWeather({ isNewTab: false });
        austin.open();

        expect(await isSettled(change)).toBe(true);
        expect(text('locationLabel')).toBe('Showing weather in: Tokyo, JP');
      } finally {
        austin.open();
        requests.forEach(({ error }) => error(TIMEOUT));
        await opening;
      }
    });

    test('an abandoned background check that later fails records nothing and arms no retry', async () => {
      const registered = recordListeners();
      writeWeatherCache(cachedHoth());
      const requests = installLocation((_options, count) => (count === 1 ? undefined : fix(AUSTIN)));
      installBackend();

      const opening = app.refreshWeather();
      try {
        await flushAsync();
        // Same settings, so only the abandoned pass's generation tells it apart.
        expect(await isSettled(app.refreshWeather({ isNewTab: false }))).toBe(true);

        requests[0].error(TIMEOUT);
        await flushAsync();

        expect(stored(STORAGE_KEYS.telemetry).errors).toBe(0);
        expect(registered).not.toContain('online');
      } finally {
        requests.forEach(({ error }) => error(TIMEOUT));
        await opening;
      }
    });
  });

  describe('hyperspace', () => {
    test.each([
      ['a reading', () => installBackend(), 'TATOOINE'],
      ['a reading for a chosen city', () => {
        setManualLocation(TOKYO);
        installBackend();
      }, 'TATOOINE'],
      ['a failure', () => {
        seedLastKnownHoth();
        installBackend(WEATHER_UNREACHABLE);
      }, 'HOTH'],
      ['a failure for a chosen city', () => {
        setManualLocation(TOKYO);
        seedLastKnownHoth({ locationKey: TOKYO_KEY });
        installBackend(WEATHER_UNREACHABLE);
      }, 'HOTH']
    ])('a cold new tab plays it for the minimum time before %s', async (_label, arrange, planet) => {
      arrange();
      const hold = holdHyperspace();

      const opening = app.refreshWeather();
      try {
        await flushAsync();
        expect(video()).not.toBeNull();
        expect(text('planet')).toBe('');
        expect(hold.waits()).toHaveLength(1);
        expect(hold.waits()[0]).toBeGreaterThan(HYPERSPACE_MIN_MS - 1000);
      } finally {
        hold.release();
        await opening;
      }

      expect(text('planet')).toBe(planet);
      expect(document.getElementById('test').style.display).toBe('none');
    });

    test('a settings refresh over a rendered reading clears it at once and skips hyperspace', async () => {
      writeWeatherCache(cachedHoth());
      const tokyo = gated({ ...WEATHER_OK, match: '/v1/weather?lat=35.69' });
      installBackend(tokyo.route);
      await app.refreshWeather();
      expect(text('planet')).toBe('HOTH');

      const hold = holdHyperspace();
      setManualLocation(TOKYO);
      const refresh = app.refreshWeather({ isNewTab: false });
      try {
        await flushAsync();

        expect(text('locationLabel')).toContain('Tokyo');
        expect(['planet', 'center1Text', 'center3Text', 'message', 'description'].map(text)).toEqual(['', '', '', '', '']);
        expect(video()).toBeNull();
        tokyo.open();
        await flushAsync();
        expect(hold.waits()).toEqual([]);
        expect(text('planet')).toBe('TATOOINE');
      } finally {
        tokyo.open();
        hold.release();
        await refresh;
      }
    });

    test.each([
      ['switched off', () => localStorage.setItem(STORAGE_KEYS.showHyperspace, 'false')],
      ['left alone on a reduced-motion device', () => setReducedMotion(true)]
    ])('with the animation %s, a cold new tab has no video and no hold', async (_label, arrange) => {
      const hold = holdHyperspace();
      arrange();
      installBackend();

      const opening = app.refreshWeather();
      try {
        await flushAsync();
        expect(video()).toBeNull();
        expect(hold.waits()).toEqual([]);
        expect(text('planet')).toBe('TATOOINE');
        expect(text('loading')).toBe('');
      } finally {
        hold.release();
        await opening;
      }
    });

    test('a stored choice plays hyperspace on a reduced-motion device', async () => {
      setReducedMotion(true);
      localStorage.setItem(STORAGE_KEYS.showHyperspace, 'true');
      installBackend();

      await app.refreshWeather();

      expect(video()).not.toBeNull();
    });
  });

  describe('changes made on another page', () => {
    test('a new unit, city or language re-renders an open tab without counting another tab', async () => {
      const requests = installLocation(() => fix(AUSTIN));
      installBackend();

      await withPageStartUp(async () => {
        expect(document.querySelector('.temp-toggle').textContent).toBe('90°F');

        // any refresh of a cached automatic reading would check the location again
        await changeSetting(STORAGE_KEYS.showSearchBar, 'false');
        expect(requests).toHaveLength(1);

        await changeSetting(STORAGE_KEYS.unit, 'celsius');
        expect(document.querySelector('.temp-toggle').textContent).toBe('32°C');

        await changeSetting(STORAGE_KEYS.manualLocation, JSON.stringify(TOKYO));
        expect(text('locationLabel')).toBe('Showing weather in: Tokyo, JP');

        await changeSetting(STORAGE_KEYS.language, 'es');
        expect(text('locationLabel')).toBe('Mostrando el clima en: Tokyo, JP');

        expect(stored(STORAGE_KEYS.telemetry).tabs).toBe(1);
      });
    });

    test('switching the animation off stops it without a refetch', async () => {
      const backend = installBackend();

      await withPageStartUp(async () => {
        const callsBefore = backend.calls.length;
        await changeSetting(STORAGE_KEYS.showHyperspace, 'true');
        expect(video()).not.toBeNull();
        await changeSetting(STORAGE_KEYS.showHyperspace, 'false');
        expect(video()).toBeNull();
        expect(backend.calls).toHaveLength(callsBefore);
      });
    });
  });

  // Regression: a device with full or blocked localStorage saw "Sensors offline" on
  // every new tab even though the fetch had succeeded.
  test('a failing localStorage write cannot demote a successful render to the offline screen', async () => {
    seedLastKnownHoth();
    installBackend();
    localStorage.setItem = () => {
      throw new Error('QuotaExceededError');
    };

    await app.refreshWeather();

    expect(text('planet')).toBe('TATOOINE');
    expect(document.getElementById('message').textContent).toContain("It's a Hot");
    expect(text('LastUpdated')).not.toContain('Sensors offline');
    expect(text('locationLabel')).toContain('Austin');
  });

  test('a successful render survives a failure to record the planet as visited', async () => {
    installBackend();
    const realSetItem = localStorage.setItem.bind(localStorage);
    localStorage.setItem = (key, value) => {
      if (key === STORAGE_KEYS.visitedPlanets) {
        throw new Error('QuotaExceededError');
      }
      realSetItem(key, value);
    };

    await app.refreshWeather();

    expect(text('planet')).toBe('TATOOINE');
    // writes after the failed one still land
    expect(stored(STORAGE_KEYS.cache).planetId).toBe('tatooine');
    expect(stored(STORAGE_KEYS.lastKnownWeather).planetId).toBe('tatooine');
  });

  describe('failed loads', () => {
    // each failure is one event, naming its cause and what was shown instead
    test.each([
      ['a rate limit', () => installBackend(weatherStatus(429)), 'auto_fetch', '429'],
      ['an outage', () => installBackend(weatherStatus(503)), 'auto_fetch', '503'],
      ['an unreachable service', () => installBackend(WEATHER_UNREACHABLE), 'auto_fetch', 'network_error'],
      ['a device that says it is offline', () => {
        installLocation(() => fix(AUSTIN), { onLine: false });
        installBackend(WEATHER_UNREACHABLE);
      }, 'offline', 'network_error'],
      ['a wait the backend asked for', () => {
        localStorage.setItem(STORAGE_KEYS.backendRetryAt, String(Date.now() + 60 * 1000));
        installBackend();
      }, 'auto_fetch', 'backoff'],
      ['a location that times out', () => {
        installLocation(() => TIMEOUT);
        installBackend();
      }, 'geolocation', '3'],
      ['a browser with no geolocation API', () => {
        globalThis.navigator = { language: 'en-US', onLine: true };
        installBackend();
      }, 'geolocation', 'unknown']
    ])('%s shows last-known weather and says so', async (_label, arrange, errorType, errorCode) => {
      seedLastKnownHoth();
      arrange();

      await app.refreshWeather();

      expect(text('planet')).toBe('HOTH');
      expect(text('LastUpdated')).toBe('Sensors offline — last known: Hoth');
      expect(text('locationLabel')).toBe('Showing weather in: Austin, TX');
      expect(document.querySelector('.locationLabel__action')).toBeNull();
      expect(trackedEvents('weather_failure')).toEqual([{ errorType, errorCode, fallback: 'last_known' }]);
      expect(stored(STORAGE_KEYS.telemetry)).toMatchObject({ tabs: 1, errors: 1, offlineFallbacks: 1, planets: { hoth: 1 } });
    });

    test.each([
      ['a failed request', () => installBackend(WEATHER_UNREACHABLE), 'network_error'],
      ['a wait the backend asked for', () => {
        localStorage.setItem(STORAGE_KEYS.backendRetryAt, String(Date.now() + 60 * 1000));
        installBackend();
      }, 'backoff']
    ])('%s for a chosen city is reported as one', async (_label, arrange, errorCode) => {
      setManualLocation(TOKYO);
      seedLastKnownHoth({ locationKey: TOKYO_KEY });
      arrange();

      await app.refreshWeather();

      expect(text('planet')).toBe('HOTH');
      expect(trackedEvents('weather_failure')).toEqual([{ errorType: 'manual_fetch', errorCode, fallback: 'last_known' }]);
    });

    test('with nothing saved, a failure shows a random planet and claims no reading', async () => {
      installBackend(WEATHER_UNREACHABLE);

      await app.refreshWeather();

      const [planetId] = Object.keys(stored(STORAGE_KEYS.telemetry).planets);
      expect(text('planet')).toBe(ENGLISH[`planet_${planetId}_name`].message.toUpperCase());
      expect(text('description')).toBe(ENGLISH[`planet_${planetId}_description`].message);
      expect(document.getElementById('background').className).toStartWith(planetId);
      expect(text('message')).toBe(ENGLISH.offline_random_planet.message);
      expect(text('LastUpdated')).toBe('Last Updated: --');
      // the location was found, so it is not blamed
      expect(document.getElementById('locationLabel').textContent).toBe('Showing weather in: your area');
      expect(trackedEvents('weather_failure')).toMatchObject([{ fallback: 'random' }]);
      // a random planet is neither a visit nor a reading for the next tab
      expect(localStorage.getItem(STORAGE_KEYS.visitedPlanets)).toBeNull();
      expect(localStorage.getItem(STORAGE_KEYS.cache)).toBeNull();
      expect(localStorage.getItem(STORAGE_KEYS.lastKnownWeather)).toBeNull();
    });

    test('a client error stays visible instead of masking a broken release', async () => {
      setManualLocation(TOKYO);
      seedLastKnownHoth({ locationKey: TOKYO_KEY });
      installBackend(weatherStatus(400));

      await app.refreshWeather();

      expect(text('message')).toBe('Unable to retrieve weather data right now.');
      expect(text('planet')).toBe('');
      expect(text('LastUpdated')).toBe('Last Updated: --');
      expect(text('locationLabel')).toBe('Showing weather in: Tokyo, JP');
      expect(trackedEvents('weather_failure')).toEqual([{ errorType: 'manual_fetch', errorCode: '400', fallback: 'none' }]);
      expect(stored(STORAGE_KEYS.telemetry)).toMatchObject({ errors: 1, offlineFallbacks: 0 });

      // nothing on screen is a reading, so a unit toggle has to fetch, not re-render
      const backend = installBackend();
      await app.handleTempToggle();
      expect(backend.weatherCalls).toHaveLength(1);
      expect(document.querySelector('.temp-toggle').textContent).toBe('32°C');
      expect(stored(STORAGE_KEYS.telemetry).tabs).toBe(1);
    });

    // navigator.onLine reads false on VPNs and virtual adapters, so it can't be the
    // one deciding the network is unreachable.
    test('navigator.onLine === false still attempts the fetch', async () => {
      installLocation(() => fix(AUSTIN), { onLine: false });
      installBackend();

      await app.refreshWeather();

      expect(text('planet')).toBe('TATOOINE');
    });

    test('each spell offline arms one retry, and coming back online recovers the page', async () => {
      const registered = recordListeners();
      const comeOnline = () => {
        globalThis.window.dispatchEvent(new globalThis.window.Event('online'));
        return flushAsync();
      };
      const armed = () => registered.filter((type) => type === 'online').length;

      installBackend(WEATHER_UNREACHABLE);
      await app.refreshWeather();
      await app.refreshWeather({ isNewTab: false });
      expect(armed()).toBe(1);

      // back for a moment, but the service is still out of reach
      await comeOnline();
      expect(armed()).toBe(2);
      expect(text('message')).toContain('Sensors offline');

      installBackend();
      await comeOnline();
      expect(text('planet')).toBe('TATOOINE');
      expect(document.getElementById('message').textContent).not.toContain('Sensors offline');

      const requests = installLocation(() => fix(AUSTIN));
      await comeOnline();
      expect(requests).toEqual([]);
      expect(stored(STORAGE_KEYS.telemetry)).toMatchObject({ tabs: 1, offlineFallbacks: 1 });
    });

    test.each([
      ['the location check', () => {
        writeWeatherCache(cachedHoth());
        installLocation(() => TIMEOUT);
      }, 'background_auto_fetch', '3'],
      ['the weather after travel', () => {
        writeWeatherCache(cachedHoth());
        installLocation(() => fix(DALLAS));
      }, 'background_auto_fetch', '503'],
      ['the re-check of a chosen city', () => {
        setManualLocation(TOKYO);
        writeWeatherCache(staleTokyo());
      }, 'background_manual_fetch', '503']
    ])('a background failure of %s keeps the cached reading and tries again once online', async (_label, arrange, errorType, errorCode) => {
      arrange();
      installBackend(weatherStatus(503));

      await app.refreshWeather();

      expect(text('planet')).toBe('HOTH');
      expect(text('LastUpdated')).toBe('Last Updated: now');
      expect(trackedEvents('weather_failure')).toEqual([{ errorType, errorCode, fallback: 'none' }]);
      expect(stored(STORAGE_KEYS.telemetry)).toMatchObject({ cacheHits: 1, offlineFallbacks: 0 });

      installLocation(() => fix(DALLAS));
      installBackend();
      localStorage.removeItem(STORAGE_KEYS.backendRetryAt);
      globalThis.window.dispatchEvent(new globalThis.window.Event('online'));
      await flushAsync();
      expect(text('planet')).toBe('TATOOINE');
    });

    // Austin's planet under a Tokyo request is worse than showing nothing known.
    test('last-known weather for one location is not rendered for another', async () => {
      setManualLocation(TOKYO);
      seedLastKnownHoth();
      installBackend(WEATHER_UNREACHABLE);

      await app.refreshWeather();

      expect(text('locationLabel')).not.toContain('Austin');
      expect(text('message')).toBe(ENGLISH.offline_random_planet.message);
    });

    // The stored message holds the temperature pre-formatted, so reusing it after a unit
    // change showed "10°F" in Celsius mode and left the toggle unrendered.
    test.each([
      ['unit', () => setPreferredUnit('celsius'), '-12°C', ENGLISH],
      ['language', () => setPreferredLanguage('es'), '10°F', SPANISH]
    ])('a last-known reading is re-rendered in the %s in force now', async (_label, arrange, temperature, locale) => {
      seedLastKnownHoth();
      arrange();
      installBackend(WEATHER_UNREACHABLE);

      await app.refreshWeather();

      const [before, after] = locale.planet_hoth_summary.message.split('$1')[1].split('$2');
      const message = document.getElementById('message').textContent;
      expect(message).toStartWith(`${temperature}${before}`);
      expect(message).toEndWith(after);
      expect(document.querySelector('.temp-toggle').textContent).toBe(temperature);
    });
  });

  describe('switching units from the temperature', () => {
    const clickTemperature = () => {
      document.querySelector('#message .temp-toggle').click();
      return flushAsync();
    };

    test('it converts in place, both ways, and reports the choice', async () => {
      const backend = installBackend();
      await app.refreshWeather();

      const passport = document.getElementById('passportGrid');
      expect(passport.textContent).toContain('°F');

      await clickTemperature();
      expect(getPreferredUnit()).toBe('celsius');
      expect(document.getElementById('message').textContent).toStartWith("32°C, It's a Hot");
      expect(passport.textContent).toContain('°C');
      expect(passport.textContent).not.toContain('°F');
      expect(trackedEvents('setting_changed')).toEqual([{ setting: 'unit', value: 'celsius', surface: 'newtab' }]);

      // the new temperature is a control too
      await clickTemperature();
      expect(getPreferredUnit()).toBe('fahrenheit');
      expect(document.getElementById('message').textContent).toStartWith("90°F, It's a Hot");
      expect(backend.weatherCalls).toHaveLength(1);
    });

    test('a live reading is saved in the new unit with its original fetch time, so the TTL still ends', async () => {
      installBackend();
      await app.refreshWeather();
      const fetchedAt = stored(STORAGE_KEYS.cache).cachedAt;
      expect(fetchedAt).toBeString();

      setSystemTime(new Date(Date.now() + 50 * 60 * 1000));
      await clickTemperature();

      expect(stored(STORAGE_KEYS.cache)).toMatchObject({ unit: 'celsius', cachedAt: fetchedAt });
      const lastKnown = stored(STORAGE_KEYS.lastKnownWeather);
      expect(lastKnown.unit).toBe('celsius');
      expect(lastKnown.message).toContain('32°C');
      expect(lastKnown).not.toHaveProperty('weatherLocation');
    });

    test('an offline fallback converts at once, still says it is offline, and is never cached', async () => {
      seedLastKnownHoth();
      installBackend(WEATHER_UNREACHABLE);
      await app.refreshWeather();

      await clickTemperature();

      expect(document.getElementById('message').textContent).toStartWith("-12°C, It's a Very Cold");
      expect(text('LastUpdated')).toBe('Sensors offline — last known: Hoth');

      // An offline model must never reach the TTL cache, or the next tab gets a cache
      // hit on "Sensors offline" and never refreshes.
      expect(localStorage.getItem(STORAGE_KEYS.cache)).toBeNull();

      // Last-known has to move to the new unit too, or the next offline load renders
      // the unit the user just switched away from.
      const lastKnown = stored(STORAGE_KEYS.lastKnownWeather);
      expect(lastKnown.unit).toBe('celsius');
      expect(lastKnown).not.toHaveProperty('offline');
    });
  });

  // daily_activity.tabs is the denominator of cacheHits/tabs and errors/tabs, so
  // counting a settings change as a tab skews the ratios.
  test.each([
    ['an automatic location', () => {}],
    ['a chosen city', () => setManualLocation(TOKYO)]
  ])('only new tabs are counted, with their planet and cache hits: %s', async (_label, arrange) => {
    arrange();
    installBackend();

    await openNewTab();
    expect(stored(STORAGE_KEYS.telemetry)).toMatchObject({ tabs: 1, cacheHits: 0, planets: { tatooine: 1 }, errors: 0 });

    await openNewTab();
    await app.refreshWeather({ isNewTab: false });
    expect(stored(STORAGE_KEYS.telemetry)).toMatchObject({ tabs: 2, cacheHits: 1, planets: { tatooine: 2 }, errors: 0 });
  });

  test.each([
    ['a load', () => installBackend(), 'loaded', 'Tatooine'],
    ['a load for a chosen city', () => {
      setManualLocation(TOKYO);
      installBackend();
    }, 'loaded', 'Tatooine'],
    ['a cached reading', () => {
      writeWeatherCache(cachedHoth());
      installBackend();
    }, 'cache_hit', 'Hoth'],
    ['a failure covered by last-known weather', () => {
      seedLastKnownHoth();
      installBackend(WEATHER_UNREACHABLE);
    }, 'error', 'Hoth'],
    ['a client error', () => installBackend(weatherStatus(400)), 'error', '']
  ])('the sampled new_tab event says how the tab turned out: %s', async (_label, arrange, outcome, planet) => {
    // an install id inside the 1% sample
    writeTelemetryState({ id: 'user-132' });
    arrange();

    await app.refreshWeather();

    expect(trackedEvents('new_tab')).toMatchObject([{ outcome, planet }]);
  });

  describe('blocked location', () => {
    test('skips the retry, records one geolocation failure and offers a city', async () => {
      const openedUrls = [];
      globalThis.browser.tabs = { create: ({ url }) => openedUrls.push(url) };
      const requests = installLocation(() => BLOCKED);
      installBackend();

      await app.refreshWeather();

      expect(requests).toHaveLength(1);
      expect(trackedEvents('weather_failure')).toEqual([{ errorType: 'geolocation', errorCode: '1', fallback: 'random' }]);

      const label = document.getElementById('locationLabel');
      expect(label.textContent).toBe('Location is off · Choose your city');

      label.querySelector('button').click();
      expect(openedUrls).toEqual(['chrome-extension://test/public/options.html#location']);
    });

    test('offers a city over last-known weather too, since no later tab can locate itself', async () => {
      seedLastKnownHoth();
      installLocation(() => BLOCKED);
      installBackend();

      await app.refreshWeather();

      expect(text('planet')).toBe('HOTH');
      expect(document.getElementById('locationLabel').textContent).toBe('Location is off · Choose your city');
    });

    test('a later successful render puts the plain location label back', async () => {
      installLocation(() => BLOCKED);
      installBackend();
      await app.refreshWeather();
      expect(document.querySelector('.locationLabel__action')).not.toBeNull();

      installLocation(() => fix(AUSTIN));
      await app.refreshWeather({ isNewTab: false });

      expect(document.getElementById('locationLabel').textContent).toBe('Showing weather in: Austin, TX');
    });
  });

  describe('location that cannot be found', () => {
    const NOT_FOUND_TEXT = "Couldn't find your location · Choose your city";

    test.each([
      ['a timeout', () => installLocation(() => TIMEOUT)],
      ['an unavailable position', () => installLocation(() => ({ code: 2, message: 'failed' }))],
      ['a browser with no geolocation API', () => { globalThis.navigator = { language: 'en-US', onLine: true }; }],
      // onLine is false on some VPNs that work fine, and no 'online' event follows there
      ['a browser that claims to be offline', () => installLocation(() => TIMEOUT, { onLine: false })]
    ])('%s offers a city', async (_label, arrange) => {
      arrange();
      installBackend();

      await app.refreshWeather();

      expect(text('message')).toBe(ENGLISH.offline_random_planet.message);
      expect(document.getElementById('locationLabel').textContent).toBe(NOT_FOUND_TEXT);
    });

    test('a timeout that recovers on retry renders weather and records no failure', async () => {
      installLocation((_options, count) => (count === 1 ? TIMEOUT : fix(AUSTIN)));
      installBackend();

      await app.refreshWeather();

      expect(text('planet')).toBe('TATOOINE');
      expect(stored(STORAGE_KEYS.telemetry)).toMatchObject({ errors: 0, locationRetries: 1 });
      expect(document.querySelector('.locationLabel__action')).toBeNull();
    });

    test.each([['blocked', BLOCKED], ['not_found', TIMEOUT]])('the link reports reason %s through the worker before leaving', async (reason, error) => {
      installLocation(() => error);
      installBackend();
      await app.refreshWeather();

      // Set up after the render, which wakes the worker for a random share of users.
      const order = [];
      const sendMessage = createSpy(() => {
        order.push('event');
        return Promise.resolve({ ok: true });
      });
      globalThis.chrome = {
        runtime: { ...globalThis.browser.runtime, sendMessage },
        tabs: { create: () => order.push('settings') }
      };

      try {
        document.querySelector('.locationLabel__action').click();
        await flushAsync();

        expect(sendMessage.calls).toEqual([[{
          type: 'track-event',
          name: 'settings_opened',
          properties: { surface: 'location_prompt', reason }
        }]]);
        expect(order).toEqual(['event', 'settings']);
        // sent from the page as well, it would count twice
        expect(trackedEvents('settings_opened')).toEqual([]);
      } finally {
        delete globalThis.chrome;
      }
    });
  });

  test('the new tab reports uncaught errors, including one raised as the first render starts', async () => {
    installBackend();

    // the first thing a render reads, so this fires inside the opening refreshWeather()
    const realGetItem = localStorage.getItem;
    let fired = false;
    localStorage.getItem = (key) => {
      if (key === STORAGE_KEYS.language && !fired) {
        fired = true;
        const event = new globalThis.window.Event('unhandledrejection');
        event.reason = new TypeError('secret city');
        event.reason.stack = '';
        globalThis.window.dispatchEvent(event);
      }
      return realGetItem(key);
    };

    await withPageStartUp(() => {
      expect(fired).toBe(true);
      expect(trackedEvents('page_error')).toEqual([
        { page: 'newtab', kind: 'unhandledrejection', errorName: 'TypeError', source: '' }
      ]);
      expect(text('planet')).toBe('TATOOINE');
    });
  });

  describe('passport', () => {
    test('a first visit is stamped on the tab that made it, and the Explore menu works', async () => {
      installBackend();

      await app.refreshWeather();

      const visited = [...document.querySelectorAll('.passport-stamp.visited')];
      expect(visited.map((stamp) => stamp.dataset.planet)).toEqual(['tatooine']);
      expect(document.getElementById('passportCount').textContent).toBe('1/13 worlds visited');

      const panel = document.getElementById('exploreMenuPanel');
      expect(panel.classList.contains('hidden')).toBe(true);
      document.getElementById('exploreMenuButton').click();
      expect(panel.classList.contains('hidden')).toBe(false);
    });

    // applyWeatherToUi and persistSuccessfulWeather run inside refreshWeather's try, so a
    // throw from the passport used to repaint a successful fetch as the offline fallback.
    test.each([
      ['with the weather', () => true],
      ['with the new stamp', () => localStorage.getItem(STORAGE_KEYS.visitedPlanets) !== null]
    ])('a passport that cannot be drawn %s does not undo the render', async (_label, isBroken) => {
      installBackend();
      const hold = holdHyperspace();
      const opening = app.refreshWeather();
      await flushAsync();
      // the passport is first drawn before the fetch; only what follows it is under test
      let failures = 0;
      Object.defineProperty(document.getElementById('passportCount'), 'textContent', {
        set() {
          if (isBroken()) {
            failures += 1;
            throw new Error('DOM failure');
          }
        }
      });

      hold.release();
      await opening;

      expect(failures).toBeGreaterThan(0);
      expect(text('planet')).toBe('TATOOINE');
      expect(text('LastUpdated')).not.toContain('Sensors offline');
      expect(stored(STORAGE_KEYS.visitedPlanets)).toEqual(['tatooine']);
      expect(stored(STORAGE_KEYS.cache).planetId).toBe('tatooine');
      expect(stored(STORAGE_KEYS.telemetry).errors).toBe(0);
    });
  });
});
