import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSpy, installDom, installNavigator, installStorageMock, setReducedMotion, teardownDom } from './testUtils.js';
import { getManualLocation, readWeatherCache, setManualLocation } from '../storage.js';
import { invalidateLocalizationCache } from '../i18n.js';
import { PLANET_RULES, explainMatch } from '../planets.js';
import { resetTelemetryForTests } from '../telemetry.js';
import { Moderok } from '../vendor/moderok.js';

globalThis.__SWW_SKIP_INIT__ = true;

const ROOT = join(import.meta.dir, '..', '..');
const PAGE = readFileSync(join(ROOT, 'public', 'onboarding.html'), 'utf8').match(/<main[\s\S]*<\/main>/)[0];
const NEW_TAB = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8')
  .match(/<body[^>]*>([\s\S]*)<\/body>/)[1].replace(/<script[\s\S]*?<\/script>/g, '');

const realFetch = globalThis.fetch;
const realBrowser = globalThis.browser;
const realChrome = globalThis.chrome;
const realNavigator = globalThis.navigator;
const realBackendBaseUrl = globalThis.BACKEND_BASE_URL;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

const AUSTIN = { coords: { latitude: 30.2672, longitude: -97.7431, accuracy: 1000 }, timestamp: Date.now() };
const AUSTIN_PLACE = { name: 'Austin', state: 'Texas', country: 'US', lat: 30.27, lon: -97.74 };
const TOKYO = { name: 'Tokyo', country: 'JP', lat: 35.68, lon: 139.69 };
const PARIS = { name: 'Paris', country: 'FR', lat: 48.86, lon: 2.35 };

let pageLoads = 0;
let page;
let posted;
let sent;
let wait;
let requests;
let navigatedTo;
let backend;

/** A reading at a temperature in Fahrenheit, as the backend sends one. */
function reading(temp = 48, conditions = 'Clouds', { description = conditions.toLowerCase(), wind = 4, humidity = 50 } = {}) {
  const now = Date.now();
  const seconds = Math.floor(now / 1000);
  return {
    json: {
      weather: {
        weather: [{ main: conditions, description }],
        main: { temp, humidity },
        wind: { speed: wind },
        sys: { sunrise: seconds - 14400, sunset: seconds + 14400 },
        timezone: 0
      },
      observedAt: new Date(now).toISOString(),
      freshUntil: new Date(now + 3600000).toISOString(),
      stale: false
    }
  };
}

const respond = ({ ok = true, status = 200, json = {} }) => ({
  ok,
  status,
  headers: { get: () => null },
  json: async () => json
});

/** The real language files, and a backend whose answers each test sets. */
async function fetchFromBackend(input) {
  const url = String(input);
  requests.push(url);
  const locale = url.match(/_locales\/(\w+)\/messages\.json$/);
  if (locale) {
    return respond({ json: JSON.parse(readFileSync(join(ROOT, '_locales', locale[1], 'messages.json'), 'utf8')) });
  }
  if (url.includes('/v1/locations/search')) return respond(await backend.search(url));
  if (url.includes('/v1/locations/reverse')) return respond(await backend.reverse(url));
  if (url.includes('/v1/weather')) return respond(await backend.weather(url));
  return respond({});
}

/**
 * A clock that moves only when a test says, letting what each timer sets off work through
 * before the next. Bun's fake timers stop its test timeout too, so a hang there never ends.
 */
function installClock() {
  let now = Date.now();
  let lastId = 0;
  const timers = new Map();
  setSystemTime(new Date(now));
  globalThis.setTimeout = (callback, ms = 0, ...args) => {
    lastId += 1;
    timers.set(lastId, { due: now + ms, run: () => callback(...args) });
    return lastId;
  };
  globalThis.clearTimeout = (id) => { timers.delete(id); };

  return async (ms) => {
    const end = now + ms;
    const nextDue = () => [...timers]
      .filter(([, { due }]) => due <= end)
      .sort(([, a], [, b]) => a.due - b.due)[0];
    await settle();
    for (let next = nextDue(); next; next = nextDue()) {
      const [id, { due, run }] = next;
      timers.delete(id);
      now = due;
      setSystemTime(new Date(now));
      run();
      await settle();
    }
    now = end;
    setSystemTime(new Date(now));
  };
}

/** A fresh copy of the module, as each page load gets, with a background worker listening. */
async function loadPage({ language = 'en-US', geolocation, permissions, permissionRequest, held } = {}) {
  installNavigator(globalThis.window, { language, geolocation, permissions });
  // a missing geolocation is an absent property, not an undefined one
  if (!geolocation) delete globalThis.navigator.geolocation;
  const sendMessage = createSpy(() => Promise.resolve({ ok: true }));
  globalThis.chrome = {
    runtime: { sendMessage, getURL: (path) => `chrome-extension://test/${path}` },
    ...((permissionRequest || held) && {
      permissions: {
        request: permissionRequest,
        contains: async ({ permissions: wanted }) => wanted.every((name) => held?.includes(name))
      }
    })
  };

  pageLoads += 1;
  page = await import(`../onboarding.js?load=${pageLoads}`);
  posted = (type) => sendMessage.calls.map(([message]) => message).filter((message) => message.type === type);
  sent = (name) => posted('track-event')
    .filter((message) => message.name === name)
    .map((message) => message.properties);
}

async function openPage(options) {
  await loadPage(options);
  await page.initialize();
}

/** The same address again, as when someone comes back to the page later. */
async function reopenPage(options) {
  installPage();
  await openPage(options);
}

/** The real new tab over whatever setup saved, with hyperspace on, as a miss would play it. */
async function openNewTab() {
  installDom(NEW_TAB);
  setReducedMotion(false);
  localStorage.removeItem('showHyperspace');
  requests = [];
  const app = await import('../app.js');
  const loaded = app.refreshWeather();
  // longer than it holds hyperspace
  await wait(5000);
  await loaded;
}

function installPage() {
  const window = installDom(PAGE);
  setReducedMotion(true);
  navigatedTo = null;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { set href(url) { navigatedTo = url; } }
  });
}

const byId = (id) => document.getElementById(id);
const click = (id) => byId(id).dispatchEvent(new Event('click', { bubbles: true }));
const press = (key, target = byId('manualLocationInput')) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};
/** Lets every answered request and picture work through, with no time passing. */
const settle = () => new Promise((resolve) => { setImmediate(resolve); });
const view = () => byId('page').dataset.view;
const headline = () => [...document.querySelectorAll('.headline__line')].map((line) => line.textContent).join(' ');
const isShown = (id) => !byId(id).closest('[hidden]');
const cities = () => [...document.querySelectorAll('#cityResults [role="option"]')].map((option) => option.textContent);
const scene = () => document.documentElement.dataset.scene;
const shownPictures = () => [...document.querySelectorAll('.art__picture--on')].map((picture) => picture.dataset.picture);
const type = (text) => {
  byId('manualLocationInput').value = text;
  byId('manualLocationInput').dispatchEvent(new Event('input', { bubbles: true }));
};
/** Typing, then long enough without a key for the search to go out. */
const search = async (text) => {
  type(text);
  await wait(200);
};
const submit = async (text) => {
  type(text);
  press('Enter');
  await settle();
};
const requestsFor = (path) => requests.filter((url) => url.includes(path));
const isComplete = () => localStorage.getItem('onboardingComplete') === 'true';
const checkedUnit = () => document.querySelector('input[name="onboarding-unit"]:checked')?.value;

const pick = (name, value) => {
  const radio = document.querySelector(`input[name="${name}"][value="${value}"]`);
  radio.checked = true;
  radio.dispatchEvent(new Event('change'));
};

const flip = async (id, on) => {
  byId(id).checked = on;
  byId(id).dispatchEvent(new Event('change'));
  await settle();
};

async function chooseCity(city = TOKYO) {
  backend.search = () => ({ json: { locations: [city] } });
  if (view() !== 'city') click(view() === 'planet' ? 'changeCity' : 'chooseManualLocation');
  await search(city.name);
  document.querySelector('#cityResults [role="option"]').dispatchEvent(new Event('click'));
  await settle();
}

/** Geolocation whose requests wait until the test answers them. */
function pendingGeolocation() {
  const asked = [];
  return {
    asked,
    geolocation: { getCurrentPosition: (succeed, fail, options) => asked.push({ succeed, fail, options }) }
  };
}

const foundAt = (position) => ({ getCurrentPosition: (succeed) => succeed(position) });
const failsWith = (code) => ({ getCurrentPosition: (_succeed, fail) => fail({ code }) });

/** Replaces how a picture gets ready to show. happy-dom shares the class between windows. */
function decodePicturesWith(decode) {
  window.HTMLImageElement.prototype.decode = function decodePicture() {
    return decode(this.dataset.picture);
  };
}

/** Pictures that finish loading when the test says. */
function holdPictures() {
  const picture = pendingAnswer();
  decodePicturesWith(() => picture.promise);
  return picture.answer;
}

/** A backend answer the test holds back. */
function pendingAnswer() {
  let answer;
  const promise = new Promise((resolve) => { answer = resolve; });
  return { promise, answer };
}

let realDecode;

beforeEach(() => {
  invalidateLocalizationCache();
  wait = installClock();
  // loading then takes no longer than the requests do
  installStorageMock({ showHyperspace: 'false' });
  resetTelemetryForTests();
  installPage();
  realDecode = window.HTMLImageElement.prototype.decode;
  delete globalThis.browser;
  globalThis.BACKEND_BASE_URL = 'https://weather.example.test';
  requests = [];
  backend = {
    search: () => ({ json: { locations: [] } }),
    reverse: () => ({ json: { location: AUSTIN_PLACE } }),
    weather: () => reading()
  };
  globalThis.fetch = fetchFromBackend;
});

afterEach(async () => {
  await settle();
  window.HTMLImageElement.prototype.decode = realDecode;
  setSystemTime();
  teardownDom();
  invalidateLocalizationCache();
  delete globalThis.localStorage;
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  if (realFetch) globalThis.fetch = realFetch; else delete globalThis.fetch;
  if (realBrowser) globalThis.browser = realBrowser; else delete globalThis.browser;
  if (realChrome) globalThis.chrome = realChrome; else delete globalThis.chrome;
  if (realNavigator) globalThis.navigator = realNavigator; else delete globalThis.navigator;
  if (realBackendBaseUrl) globalThis.BACKEND_BASE_URL = realBackendBaseUrl; else delete globalThis.BACKEND_BASE_URL;
});

