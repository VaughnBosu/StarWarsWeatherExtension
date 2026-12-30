import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import {
  createSpy,
  installDom,
  installNavigator,
  installStorageMock,
  setReducedMotion,
  teardownDom
} from './testUtils.js';
import { invalidateLocalizationCache } from '../i18n.js';
import { resetTelemetryForTests } from '../telemetry.js';
import { Moderok } from '../vendor/moderok.js';

const PUBLIC = join(import.meta.dir, '..', '..', 'public');
const POPUP = 'popup.html';
const SETTINGS = 'options.html';

// the real pages and strings, so a renamed id, value or key fails here
const BODIES = Object.fromEntries([POPUP, SETTINGS].map((page) => [
  page,
  readFileSync(join(PUBLIC, page), 'utf8').match(/<body[^>]*>([\s\S]*)<\/body>/)[1]
]));
const [EN, ES, ZH] = ['en', 'es', 'zh_TW'].map((locale) => (
  JSON.parse(readFileSync(join(PUBLIC, '..', '_locales', locale, 'messages.json'), 'utf8'))
));
const LOCALES = { en: EN, es: ES, zh_TW: ZH };

const PARIS = { name: 'Paris', state: '', country: 'FR', lat: 48.8566, lon: 2.3522 };
const AUSTIN = { name: 'Austin', state: 'Texas', country: 'US', lat: 30.2672, lon: -97.7431 };
const SAVED_PARIS = JSON.stringify({ ...PARIS, displayName: 'Paris, FR' });
const SAVED_PIN = JSON.stringify([{ title: 'Saved', url: 'https://saved.example/' }]);

const REPLACED_GLOBALS = ['fetch', 'browser', 'chrome', 'navigator', 'BACKEND_BASE_URL', '__SWW_SKIP_INIT__'];
const realGlobals = REPLACED_GLOBALS.map((name) => [name, globalThis[name]]);
const realTrack = Moderok.track;
const realConsoleError = console.error;

let pageLoads = 0;
let pageErrors;
let answerSearch;
let searches;
let sendMessage;
let granted;
let permissions;

const byId = (id) => document.getElementById(id);

/** Lets the page finish what it is doing. */
async function settled() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  // happy-dom turns an error in a listener into this event instead of letting it fail the test
  expect(pageErrors).toEqual([]);
}

// the attribute, as happy-dom's element.style goes stale once a property has been cleared
const isShown = (element) => !element.hidden && !/display:\s*none/.test(element.getAttribute('style') ?? '');

const cityBox = () => byId('manualLocationInput');
const cityStatus = () => byId('manualLocationResults').textContent;
const cityOptions = () => [...document.querySelectorAll('#manualLocationResults button')];
const historyOption = () => byId('historySuggestionsOption');
const extrasOption = () => byId('showExtrasInHyperspace').closest('label');
// ids and counts rather than elements in assertions: a failure would print the whole page
const focusedId = () => document.activeElement.id;
const hintCount = () => document.querySelectorAll('.permission-hint').length;
const hintAfter = (id) => byId(id).closest('label').nextElementSibling;

/** The analytics events handed to the background worker, as the popup closes on losing focus. */
const events = () => sendMessage.calls
  .filter(([message]) => message.type === 'track-event')
  .map(([{ name, properties }]) => [name, properties]);

function loadPage(page = POPUP, hash = '') {
  installDom(BODIES[page]);
  window.happyDOM.setURL(`https://extension.test/public/${page}${hash}`);
  window.addEventListener('error', (event) => pageErrors.push(event.error?.message));
  // following a link would have happy-dom fetch it
  document.addEventListener('click', (event) => {
    if (event.target.closest('a')) {
      event.preventDefault();
    }
  });
}

/** Runs the page script the way the browser does, with module state of its own. */
async function startPage() {
  invalidateLocalizationCache();
  globalThis.__SWW_SKIP_INIT__ = false;
  pageLoads += 1;
  await import(`../popup.js?page-${pageLoads}`);
  document.dispatchEvent(new Event('DOMContentLoaded'));
  await settled();
}

