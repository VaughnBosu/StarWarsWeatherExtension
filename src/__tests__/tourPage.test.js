import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  createFetchMock,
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

let tourPage = null;

const realFetch = globalThis.fetch;
const realBrowser = globalThis.browser;
const realChrome = globalThis.chrome;
const realNavigator = globalThis.navigator;

beforeAll(async () => {
  tourPage = await import('../tourPage.js');
});

beforeEach(() => {
  invalidateLocalizationCache();
  installStorageMock();
  tourPage.resetTourPageStateForTests();
  installDom(`
    <div id="tourStage" class="tour-stage"></div>
    <p id="tourVisitedStamp" hidden></p>
    <p id="tourCounter"></p>
    <h1 id="tourPlanetName"></h1>
    <p id="tourPlanetDescription"></p>
    <button id="tourPrev" type="button" data-i18n="popup_tour_prev">Prev</button>
    <button id="tourNext" type="button" data-i18n="popup_tour_next">Next</button>
    <div class="tour-time" role="group" data-i18n-aria-label="tour_time_of_day_label" aria-label="Time of day">
      <button id="tourDay" type="button" data-tour-time="day" aria-pressed="true">
        <span data-i18n="popup_tour_day">Day</span>
      </button>
      <button id="tourNight" type="button" data-tour-time="night" aria-pressed="false">
        <span data-i18n="popup_tour_night">Night</span>
      </button>
    </div>
    <button id="tourClose" type="button" data-i18n-aria-label="tour_back" aria-label="Back">Back</button>
    <span data-i18n="popup_tour_title">Tour the Galaxy</span>
    <p data-i18n="tour_keyboard_hint">Use ← → to change worlds</p>
  `);
  document.documentElement.lang = 'en';
  installNavigator(globalThis.window, { language: 'en-US' });
  globalThis.browser = {
    runtime: {
      getURL: (path) => `chrome-extension://test/${path}`
    }
  };
  delete globalThis.chrome;
});

afterEach(() => {
  teardownDom();
  invalidateLocalizationCache();
  delete globalThis.localStorage;
  if (realFetch) {
    globalThis.fetch = realFetch;
  } else {
    delete globalThis.fetch;
  }
  if (realBrowser) {
    globalThis.browser = realBrowser;
  } else {
    delete globalThis.browser;
  }
  if (realChrome) {
    globalThis.chrome = realChrome;
  } else {
    delete globalThis.chrome;
  }
  if (realNavigator) {
    globalThis.navigator = realNavigator;
  } else {
    delete globalThis.navigator;
  }
});