describe('first screen', () => {
  test('opens on Tatooine with the two ways to set a location', async () => {
    await openPage();
    await settle();

    expect(headline()).toBe('When it’s hot, your new tab is Tatooine.');
    expect(scene()).toBe('tatooine');
    expect(isShown('chooseAutoLocation')).toBe(true);
    expect(isShown('chooseManualLocation')).toBe(true);
    expect(isShown('openNewTab')).toBe(false);
    expect(document.documentElement.lang).toBe('en');
    // a screen reader starts at the top of the page, not in the middle of it
    expect(document.activeElement).toBe(document.body);
  });

  test('sets itself up once the page has loaded', async () => {
    globalThis.__SWW_SKIP_INIT__ = false;
    try {
      await loadPage();
    } finally {
      globalThis.__SWW_SKIP_INIT__ = true;
    }
    document.dispatchEvent(new Event('DOMContentLoaded'));
    await settle();

    expect(view()).toBe('start');
    click('chooseManualLocation');
    expect(view()).toBe('city');
  });

  describe('its three ideas', () => {
    beforeEach(() => setReducedMotion(false));

    /** The longest any of them is held, and short of two holds. */
    const nextIdea = () => wait(3500);
    const longAfter = () => wait(60000);

    test('run once, end on the first and stop', async () => {
      await openPage();
      await nextIdea();
      expect(headline()).toBe('When it rains, your new tab is Kamino.');
      expect(scene()).toBe('kamino');
      await nextIdea();
      expect(headline()).toBe('When it snows, your new tab is Hoth.');
      await nextIdea();

      expect(headline()).toBe('When it’s hot, your new tab is Tatooine.');
      expect(scene()).toBe('tatooine');
      await longAfter();
      expect(headline()).toBe('When it’s hot, your new tab is Tatooine.');
    });

    test('have their pictures fetched ahead, so each is ready on time', async () => {
      await openPage();
      expect([...document.querySelectorAll('.art__picture')].map((picture) => picture.dataset.picture))
        .toEqual(['tatooine', 'kamino', 'hoth']);
    });

    test('are not announced as they change', async () => {
      await openPage();
      await nextIdea();
      expect(byId('headline').closest('[aria-live], [role="status"], [role="alert"]')).toBeNull();
    });

    test.each(['pointerdown', 'keydown', 'focusin'])('stop for good at a %s', async (type) => {
      await openPage();
      await nextIdea();
      document.body.dispatchEvent(new Event(type, { bubbles: true }));
      await longAfter();

      expect(headline()).toBe('When it rains, your new tab is Kamino.');
      expect(scene()).toBe('kamino');
    });

    test('stop even when the next picture is still loading', async () => {
      await openPage();
      await settle();
      const pictureLoads = holdPictures();
      await nextIdea();
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      pictureLoads();
      await settle();

      expect(headline()).toBe('When it’s hot, your new tab is Tatooine.');
      expect(scene()).toBe('tatooine');
    });

    test('do not start again after coming back from the city question', async () => {
      await openPage();
      await nextIdea();
      click('chooseManualLocation');
      click('cityBack');
      await longAfter();

      expect(headline()).toBe('When it rains, your new tab is Kamino.');
      expect(scene()).toBe('kamino');
    });

    test('keep still in every word but the weather and the planet', async () => {
      await openPage();
      const parts = () => [...document.querySelectorAll('.headline__line')]
        .map((line) => [...line.childNodes].map((part) => part.textContent));
      await nextIdea();
      expect(parts()).toEqual([['When it', ' rains,'], ['your new tab is ', 'Kamino.']]);
      await nextIdea();
      expect(parts()).toEqual([['When it ', 'snows,'], ['your new tab is ', 'Hoth.']]);
      document.querySelectorAll('.headline__line').forEach((line) => {
        expect(line.lastChild.className).toBe('headline__change');
      });
    });

    test('do not run with reduced motion', async () => {
      setReducedMotion(true);
      await openPage();
      await longAfter();
      expect(headline()).toBe('When it’s hot, your new tab is Tatooine.');
      // nor are pictures fetched that nobody will see
      expect(document.querySelectorAll('.art__picture')).toHaveLength(1);
    });
  });
});

describe('pictures', () => {
  test('one shows at a time, and each is fetched once', async () => {
    await openPage();
    for (let visit = 0; visit < 2; visit += 1) {
      click('chooseManualLocation');
      await settle();
      expect(shownPictures()).toEqual(['coruscantNight']);
      click('cityBack');
      await settle();
      expect(shownPictures()).toEqual(['tatooine']);
    }
    expect(document.querySelectorAll('.art__picture')).toHaveLength(2);
  });

  test('one that loads late does not cover the one asked for after it', async () => {
    await openPage();
    await settle();
    const night = pendingAnswer();
    decodePicturesWith((name) => (name === 'coruscantNight' ? night.promise : Promise.resolve()));
    click('chooseManualLocation');
    click('cityBack');
    await settle();
    night.answer();
    await settle();

    expect(scene()).toBe('tatooine');
    expect(shownPictures()).toEqual(['tatooine']);
  });

  test.each([
    ['never loads', () => new Promise(() => {})],
    ['is broken', () => Promise.reject(new Error('EncodingError'))]
  ])('one that %s holds the page up for a second at most', async (_label, decode) => {
    await openPage();
    await settle();
    decodePicturesWith(decode);
    click('chooseManualLocation');
    await wait(1000);

    expect(scene()).toBe('coruscantNight');
  });
});

describe('language', () => {
  test('the name of the product is translated, on the page and in its tab', async () => {
    localStorage.setItem('language', 'zh');
    await openPage();
    expect(document.querySelector('.top__name').textContent).toBe('星際大戰天氣');
    expect(document.title).toBe('星際大戰天氣');

    pick('onboarding-lang', 'es');
    await settle();
    expect(document.title).toBe('Star Wars Weather');
  });

  test('choosing one stores it and re-translates the page', async () => {
    await openPage();
    pick('onboarding-lang', 'es');
    await settle();

    expect(localStorage.getItem('language')).toBe('es');
    expect(headline()).toBe('Cuando hace calor, tu nueva pestaña es Tatooine.');
    expect(byId('chooseAutoLocation').textContent).toBe('Usar mi ubicación');
    expect(byId('sitesNote').textContent).toBe('');
    expect(document.documentElement.lang).toBe('es');
    expect(sent('setting_changed')).toEqual([{ setting: 'language', value: 'es', surface: 'onboarding' }]);
  });

  test('the stored one is selected on opening', async () => {
    localStorage.setItem('language', 'zh');
    await openPage();

    expect(document.querySelector('input[name="onboarding-lang"][value="zh"]').checked).toBe(true);
    expect(document.documentElement.lang).toBe('zh-TW');
  });

  test('a slow language file does not replace one chosen after it', async () => {
    await openPage();
    const spanish = pendingAnswer();
    globalThis.fetch = async (url) => {
      if (String(url).includes('_locales/es')) await spanish.promise;
      return fetchFromBackend(url);
    };
    pick('onboarding-lang', 'es');
    pick('onboarding-lang', 'zh');
    await settle();
    spanish.answer();
    await settle();

    expect(document.documentElement.lang).toBe('zh-TW');
    expect(headline()).toContain('塔圖因');
  });

  test('changing it over the city question translates what went wrong and stays there', async () => {
    await openPage({ geolocation: failsWith(1) });
    click('chooseAutoLocation');
    await settle();
    backend.search = () => ({ ok: false, status: 400 });
    await submit('Austin');
    pick('onboarding-lang', 'es');
    await settle();

    expect(view()).toBe('city');
    expect(headline()).toBe('Tu ubicación está bloqueada. ¿En qué ciudad estás?');
    expect(byId('cityMessage').textContent).toStartWith('La búsqueda de ciudades no funciona.');
    expect(byId('retryLocation').textContent).toBe('Probar otra vez con mi ubicación');
  });
});

