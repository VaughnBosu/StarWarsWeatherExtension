import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  createSpy,
  installDom,
  installNavigator,
  installStorageMock,
  teardownDom
} from './testUtils.js';
import { invalidateLocalizationCache } from '../i18n.js';
import { Moderok } from '../vendor/moderok.js';
import { resetTelemetryForTests } from '../telemetry.js';
import { markPlanetVisited, setPreferredLanguage, STORAGE_KEYS } from '../storage.js';

globalThis.__SWW_SKIP_INIT__ = true;

// the real page and strings, so a renamed id or key fails here
const ROOT = join(import.meta.dir, '..', '..');
const PAGE = readFileSync(join(ROOT, 'public', 'tour.html'), 'utf8')
  .match(/<body[^>]*>([\s\S]*)<\/body>/)[1].replace(/<script[\s\S]*?<\/script>/g, '');
const [english, spanish, chinese] = ['en', 'es', 'zh_TW'].map((locale) =>
  JSON.parse(readFileSync(join(ROOT, '_locales', locale, 'messages.json'), 'utf8')));

const realFetch = globalThis.fetch;
const realBrowser = globalThis.browser;
const realChrome = globalThis.chrome;
const realNavigator = globalThis.navigator;
const realTrack = Moderok.track;

let tourPage = null;
let pageEvents;
let afterClosing;

const byId = (id) => document.getElementById(id);
const planet = () => byId('tourStage').dataset.planet;
const press = (id) => byId(id).dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeAll(async () => {
  tourPage = await import('../tourPage.js');
});

beforeEach(() => {
  invalidateLocalizationCache();
  installStorageMock();
  resetTelemetryForTests();
  tourPage.resetTourPageStateForTests();
  installDom(PAGE);
  // Back checks a moment later whether the tab closed; run by hand, so no check outlives its test
  window.setTimeout = (callback) => { afterClosing = callback; };
  installNavigator(globalThis.window, { language: 'en-US' });
  globalThis.browser = { runtime: { getURL: (path) => `chrome-extension://test/${path}` } };
  delete globalThis.chrome;
  globalThis.fetch = async (url) => {
    const [, locale] = String(url).match(/^chrome-extension:\/\/test\/_locales\/(\w+)\/messages\.json$/);
    return { ok: true, status: 200, json: async () => ({ en: english, es: spanish, zh_TW: chinese })[locale] };
  };
  pageEvents = [];
  Moderok.track = (name, properties) => pageEvents.push([name, properties]);
});

afterEach(() => {
  tourPage.resetTourPageStateForTests();
  Moderok.track = realTrack;
  teardownDom();
  invalidateLocalizationCache();
  delete globalThis.localStorage;
  Object.entries({ fetch: realFetch, browser: realBrowser, chrome: realChrome, navigator: realNavigator })
    .forEach(([name, value]) => {
      if (value) {
        globalThis[name] = value;
      } else {
        delete globalThis[name];
      }
    });
});