async function openPage(page, hash) {
  loadPage(page, hash);
  await startPage();
}

async function press(target) {
  (typeof target === 'string' ? document.querySelector(target) : target).click();
  await settled();
}

async function searchCity(name) {
  cityBox().value = name;
  await press('#manualLocationSearch');
}

function reportLocationPermission(query) {
  installNavigator(null, { language: 'en-US', permissions: { query } });
}

beforeEach(() => {
  installStorageMock();
  installDom();
  resetTelemetryForTests();
  installNavigator(null, { language: 'en-US' });

  pageErrors = [];
  searches = [];
  answerSearch = async () => ({ locations: [] });
  // an address per test, as backend-client.js shares a request still under way with whoever asks next
  globalThis.BACKEND_BASE_URL = `https://weather-${pageLoads}.example.test`;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const locale = /^\/_locales\/(\w+)\/messages\.json$/.exec(url.pathname)?.[1];
    if (locale) {
      return { ok: true, status: 200, json: async () => LOCALES[locale] };
    }

    searches.push(url.searchParams.get('q'));
    const answer = await answerSearch(url.searchParams.get('q'));
    return { ok: answer !== null, status: answer === null ? 500 : 200, json: async () => answer };
  };

  granted = new Set();
  permissions = {
    contains: async ({ permissions: names }) => names.every((name) => granted.has(name)),
    request: createSpy(async ({ permissions: names }) => {
      names.forEach((name) => granted.add(name));
      return true;
    }),
    remove: async ({ permissions: names }) => {
      names.forEach((name) => granted.delete(name));
      return true;
    }
  };
  sendMessage = createSpy(async () => ({ ok: true }));
  delete globalThis.browser;
  globalThis.chrome = {
    permissions,
    runtime: { getURL: (path) => `chrome-extension://test/${path}`, sendMessage }
  };
});

afterEach(() => {
  teardownDom();
  invalidateLocalizationCache();
  delete globalThis.localStorage;
  realGlobals.forEach(([name, value]) => {
    if (value === undefined) {
      delete globalThis[name];
    } else {
      globalThis[name] = value;
    }
  });
  Moderok.track = realTrack;
  console.error = realConsoleError;
});