describe('automatic location', () => {
  const STANDARD = { enableHighAccuracy: false, timeout: 10000, maximumAge: 3600000 };
  const RETRY = { enableHighAccuracy: false, timeout: 5000, maximumAge: Infinity };

  test('a found position replaces any chosen city and shows its planet', async () => {
    setManualLocation(TOKYO);
    // chosen before, but never loaded, so the page opens by trying it again
    backend.weather = () => ({ ok: false, status: 503 });
    await openPage({ geolocation: foundAt(AUSTIN) });
    backend.weather = () => reading();
    click('changeCity');
    click('retryLocation');
    await settle();

    expect(view()).toBe('planet');
    expect(headline()).toBe('It’s chilly in Austin, so you get Naboo.');
    expect(scene()).toBe('naboo');
    expect(getManualLocation()).toBeNull();
    expect(readWeatherCache({ language: 'en', unit: 'fahrenheit', locationKey: 'auto' }).locationName).toBe('Austin, TX');
    expect(localStorage.getItem('onboardingComplete')).toBe('true');
  });

  test('a position with no place name still succeeds', async () => {
    backend.reverse = () => ({ ok: false, status: 503 });
    await openPage({ geolocation: foundAt(AUSTIN) });
    click('chooseAutoLocation');
    await settle();

    expect(headline()).toBe('It’s like Naboo outside.');
  });

  test('a place the lookup cannot name takes the one that comes with its weather', async () => {
    backend.reverse = () => ({ ok: false, status: 503 });
    const named = reading();
    named.json.weather.name = 'Austin';
    named.json.weather.sys.country = 'US';
    backend.weather = () => named;
    await openPage({ geolocation: foundAt(AUSTIN) });
    click('chooseAutoLocation');
    await settle();

    expect(headline()).toBe('It’s chilly in Austin, so you get Naboo.');
  });

  test('the city shows over the loading picture as soon as it is known', async () => {
    const weather = pendingAnswer();
    backend.weather = () => weather.promise;
    await openPage({ geolocation: foundAt(AUSTIN) });
    click('chooseAutoLocation');
    await settle();

    expect(view()).toBe('loading');
    expect(headline()).toBe('Austin');
    expect(document.querySelector('video')).toBeNull();
    weather.answer(reading());
    await settle();
    expect(view()).toBe('planet');
  });

  describe('hyperspace', () => {
    beforeEach(() => localStorage.setItem('showHyperspace', 'true'));
    const clips = () => [...document.querySelectorAll('.art__hyperspace')];

    test('plays while loading, for a second and a half to read the city, then goes', async () => {
      await openPage();
      await chooseCity();
      expect(clips()).toHaveLength(1);
      expect(clips()[0].src).toEndWith('/public/assets/hyperspace.mp4');
      expect(clips()[0].muted).toBe(true);
      expect(clips()[0].loop).toBe(true);
      expect(clips()[0].paused).toBe(false);
      expect(scene()).toBe('hyperspace');

      // the weather is already here
      await wait(1499);
      expect(view()).toBe('loading');
      await wait(1);
      expect(view()).toBe('planet');
      expect(scene()).toBe('naboo');
      expect(clips()[0].classList.contains('art__hyperspace--leaving')).toBe(true);
      await wait(500);
      expect(clips()).toEqual([]);
    });

    test('is not held any longer once a slow answer comes', async () => {
      const weather = pendingAnswer();
      backend.weather = () => weather.promise;
      await openPage();
      await chooseCity();
      await wait(1500);
      expect(view()).toBe('loading');
      weather.answer(reading());
      await settle();
      expect(view()).toBe('planet');
    });

    test('plays on as one clip when the city is found, held from when its name appears', async () => {
      const place = pendingAnswer();
      backend.reverse = () => place.promise;
      await openPage({ geolocation: foundAt(AUSTIN) });
      click('chooseAutoLocation');
      await settle();
      const [clip] = clips();
      await wait(4000);
      expect(headline()).toBe('Loading your weather…');

      place.answer({ json: { location: AUSTIN_PLACE } });
      await wait(1499);
      expect(headline()).toBe('Austin');
      expect(clips()).toEqual([clip]);
      await wait(1);
      expect(view()).toBe('planet');
    });

    test('covers the picture only once it is really playing', async () => {
      await openPage();
      await chooseCity();
      const isOver = () => clips()[0].classList.contains('art__hyperspace--on');
      expect(isOver()).toBe(false);
      clips()[0].dispatchEvent(new Event('playing'));
      expect(isOver()).toBe(true);
      expect(byId('art').classList.contains('art--covered')).toBe(false);

      // under the clip the planet's picture is swapped in at once
      await wait(1500);
      expect(byId('art').classList.contains('art--covered')).toBe(true);
      expect(shownPictures()).toEqual(['naboo']);
    });
  });

  test('a clip that cannot play leaves the picture that was there', async () => {
    localStorage.setItem('showHyperspace', 'true');
    const { prototype } = window.HTMLMediaElement;
    const realPlay = prototype.play;
    // left uncaught, the page would report it as an error of its own, and the test fails
    prototype.play = () => Promise.reject(new Error('NotSupportedError'));
    try {
      await openPage();
      await chooseCity();
    } finally {
      prototype.play = realPlay;
    }
    expect(view()).toBe('loading');
    expect(shownPictures()).toEqual(['coruscantNight']);
    expect(document.querySelector('.art__hyperspace--on')).toBeNull();
  });

  test('a device that reduces motion gets the still picture unless it chose the clip', async () => {
    localStorage.removeItem('showHyperspace');
    const { geolocation } = pendingGeolocation();
    await openPage({ geolocation });
    click('chooseAutoLocation');
    await settle();
    expect(document.querySelector('video')).toBeNull();
    expect(scene()).toBe('coruscantNight');

    localStorage.setItem('showHyperspace', 'true');
    press('Escape', document.body);
    click('chooseAutoLocation');
    await settle();
    expect(document.querySelector('video')).not.toBeNull();
  });

  test('trying again while the city picture still loads keeps hyperspace playing', async () => {
    localStorage.setItem('showHyperspace', 'true');
    const { asked, geolocation } = pendingGeolocation();
    await openPage({ geolocation });
    click('chooseAutoLocation');
    await settle();
    const pictureLoads = holdPictures();
    asked[0].fail({ code: 1 });
    click('retryLocation');
    pictureLoads();
    await settle();

    expect(view()).toBe('locating');
    expect(scene()).toBe('hyperspace');
    expect(document.querySelector('.art__hyperspace--leaving')).toBeNull();
  });

  test('a timeout is retried once, and only the success is reported', async () => {
    const { asked, geolocation } = pendingGeolocation();
    await openPage({ geolocation });
    click('chooseAutoLocation');
    await settle();

    asked[0].fail({ code: 3 });
    expect(asked.map(({ options }) => options)).toEqual([STANDARD, RETRY]);
    expect(view()).toBe('locating');
    expect(sent('onboarding_location')).toEqual([]);

    asked[1].succeed(AUSTIN);
    await settle();
    expect(sent('onboarding_location')).toEqual([{ method: 'auto', result: 'found' }]);
    expect(sent('onboarding_step')).toEqual([{ step: 1 }, { step: 2 }, { step: 3 }]);
    click('openNewTab');
    expect(sent('onboarding_completed')[0].locationMode).toBe('auto');
  });

  test('two failures ask for a city, reporting the last code', async () => {
    const { asked, geolocation } = pendingGeolocation();
    await openPage({ geolocation });
    click('chooseAutoLocation');
    await settle();
    asked[0].fail({ code: 3 });
    asked[1].fail({ code: 2 });

    expect(asked).toHaveLength(2);
    expect(headline()).toBe('Couldn’t find your location. What city are you in?');
    expect(isShown('unblockLink')).toBe(false);
    expect(sent('onboarding_location')).toEqual([{ method: 'auto', result: 'error', errorCode: '2' }]);
  });

  test('a blocked location is not retried, and says how to go on', async () => {
    const { asked, geolocation } = pendingGeolocation();
    await openPage({ geolocation });
    click('chooseAutoLocation');
    await settle();
    asked[0].fail({ code: 1 });

    expect(asked).toHaveLength(1);
    expect(headline()).toBe('Your location is blocked. What city are you in?');
    expect(document.activeElement).toBe(byId('manualLocationInput'));
    expect(byId('unblockLink').getAttribute('href')).toBe('./FAQ.html#location-services');
    expect(isShown('unblockLink')).toBe(true);
    expect(isShown('skipCity')).toBe(true);
    expect(sent('onboarding_location')).toEqual([{ method: 'auto', result: 'error', errorCode: '1' }]);

    click('retryLocation');
    await settle();
    expect(asked).toHaveLength(2);
    asked[1].succeed(AUSTIN);
    await settle();
    expect(view()).toBe('planet');
  });

  test('only a place found by the device drops the offer to use it when changing city', async () => {
    await openPage({ geolocation: foundAt(AUSTIN) });
    click('chooseAutoLocation');
    await settle();
    click('changeCity');
    expect(isShown('retryLocation')).toBe(false);

    await chooseCity(TOKYO);
    click('changeCity');
    expect(isShown('retryLocation')).toBe(true);
    expect(byId('retryLocation').textContent).toBe('Use my location');
  });

  test('a browser without geolocation is reported as unsupported', async () => {
    await openPage();
    click('chooseAutoLocation');
    await settle();

    expect(headline()).toStartWith('Couldn’t find your location.');
    expect(sent('onboarding_location')).toEqual([{ method: 'auto', result: 'error', errorCode: 'unsupported' }]);
  });

  describe('permission', () => {
    const permissionIs = (state) => {
      const status = { state, addEventListener: (type, listener) => { status[type] = listener; } };
      const query = async ({ name }) => {
        if (name !== 'geolocation') throw new TypeError(`unknown name ${name}`);
        return status;
      };
      return { status, permissions: { query } };
    };

    test('only a pending question tells people to press Allow', async () => {
      const { geolocation } = pendingGeolocation();
      const { status, permissions } = permissionIs('prompt');
      await openPage({ geolocation, permissions });
      click('chooseAutoLocation');
      await settle();

      expect(headline()).toBe('Press Allow in the box your browser just opened.');
      expect(isShown('typeCityInstead')).toBe(true);

      status.state = 'denied';
      status.change();
      expect(view()).toBe('asking');
      status.state = 'granted';
      status.change();
      expect(view()).toBe('locating');
    });

    test('a position is proof enough that Allow was pressed, if the browser does not say so', async () => {
      const place = pendingAnswer();
      backend.reverse = () => place.promise;
      const { asked, geolocation } = pendingGeolocation();
      await openPage({ geolocation, permissions: permissionIs('prompt').permissions });
      click('chooseAutoLocation');
      await settle();
      asked[0].succeed(AUSTIN);

      expect(headline()).toBe('Loading your weather…');
      place.answer({ json: { location: AUSTIN_PLACE } });
    });

    test('Escape leaves the question, and a late answer to it changes nothing', async () => {
      const { asked, geolocation } = pendingGeolocation();
      await openPage({ geolocation, permissions: permissionIs('prompt').permissions });
      click('chooseAutoLocation');
      await settle();
      press('Escape', document.body);
      expect(view()).toBe('start');
      asked[0].succeed(AUSTIN);
      await settle();

      expect(view()).toBe('start');
      expect(isComplete()).toBe(false);
    });

    test('typing a city before the browser says what is allowed never asks for a location', async () => {
      const permission = pendingAnswer();
      const { asked, geolocation } = pendingGeolocation();
      await openPage({ geolocation, permissions: { query: () => permission.promise } });
      click('chooseAutoLocation');
      click('chooseManualLocation');
      permission.answer({ state: 'prompt' });
      await settle();

      expect(asked).toEqual([]);
      expect(view()).toBe('city');
    });

    test('nobody is told to press Allow when the permission is already held', async () => {
      const { geolocation } = pendingGeolocation();
      await openPage({ geolocation, permissions: permissionIs('prompt').permissions, held: ['geolocation'] });
      click('chooseAutoLocation');
      await settle();

      expect(view()).toBe('locating');
    });

    test.each([
      ['refused at the question', 'prompt'],
      ['refused before', 'denied']
    ])('%s asks for a city and says it is blocked', async (_label, state) => {
      const { asked, geolocation } = pendingGeolocation();
      await openPage({ geolocation, permissions: permissionIs(state).permissions });
      click('chooseAutoLocation');
      await settle();
      expect(view()).toBe(state === 'prompt' ? 'asking' : 'start');
      asked[0].fail({ code: 1 });

      expect(headline()).toBe('Your location is blocked. What city are you in?');
      expect(document.activeElement).toBe(byId('manualLocationInput'));
    });

    test('Allow pressed after typing a city instead changes nothing', async () => {
      const { asked, geolocation } = pendingGeolocation();
      const { status, permissions } = permissionIs('prompt');
      await openPage({ geolocation, permissions });
      click('chooseAutoLocation');
      await settle();
      click('typeCityInstead');
      status.state = 'granted';
      status.change();
      asked[0].succeed(AUSTIN);
      await settle();

      expect(view()).toBe('city');
      expect(requestsFor('/v1/')).toEqual([]);
      expect(isComplete()).toBe(false);
    });

    test.each([
      ['granted', permissionIs('granted').permissions],
      ['one that throws', { query: () => { throw new TypeError('unknown name'); } }],
      ['one that rejects', { query: () => Promise.reject(new TypeError('unknown name')) }],
      ['none at all', undefined]
    ])('%s goes straight to loading', async (_label, permissions) => {
      const { asked, geolocation } = pendingGeolocation();
      await openPage({ geolocation, permissions });
      click('chooseAutoLocation');
      await settle();

      expect(view()).toBe('locating');
      expect(headline()).toBe('Loading your weather…');
      expect(asked).toHaveLength(1);
    });

    test('pressing the button twice looks once', async () => {
      const { asked, geolocation } = pendingGeolocation();
      await openPage({ geolocation });
      click('chooseAutoLocation');
      click('chooseAutoLocation');
      await settle();
      expect(asked).toHaveLength(1);
    });
  });

  test.each([
    ['a position', ({ succeed }) => succeed(AUSTIN)],
    ['a timeout', ({ fail }) => fail({ code: 3 })],
    ['a refusal', ({ fail }) => fail({ code: 1 })]
  ])('%s arriving after typing a city instead changes nothing', async (_label, answer) => {
    const { asked, geolocation } = pendingGeolocation();
    await openPage({ geolocation });
    click('chooseAutoLocation');
    await settle();
    click('typeCityInstead');
    await chooseCity(TOKYO);
    answer(asked[0]);
    await settle();

    expect(asked).toHaveLength(1);
    expect(getManualLocation().name).toBe('Tokyo');
    expect(headline()).toContain('Tokyo');
    expect(sent('onboarding_location')).toEqual([{ method: 'manual', result: 'selected' }]);
    click('openNewTab');
    expect(sent('onboarding_completed')[0].locationMode).toBe('manual');
  });

  test.each([
    ['picking', () => chooseCity(TOKYO)],
    ['typing', async () => type('Tok')],
    ['skipping', async () => click('skipCity')]
  ])('%s a city while a retry is still waiting to be refused is not interrupted by it', async (_label, act) => {
    const { asked, geolocation } = pendingGeolocation();
    await openPage({ geolocation, permissions: { query: async () => ({ state: 'denied' }) } });
    click('chooseAutoLocation');
    await settle();
    asked[0].fail({ code: 1 });
    click('retryLocation');
    await settle();
    await act();
    const before = [view(), headline(), byId('manualLocationInput').value];
    asked[1].fail({ code: 1 });
    await settle();

    expect([view(), headline(), byId('manualLocationInput').value]).toEqual(before);
    expect(sent('onboarding_location').filter(({ result }) => result === 'error')).toHaveLength(1);
  });

  test('backing out while the place name loads keeps the city picked instead', async () => {
    const place = pendingAnswer();
    backend.reverse = () => place.promise;
    await openPage({ geolocation: foundAt(AUSTIN) });
    click('chooseAutoLocation');
    await settle();
    press('Escape', document.body);
    expect(view()).toBe('start');

    await chooseCity(TOKYO);
    place.answer({ json: { location: AUSTIN_PLACE } });
    await settle();

    expect(getManualLocation().name).toBe('Tokyo');
    expect(headline()).toContain('Tokyo');
  });

  test('after going back, a new lookup starts and the old one cannot answer for it', async () => {
    const { asked, geolocation } = pendingGeolocation();
    await openPage({ geolocation });
    click('chooseAutoLocation');
    await settle();
    press('Escape', document.body);
    click('chooseAutoLocation');
    await settle();
    expect(asked).toHaveLength(2);

    asked[0].fail({ code: 1 });
    expect(view()).toBe('locating');
    expect(sent('onboarding_location')).toEqual([]);

    asked[1].fail({ code: 1 });
    expect(sent('onboarding_location')).toHaveLength(1);
  });
});