describe('tour page', () => {
  test('loading the page starts the tour', async () => {
    globalThis.__SWW_SKIP_INIT__ = false;
    try {
      // a new query makes a fresh copy of the module, which runs its page start-up
      await import(`../tourPage.js?startup=${crypto.randomUUID()}`);
      await settled();
      expect(byId('tourPlanetName').textContent).toBe('Hoth');
      expect(pageEvents).toEqual([['tour_opened', undefined]]);
    } finally {
      globalThis.__SWW_SKIP_INIT__ = true;
      // ends the session, and with it that copy's keep-awake timer
      press('tourClose');
    }
  });

  test.each([
    ['en', 'en', english],
    ['es', 'es', spanish],
    ['zh', 'zh-TW', chinese]
  ])('opens on the first world in the chosen language (%s)', async (language, documentLang, messages) => {
    setPreferredLanguage(language);
    await tourPage.initialize();

    expect(document.documentElement.lang).toBe(documentLang);
    expect(document.title).toBe(messages.popup_tour_title.message);
    expect(byId('tourPlanetName').textContent).toBe(messages.planet_hoth_name.message);
    expect(byId('tourPlanetDescription').textContent).toBe(messages.planet_hoth_description.message);
    expect(byId('tourPrev').textContent).toBe(messages.popup_tour_prev.message);
    expect(byId('tourNext').textContent).toBe(messages.popup_tour_next.message);
    expect(byId('tourDay').textContent.trim()).toBe(messages.popup_tour_day.message);
    expect(byId('tourNight').textContent.trim()).toBe(messages.popup_tour_night.message);
    expect(byId('tourClose').getAttribute('aria-label')).toBe(messages.tour_back.message);
    expect(document.querySelector('.tour-time').getAttribute('aria-label')).toBe(messages.tour_time_of_day_label.message);
    expect(byId('tourStage').className).toBe('tour-stage hoth');
    expect(byId('tourCounter').textContent).toBe('1 / 13');
  });

  test('Next and Prev step through the worlds and wrap around', async () => {
    await tourPage.initialize();

    press('tourNext');
    expect(byId('tourPlanetName').textContent).toBe('Kamino');
    expect(byId('tourPlanetDescription').textContent).toBe(english.planet_kamino_description.message);
    expect(byId('tourStage').className).toBe('tour-stage kamino');
    expect(byId('tourCounter').textContent).toBe('2 / 13');

    press('tourPrev');
    expect(byId('tourPlanetName').textContent).toBe('Hoth');
    press('tourPrev');
    expect(byId('tourPlanetName').textContent).toBe('Mustafar');
    expect(byId('tourCounter').textContent).toBe('13 / 13');
    press('tourNext');
    expect(byId('tourPlanetName').textContent).toBe('Hoth');
  });

  test('the Day and Night buttons switch the artwork and stay in effect on the next world', async () => {
    await tourPage.initialize();
    const pressed = () => ['tourDay', 'tourNight'].map((id) => byId(id).getAttribute('aria-pressed'));
    expect(pressed()).toEqual(['true', 'false']);

    press('tourNight');
    expect(byId('tourStage').className).toBe('tour-stage hothNight');
    expect(pressed()).toEqual(['false', 'true']);

    press('tourNext');
    expect(byId('tourStage').className).toBe('tour-stage kaminoNight');

    press('tourDay');
    expect(byId('tourStage').className).toBe('tour-stage kamino');
    expect(pressed()).toEqual(['true', 'false']);
  });

  test('only a world the weather has sent the user to carries the visited stamp', async () => {
    setPreferredLanguage('es');
    markPlanetVisited('kamino');
    await tourPage.initialize();
    const stamp = byId('tourVisitedStamp');
    expect(stamp.hidden).toBe(true);

    press('tourNext');
    expect(stamp.hidden).toBe(false);
    expect(stamp.textContent).toBe('Kamino visitado');

    press('tourNext');
    expect(stamp.hidden).toBe(true);
    expect(stamp.textContent).toBe('');
  });

  test('a language change in another tab re-translates the tour where it is; other settings do not', async () => {
    await tourPage.initialize();
    press('tourNext');
    setPreferredLanguage('es');
    const changeElsewhere = async (key) => {
      const event = new Event('storage');
      Object.defineProperty(event, 'key', { value: key });
      window.dispatchEvent(event);
      await settled();
    };

    await changeElsewhere(STORAGE_KEYS.unit);
    expect(byId('tourNext').textContent).toBe('Next');

    await changeElsewhere(STORAGE_KEYS.language);
    expect(document.documentElement.lang).toBe('es');
    expect(document.title).toBe('Recorrido por la galaxia');
    expect(byId('tourNext').textContent).toBe('Siguiente');
    expect(planet()).toBe('kamino');
    expect(byId('tourPlanetDescription').textContent).toBe(spanish.planet_kamino_description.message);
  });
});

describe('tour keyboard shortcuts', () => {
  beforeEach(() => tourPage.initialize());

  const timeOfDay = () => byId('tourStage').dataset.timeOfDay;

  function pressKey(init) {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    document.dispatchEvent(event);
    return event;
  }

  test('the arrows step through the worlds, and the page does not scroll with them', () => {
    const right = pressKey({ key: 'ArrowRight', code: 'ArrowRight' });
    expect(planet()).toBe('kamino');
    expect(right.defaultPrevented).toBe(true);

    const left = pressKey({ key: 'ArrowLeft', code: 'ArrowLeft' });
    expect(planet()).toBe('hoth');
    expect(left.defaultPrevented).toBe(true);
  });

  test.each([
    ['n and d', { key: 'n', code: 'KeyN' }, { key: 'd', code: 'KeyD' }],
    ['capital N and D', { key: 'N', code: 'KeyN', shiftKey: true }, { key: 'D', code: 'KeyD', shiftKey: true }],
    ['the same keys on a Cyrillic layout', { key: 'т', code: 'KeyN' }, { key: 'в', code: 'KeyD' }],
    // Dvorak: the letters sit on other physical keys
    ['the same letters on a Dvorak layout', { key: 'n', code: 'KeyL' }, { key: 'd', code: 'KeyH' }]
  ])('%s switch between night and day', (_, night, day) => {
    pressKey(night);
    expect(timeOfDay()).toBe('night');
    pressKey(day);
    expect(timeOfDay()).toBe('day');
  });

  // Back, bookmark, new window and text selection
  test.each([
    ['Alt+Left', { key: 'ArrowLeft', code: 'ArrowLeft', altKey: true }],
    ['Cmd+Left', { key: 'ArrowLeft', code: 'ArrowLeft', metaKey: true }],
    ['Ctrl+Right', { key: 'ArrowRight', code: 'ArrowRight', ctrlKey: true }],
    ['Shift+Right', { key: 'ArrowRight', code: 'ArrowRight', shiftKey: true }],
    ['Shift+Left', { key: 'ArrowLeft', code: 'ArrowLeft', shiftKey: true }],
    ['Cmd+N', { key: 'n', code: 'KeyN', metaKey: true }],
    ['Ctrl+N', { key: 'n', code: 'KeyN', ctrlKey: true }],
    ['any other key', { key: 'x', code: 'KeyX' }]
  ])('%s is left to the browser', (_, init) => {
    expect(pressKey(init).defaultPrevented).toBe(false);
    expect(planet()).toBe('hoth');
    expect(timeOfDay()).toBe('day');
  });

  test.each([
    ['Cmd+D', { metaKey: true }],
    ['Ctrl+D', { ctrlKey: true }]
  ])('%s bookmarks the page without turning night into day', (_, modifier) => {
    press('tourNight');
    pressKey({ key: 'd', code: 'KeyD', ...modifier });
    expect(timeOfDay()).toBe('night');
  });
});