describe('opening the page', () => {
  function shownSettings() {
    const chosen = (name) => [...document.querySelectorAll(`input[name="${name}"]`)]
      .filter((radio) => radio.checked)
      .map((radio) => radio.value);
    return {
      unit: chosen('temp'),
      language: chosen('lang'),
      search: byId('showSearchBar').checked,
      shortcuts: byId('showShortcuts').checked,
      googleApps: byId('showGoogleApps').checked,
      hyperspace: byId('showHyperspace').checked,
      city: cityBox().value
    };
  }

  test.each([POPUP, SETTINGS])('%s shows a new user the defaults, and takes focus nowhere', async (page) => {
    await openPage(page);

    expect(shownSettings()).toEqual({
      unit: ['fahrenheit'],
      language: ['English'],
      search: false,
      shortcuts: false,
      googleApps: true,
      hyperspace: true,
      city: ''
    });
    expect(cityStatus()).toBe('Using your location.');
    expect(document.activeElement.matches('input, button, a')).toBe(false);
    expect(permissions.request.calls).toEqual([]);
  });

  test.each([POPUP, SETTINGS])('%s shows every stored setting on its control', async (page) => {
    installStorageMock({
      unit: 'celsius',
      language: 'zh',
      showSearchBar: 'true',
      showShortcuts: 'true',
      showGoogleApps: 'false',
      showHyperspace: 'false',
      manualLocation: SAVED_PARIS
    });
    await openPage(page);

    expect(shownSettings()).toEqual({
      unit: ['celsius'],
      language: ['Chinese'],
      search: true,
      shortcuts: true,
      googleApps: false,
      hyperspace: false,
      city: 'Paris, FR'
    });
    // the city is in the box, so there is nothing to add below it
    expect(cityStatus()).toBe('');
  });

  test.each([
    [POPUP, 'es', 'Spanish', 'es', ES],
    [SETTINGS, 'zh', 'Chinese', 'zh-TW', ZH]
  ])('%s is in the stored language %s', async (page, language, radio, tag, messages) => {
    installStorageMock({ language });
    await openPage(page);

    const texts = [...document.querySelectorAll('[data-i18n]')];
    expect(texts.map((element) => element.textContent))
      .toEqual(texts.map((element) => messages[element.dataset.i18n].message));
    expect(cityBox().placeholder).toBe(messages.popup_manual_location_placeholder.message);
    expect(document.querySelector('[value="celsius"]').getAttribute('aria-label')).toBe(messages.units_celsius_label.message);
    expect(document.querySelector(`[value="${radio}"]`).checked).toBe(true);
    expect(document.title).toBe(messages.popup_title.message);
    expect(document.documentElement.lang).toBe(tag);
  });

  test('with reduced motion the animation shows as off, without that being stored', async () => {
    loadPage();
    setReducedMotion(true);
    await startPage();

    expect(byId('showHyperspace').checked).toBe(false);
    expect(localStorage.getItem('showHyperspace')).toBeNull();
  });

  test.each([
    [POPUP, 'the last reading', { 'sww.lastKnownWeather': JSON.stringify({ planetClass: 'naboo' }) }, 'naboo'],
    [SETTINGS, 'no reading', {}, 'coruscantNight']
  ])('%s takes its picture and colours from %s', async (page, _label, stored, scene) => {
    installStorageMock(stored);
    await openPage(page);

    expect(document.documentElement.dataset.scene).toBe(scene);
    expect(byId('planetPicture').dataset.picture).toBe(scene);
    expect(byId('planetPicture').getAttribute('src')).toBe(`/public/assets/${scene}.webp`);
    expect(existsSync(join(PUBLIC, 'assets', `${scene}.webp`))).toBe(true);
  });

  const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';
  const CHROME = 'Mozilla/5.0 Chrome/140.0 Safari/537.36';
  const FIREFOX_STORE = 'https://addons.mozilla.org/firefox/addon/star-wars-weather/';
  const CHROME_STORE = 'https://chrome.google.com/webstore/detail/star-wars-weather/hjphhbgleggdljkdlmlblbamlnkmdgag';

  test.each([
    [POPUP, 'Firefox', FIREFOX, FIREFOX_STORE],
    [SETTINGS, 'Firefox', FIREFOX, FIREFOX_STORE],
    [POPUP, 'Chrome', CHROME, CHROME_STORE],
    [SETTINGS, 'Chrome', CHROME, CHROME_STORE]
  ])('the rating link on %s in %s goes to its own store', async (page, _browser, userAgent, href) => {
    installNavigator(null, { language: 'en-US', userAgent });
    await openPage(page);
    expect(byId('rateLink').href).toBe(href);
  });

  test.each([
    ['#location', 'manualLocationInput'],
    ['#pinnedLinks', 'pinnedLinkUrl']
  ])('arriving at %s leaves its box in view and ready to type in', async (hash, inputId) => {
    loadPage(SETTINGS, hash);
    const input = byId(inputId);
    input.scrollIntoView = createSpy();
    await startPage();

    expect(focusedId()).toBe(inputId);
    expect(input.scrollIntoView.calls).toHaveLength(1);
  });

  test.each([
    [POPUP, 'popup'],
    [SETTINGS, 'settings']
  ])('uncaught errors on %s are reported under the name %s', async (page, name) => {
    Moderok.track = createSpy();
    await openPage(page);

    const event = new Event('unhandledrejection');
    event.reason = new TypeError('secret city');
    event.reason.stack = '';
    window.dispatchEvent(event);

    expect(Moderok.track.calls).toEqual([
      ['page_error', { page: name, kind: 'unhandledrejection', errorName: 'TypeError', source: '' }]
    ]);
  });
});