describe('city search', () => {
  beforeEach(async () => {
    await openPage();
    click('chooseManualLocation');
  });

  test('asks one question with the field focused', () => {
    expect(headline()).toBe('What city are you in?');
    expect(document.activeElement).toBe(byId('manualLocationInput'));
    expect(isShown('skipCity')).toBe(false);
    expect(isShown('retryLocation')).toBe(false);
  });

  test('finds cities while typing, from two letters', async () => {
    backend.search = () => ({ json: { locations: [AUSTIN_PLACE, PARIS] } });
    type('A');
    await wait(2000);
    expect(requestsFor('search')).toEqual([]);
    expect(byId('cityMessage').textContent).toBe('');
    expect(isShown('cityResults')).toBe(false);

    type('Au');
    await wait(200);
    expect(requestsFor('search')).toHaveLength(1);
    expect(cities()).toEqual(['Austin, TX', 'Paris, FR']);
    expect(isShown('cityResults')).toBe(true);
    expect(byId('manualLocationInput').getAttribute('aria-expanded')).toBe('true');
  });

  test('asks once the typing pauses, not at every letter', async () => {
    for (const text of ['Au', 'Aus', 'Aust']) {
      type(text);
      press(text.at(-1));
      await wait(199);
    }
    expect(requestsFor('search')).toEqual([]);
    await wait(1);
    expect(requestsFor('search').map((url) => new URL(url).searchParams.get('q'))).toEqual(['Aust']);
  });

  test('arrow keys and Enter pick a city', async () => {
    backend.search = () => ({ json: { locations: [AUSTIN_PLACE, PARIS] } });
    await search('Austin');
    // or the cursor would jump to the end of the text
    expect(press('ArrowDown').defaultPrevented).toBe(true);
    expect(byId('manualLocationInput').getAttribute('aria-activedescendant')).toBe('cityResult0');
    press('ArrowDown');
    expect(document.querySelector('[aria-selected="true"]').textContent).toBe('Paris, FR');
    press('ArrowDown');
    expect(byId('manualLocationInput').hasAttribute('aria-activedescendant')).toBe(false);
    press('ArrowUp');
    press('Enter');
    await settle();

    expect(getManualLocation().name).toBe('Paris');
  });

  test('Enter searches at once and marks the first match, and Enter again picks it', async () => {
    backend.search = () => ({ json: { locations: [AUSTIN_PLACE] } });
    await submit('Austin');
    expect(getManualLocation()).toBeNull();
    // the search the typing had put off does not come along and clear the mark
    await wait(1000);
    expect(document.querySelector('[aria-selected="true"]').textContent).toBe('Austin, TX');

    press('Enter');
    await settle();
    expect(getManualLocation().name).toBe('Austin');
  });

  test('Enter after another letter does not pick from the list for the old text', async () => {
    backend.search = (url) => ({ json: { locations: url.includes('Paris') ? [PARIS] : [AUSTIN_PLACE, TOKYO] } });
    await search('Austin');
    press('ArrowDown');
    press('ArrowDown');
    type('Paris');
    expect(byId('manualLocationInput').hasAttribute('aria-activedescendant')).toBe(false);
    press('Enter');
    await settle();

    expect(getManualLocation()).toBeNull();
    expect(cities()).toEqual(['Paris, FR']);
  });

  test('an answer for text that has since changed is dropped', async () => {
    const slow = pendingAnswer();
    backend.search = (url) => (url.includes('Paris') ? { json: { locations: [PARIS] } } : slow.promise);
    await search('Par');
    expect(requestsFor('search')).toHaveLength(1);
    type('Paris');
    slow.answer({ json: { locations: [TOKYO] } });
    await settle();
    expect(cities()).toEqual([]);
    await wait(200);
    expect(cities()).toEqual(['Paris, FR']);
  });

  test('going below two letters empties the list and asks nothing', async () => {
    backend.search = () => ({ json: { locations: [PARIS] } });
    await search('Paris');
    type('Pa');
    type('P');
    await wait(1000);
    expect(cities()).toEqual([]);
    expect(requestsFor('search')).toHaveLength(1);
  });

  test.each([
    ['Back', () => click('cityBack'), 'start'],
    ['picking from the list still showing', () => document.querySelector('.city__result').dispatchEvent(new Event('click')), 'planet']
  ])('%s just after a keystroke leaves no search behind', async (_label, leave, next) => {
    backend.search = () => ({ json: { locations: [PARIS] } });
    await search('Paris');
    type('Paris T');
    leave();
    await wait(1000);

    expect(view()).toBe(next);
    expect(requestsFor('search')).toHaveLength(1);
    expect(cities()).toEqual([]);
  });

  test('a list closed with Escape is not reopened by a search on its way', async () => {
    const slow = pendingAnswer();
    backend.search = (url) => (url.includes('Texas') ? slow.promise : { json: { locations: [PARIS] } });
    await search('Paris');
    await search('Paris Texas');
    press('Escape');
    slow.answer({ json: { locations: [PARIS] } });
    await settle();

    expect(cities()).toEqual([]);
    expect(view()).toBe('city');
    expect(byId('manualLocationInput').value).toBe('Paris Texas');
  });

  test('Enter while composing Chinese does not search', async () => {
    byId('manualLocationInput').value = 'tai';
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
    Object.defineProperty(enter, 'isComposing', { value: true });
    byId('manualLocationInput').dispatchEvent(enter);
    await settle();
    expect(requestsFor('search')).toEqual([]);
  });

  test('text being composed is searched for once it is finished', async () => {
    const input = byId('manualLocationInput');
    input.value = 'ㄊㄞˊ';
    const composing = new Event('input', { bubbles: true });
    Object.defineProperty(composing, 'isComposing', { value: true });
    input.dispatchEvent(composing);
    await wait(1000);
    expect(requestsFor('search')).toEqual([]);

    input.value = '台北';
    input.dispatchEvent(new Event('compositionend', { bubbles: true }));
    await wait(200);
    expect(requestsFor('search').map((url) => new URL(url).searchParams.get('q'))).toEqual(['台北']);
  });

  test('Escape while composing Chinese stays on the question', () => {
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    Object.defineProperty(escape, 'isComposing', { value: true });
    byId('manualLocationInput').dispatchEvent(escape);
    expect(view()).toBe('city');
  });

  test('pressing on a city does not take the cursor out of the field', async () => {
    backend.search = () => ({ json: { locations: [PARIS] } });
    await search('Paris');
    const mousedown = new Event('mousedown', { bubbles: true, cancelable: true });
    document.querySelector('.city__result').dispatchEvent(mousedown);
    expect(mousedown.defaultPrevented).toBe(true);
  });

  test('Escape closes the list first, then goes back', async () => {
    backend.search = () => ({ json: { locations: [PARIS] } });
    await search('Paris');
    expect(byId('manualLocationInput').getAttribute('aria-expanded')).toBe('true');
    press('ArrowDown');
    press('Escape');
    expect(cities()).toEqual([]);
    expect(byId('manualLocationInput').hasAttribute('aria-activedescendant')).toBe(false);
    expect(isShown('cityResults')).toBe(false);
    expect(byId('manualLocationInput').getAttribute('aria-expanded')).toBe('false');
    expect(view()).toBe('city');
    press('Escape');
    expect(view()).toBe('start');
    expect(document.activeElement).toBe(byId('chooseManualLocation'));
  });

  test('no match says so at once on Enter, and is reported once without the query', async () => {
    await submit('Portlnd');
    expect(byId('cityMessage').textContent)
      .toBe('Can’t find “Portlnd”. Check the spelling or try a bigger city nearby.');

    press('Enter');
    await settle();
    expect(sent('onboarding_location')).toEqual([{ method: 'manual', result: 'no_results' }]);
  });

  test('no match while typing waits for a pause, and is dropped by the next letter', async () => {
    backend.search = (url) => ({ json: { locations: url.includes('Paris') ? [PARIS] : [] } });
    await search('Paris');
    await search('Portl');
    // the cities for the old text do not wait
    expect(cities()).toEqual([]);
    await wait(899);
    type('Portla');
    await wait(1);
    expect(byId('cityMessage').textContent).toBe('');
    await wait(1098);
    expect(byId('cityMessage').textContent).toBe('');
    expect(sent('onboarding_location')).toEqual([]);
  });

  test('a pause partway through a name says nothing matches, but is not reported as a failed search', async () => {
    await search('Portl');
    await wait(900);
    expect(byId('cityMessage').textContent).toStartWith('Can’t find “Portl”.');
    expect(sent('onboarding_location')).toEqual([]);

    press('Enter');
    await settle();
    expect(sent('onboarding_location')).toEqual([{ method: 'manual', result: 'no_results' }]);
  });

  test.each([
    ['the link', () => click('typeCityInstead')],
    ['Escape', () => press('Escape', document.body)]
  ])('a wrong city can be left with %s before its weather comes', async (_label, leave) => {
    const weather = pendingAnswer();
    backend.weather = () => weather.promise;
    await chooseCity(TOKYO);
    expect(view()).toBe('loading');
    expect(isShown('typeCityInstead')).toBe(true);
    leave();
    expect(view()).toBe('city');
    weather.answer(reading());
    await settle();
    expect(view()).toBe('city');

    // Tokyo is saved, so Back must not claim anything else
    click('cityBack');
    expect(headline()).toBe('The weather in Tokyo hasn’t loaded yet.');
    expect(sent('onboarding_step').at(-1)).toEqual({ step: 3 });

    backend.weather = () => reading();
    await chooseCity(PARIS);
    expect(headline()).toBe('It’s chilly in Paris, so you get Naboo.');
    expect(getManualLocation().name).toBe('Paris');
  });

  test('a failed search says so and offers a way on, and a blank one asks nothing', async () => {
    backend.search = () => ({ ok: false, status: 500 });
    await submit('   ');
    expect(requestsFor('search')).toEqual([]);

    await submit('Austin');
    expect(byId('cityMessage').textContent).toBe('City search isn’t working. Try again in a minute.');
    expect(isShown('skipCity')).toBe(true);
    expect(sent('onboarding_location')).toEqual([{ method: 'manual', result: 'error' }]);
  });

  test('a search that fails while typing says so after a pause, until one works', async () => {
    backend.search = () => ({ ok: false, status: 500 });
    await search('Pari');
    expect(byId('cityMessage').textContent).toBe('');
    await wait(900);
    expect(byId('cityMessage').textContent).toStartWith('City search isn’t working.');
    expect(sent('onboarding_location')).toEqual([{ method: 'manual', result: 'error' }]);

    backend.search = () => ({ json: { locations: [PARIS] } });
    await search('Paris');
    expect(byId('cityMessage').textContent).toBe('');
    expect(isShown('skipCity')).toBe(false);
  });

  test('repeating a search is answered from the cache and counted once', async () => {
    backend.search = () => ({ json: { locations: [TOKYO] } });
    await search('Tokyo');
    await search('  tokyo ');

    expect(requestsFor('search')).toHaveLength(1);
    expect(cities()).toEqual(['Tokyo, JP']);
    expect(JSON.parse(localStorage.getItem('sww.telemetry')).geocodeCalls).toBe(1);
  });

  test.each([
    ['finds nothing', { json: { locations: [] } }],
    ['fails', { ok: false, status: 400 }],
    ['finds a city', { json: { locations: [TOKYO] } }]
  ])('a search abandoned with Back that then %s is ignored', async (_label, response) => {
    const answer = pendingAnswer();
    backend.search = () => answer.promise;
    await submit('Nowhere');
    click('cityBack');
    answer.answer(response);
    await settle();

    expect(sent('onboarding_location')).toEqual([]);
    expect(cities()).toEqual([]);
    expect(byId('cityMessage').textContent).toBe('');
  });

  test('a slow search does not replace or report over a newer one', async () => {
    const slow = pendingAnswer();
    backend.search = (url) => (url.includes('Nowhere') ? slow.promise : { json: { locations: [TOKYO] } });
    await submit('Nowhere');
    await submit('Tokyo');
    slow.answer({ json: { locations: [] } });
    await settle();

    expect(cities()).toEqual(['Tokyo, JP']);
    expect(sent('onboarding_location')).toEqual([]);
  });

  test('picking a city stores it, drops the old reading and saves the new one', async () => {
    localStorage.setItem('sww.cache', JSON.stringify({ planet: 'old' }));
    const weather = pendingAnswer();
    backend.weather = () => weather.promise;
    await chooseCity(TOKYO);
    expect(localStorage.getItem('sww.cache')).toBeNull();
    weather.answer(reading());
    await settle();

    expect(JSON.parse(localStorage.getItem('manualLocation'))).toEqual({
      name: 'Tokyo', state: '', country: 'JP', lat: 35.68, lon: 139.69, displayName: 'Tokyo, JP'
    });
    expect(headline()).toBe('It’s chilly in Tokyo, so you get Naboo.');
    expect(document.activeElement).toBe(byId('headline'));
    expect(readWeatherCache({ language: 'en', unit: 'fahrenheit', locationKey: 'manual:35.6800,139.6900' }).planetId)
      .toBe('naboo');
  });

  test('trying the device from Change city and being blocked keeps the planet too', async () => {
    await reopenPage({ geolocation: failsWith(1) });
    await chooseCity(TOKYO);
    const saved = localStorage.getItem('sww.cache');
    click('changeCity');
    click('retryLocation');
    await settle();
    expect(headline()).toStartWith('Your location is blocked.');
    expect(isShown('skipCity')).toBe(false);
    press('Escape');

    expect(headline()).toBe('It’s chilly in Tokyo, so you get Naboo.');
    expect(document.activeElement).toBe(byId('changeCity'));
    expect(localStorage.getItem('sww.cache')).toBe(saved);
    expect(getManualLocation().name).toBe('Tokyo');
    click('openNewTab');
    expect(sent('onboarding_completed')[0].locationMode).toBe('manual');
  });

  test('Change city can be left again with nothing lost', async () => {
    await chooseCity(TOKYO);
    const saved = localStorage.getItem('sww.cache');
    expect(byId('manualLocationInput').value).toBe('Tokyo');
    click('changeCity');
    expect(byId('manualLocationInput').value).toBe('');
    expect(isShown('retryLocation')).toBe(true);
    click('cityBack');

    expect(headline()).toContain('Tokyo');
    expect(localStorage.getItem('sww.cache')).toBe(saved);
    expect(getManualLocation().name).toBe('Tokyo');
  });
});