describe('tour session reporting', () => {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const realNow = Date.now;
  let sendMessage;

  beforeEach(() => {
    sendMessage = createSpy(() => Promise.resolve({ ok: true }));
    globalThis.chrome = { runtime: { sendMessage } };
  });

  afterEach(() => {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    Date.now = realNow;
  });

  const workerEvents = () => sendMessage.calls
    .map(([message]) => message)
    .filter(({ type }) => type === 'track-event')
    .map(({ name, properties }) => [name, properties]);

  const setVisibility = (state) => {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  };

  test('leaving reports how much was seen, through the worker', async () => {
    await tourPage.initialize();
    press('tourNext');
    press('tourNext');
    press('tourPrev');
    press('tourNight');
    expect(workerEvents()).toEqual([]);

    setVisibility('hidden');
    await settled();

    expect(workerEvents()).toEqual([
      ['tour_viewed', { planetsViewed: 3, totalPlanets: 13, timeOfDay: 'night' }]
    ]);
    // the page's own SDK must not send a second copy
    expect(pageEvents).toEqual([['tour_opened', undefined]]);
  });

  test('switching tabs, coming back and then leaving is still one session', async () => {
    await tourPage.initialize();
    setVisibility('hidden');
    setVisibility('visible');
    press('tourNext');
    press('tourClose');
    setVisibility('hidden');

    expect(workerEvents().map(([name]) => name)).toEqual(['tour_viewed']);
  });

  test('becoming visible does not end the session', async () => {
    await tourPage.initialize();
    setVisibility('visible');
    expect(workerEvents()).toEqual([]);
  });

  test('the summary is sent from the page when there is no worker', async () => {
    delete globalThis.chrome;
    await tourPage.initialize();
    setVisibility('hidden');
    expect(pageEvents.map(([name]) => name)).toEqual(['tour_opened', 'tour_viewed']);
  });

  test('the worker is kept awake until the summary is sent', async () => {
    const timers = new Map();
    globalThis.setInterval = (callback, ms) => {
      timers.set('ping', { callback, ms });
      return 'ping';
    };
    globalThis.clearInterval = (id) => timers.delete(id);

    await tourPage.initialize();
    const wakes = () => sendMessage.calls.filter(([message]) => message.type === 'wake').length;
    expect(wakes()).toBe(1);
    const { callback, ms } = timers.get('ping');
    const later = realNow() + ms;
    Date.now = () => later;
    callback();
    expect(wakes()).toBe(2);
    // an idle worker is stopped after 30 seconds
    expect(ms).toBeLessThan(30000);

    setVisibility('hidden');
    expect(timers.size).toBe(0);
  });

  describe('the Back control', () => {
    let location;
    let sentBeforeClose;

    async function goBack({ closes }) {
      window.close = () => {
        sentBeforeClose = workerEvents().map(([name]) => name);
        Object.defineProperty(window, 'closed', { value: closes, configurable: true });
      };
      await tourPage.initialize();
      location = { href: 'chrome-extension://test/public/tour.html' };
      Object.defineProperty(window, 'location', { value: location, configurable: true });
      press('tourClose');
      afterClosing();
    }

    test('hands the session over before closing the tab', async () => {
      await goBack({ closes: true });
      expect(sentBeforeClose).toEqual(['tour_viewed']);
      expect(location.href).toBe('chrome-extension://test/public/tour.html');
    });

    // tabs opened from the popup cannot close themselves
    test('goes to the settings page when the tab does not close', async () => {
      await goBack({ closes: false });
      expect(location.href).toBe('chrome-extension://test/public/options.html');
    });
  });

  test('uncaught errors are reported under the tour page name', async () => {
    await tourPage.initialize();
    const event = new Event('unhandledrejection');
    event.reason = new TypeError('secret');
    event.reason.stack = '';
    window.dispatchEvent(event);
    expect(pageEvents.filter(([name]) => name === 'page_error')).toEqual([
      ['page_error', { page: 'tour', kind: 'unhandledrejection', errorName: 'TypeError', source: '' }]
    ]);
  });
});