describe('changing a setting', () => {
  const CHANGES = [
    ['searchBar', 'showSearchBar', [['#showSearchBar', true], ['#showSearchBar', false]]],
    ['shortcuts', 'showShortcuts', [['#showShortcuts', true], ['#showShortcuts', false]]],
    ['googleApps', 'showGoogleApps', [['#showGoogleApps', false], ['#showGoogleApps', true]]],
    ['hyperspace', 'showHyperspace', [['#showHyperspace', false], ['#showHyperspace', true]]],
    ['extrasInHyperspace', 'showExtrasInHyperspace', [['#showExtrasInHyperspace', true], ['#showExtrasInHyperspace', false]]],
    ['unit', 'unit', [['[value="celsius"]', 'celsius'], ['[value="fahrenheit"]', 'fahrenheit']]],
    ['language', 'language', [['[value="Spanish"]', 'es'], ['[value="Chinese"]', 'zh'], ['[value="English"]', 'en']]]
  ];

  test.each([
    ...CHANGES.map((change) => [POPUP, 'popup', ...change]),
    ...CHANGES.map((change) => [SETTINGS, 'settings', ...change])
  ])('%s stores and reports as %s: %s', async (page, surface, setting, key, steps) => {
    // a pin makes the extras option available
    installStorageMock({ 'sww.pinnedLinks': SAVED_PIN });
    await openPage(page);

    for (const [selector, value] of steps) {
      sendMessage.calls.length = 0;
      await press(selector);
      expect(localStorage.getItem(key)).toBe(String(value));
      expect(events()).toEqual([
        ['setting_changed', { setting, [typeof value === 'boolean' ? 'enabled' : 'value']: value, surface }]
      ]);
    }
  });

  // the cached reading has its unit and language baked in
  test.each(['[value="celsius"]', '[value="Spanish"]'])('%s drops the cached reading', async (selector) => {
    installStorageMock({ 'sww.cache': '{"planet":"old"}' });
    await openPage();
    await press(selector);
    expect(localStorage.getItem('sww.cache')).toBeNull();
  });

  test('a new language translates the whole page at once', async () => {
    installStorageMock({ 'sww.pinnedLinks': SAVED_PIN });
    await openPage(SETTINGS);
    await press('[value="Spanish"]');

    expect(document.querySelector('h1').textContent).toBe(ES.explore_menu_settings.message);
    expect(document.documentElement.lang).toBe('es');
    expect(cityStatus()).toBe(ES.popup_manual_location_auto.message);
    expect(document.querySelector('#pinnedLinksList button').textContent).toBe(ES.popup_pinned_remove.message);
  });
});

describe('extras during the animation', () => {
  const extras = () => byId('showExtrasInHyperspace');

  test.each([
    ['nothing', false, {}],
    ['the search bar', true, { showSearchBar: 'true' }],
    ['shortcuts', true, { showShortcuts: 'true' }],
    ['pinned links', true, { 'sww.pinnedLinks': SAVED_PIN }]
  ])('with %s to show, the option being offered is %p', async (_label, offered, stored) => {
    installStorageMock({ ...stored, showExtrasInHyperspace: 'true' });
    await openPage();

    expect(isShown(extrasOption())).toBe(offered);
    expect(extras().disabled).toBe(!offered);
    // a choice with nothing left to show does not come back by itself later
    expect(extras().checked).toBe(offered);
    expect(localStorage.getItem('showExtrasInHyperspace')).toBe(String(offered));
  });

  test.each(['#showSearchBar', '#showShortcuts'])('follows %s as it is switched', async (selector) => {
    await openPage();
    expect(isShown(extrasOption())).toBe(false);
    await press(selector);
    expect(isShown(extrasOption())).toBe(true);
    await press(selector);
    expect(isShown(extrasOption())).toBe(false);
  });

  test('turning the animation off hides the option but keeps its value', async () => {
    installStorageMock({ showSearchBar: 'true', showExtrasInHyperspace: 'true' });
    await openPage();

    await press('#showHyperspace');
    expect(isShown(extrasOption())).toBe(false);
    expect(extras().disabled).toBe(true);
    expect(localStorage.getItem('showExtrasInHyperspace')).toBe('true');

    await press('#showHyperspace');
    expect(isShown(extrasOption())).toBe(true);
    expect(extras().disabled).toBe(false);
    expect(extras().checked).toBe(true);
  });

  test('follows the last pinned link being removed and a new one added', async () => {
    const pinStatus = () => byId('pinnedLinksStatus').textContent;
    installStorageMock({ 'sww.pinnedLinks': SAVED_PIN });
    await openPage(SETTINGS);
    expect(isShown(extrasOption())).toBe(true);

    await press('#pinnedLinksList button');
    expect(pinStatus()).toBe('Saved removed.');
    expect(isShown(extrasOption())).toBe(false);

    byId('pinnedLinkUrl').value = 'new.example';
    await press('#pinnedLinksForm button');
    expect(pinStatus()).toBe('new.example added.');
    expect(isShown(extrasOption())).toBe(true);
  });
});