describe('tour page', () => {
  test('cycles planets, toggles night art, and shows visited stamp', async () => {
    markPlanetVisited('kamino');
    globalThis.fetch = createFetchMock([
      {
        json: {
          popup_tour_title: { message: 'Tour the Galaxy' },
          planet_hoth_name: { message: 'Hoth' },
          planet_hoth_description: { message: 'Ice world' },
          planet_kamino_name: { message: 'Kamino' },
          planet_kamino_description: { message: 'Ocean world' },
          passport_stamp_visited: { message: '$1 visited' }
        }
      }
    ]);

    await tourPage.refreshLocalization('en');
    tourPage.attachTourControls();
    tourPage.renderTourPlanet();

    expect(document.getElementById('tourPlanetName').textContent).toBe('Hoth');
    expect(document.getElementById('tourStage').className).toContain('hoth');
    expect(document.getElementById('tourVisitedStamp').hidden).toBe(true);

    document.getElementById('tourNext').dispatchEvent(new Event('click'));
    expect(document.getElementById('tourPlanetName').textContent).toBe('Kamino');
    expect(document.getElementById('tourStage').className).toContain('kamino');
    expect(document.getElementById('tourVisitedStamp').hidden).toBe(false);
    expect(document.getElementById('tourVisitedStamp').textContent).toBe('Kamino visited');

    expect(document.getElementById('tourCounter').textContent).toBe('2 / 13');

    document.getElementById('tourNight').dispatchEvent(new Event('click'));
    expect(document.getElementById('tourStage').className).toBe('tour-stage kaminoNight');
    expect(document.getElementById('tourNight').getAttribute('aria-pressed')).toBe('true');
    expect(document.getElementById('tourDay').getAttribute('aria-pressed')).toBe('false');

    document.getElementById('tourDay').dispatchEvent(new Event('click'));
    expect(document.getElementById('tourStage').className).toBe('tour-stage kamino');
    expect(document.getElementById('tourDay').getAttribute('aria-pressed')).toBe('true');

    // back to an unvisited world: the stamp goes away again
    document.getElementById('tourPrev').dispatchEvent(new Event('click'));
    expect(document.getElementById('tourPlanetName').textContent).toBe('Hoth');
    expect(document.getElementById('tourPlanetDescription').textContent).toBe('Ice world');
    expect(document.getElementById('tourVisitedStamp').hidden).toBe(true);
    expect(document.getElementById('tourVisitedStamp').textContent).toBe('');

    // and Prev from the first world wraps to the last
    document.getElementById('tourPrev').dispatchEvent(new Event('click'));
    expect(document.getElementById('tourCounter').textContent).toBe('13 / 13');
    expect(document.getElementById('tourStage').dataset.planet).toBe('mustafar');
  });

  describe('session reporting', () => {
    const realTrack = Moderok.track;
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const realNow = Date.now;
    let pageEvents;
    let sendMessage;

    beforeEach(() => {
      resetTelemetryForTests();
      pageEvents = [];
      Moderok.track = (name, properties) => pageEvents.push([name, properties]);
      sendMessage = createSpy(() => Promise.resolve({ ok: true }));
      globalThis.chrome = { runtime: { sendMessage } };
      globalThis.fetch = createFetchMock([{ json: {} }]);
    });

    afterEach(() => {
      Moderok.track = realTrack;
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
      Date.now = realNow;
      tourPage.resetTourPageStateForTests();
    });

    const workerEvents = () => sendMessage.calls
      .map(([message]) => message)
      .filter(({ type }) => type === 'track-event')
      .map(({ name, properties }) => [name, properties]);

    const setVisibility = (state) => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };

    const press = (id) => document.getElementById(id).dispatchEvent(new Event('click', { cancelable: true }));

    test('leaving reports how much was seen, through the worker', async () => {
      await tourPage.initialize();
      press('tourNext');
      press('tourNext');
      press('tourPrev');
      press('tourNight');
      expect(workerEvents()).toEqual([]);

      setVisibility('hidden');
      await Promise.resolve();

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

    test('the Back control hands the session over before closing, falling back to settings', async () => {
      const realSetTimeout = globalThis.window.setTimeout;
      let sentBeforeClose = null;
      const closeSpy = createSpy(() => { sentBeforeClose = workerEvents().map(([name]) => name); });
      globalThis.window.close = closeSpy;
      let fallback = null;
      globalThis.window.setTimeout = (callback) => { fallback = callback; };

      try {
        await tourPage.initialize();
        const locationSpy = { href: '' };
        Object.defineProperty(globalThis.window, 'location', { value: locationSpy, writable: true, configurable: true });
        const click = new Event('click', { cancelable: true });
        document.getElementById('tourClose').dispatchEvent(click);
        expect(click.defaultPrevented).toBe(true);

        expect(sentBeforeClose).toEqual(['tour_viewed']);
        expect(closeSpy.calls.length).toBe(1);
        // tabs opened from the popup cannot close themselves
        fallback();
        expect(locationSpy.href).toBe('chrome-extension://test/public/options.html');
      } finally {
        globalThis.window.setTimeout = realSetTimeout;
      }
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

  test('arrow left and right keys cycle planets via key and code', async () => {
    globalThis.fetch = createFetchMock([
      {
        json: {
          popup_tour_title: { message: 'Tour the Galaxy' },
          planet_hoth_name: { message: 'Hoth' },
          planet_hoth_description: { message: 'Ice world' },
          planet_kamino_name: { message: 'Kamino' },
          planet_kamino_description: { message: 'Ocean world' },
          planet_mustafar_name: { message: 'Mustafar' },
          planet_mustafar_description: { message: 'Lava world' }
        }
      }
    ]);

    await tourPage.refreshLocalization('en');
    tourPage.attachKeyboardNavigation();
    tourPage.renderTourPlanet();

    expect(document.getElementById('tourPlanetName').textContent).toBe('Hoth');

    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true })
    );
    expect(document.getElementById('tourPlanetName').textContent).toBe('Kamino');

    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', bubbles: true })
    );
    expect(document.getElementById('tourPlanetName').textContent).toBe('Hoth');

    // code-only path (some environments omit or normalize key differently)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '', code: 'ArrowRight', bubbles: true }));
    expect(document.getElementById('tourPlanetName').textContent).toBe('Kamino');

    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', bubbles: true })
    );
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', bubbles: true })
    );
    expect(document.getElementById('tourPlanetName').textContent).toBe('Mustafar');
  });

  test('refreshLocalization updates chrome strings and planet copy for Spanish', async () => {
    globalThis.fetch = createFetchMock([
      {
        json: {
          popup_tour_title: { message: 'Recorrido por la galaxia' },
          popup_tour_prev: { message: 'Anterior' },
          popup_tour_next: { message: 'Siguiente' },
          tour_back: { message: 'Atrás' },
          tour_keyboard_hint: { message: 'Usa ← → para cambiar de mundo' },
          tour_time_of_day_label: { message: 'Hora del día' },
          planet_hoth_name: { message: 'Hoth' },
          planet_hoth_description: {
            message:
              'Un mundo de nieve y hielo, rodeado de numerosas lunas y hogar de criaturas mortales como la wampa.'
          }
        }
      }
    ]);

    await tourPage.refreshLocalization('es');

    expect(document.documentElement.lang).toBe('es');
    expect(document.title).toBe('Recorrido por la galaxia');
    expect(document.querySelector('[data-i18n="popup_tour_title"]').textContent).toBe(
      'Recorrido por la galaxia'
    );
    expect(document.getElementById('tourPrev').textContent).toBe('Anterior');
    expect(document.getElementById('tourNext').textContent).toBe('Siguiente');
    expect(document.getElementById('tourClose').getAttribute('aria-label')).toBe('Atrás');
    expect(document.querySelector('[data-i18n="tour_keyboard_hint"]').textContent).toBe(
      'Usa ← → para cambiar de mundo'
    );
    expect(document.querySelector('[data-i18n-aria-label="tour_time_of_day_label"]').getAttribute('aria-label')).toBe(
      'Hora del día'
    );
    expect(document.getElementById('tourPlanetName').textContent).toBe('Hoth');
    expect(document.getElementById('tourPlanetDescription').textContent).toContain(
      'mundo de nieve y hielo'
    );
  });

  test('refreshLocalization sets zh-TW document lang and Chinese planet copy', async () => {
    globalThis.fetch = createFetchMock([
      {
        json: {
          popup_tour_title: { message: '銀河巡遊' },
          popup_tour_prev: { message: '上一顆' },
          popup_tour_next: { message: '下一顆' },
          tour_back: { message: '返回' },
          tour_keyboard_hint: { message: '使用 ← → 切換星球' },
          tour_time_of_day_label: { message: '時段' },
          planet_hoth_name: { message: '霍斯' },
          planet_hoth_description: {
            message: '冰雪覆蓋的世界，被眾多衛星環繞，也是丸帕獸等致命生物的家園。'
          }
        }
      }
    ]);

    await tourPage.refreshLocalization('zh');

    expect(document.documentElement.lang).toBe('zh-TW');
    expect(document.getElementById('tourPlanetName').textContent).toBe('霍斯');
    expect(document.getElementById('tourPlanetDescription').textContent).toContain('冰雪覆蓋');
    expect(document.getElementById('tourClose').getAttribute('aria-label')).toBe('返回');
    expect(document.querySelector('[data-i18n-aria-label="tour_time_of_day_label"]').getAttribute('aria-label')).toBe(
      '時段'
    );
  });

  test('a language change in another tab re-translates the tour; other settings do not', async () => {
    globalThis.fetch = createFetchMock([
      {
        json: {
          popup_tour_title: { message: 'Tour the Galaxy' },
          popup_tour_prev: { message: 'Prev' },
          popup_tour_next: { message: 'Next' },
          tour_back: { message: 'Back' },
          tour_keyboard_hint: { message: 'Use ← → to change worlds' },
          tour_time_of_day_label: { message: 'Time of day' },
          planet_hoth_name: { message: 'Hoth' },
          planet_hoth_description: { message: 'Ice world' }
        }
      },
      {
        json: {
          popup_tour_title: { message: 'Recorrido por la galaxia' },
          popup_tour_prev: { message: 'Anterior' },
          popup_tour_next: { message: 'Siguiente' },
          tour_back: { message: 'Atrás' },
          tour_keyboard_hint: { message: 'Usa ← → para cambiar de mundo' },
          tour_time_of_day_label: { message: 'Hora del día' },
          planet_hoth_name: { message: 'Hoth' },
          planet_hoth_description: {
            message: 'Un mundo de nieve y hielo.'
          }
        }
      }
    ]);

    await tourPage.refreshLocalization('en');
    expect(document.getElementById('tourPrev').textContent).toBe('Prev');

    tourPage.attachLanguageStorageListener();
    setPreferredLanguage('es');

    const storageEvent = new Event('storage');
    Object.defineProperty(storageEvent, 'key', { value: STORAGE_KEYS.language });
    window.dispatchEvent(storageEvent);

    // let the async storage handler finish
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(document.documentElement.lang).toBe('es');
    expect(document.getElementById('tourPrev').textContent).toBe('Anterior');
    expect(document.getElementById('tourPlanetDescription').textContent).toContain(
      'mundo de nieve y hielo'
    );
    expect(document.querySelector('[data-i18n-aria-label="tour_time_of_day_label"]').getAttribute('aria-label')).toBe(
      'Hora del día'
    );
    expect(document.getElementById('tourClose').getAttribute('aria-label')).toBe('Atrás');
    expect(document.title).toBe('Recorrido por la galaxia');

    const fetchesSoFar = globalThis.fetch.calls.length;
    const unitEvent = new Event('storage');
    Object.defineProperty(unitEvent, 'key', { value: STORAGE_KEYS.unit });
    window.dispatchEvent(unitEvent);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(globalThis.fetch.calls.length).toBe(fetchesSoFar);
  });

  test('closeTourPage attempts to close the tab', () => {
    const closeSpy = createSpy(() => {});
    globalThis.window.close = closeSpy;

    tourPage.closeTourPage();
    expect(closeSpy.calls.length).toBe(1);
  });
});