describe('their planet', () => {
  const REASONS = [
    ['hoth_snow', reading(30, 'Snow'),
      'It’s snowing in Paris, so you get Hoth.',
      'Está nevando en Paris, así que te toca Hoth.',
      'Paris正在下雪，所以你的星球是霍斯。'],
    ['hoth_cold', reading(20),
      'It’s freezing in Paris, so you get Hoth.',
      'Está helando en Paris, así que te toca Hoth.',
      'Paris冷到結冰，所以你的星球是霍斯。'],
    ['kamino_rain', reading(55, 'Rain'),
      'It’s raining in Paris, so you get Kamino.',
      'Está lloviendo en Paris, así que te toca Kamino.',
      'Paris正在下雨，所以你的星球是卡米諾。'],
    ['endor_fog', reading(50, 'Fog'),
      'It’s foggy in Paris, so you get Endor.',
      'Hay niebla en Paris, así que te toca Endor.',
      'Paris起霧了，所以你的星球是恩多。'],
    ['ahchTo_squall', reading(50, 'Squall'),
      'It’s stormy in Paris, so you get Ahch-To.',
      'Hay temporal en Paris, así que te toca Ahch-To.',
      'Paris風雨很大，所以你的星球是阿克托。'],
    ['ahchTo_overcast', reading(50, 'Clouds', { description: 'overcast clouds' }),
      'It’s overcast in Paris, so you get Ahch-To.',
      'Está nublado en Paris, así que te toca Ahch-To.',
      'Paris是陰天，所以你的星球是阿克托。'],
    ['bespin_wind', reading(60, 'Clear', { wind: 40 }),
      'It’s windy in Paris, so you get Bespin.',
      'Hace mucho viento en Paris, así que te toca Bespin.',
      'Paris風很大，所以你的星球是貝斯平。'],
    ['geonosis_sandstorm', reading(90, 'Dust'),
      'It’s dusty in Paris, so you get Geonosis.',
      'Hay mucho polvo en Paris, así que te toca Geonosis.',
      'Paris沙塵很大，所以你的星球是吉諾西斯。'],
    ['scarif_tropical', reading(75, 'Clear'),
      'It’s warm and clear in Paris, so you get Scarif.',
      'Hace buen tiempo en Paris, así que te toca Scarif.',
      'Paris溫暖又晴朗，所以你的星球是斯卡里夫。'],
    ['dagobah_humid', reading(82, 'Clouds', { humidity: 95 }),
      'It’s muggy in Paris, so you get Dagobah.',
      'Hace bochorno en Paris, así que te toca Dagobah.',
      'Paris又濕又悶，所以你的星球是達可巴。'],
    ['nevarro_ash', reading(70, 'Haze'),
      'It’s hazy in Paris, so you get Nevarro.',
      'Hay bruma en Paris, así que te toca Nevarro.',
      'Paris灰濛濛的，所以你的星球是內瓦羅。'],
    ['naboo_chilly', reading(48),
      'It’s chilly in Paris, so you get Naboo.',
      'Hace frío en Paris, así que te toca Naboo.',
      'Paris有點冷，所以你的星球是那卜。'],
    ['coruscant_mild', reading(65),
      'It’s mild in Paris, so you get Coruscant.',
      'Está templado en Paris, así que te toca Coruscant.',
      'Paris天氣很舒服，所以你的星球是科羅森。'],
    ['tatooine_hot', reading(90, 'Clear'),
      'It’s hot in Paris, so you get Tatooine.',
      'Hace calor en Paris, así que te toca Tatooine.',
      'Paris很熱，所以你的星球是塔圖因。'],
    ['mustafar_scorching', reading(110, 'Clear'),
      'It’s scorching in Paris, so you get Mustafar.',
      'Hace un calor abrasador en Paris, así que te toca Mustafar.',
      'Paris熱得要命，所以你的星球是穆斯塔法。']
  ];
  // Chinese puts no space after its comma, where the line breaks
  const sentence = () => headline().replace('， ', '，');

  test.each(REASONS)('the headline for %s, in each language', async (reason, answer, english, spanish, chinese) => {
    backend.weather = () => answer;
    await openPage();
    await chooseCity(PARIS);
    expect(JSON.parse(localStorage.getItem('sww.cache')).reasonKey).toBe(`planet_reason_${reason}`);
    expect(sentence()).toBe(english);
    const src = document.querySelector('.art__picture--on').getAttribute('src');
    const picture = new URL(src, 'https://extension.test/public/onboarding.html').pathname;
    expect(picture).toBe(`/public/assets/${scene()}.webp`);
    expect(existsSync(join(ROOT, picture))).toBe(true);

    pick('onboarding-lang', 'es');
    await settle();
    expect(sentence()).toBe(spanish);
    pick('onboarding-lang', 'zh');
    await settle();
    expect(sentence()).toBe(chinese);
  });

  test('every weather the service can send has its headline checked above', () => {
    const conditions = ['Thunderstorm', 'Drizzle', 'Rain', 'Snow', 'Mist', 'Smoke', 'Haze', 'Dust', 'Fog', 'Sand', 'Ash',
      'Squall', 'Tornado', 'Clear', 'Clouds'];
    const reasons = new Set();
    for (const weatherMain of conditions) {
      for (const weatherDescription of ['few clouds', 'overcast clouds']) {
        for (const windSpeedMph of [5, 40]) {
          for (const humidity of [50, 95]) {
            for (const isDaytime of [true, false]) {
              for (let tempF = -40; tempF <= 130; tempF += 1) {
                const weather = { tempF, weatherMain, weatherDescription, windSpeedMph, humidity, isDaytime };
                reasons.add(explainMatch(PLANET_RULES.find(({ predicate }) => predicate(weather)), weather));
              }
            }
          }
        }
      }
    }
    expect([...reasons].sort()).toEqual(REASONS.map(([reason]) => `planet_reason_${reason}`).sort());
  });

  test('the night picture is used after dark', async () => {
    const night = reading(48);
    const seconds = Math.floor(Date.now() / 1000);
    night.json.weather.sys = { sunrise: seconds + 14400, sunset: seconds - 14400 };
    backend.weather = () => night;
    await openPage();
    await chooseCity(PARIS);
    expect(scene()).toBe('nabooNight');
  });

  test('without a city or a reading the headline still holds in each language', async () => {
    await openPage({ geolocation: foundAt(AUSTIN) });
    backend.reverse = () => ({ ok: false, status: 503 });
    backend.weather = () => ({ ok: false, status: 503 });
    click('chooseAutoLocation');
    await settle();

    expect(headline()).toBe('Your weather hasn’t loaded yet.');
    pick('onboarding-lang', 'es');
    pick('onboarding-unit', 'celsius');
    await settle();
    expect(headline()).toBe('Tu clima aún no se ha cargado.');
    expect(localStorage.getItem('sww.cache')).toBeNull();
  });

  test('both units show the real temperature', async () => {
    await openPage();
    await chooseCity();
    expect(byId('unitFahrenheit').textContent).toBe('48°F');
    expect(byId('unitCelsius').textContent).toBe('9°C');
  });

  test('weather that did not load still leads on, and leaves the new tab free to try', async () => {
    backend.weather = () => ({ ok: false, status: 503 });
    await openPage();
    await chooseCity(PARIS);

    expect(headline()).toBe('The weather in Paris hasn’t loaded yet.');
    expect(byId('unitFahrenheit').textContent).toBe('°F');
    expect(byId('unitCelsius').textContent).toBe('°C');
    expect(localStorage.getItem('onboardingComplete')).toBe('true');
    expect(localStorage.getItem('sww.backendRetryAt')).not.toBeNull();
    click('openNewTab');
    expect(localStorage.getItem('sww.backendRetryAt')).toBeNull();
    expect(navigatedTo).toBe('chrome-extension://test/public/index.html');
  });

  test('the first new tab loads the weather for itself after a failure here', async () => {
    backend.weather = () => ({ ok: false, status: 503 });
    await openPage();
    await chooseCity(PARIS);
    click('openNewTab');

    backend.weather = () => reading();
    await openNewTab();
    expect(requestsFor('/v1/weather')).toHaveLength(1);
    expect(byId('planet').innerText).toBe('NABOO');
  });

  describe('the new tab after setup', () => {
    const switches = [
      ['nothing', () => {}, 'NABOO', '48°F'],
      ['the unit', () => pick('onboarding-unit', 'celsius'), 'NABOO', '9°C'],
      ['the language', () => pick('onboarding-lang', 'zh'), '那卜', '48°F'],
      ['both', () => {
        pick('onboarding-lang', 'es');
        pick('onboarding-unit', 'celsius');
      }, 'NABOO', '9°C']
    ];

    describe.each([
      ['a chosen city', async () => {
        await openPage();
        await chooseCity(TOKYO);
      }],
      ['a found location', async () => {
        await openPage({ geolocation: foundAt(AUSTIN) });
        click('chooseAutoLocation');
        await settle();
      }]
    ])('with %s', (_place, setUp) => {
      test.each(switches)('opens from the saved reading after changing %s', async (_what, change, planet, temperature) => {
        await setUp();
        change();
        await settle();
        click('openNewTab');
        await openNewTab();

        expect(requestsFor('/v1/')).toEqual([]);
        expect(document.querySelector('video')).toBeNull();
        expect(byId('planet').innerText).toBe(planet);
        expect(byId('message').textContent).toContain(temperature);
      });
    });
  });

  test('skipping finishes setup without a city', async () => {
    await openPage({ geolocation: failsWith(1) });
    click('chooseAutoLocation');
    await settle();
    click('skipCity');

    expect(headline()).toBe('No city yet. You can add one in Settings.');
    expect(byId('changeCity').textContent).toBe('Type my city');
    expect(localStorage.getItem('onboardingComplete')).toBe('true');
    click('openNewTab');
    expect(sent('onboarding_step')).toEqual([{ step: 1 }, { step: 2 }, { step: 3 }, { step: 4 }]);
    expect(sent('onboarding_completed')[0].locationMode).toBe('none');
  });

  test('a city can still be added after skipping, or left out again', async () => {
    await openPage({ geolocation: failsWith(2) });
    click('chooseAutoLocation');
    await settle();
    click('skipCity');
    click('changeCity');
    expect(headline()).toBe('What city are you in?');
    expect(isShown('skipCity')).toBe(false);
    click('cityBack');
    expect(headline()).toStartWith('No city yet.');

    await chooseCity(PARIS);
    expect(headline()).toContain('Paris');
    expect(byId('changeCity').textContent).toBe('Change city');
  });

  test('changing the unit or language saves the reading again, so the new tab still has it', async () => {
    await openPage();
    await chooseCity();
    pick('onboarding-unit', 'celsius');
    const locationKey = 'manual:35.6800,139.6900';
    expect(localStorage.getItem('unit')).toBe('celsius');
    expect(readWeatherCache({ language: 'en', unit: 'celsius', locationKey }).message).toStartWith('9°C');

    pick('onboarding-lang', 'es');
    await settle();
    expect(headline()).toBe('Hace frío en Tokyo, así que te toca Naboo.');
    expect(byId('changeCity').textContent).toBe('Cambiar de ciudad');
    expect(readWeatherCache({ language: 'es', unit: 'celsius', locationKey }).message).toStartWith('9°C');
    expect(requestsFor('/v1/weather')).toHaveLength(1);
    expect(sent('setting_changed').at(0)).toEqual({ setting: 'unit', value: 'celsius', surface: 'onboarding' });
  });

  test.each([
    ['unit', 'onboarding-unit', 'celsius'],
    ['language', 'onboarding-lang', 'es']
  ])('changing the %s leaves the focus on it', async (_label, name, value) => {
    await openPage();
    await chooseCity();
    const radio = document.querySelector(`input[name="${name}"][value="${value}"]`);
    radio.focus();
    pick(name, value);
    await settle();
    expect(document.activeElement).toBe(radio);
  });

  test('changing the unit keeps a newer reading from another tab', async () => {
    await openPage();
    await chooseCity(TOKYO);
    const newer = {
      ...JSON.parse(localStorage.getItem('sww.cache')),
      planetId: 'tatooine',
      reasonKey: 'planet_reason_tatooine_hot',
      tempF: 99,
      tempC: 37,
      cachedAt: new Date(Date.now() + 1000).toISOString()
    };
    localStorage.setItem('sww.cache', JSON.stringify(newer));
    pick('onboarding-unit', 'celsius');
    await settle();

    expect(JSON.parse(localStorage.getItem('sww.cache')))
      .toMatchObject({ tempF: 99, planetId: 'tatooine', unit: 'celsius', cachedAt: newer.cachedAt });
    expect(headline()).toBe('It’s hot in Tokyo, so you get Tatooine.');
    expect(byId('unitFahrenheit').textContent).toBe('99°F');
  });

  test('changing the unit without a reading clears any other', async () => {
    await openPage({ geolocation: failsWith(1) });
    click('chooseAutoLocation');
    await settle();
    click('skipCity');
    localStorage.setItem('sww.cache', JSON.stringify({ planet: 'old' }));
    pick('onboarding-unit', 'celsius');
    expect(localStorage.getItem('sww.cache')).toBeNull();
  });
});