describe('settings that need a permission', () => {
  test('only switching shortcuts on asks, and only for topSites', async () => {
    await openPage();
    await press('#showSearchBar');
    await press('#showGoogleApps');
    expect(permissions.request.calls).toEqual([]);

    await press('#showShortcuts');
    expect(permissions.request.calls).toEqual([[{ permissions: ['topSites'] }]]);
    await press('#showShortcuts');
    expect(permissions.request.calls).toHaveLength(1);
  });

  // the browser refuses a request that no longer has a click behind it
  test.each(['showShortcuts', 'showHistorySuggestions'])('%s asks at once, before anything is awaited', async (id) => {
    installStorageMock({ showSearchBar: 'true' });
    await openPage();
    byId(id).click();
    expect(permissions.request.calls).toHaveLength(1);
    await settled();
  });

  test.each([
    ['showShortcuts', 'topSites', 'a refusal', async () => false],
    ['showShortcuts', 'topSites', 'an error', async () => { throw new Error('denied'); }],
    ['showHistorySuggestions', 'history', 'a refusal', async () => false],
    ['showHistorySuggestions', 'history', 'an error', async () => { throw new Error('denied'); }]
  ])('%s stays off, with a hint, when asking for %s ends in %s', async (id, permission, _label, respond) => {
    installStorageMock({ showSearchBar: 'true', language: 'es' });
    const allow = permissions.request;
    permissions.request = respond;
    await openPage();
    await press(`#${id}`);

    expect(byId(id).checked).toBe(false);
    expect(localStorage.getItem('showShortcuts')).toBeNull();
    expect(localStorage.getItem('showSearchBar')).toBe('true');
    expect(hintAfter(id).textContent).toBe(ES.onboarding_sites_refused.message);
    // read out, as nothing else says why the switch went back
    expect(hintAfter(id).getAttribute('role')).toBe('status');
    expect(events()).toEqual([['permission_refused', { permission, surface: 'popup' }]]);

    permissions.request = allow;
    await press(`#${id}`);
    expect(byId(id).checked).toBe(true);
    expect(hintCount()).toBe(0);
  });
});

describe('history suggestions', () => {
  test.each([
    // search bar, history access, shown, checked
    ['true', true, true, true],
    ['true', false, true, false],
    // access can be given back even with the search bar off
    ['false', true, true, true],
    ['false', false, false, false]
  ])('with search %s and access %p: shown %p, checked %p', async (search, access, shown, checked) => {
    installStorageMock({ showSearchBar: search });
    if (access) {
      granted.add('history');
    }
    await openPage();

    expect(isShown(historyOption())).toBe(shown);
    expect(byId('showHistorySuggestions').checked).toBe(checked);
    expect(permissions.request.calls).toEqual([]);
  });

  test('stays unchecked when the browser cannot say', async () => {
    installStorageMock({ showSearchBar: 'true' });
    permissions.contains = () => { throw new Error('unavailable'); };
    await openPage();

    expect(isShown(historyOption())).toBe(true);
    expect(byId('showHistorySuggestions').checked).toBe(false);
  });

  test('follows the search bar toggle', async () => {
    await openPage();
    await press('#showSearchBar');
    expect(isShown(historyOption())).toBe(true);
    await press('#showSearchBar');
    expect(isShown(historyOption())).toBe(false);
  });

  test('checking asks for history alone, and unchecking gives it back', async () => {
    installStorageMock({ showSearchBar: 'true' });
    granted.add('topSites');
    await openPage(SETTINGS);
    const storedBefore = [...localStorage._store.keys()];

    await press('#showHistorySuggestions');
    expect(permissions.request.calls).toEqual([[{ permissions: ['history'] }]]);
    expect(byId('showHistorySuggestions').checked).toBe(true);

    await press('#showHistorySuggestions');
    expect([...granted]).toEqual(['topSites']);
    expect(byId('showHistorySuggestions').checked).toBe(false);
    expect(isShown(historyOption())).toBe(true);

    expect(events()).toEqual([
      ['setting_changed', { setting: 'historySuggestions', enabled: true, surface: 'settings' }],
      ['setting_changed', { setting: 'historySuggestions', enabled: false, surface: 'settings' }]
    ]);
    // the permission is the setting, so nothing but the analytics record is written beside it
    expect([...localStorage._store.keys()].filter((key) => key !== 'sww.telemetry')).toEqual(storedBefore);
  });

  test('giving access back with the search bar off hides the option and keeps keyboard focus next to it', async () => {
    granted.add('history');
    await openPage();
    byId('showHistorySuggestions').focus();
    await press('#showHistorySuggestions');

    expect(granted.size).toBe(0);
    expect(isShown(historyOption())).toBe(false);
    expect(focusedId()).toBe('showSearchBar');
  });

  test('stays checked, with no hint or report, when the browser keeps the access', async () => {
    granted.add('history');
    permissions.remove = async () => false;
    await openPage();
    await press('#showHistorySuggestions');

    expect(byId('showHistorySuggestions').checked).toBe(true);
    expect(hintCount()).toBe(0);
    expect(events()).toEqual([]);
  });
});