describe('switches', () => {
  async function openOptions(options) {
    await openPage(options);
    await chooseCity();
  }

  test('the switches are one group that says what they do', async () => {
    await openOptions();
    const group = byId('onboardingSearchBar').closest('fieldset');
    expect(group.querySelector('legend').textContent).toBe('Show on my new tab');
    expect(group.querySelectorAll('input')).toHaveLength(3);
  });

  test('the search bar switches off and on without asking for permission', async () => {
    const permissionRequest = createSpy(() => Promise.reject(new Error('not optional')));
    await openOptions({ permissionRequest });

    for (const enabled of [false, true]) {
      await flip('onboardingSearchBar', enabled);
      expect(localStorage.getItem('showSearchBar')).toBe(String(enabled));
    }
    expect(permissionRequest.calls).toEqual([]);
    expect(sent('setting_changed')).toEqual([
      { setting: 'searchBar', enabled: false, surface: 'onboarding' },
      { setting: 'searchBar', enabled: true, surface: 'onboarding' }
    ]);
  });

  test('Google apps is on until switched off, without asking for permission', async () => {
    const permissionRequest = createSpy(() => Promise.resolve(true));
    await openOptions({ permissionRequest });
    expect(byId('onboardingGoogleApps').checked).toBe(true);

    await flip('onboardingGoogleApps', false);
    expect(localStorage.getItem('showGoogleApps')).toBe('false');
    await flip('onboardingGoogleApps', true);
    expect(localStorage.getItem('showGoogleApps')).toBe('true');
    expect(permissionRequest.calls).toEqual([]);
    expect(sent('setting_changed')).toEqual([
      { setting: 'googleApps', enabled: false, surface: 'onboarding' },
      { setting: 'googleApps', enabled: true, surface: 'onboarding' }
    ]);
  });

  test('sites are stored once allowed, and turn off without asking', async () => {
    const permissionRequest = createSpy(() => Promise.resolve(true));
    await openOptions({ permissionRequest });
    expect(byId('onboardingShortcuts').checked).toBe(false);

    await flip('onboardingShortcuts', true);
    expect(permissionRequest.calls).toEqual([[{ permissions: ['topSites'] }]]);
    expect(localStorage.getItem('showShortcuts')).toBe('true');

    await flip('onboardingShortcuts', false);
    expect(permissionRequest.calls).toHaveLength(1);
    expect(localStorage.getItem('showShortcuts')).toBe('false');
  });

  test('sites are asked for from the click itself', async () => {
    const permissionRequest = createSpy(() => Promise.resolve(true));
    await openOptions({ permissionRequest });
    byId('onboardingShortcuts').checked = true;
    byId('onboardingShortcuts').dispatchEvent(new Event('change'));
    // before anything is awaited
    expect(permissionRequest.calls).toHaveLength(1);
    await settle();
  });

  test('sites switched on before show as off once the permission has been taken away', async () => {
    localStorage.setItem('showShortcuts', 'true');
    await openOptions({ permissionRequest: () => Promise.resolve(true) });
    expect(byId('onboardingShortcuts').checked).toBe(false);
    expect(byId('sitesNote').textContent).toBe('Off until you allow it');

    await flip('onboardingShortcuts', true);
    expect(byId('sitesNote').textContent).toBe('');
  });

  test('sites switched on before stay on while the permission is held', async () => {
    localStorage.setItem('showShortcuts', 'true');
    await openOptions({ permissionRequest: () => Promise.resolve(true), held: ['topSites'] });
    expect(byId('onboardingShortcuts').checked).toBe(true);
    expect(byId('sitesNote').textContent).toBe('');
  });

  test.each([
    ['refused', () => Promise.resolve(false)],
    ['failing', () => Promise.reject(new Error('denied'))]
  ])('a %s permission puts the switch back and says why, each time', async (_label, permissionRequest) => {
    await openOptions({ permissionRequest: createSpy(permissionRequest) });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await flip('onboardingShortcuts', true);
      expect(byId('onboardingShortcuts').checked).toBe(false);
      expect(localStorage.getItem('showShortcuts')).toBeNull();
      expect(byId('sitesNote').textContent).toBe('Off until you allow it');
    }
    expect(sent('setting_changed')).toEqual([]);
    const refusal = { permission: 'topSites', surface: 'onboarding' };
    expect(sent('permission_refused')).toEqual([refusal, refusal]);
  });

  test('a refusal keeps the switch’s name and goes once allowed', async () => {
    let allowed = false;
    await openOptions({ permissionRequest: async () => allowed });
    await flip('onboardingShortcuts', true);
    const name = byId('onboardingShortcuts').closest('label').querySelector('.switch__name');
    expect(name.textContent).toBe('Most visited sites');
    expect(byId('onboardingShortcuts').getAttribute('aria-describedby')).toBe('sitesNote');

    pick('onboarding-lang', 'es');
    await settle();
    expect(byId('sitesNote').textContent).toBe('Falta tu permiso');

    allowed = true;
    await flip('onboardingShortcuts', true);
    expect(byId('sitesNote').textContent).toBe('');
    expect(sent('setting_changed').filter(({ setting }) => setting === 'shortcuts'))
      .toEqual([{ setting: 'shortcuts', enabled: true, surface: 'onboarding' }]);
  });

  test.each([['true', true], ['false', false]])('stored choices (%s) show on their switches', async (stored, checked) => {
    localStorage.setItem('showSearchBar', stored);
    localStorage.setItem('showShortcuts', stored);
    localStorage.setItem('showGoogleApps', stored);
    await openOptions();
    ['onboardingSearchBar', 'onboardingShortcuts', 'onboardingGoogleApps'].forEach((id) => {
      expect(byId(id).checked).toBe(checked);
    });
  });
});

describe('default unit for a new install', () => {
  test('a locale that uses Celsius is stored and shown, without counting as a choice', async () => {
    const realTrack = Moderok.track;
    const trackedInPage = createSpy();
    Moderok.track = trackedInPage;
    try {
      await openPage({ language: 'de-DE' });
    } finally {
      Moderok.track = realTrack;
    }

    expect(localStorage.getItem('unit')).toBe('celsius');
    expect(checkedUnit()).toBe('celsius');
    expect(sent('setting_changed')).toEqual([]);
    expect(trackedInPage.calls).toEqual([]);
  });

  test('a US install is stored as Fahrenheit', async () => {
    await openPage({ language: 'en-US' });

    expect(localStorage.getItem('unit')).toBe('fahrenheit');
    expect(checkedUnit()).toBe('fahrenheit');
  });

  test('the default is stored before anything loads, so leaving at once keeps it', async () => {
    await loadPage({ language: 'fr-FR' });
    page.initialize();

    expect(localStorage.getItem('unit')).toBe('celsius');
  });

  test.each([
    ['fahrenheit', 'de-DE'],
    ['celsius', 'en-US']
  ])('a stored %s survives a visit from %s', async (unit, language) => {
    localStorage.setItem('unit', unit);
    await openPage({ language });

    expect(localStorage.getItem('unit')).toBe(unit);
    expect(checkedUnit()).toBe(unit);
  });

  test('a full disk does not stop setup', async () => {
    localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
    await openPage({ language: 'de-DE' });
    pick('onboarding-lang', 'es');
    await settle();
    expect(byId('chooseAutoLocation').textContent).toBe('Usar mi ubicación');
    await chooseCity();
    expect(view()).toBe('planet');
    click('openNewTab');
    expect(navigatedTo).toBe('chrome-extension://test/public/index.html');
  });
});