describe('searching for a city', () => {
  test('lists the matches, and choosing one saves it as the location', async () => {
    installStorageMock({ 'sww.cache': '{"planet":"old"}' });
    answerSearch = async () => ({ locations: [AUSTIN, PARIS] });
    await openPage();

    await searchCity(' Austin ');
    expect(searches).toEqual(['Austin']);
    expect(cityOptions().map((option) => option.textContent)).toEqual(['Austin, TX', 'Paris, FR']);
    expect(localStorage.getItem('manualLocation')).toBeNull();

    await press(cityOptions()[0]);
    expect(JSON.parse(localStorage.getItem('manualLocation'))).toEqual({ ...AUSTIN, displayName: 'Austin, TX' });
    // the cached reading belongs to the previous place
    expect(localStorage.getItem('sww.cache')).toBeNull();
    expect(cityBox().value).toBe('Austin, TX');
    expect(cityStatus()).toBe('');
    expect(isShown(byId('manualLocationClear'))).toBe(true);
    // the pressed option is gone, so the keyboard goes back to the box
    expect(focusedId()).toBe('manualLocationInput');
  });

  test('says, also to screen readers, that it is searching until the answer comes', async () => {
    installStorageMock({ language: 'es' });
    let answer;
    answerSearch = () => new Promise((resolve) => { answer = resolve; });
    await openPage();
    await searchCity('Paris');
    expect(cityStatus()).toBe(ES.popup_manual_location_searching.message);
    expect(byId('manualLocationResults').getAttribute('aria-live')).toBe('polite');

    answer({ locations: [PARIS] });
    await settled();
    expect(cityStatus()).toBe('Paris, FR');
  });

  describe('while an earlier search is still under way', () => {
    const FOUND_PARIS = { locations: [PARIS] };
    let answers;

    beforeEach(() => {
      answers = {};
      answerSearch = (query) => new Promise((resolve) => { answers[query] = resolve; });
    });

    async function answer(query, result) {
      answers[query](result);
      await settled();
    }

    test.each([
      ['matches', FOUND_PARIS],
      ['no match', { locations: [] }],
      ['a failure', null]
    ])('its late answer, %s, does not replace the newer one', async (_label, late) => {
      console.error = createSpy();
      await openPage();
      await searchCity('Paris');
      await searchCity('Austin');
      await answer('Austin', { locations: [AUSTIN] });
      await answer('Paris', late);

      expect(cityBox().value).toBe('Austin');
      expect(cityOptions().map((option) => option.textContent)).toEqual(['Austin, TX']);
    });

    test('its answer does not pass for the one still awaited', async () => {
      await openPage();
      await searchCity('Paris');
      await searchCity('Austin');
      await answer('Paris', FOUND_PARIS);
      expect(cityStatus()).toBe(EN.popup_manual_location_searching.message);
    });

    test('its late answer does not reopen the list once a city is chosen', async () => {
      await openPage();
      await searchCity('Paris');
      await searchCity('Austin');
      await answer('Austin', { locations: [AUSTIN] });
      await press(cityOptions()[0]);
      await answer('Paris', FOUND_PARIS);

      expect(cityBox().value).toBe('Austin, TX');
      expect(cityStatus()).toBe('');
    });

    test.each([
      ['matches', FOUND_PARIS],
      ['a failure', null]
    ])('its late answer, %s, changes nothing after going back to automatic location', async (_label, late) => {
      console.error = createSpy();
      installStorageMock({ manualLocation: JSON.stringify({ ...AUSTIN, displayName: 'Austin, TX' }) });
      await openPage();
      await searchCity('Paris');
      await press('#manualLocationClear');
      await answer('Paris', late);

      expect(cityBox().value).toBe('');
      expect(cityStatus()).toBe(EN.popup_manual_location_auto.message);
    });

    test('its late answer changes nothing after the box was emptied', async () => {
      await openPage();
      await searchCity('Paris');
      await searchCity('');
      await answer('Paris', FOUND_PARIS);
      expect(cityStatus()).toBe(EN.popup_manual_location_auto.message);
    });
  });

  test('Enter searches and other keys do not', async () => {
    await openPage();
    cityBox().value = 'Paris';
    cityBox().dispatchEvent(new KeyboardEvent('keydown', { key: 's' }));
    await settled();
    expect(searches).toEqual([]);

    cityBox().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await settled();
    expect(searches).toEqual(['Paris']);
  });

  test('an empty box puts the chosen city back instead of searching', async () => {
    installStorageMock({ manualLocation: SAVED_PARIS });
    await openPage();
    await searchCity('   ');

    expect(searches).toEqual([]);
    expect(cityBox().value).toBe('Paris, FR');
    expect(cityStatus()).toBe('');
  });

  // the popup closes on every blur, and only storage survives it
  test.each([
    ['a match', [PARIS], 'Paris, FR'],
    ['no match', [], EN.popup_manual_location_no_results.message]
  ])('a search that found %s is not sent again after reopening the popup', async (_label, locations, shown) => {
    answerSearch = async () => ({ locations });
    await openPage();
    await searchCity('Paris');
    expect(cityStatus()).toBe(shown);

    await openPage();
    await searchCity('paris');
    expect(cityStatus()).toBe(shown);
    expect(searches).toHaveLength(1);
    // the count stands for real requests
    expect(JSON.parse(localStorage.getItem('sww.telemetry')).geocodeCalls).toBe(1);
  });

  test('a failed search says so, and is sent again on the next try', async () => {
    installStorageMock({ language: 'es' });
    console.error = createSpy();
    answerSearch = async () => null;
    await openPage();
    await searchCity('Paris');
    expect(cityStatus()).toBe(ES.onboarding_search_error.message);

    answerSearch = async () => ({ locations: [PARIS] });
    await searchCity('Paris');
    expect(searches).toHaveLength(2);
    expect(cityOptions()).toHaveLength(1);
  });

  test('remembered matches with no name or position are not offered', async () => {
    const results = [{ name: '', lat: 1, lon: 2 }, { name: 'Nowhere', lat: null, lon: 2 }, { name: 'Nowhere', lat: 1, lon: null }];
    installStorageMock({
      'sww.geocodeQueryCache': JSON.stringify([{ key: 'paris', results, lastUpdated: new Date().toISOString() }])
    });
    await openPage();
    await searchCity('Paris');

    expect(searches).toEqual([]);
    expect(cityStatus()).toBe(EN.popup_manual_location_no_results.message);
  });

  test('an outcome on screen survives a language change, translated', async () => {
    installStorageMock({ manualLocation: SAVED_PARIS });
    await openPage();
    await searchCity('Alderaan');
    await press('[value="Spanish"]');
    expect(cityStatus()).toBe(ES.popup_manual_location_no_results.message);
  });

  test('a language change after a finished search does not say it is searching', async () => {
    answerSearch = async () => ({ locations: [PARIS] });
    await openPage();
    await searchCity('Paris');
    await press('[value="Spanish"]');
    expect(cityStatus()).not.toContain(ES.popup_manual_location_searching.message);
  });

  test.each([
    [POPUP, '', 'popup'],
    [SETTINGS, '', 'settings'],
    [SETTINGS, '#location', 'location_prompt']
  ])('changes made on %s%s are reported from %s, with the country and never the city', async (page, hash, source) => {
    answerSearch = async () => ({ locations: [PARIS] });
    await openPage(page, hash);
    await searchCity('Paris');
    await press(cityOptions()[0]);
    await press('#manualLocationClear');

    expect(events()).toEqual([
      ['manual_location_changed', { action: 'set', country: 'FR', source }],
      ['manual_location_changed', { action: 'cleared', source }]
    ]);
  });
});