describe('search bar on a new install', () => {
  const searchBox = () => byId('onboardingSearchBar');

  test('is on, without counting as a choice, and shortcuts stay off', async () => {
    await openPage();

    expect(localStorage.getItem('showSearchBar')).toBe('true');
    expect(searchBox().checked).toBe(true);
    expect(localStorage.getItem('showShortcuts')).toBeNull();
    expect(sent('setting_changed')).toEqual([]);
  });

  test('stays off once switched off, through a reload', async () => {
    await openPage();
    await flip('onboardingSearchBar', false);
    await reopenPage();

    expect(localStorage.getItem('showSearchBar')).toBe('false');
    expect(searchBox().checked).toBe(false);
  });

  test.each([
    ['onboardingComplete', 'true'],
    ['sww.telemetry', '{"id":"user-1","date":"2026-12-01"}'],
    ['sww.lastKnownWeather', '{"planet":"HOTH"}'],
    ['sww.visitedPlanets', '["hoth"]'],
    ['sww.cache', '{"planet":"HOTH"}']
  ])('an existing user, known by %s, gets neither it nor a unit for their locale', async (key, value) => {
    localStorage.setItem(key, value);
    await openPage({ language: 'de-DE' });
    expect(localStorage.getItem('showSearchBar')).toBeNull();
    expect(searchBox().checked).toBe(false);
    expect(localStorage.getItem('unit')).toBeNull();
    expect(checkedUnit()).toBe('fahrenheit');
  });
});

describe('finishing', () => {
  test('each step is reported once, and completion says how the location was set', async () => {
    await openPage();
    expect(sent('onboarding_step')).toEqual([{ step: 1 }]);
    click('chooseManualLocation');
    click('cityBack');
    click('chooseManualLocation');
    expect(sent('onboarding_step')).toEqual([{ step: 1 }, { step: 2 }]);

    backend.search = () => ({ json: { locations: [TOKYO] } });
    await search('Tokyo');
    // finding cities is not an outcome until one is picked
    expect(sent('onboarding_location')).toEqual([]);
    await chooseCity();
    expect(sent('onboarding_location')).toEqual([{ method: 'manual', result: 'selected' }]);
    expect(sent('onboarding_step')).toEqual([{ step: 1 }, { step: 2 }, { step: 3 }]);
    expect(sent('onboarding_completed')).toEqual([]);

    await wait(60000);
    click('openNewTab');
    click('openNewTab');
    expect(sent('onboarding_step')).toEqual([{ step: 1 }, { step: 2 }, { step: 3 }, { step: 4 }]);
    expect(sent('onboarding_completed')).toEqual([{
      // two searches before it
      durationMs: 60400,
      locationMode: 'manual',
      unit: 'fahrenheit',
      language: 'en',
      searchBar: true,
      shortcuts: false,
      googleApps: true
    }]);
  });

  test('setup counts as done from the choice of a city, before its weather loads', async () => {
    const weather = pendingAnswer();
    backend.weather = () => weather.promise;
    await openPage();
    click('chooseManualLocation');
    backend.search = () => ({ json: { locations: [TOKYO] } });
    await search('Tokyo');
    expect(isComplete()).toBe(false);
    await chooseCity(TOKYO);

    expect(view()).toBe('loading');
    expect(headline()).toBe('Tokyo');
    expect(isComplete()).toBe(true);
    expect(sent('onboarding_step')).toEqual([{ step: 1 }, { step: 2 }]);
    weather.answer(reading());
    await settle();
    expect(sent('onboarding_step')).toEqual([{ step: 1 }, { step: 2 }, { step: 3 }]);
  });

  test('looking for the device, or failing to find it, does not count as done', async () => {
    const { asked, geolocation } = pendingGeolocation();
    await openPage({ geolocation });
    click('chooseAutoLocation');
    await settle();
    expect(isComplete()).toBe(false);
    asked[0].fail({ code: 1 });
    expect(isComplete()).toBe(false);
    expect(sent('onboarding_step')).toEqual([{ step: 1 }, { step: 2 }]);

    click('retryLocation');
    await settle();
    asked[1].succeed(AUSTIN);
    await settle();
    expect(isComplete()).toBe(true);
  });

  test('completion reports the choices as they were left', async () => {
    await openPage({ geolocation: foundAt(AUSTIN), permissionRequest: () => Promise.resolve(true) });
    click('chooseAutoLocation');
    await settle();
    await chooseCity(TOKYO);
    pick('onboarding-unit', 'celsius');
    pick('onboarding-lang', 'zh');
    await flip('onboardingSearchBar', false);
    await flip('onboardingShortcuts', true);
    await flip('onboardingGoogleApps', false);
    click('openNewTab');

    expect(sent('onboarding_completed')).toEqual([{
      durationMs: expect.any(Number),
      locationMode: 'manual',
      unit: 'celsius',
      language: 'zh',
      searchBar: false,
      shortcuts: true,
      googleApps: false
    }]);
  });

  test('a page the browser restores with Back can open the new tab again, reporting nothing twice', async () => {
    await openPage();
    await chooseCity();
    click('openNewTab');
    navigatedTo = null;
    window.dispatchEvent(new Event('pageshow'));
    click('openNewTab');

    expect(navigatedTo).toBe('chrome-extension://test/public/index.html');
    expect(sent('onboarding_completed')).toHaveLength(1);
    expect(sent('onboarding_step')).toHaveLength(4);
  });

  test('with reduced motion the new tab opens at once', async () => {
    await openPage();
    await chooseCity();
    click('openNewTab');
    expect(navigatedTo).toBe('chrome-extension://test/public/index.html');
    expect(byId('page').classList.contains('page--leaving')).toBe(false);
  });

  test('the page fades out first, in under half a second', async () => {
    await openPage();
    await chooseCity();
    setReducedMotion(false);
    click('openNewTab');
    expect(navigatedTo).toBeNull();
    expect(byId('page').classList.contains('page--leaving')).toBe(true);
    await wait(499);
    expect(navigatedTo).toBe('chrome-extension://test/public/index.html');

    // Back can restore the page as it was left, which was faded out
    window.dispatchEvent(new Event('pageshow'));
    expect(byId('page').classList.contains('page--leaving')).toBe(false);
  });

  test.each([
    ['pointing at', 'pointerenter'],
    ['focusing', 'focus']
  ])('%s the button wakes the worker that sends what the click reports', async (_label, type) => {
    await openPage();
    await chooseCity();
    expect(posted('wake')).toEqual([]);
    byId('openNewTab').dispatchEvent(new Event(type));
    expect(posted('wake')).toHaveLength(1);
  });

  test('reopening the page later shows the saved planet and reports nothing', async () => {
    await openPage();
    await chooseCity();
    click('openNewTab');
    requests = [];
    await reopenPage();

    expect(headline()).toBe('It’s chilly in Tokyo, so you get Naboo.');
    expect(requestsFor('/v1/')).toEqual([]);
    expect(document.activeElement).toBe(document.body);
    click('openNewTab');
    expect(sent('onboarding_step')).toEqual([]);
    expect(sent('onboarding_completed')).toEqual([]);
  });

  test('reopening where the device found the place names it from the saved reading', async () => {
    await openPage({ geolocation: foundAt(AUSTIN) });
    click('chooseAutoLocation');
    await settle();
    await reopenPage();

    expect(headline()).toBe('It’s chilly in Austin, so you get Naboo.');
    click('openNewTab');
    expect(sent('onboarding_completed')[0].locationMode).toBe('auto');
  });

  test('reopening with a city whose weather never came loads it', async () => {
    backend.weather = () => ({ ok: false, status: 503 });
    await openPage();
    await chooseCity(PARIS);
    backend.weather = () => reading();
    await reopenPage();
    await settle();

    expect(headline()).toBe('It’s chilly in Paris, so you get Naboo.');
  });

  test('reopening does not put another place’s saved reading under the chosen city', async () => {
    await openPage({ geolocation: foundAt(AUSTIN) });
    click('chooseAutoLocation');
    await settle();
    // changed in the settings, with no new tab opened since
    setManualLocation(TOKYO);
    backend.weather = () => reading(90, 'Clear');
    await reopenPage();
    await settle();

    expect(headline()).toBe('It’s hot in Tokyo, so you get Tatooine.');
  });

  test('a reload on the options still reports the finish, once', async () => {
    await openPage();
    await chooseCity();
    await reopenPage();
    expect(headline()).toContain('Tokyo');
    click('openNewTab');
    expect(sent('onboarding_step')).toEqual([{ step: 4 }]);
    expect(sent('onboarding_completed')).toHaveLength(1);
    expect(sent('onboarding_completed')[0].locationMode).toBe('manual');

    await reopenPage();
    click('openNewTab');
    expect(sent('onboarding_step')).toEqual([]);
    expect(sent('onboarding_completed')).toEqual([]);
  });

  test('changing city after a reload does not report being asked for one again', async () => {
    await openPage();
    await chooseCity();
    await reopenPage();
    await chooseCity(PARIS);

    expect(headline()).toContain('Paris');
    expect(sent('onboarding_step')).not.toContainEqual({ step: 2 });
  });

  test('someone who finished before 3.0 is not reported again, on this visit or the next', async () => {
    localStorage.setItem('onboardingComplete', 'true');
    await openPage();
    for (let visit = 0; visit < 2; visit += 1) {
      await chooseCity();
      click('openNewTab');
      expect(sent('onboarding_step')).toEqual([]);
      expect(sent('onboarding_completed')).toEqual([]);
      await reopenPage();
    }
  });

  test('reopening after skipping starts from the first screen', async () => {
    await openPage({ geolocation: failsWith(2) });
    click('chooseAutoLocation');
    await settle();
    click('skipCity');
    await reopenPage();
    expect(view()).toBe('start');
  });

  test('an uncaught error on the page is reported as coming from onboarding', async () => {
    const realTrack = Moderok.track;
    await openPage();
    const tracked = createSpy();
    Moderok.track = tracked;
    try {
      const event = new Event('error');
      event.error = new TypeError('boom');
      window.dispatchEvent(event);
    } finally {
      Moderok.track = realTrack;
    }

    expect(tracked.calls).toHaveLength(1);
    expect(tracked.calls[0][0]).toBe('page_error');
    expect(tracked.calls[0][1]).toMatchObject({ page: 'onboarding', errorName: 'TypeError' });
  });
});