describe('automatic location', () => {
  const FAQ_SECTION = 'location-services';

  test('says so when the browser allows it', async () => {
    reportLocationPermission(async () => ({ state: 'granted' }));
    await openPage();
    expect(cityStatus()).toBe('Using your location.');
    expect(isShown(byId('manualLocationClear'))).toBe(false);
  });

  test('a blocked location is explained, with a link to the way out, in any language', async () => {
    reportLocationPermission(async ({ name }) => ({ state: name === 'geolocation' ? 'denied' : 'granted' }));
    await openPage();
    expect(cityStatus()).toBe('Your location is blocked. How to unblock it');
    const help = document.querySelector('#manualLocationResults a');
    expect(help.getAttribute('href')).toBe(`./FAQ.html#${FAQ_SECTION}`);
    // in the popup itself there is no room for it
    expect(help.target).toBe('_blank');
    expect(readFileSync(join(PUBLIC, 'FAQ.html'), 'utf8')).toContain(`id="${FAQ_SECTION}"`);

    await press('[value="Spanish"]');
    expect(cityStatus()).toBe(`${ES.onboarding_blocked.message} ${ES.onboarding_unblock.message}`);
  });

  test('a late answer about blocking does not replace search results', async () => {
    let answer;
    reportLocationPermission(() => new Promise((resolve) => { answer = resolve; }));
    answerSearch = async () => ({ locations: [PARIS] });
    await openPage();
    await searchCity('Paris');

    answer({ state: 'denied' });
    await settled();
    expect(cityOptions().map((option) => option.textContent)).toEqual(['Paris, FR']);
  });

  test('a chosen city offers the way back to it, which keeps keyboard focus', async () => {
    installStorageMock({ manualLocation: SAVED_PARIS, 'sww.cache': '{"planet":"paris weather"}' });
    await openPage();
    expect(isShown(byId('manualLocationClear'))).toBe(true);

    await press('#manualLocationClear');
    expect(localStorage.getItem('manualLocation')).toBeNull();
    expect(localStorage.getItem('sww.cache')).toBeNull();
    expect(cityBox().value).toBe('');
    expect(cityStatus()).toBe('Using your location.');
    expect(isShown(byId('manualLocationClear'))).toBe(false);
    expect(focusedId()).toBe('manualLocationInput');
  });
});

describe('links that are counted', () => {
  test('the popup says which of its links opened the settings page', async () => {
    await openPage(POPUP);
    await press('a[href="./options.html"]');
    await press('a[href="./options.html#pinnedLinks"]');
    expect(events()).toEqual([
      ['settings_opened', { surface: 'popup' }],
      ['settings_opened', { surface: 'popup_pinned_links' }]
    ]);
  });

  test('the settings page counts its trivia link', async () => {
    await openPage(SETTINGS);
    await press('#triviaLink');
    expect(events()).toEqual([['trivia_opened', { surface: 'settings' }]]);
  });
});
