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
import { setManualLocation } from '../storage.js';
import { applyTranslations, invalidateLocalizationCache } from '../i18n.js';
import { resetTelemetryForTests } from '../telemetry.js';
import { Moderok } from '../vendor/moderok.js';

globalThis.__SWW_SKIP_INIT__ = true;

let onboarding = null;

const realFetch = globalThis.fetch;
const realBrowser = globalThis.browser;
const realChrome = globalThis.chrome;
const realNavigator = globalThis.navigator;
const realBackendBaseUrl = globalThis.BACKEND_BASE_URL;

const ONBOARDING_DOM = `
  <div class="step-indicator">
    <span class="dot dot--active" data-dot="1"></span>
    <span class="dot" data-dot="2"></span>
    <span class="dot" data-dot="3"></span>
    <span class="dot" data-dot="4"></span>
  </div>
  <section class="onboarding-step step--active" data-step="1">
    <h1 data-i18n="onboarding_welcome_title"></h1>
    <p data-i18n="onboarding_welcome_subtitle"></p>
    <label class="radio-option"><input type="radio" name="onboarding-lang" value="en" checked><span data-i18n="language_english_label"></span></label>
    <label class="radio-option"><input type="radio" name="onboarding-lang" value="es"><span data-i18n="language_spanish_label"></span></label>
    <button id="startSetup" data-i18n="onboarding_welcome_cta"></button>
  </section>
  <section class="onboarding-step" data-step="2">
    <h2 data-i18n="onboarding_location_title"></h2>
    <div class="location-choices" id="locationChoices">
      <button id="chooseAutoLocation"></button>
      <button id="chooseManualLocation"></button>
    </div>
    <div class="auto-location-status hidden" id="autoLocationStatus">
      <div class="spinner" id="autoSpinner"></div>
      <p class="status-message" id="autoLocationMessage"></p>
      <div class="status-actions hidden" id="autoLocationActions"></div>
      <div class="troubleshoot hidden" id="troubleshoot">
        <button class="troubleshoot__toggle" id="troubleshootToggle"></button>
        <div class="troubleshoot__content"></div>
      </div>
      <button class="hidden" id="autoBackToChoices"></button>
    </div>
    <div class="manual-search hidden" id="manualSearchArea">
      <div class="manual-search__input-row">
        <input type="text" id="manualLocationInput" class="text-input" data-i18n-placeholder="onboarding_manual_search_placeholder">
        <button id="manualSearchBtn"></button>
      </div>
      <div id="manualSearchResults" class="selection-list" role="listbox"></div>
      <button id="manualBackToChoices"></button>
    </div>
  </section>
  <section class="onboarding-step" data-step="3">
    <label class="radio-option"><input type="radio" name="onboarding-unit" value="fahrenheit" checked><span></span></label>
    <label class="radio-option"><input type="radio" name="onboarding-unit" value="celsius"><span></span></label>
    <div class="preference-group" id="searchBarGroup">
      <label class="checkbox-row"><input type="checkbox" id="onboardingSearchBar"></label>
    </div>
    <div class="preference-group" id="shortcutsGroup">
      <label class="checkbox-row"><input type="checkbox" id="onboardingShortcuts"></label>
    </div>
    <div class="preference-group" id="googleAppsGroup">
      <label class="checkbox-row"><input type="checkbox" id="onboardingGoogleApps"></label>
    </div>
    <button id="prefsNext"></button>
  </section>
  <section class="onboarding-step" data-step="4">
    <div class="summary" id="summary"></div>
    <button id="openNewTab"></button>
  </section>
`;

beforeAll(async () => {
  onboarding = await import('../onboarding.js');
});

beforeEach(() => {
  invalidateLocalizationCache();
  installStorageMock();
  installDom(ONBOARDING_DOM);
  installNavigator(globalThis.window, { language: 'en-US' });
  globalThis.browser = {
    runtime: {
      getURL: (path) => `chrome-extension://test/${path}`
    }
  };
  delete globalThis.chrome;
  globalThis.BACKEND_BASE_URL = 'https://weather.example.test';
});

afterEach(() => {
  teardownDom();
  invalidateLocalizationCache();
  delete globalThis.localStorage;
  if (realFetch) globalThis.fetch = realFetch; else delete globalThis.fetch;
  if (realBrowser) globalThis.browser = realBrowser; else delete globalThis.browser;
  if (realChrome) globalThis.chrome = realChrome; else delete globalThis.chrome;
  if (realNavigator) globalThis.navigator = realNavigator; else delete globalThis.navigator;
  if (realBackendBaseUrl) globalThis.BACKEND_BASE_URL = realBackendBaseUrl; else delete globalThis.BACKEND_BASE_URL;
});

describe('step navigation', () => {
  test('showStep activates the correct step and dots', () => {
    onboarding.showStep(2);
    const step1 = document.querySelector('[data-step="1"]');
    const step2 = document.querySelector('[data-step="2"]');
    expect(step1.classList.contains('step--active')).toBe(false);
    expect(step2.classList.contains('step--active')).toBe(true);

    const dot1 = document.querySelector('[data-dot="1"]');
    const dot2 = document.querySelector('[data-dot="2"]');
    const dot3 = document.querySelector('[data-dot="3"]');
    expect(dot1.classList.contains('dot--active')).toBe(true);
    expect(dot2.classList.contains('dot--active')).toBe(true);
    expect(dot3.classList.contains('dot--active')).toBe(false);
  });
});

describe('translations', () => {
  test('applyTranslations fills text and placeholders', () => {
    const localization = createLocalizationMock({
      onboarding_welcome_title: { message: 'Welcome!' },
      onboarding_manual_search_placeholder: { message: 'City' }
    });

    applyTranslations(localization);

    expect(document.querySelector('[data-i18n="onboarding_welcome_title"]').textContent).toBe('Welcome!');
    expect(document.querySelector('[data-i18n-placeholder="onboarding_manual_search_placeholder"]').getAttribute('placeholder')).toBe('City');
  });
});

describe('language selection', () => {
  test('syncLanguageRadio selects the correct radio', () => {
    onboarding.syncLanguageRadio('es');
    const en = document.querySelector('input[name="onboarding-lang"][value="en"]');
    const es = document.querySelector('input[name="onboarding-lang"][value="es"]');
    expect(en.checked).toBe(false);
    expect(es.checked).toBe(true);

    onboarding.syncLanguageRadio('en');
    expect(en.checked).toBe(true);
    expect(es.checked).toBe(false);
  });

  test('choosing a language stores it and re-translates the page', async () => {
    globalThis.fetch = createFetchMock([{ json: { onboarding_welcome_title: { message: 'Bienvenido' } } }]);
    onboarding.attachEventListeners();

    const es = document.querySelector('input[name="onboarding-lang"][value="es"]');
    es.checked = true;
    es.dispatchEvent(new Event('change'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(localStorage.getItem('language')).toBe('es');
    expect(document.querySelector('[data-i18n="onboarding_welcome_title"]').textContent).toBe('Bienvenido');
    expect(String(globalThis.fetch.calls[0])).toEndWith('_locales/es/messages.json');
  });
});

describe('opening the page', () => {
  test('a first run starts on the welcome step with the controls live', async () => {
    globalThis.fetch = createFetchMock([{ json: { onboarding_welcome_title: { message: 'Welcome!' } } }]);

    await onboarding.initialize();

    expect(document.querySelector('[data-i18n="onboarding_welcome_title"]').textContent).toBe('Welcome!');
    expect(document.querySelector('[data-step="1"]').classList.contains('step--active')).toBe(true);
    document.getElementById('startSetup').dispatchEvent(new Event('click'));
    expect(document.querySelector('[data-step="2"]').classList.contains('step--active')).toBe(true);
  });

  test('a returning user lands on the summary', async () => {
    localStorage.setItem('onboardingComplete', 'true');
    localStorage.setItem('language', 'es');
    globalThis.fetch = createFetchMock([{ json: {} }]);

    await onboarding.initialize();

    expect(document.querySelector('[data-step="4"]').classList.contains('step--active')).toBe(true);
    expect(document.querySelector('[data-step="1"]').classList.contains('step--active')).toBe(false);
    expect(document.querySelectorAll('#summary .summary__item')).toHaveLength(5);
    expect(document.querySelector('input[name="onboarding-lang"][value="es"]').checked).toBe(true);
  });
});

describe('automatic location', () => {
  const classes = (id) => [...document.getElementById(id).classList];
  const useGeolocation = (getCurrentPosition) => installNavigator(globalThis.window, {
    language: 'en-US',
    geolocation: { getCurrentPosition }
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  test('a found position clears any chosen city and offers Continue', async () => {
    setManualLocation({ name: 'Tokyo', country: 'JP', lat: 35.68, lon: 139.69 });
    localStorage.setItem('sww.cache', JSON.stringify({ planet: 'tokyo weather' }));
    globalThis.fetch = createFetchMock([{ json: { location: { name: 'Austin', state: 'Texas', country: 'US' } } }]);
    const optionsSeen = [];
    useGeolocation((success, _error, options) => {
      optionsSeen.push(options);
      success({ coords: { latitude: 30.2672, longitude: -97.7431 } });
    });
    onboarding.attachEventListeners();

    document.getElementById('chooseAutoLocation').dispatchEvent(new Event('click'));
    expect(classes('locationChoices')).toContain('hidden');
    await settle();

    expect(optionsSeen).toEqual([{ enableHighAccuracy: false, timeout: 10000, maximumAge: 3600000 }]);
    expect(document.getElementById('autoLocationMessage').textContent).toBe('Location found: Austin, TX');
    expect(classes('autoLocationMessage')).toContain('status-message--success');
    expect(classes('autoSpinner')).toContain('hidden');
    expect(localStorage.getItem('manualLocation')).toBeNull();
    expect(localStorage.getItem('sww.cache')).toBeNull();

    document.querySelector('#autoLocationActions button').dispatchEvent(new Event('click'));
    expect(document.querySelector('[data-step="3"]').classList.contains('step--active')).toBe(true);

    // the summary names the place that was found
    onboarding.renderSummary();
    expect(document.querySelector('#summary .summary__item').textContent).toBe('Using your current location (Austin, TX)');
  });

  test('a position with no place name still succeeds, without a dangling label', async () => {
    globalThis.fetch = createFetchMock([{ ok: false, status: 503, json: {} }]);
    useGeolocation((success) => success({ coords: { latitude: 30.2672, longitude: -97.7431 } }));

    onboarding.attachEventListeners();
    document.getElementById('chooseAutoLocation').dispatchEvent(new Event('click'));
    await settle();

    expect(document.getElementById('autoLocationMessage').textContent).toBe('Using your current location');
    expect(document.querySelectorAll('#autoLocationActions button')).toHaveLength(1);
  });

  test('a refused position shows troubleshooting, a retry and a way to pick a city', async () => {
    let attempts = 0;
    useGeolocation((_success, error) => {
      attempts += 1;
      error({ code: 1 });
    });
    onboarding.attachEventListeners();

    document.getElementById('chooseAutoLocation').dispatchEvent(new Event('click'));

    expect(document.getElementById('autoLocationMessage').textContent).toBe("We couldn't access your location.");
    expect(classes('autoLocationMessage')).toContain('status-message--error');
    expect(classes('troubleshoot')).not.toContain('hidden');
    const [retry, chooseCity] = document.querySelectorAll('#autoLocationActions button');

    retry.dispatchEvent(new Event('click'));
    expect(attempts).toBe(2);

    document.querySelectorAll('#autoLocationActions button')[1].dispatchEvent(new Event('click'));
    expect(chooseCity.textContent).toBe('Choose a city instead');
    expect(classes('autoLocationStatus')).toContain('hidden');
    expect(classes('manualSearchArea')).not.toContain('hidden');
  });

  test('a browser without geolocation goes straight to the error state', () => {
    installNavigator(globalThis.window, { language: 'en-US' });
    delete globalThis.navigator.geolocation;
    onboarding.attachEventListeners();

    document.getElementById('chooseAutoLocation').dispatchEvent(new Event('click'));

    expect(classes('autoLocationMessage')).toContain('status-message--error');
  });
});

describe('location step', () => {
  test('showManualSearch hides choices and shows manual area', () => {
    onboarding.showManualSearch();
    expect(document.getElementById('locationChoices').classList.contains('hidden')).toBe(true);
    expect(document.getElementById('manualSearchArea').classList.contains('hidden')).toBe(false);
  });

  test('resetLocationStep restores choices', () => {
    onboarding.showManualSearch();
    onboarding.resetLocationStep();
    expect(document.getElementById('locationChoices').classList.contains('hidden')).toBe(false);
    expect(document.getElementById('manualSearchArea').classList.contains('hidden')).toBe(true);
  });

  test('handleManualSearch renders results', async () => {
    globalThis.fetch = createFetchMock([
      {
        json: { locations: [
          { name: 'Austin', state: 'Texas', country: 'US', lat: 30.27, lon: -97.74 },
          { name: 'Paris', country: 'FR', lat: 48.86, lon: 2.35 }
        ] }
      }
    ]);

    await onboarding.handleManualSearch('Austin');

    const options = document.querySelectorAll('#manualSearchResults .selection-option');
    expect(options.length).toBe(2);
    expect(options[0].textContent).toBe('Austin, TX');
    expect(options[1].textContent).toBe('Paris, FR');
  });

  test('handleManualSearch shows no results message', async () => {
    globalThis.fetch = createFetchMock([{ json: { locations: [] } }]);

    await onboarding.handleManualSearch('Nowhere');

    const message = document.querySelector('#manualSearchResults .selection-message');
    expect(message.textContent).toContain('No matching cities');
  });

  test('a failed search says so, and a blank one asks nothing', async () => {
    const fetchMock = createFetchMock([{ ok: false, status: 500, json: {} }]);
    globalThis.fetch = fetchMock;

    await onboarding.handleManualSearch('   ');
    expect(fetchMock.calls).toHaveLength(0);

    await onboarding.handleManualSearch('Austin');
    expect(document.querySelector('#manualSearchResults .selection-message').textContent).toBe('Could not search for cities.');
  });

  test('repeating a search is answered from the cache and counted once', async () => {
    const fetchMock = createFetchMock([
      { json: { locations: [{ name: 'Tokyo', country: 'JP', lat: 35.68, lon: 139.69 }] } }
    ]);
    globalThis.fetch = fetchMock;

    await onboarding.handleManualSearch('Tokyo');
    await onboarding.handleManualSearch('  tokyo ');

    expect(fetchMock.calls).toHaveLength(1);
    expect(document.querySelectorAll('#manualSearchResults .selection-option')).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem('sww.telemetry')).geocodeCalls).toBe(1);
  });

  test('the search button and Enter run the search from the box', async () => {
    const fetchMock = createFetchMock([
      { json: { locations: [{ name: 'Tokyo', country: 'JP', lat: 35.68, lon: 139.69 }] } }
    ]);
    globalThis.fetch = fetchMock;
    onboarding.attachEventListeners();
    const input = document.getElementById('manualLocationInput');
    input.value = 'Tokyo';

    document.getElementById('manualSearchBtn').dispatchEvent(new Event('click'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(String(fetchMock.calls[0])).toContain('/v1/locations/search?q=Tokyo');

    document.getElementById('manualSearchResults').innerHTML = '';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelectorAll('#manualSearchResults .selection-option')).toHaveLength(1);
  });

  test('selecting a manual result stores location', async () => {
    globalThis.fetch = createFetchMock([
      { json: { locations: [{ name: 'Tokyo', country: 'JP', lat: 35.68, lon: 139.69 }] } }
    ]);

    await onboarding.handleManualSearch('Tokyo');
    localStorage.setItem('sww.cache', JSON.stringify({ planet: 'old' }));

    const option = document.querySelector('#manualSearchResults .selection-option');
    option.dispatchEvent(new Event('click'));

    expect(JSON.parse(localStorage.getItem('manualLocation'))).toEqual({
      name: 'Tokyo', state: '', country: 'JP', lat: 35.68, lon: 139.69, displayName: 'Tokyo, JP'
    });
    // the cached reading belongs to wherever was set before
    expect(localStorage.getItem('sww.cache')).toBeNull();
    expect(document.querySelector('[data-step="3"]').classList.contains('step--active')).toBe(true);
  });
});

describe('preferences', () => {
  test('unit radio change stores preference', () => {
    onboarding.attachEventListeners();
    const celsius = document.querySelector('input[name="onboarding-unit"][value="celsius"]');
    celsius.checked = true;
    celsius.dispatchEvent(new Event('change'));

    expect(localStorage.getItem('unit')).toBe('celsius');

    const fahrenheit = document.querySelector('input[name="onboarding-unit"][value="fahrenheit"]');
    localStorage.setItem('sww.cache', JSON.stringify({ planet: 'old' }));
    fahrenheit.dispatchEvent(new Event('change'));
    expect(localStorage.getItem('unit')).toBe('fahrenheit');
    expect(localStorage.getItem('sww.cache')).toBeNull();
  });

  test('search bar toggle requests permissions and reverts on denial', async () => {
    const permissionSpy = createSpy(() => Promise.resolve(false));
    globalThis.chrome = { permissions: { request: permissionSpy } };

    onboarding.attachEventListeners();
    const checkbox = document.getElementById('onboardingSearchBar');
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));

    await new Promise((r) => setTimeout(r, 0));

    expect(permissionSpy.calls).toEqual([[{ permissions: ['search', 'history'] }]]);
    expect(checkbox.checked).toBe(false);
    expect(localStorage.getItem('showSearchBar')).toBeNull();
    expect(document.querySelectorAll('#searchBarGroup .permission-hint')).toHaveLength(1);

    // asking again replaces the hint instead of stacking a second one
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 0));
    expect(document.querySelectorAll('#searchBarGroup .permission-hint')).toHaveLength(1);
  });

  test.each([
    ['onboardingSearchBar', 'showSearchBar', () => Promise.reject(new Error('denied'))],
    ['onboardingShortcuts', 'showShortcuts', () => Promise.resolve(false)]
  ])('%s stays off when the permission prompt fails', async (id, key, respond) => {
    globalThis.chrome = { permissions: { request: createSpy(respond) } };
    onboarding.attachEventListeners();
    const checkbox = document.getElementById(id);
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 0));

    expect(checkbox.checked).toBe(false);
    expect(localStorage.getItem(key)).toBeNull();
  });

  test('shortcuts are stored once the topSites permission is granted, and turn off without asking', async () => {
    const permissionSpy = createSpy(() => Promise.resolve(true));
    globalThis.chrome = { permissions: { request: permissionSpy } };
    onboarding.attachEventListeners();
    const checkbox = document.getElementById('onboardingShortcuts');

    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 0));
    expect(permissionSpy.calls).toEqual([[{ permissions: ['topSites'] }]]);
    expect(localStorage.getItem('showShortcuts')).toBe('true');

    checkbox.checked = false;
    checkbox.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 0));
    expect(permissionSpy.calls).toHaveLength(1);
    expect(localStorage.getItem('showShortcuts')).toBe('false');
  });

  test('shortcuts toggle requests permissions and reverts on error', async () => {
    const permissionSpy = createSpy(() => Promise.reject(new Error('denied')));
    globalThis.chrome = { permissions: { request: permissionSpy } };

    onboarding.attachEventListeners();
    const checkbox = document.getElementById('onboardingShortcuts');
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));

    await new Promise((r) => setTimeout(r, 0));

    expect(permissionSpy.calls).toEqual([[{ permissions: ['topSites'] }]]);
    expect(checkbox.checked).toBe(false);
    expect(localStorage.getItem('showShortcuts')).toBeNull();
    const hint = document.querySelector('#shortcutsGroup .permission-hint');
    expect(hint.textContent).toBe('Permission required. Toggle this on again to re-request.');
  });

  test('search bar toggle stores true when permissions granted', async () => {
    const permissionSpy = createSpy(() => Promise.resolve(true));
    globalThis.chrome = { permissions: { request: permissionSpy } };

    onboarding.attachEventListeners();
    const checkbox = document.getElementById('onboardingSearchBar');
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));

    await new Promise((r) => setTimeout(r, 0));

    expect(checkbox.checked).toBe(true);
    expect(localStorage.getItem('showSearchBar')).toBe('true');
  });

  test('google apps checkbox defaults to checked when unset', () => {
    onboarding.attachEventListeners();
    const checkbox = document.getElementById('onboardingGoogleApps');
    expect(checkbox.checked).toBe(true);
  });

  test('google apps toggle stores preference without requesting permissions', () => {
    const permissionSpy = createSpy(() => Promise.resolve(true));
    globalThis.chrome = { permissions: { request: permissionSpy } };

    onboarding.attachEventListeners();
    const checkbox = document.getElementById('onboardingGoogleApps');
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event('change'));

    expect(localStorage.getItem('showGoogleApps')).toBe('false');
    expect(permissionSpy.calls.length).toBe(0);

    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));
    expect(localStorage.getItem('showGoogleApps')).toBe('true');
    expect(permissionSpy.calls.length).toBe(0);
  });
});

describe('onboarding completion', () => {
  test('prefsNext marks onboarding complete and advances to step 4', () => {
    onboarding.attachEventListeners();
    const btn = document.getElementById('prefsNext');
    btn.dispatchEvent(new Event('click'));

    expect(localStorage.getItem('onboardingComplete')).toBe('true');
    expect(document.querySelector('[data-step="4"]').classList.contains('step--active')).toBe(true);
  });
});

describe('summary', () => {
  test('renders auto location summary', () => {
    onboarding.renderSummary();
    const items = document.querySelectorAll('#summary .summary__item');
    expect([...items].map((item) => item.textContent)).toEqual([
      'Using your current location',
      'Units: Fahrenheit',
      'Search bar: Off',
      'Shortcuts: Off',
      'Google apps: On'
    ]);
  });

  test('summary reflects each stored preference', () => {
    localStorage.setItem('unit', 'celsius');
    localStorage.setItem('showSearchBar', 'true');
    localStorage.setItem('showShortcuts', 'true');
    onboarding.renderSummary();
    onboarding.renderSummary();
    // rendering twice replaces the list rather than appending to it
    expect([...document.querySelectorAll('#summary .summary__item')].map((item) => item.textContent).slice(1)).toEqual([
      'Units: Celsius',
      'Search bar: On',
      'Shortcuts: On',
      'Google apps: On'
    ]);
  });

  test('renders manual location summary', () => {
    setManualLocation({ name: 'Tokyo', country: 'JP', lat: 35.68, lon: 139.69, displayName: 'Tokyo, JP' });
    onboarding.renderSummary();
    const items = document.querySelectorAll('#summary .summary__item');
    expect(items[0].textContent).toBe('Showing weather for Tokyo, JP');
  });

  test('summary reflects google apps off state', () => {
    localStorage.setItem('showGoogleApps', 'false');
    onboarding.renderSummary();
    const items = document.querySelectorAll('#summary .summary__item');
    expect(items[4].textContent).toBe('Google apps: Off');
  });
});

describe('troubleshoot toggle', () => {
  test('toggles troubleshoot section open and closed', () => {
    onboarding.attachEventListeners();
    const container = document.getElementById('troubleshoot');
    const toggle = document.getElementById('troubleshootToggle');

    toggle.dispatchEvent(new Event('click'));
    expect(container.classList.contains('troubleshoot--open')).toBe(true);

    toggle.dispatchEvent(new Event('click'));
    expect(container.classList.contains('troubleshoot--open')).toBe(false);
  });
});

let pageLoads = 0;

/** A fresh copy of the module, as each page load gets, with a background worker listening. */
async function openPage({ language = 'en-US', getCurrentPosition } = {}) {
  resetTelemetryForTests();
  installNavigator(globalThis.window, {
    language,
    ...(getCurrentPosition && { geolocation: { getCurrentPosition } })
  });
  const sendMessage = createSpy(() => Promise.resolve({ ok: true }));
  globalThis.chrome = { runtime: { sendMessage, getURL: (path) => `chrome-extension://test/${path}` } };
  globalThis.fetch = createFetchMock([{ json: {} }]);

  pageLoads += 1;
  const page = await import(`../onboarding.js?load=${pageLoads}`);
  await page.initialize();

  const sent = (name) => sendMessage.calls
    .map(([message]) => message)
    .filter((message) => message.type === 'track-event' && message.name === name)
    .map((message) => message.properties);
  return { page, sent };
}

const click = (id) => document.getElementById(id).dispatchEvent(new Event('click'));
const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));
const isHidden = (id) => document.getElementById(id).classList.contains('hidden');
const checkedUnit = () => document.querySelector('input[name="onboarding-unit"]:checked')?.value;
const AUSTIN = { coords: { latitude: 30.2672, longitude: -97.7431 } };

/** Geolocation whose requests wait until the test answers them. */
function pendingGeolocation() {
  const requests = [];
  const getCurrentPosition = (succeed, fail, options) => requests.push({ succeed, fail, options });
  return { requests, getCurrentPosition };
}

describe('default unit for a new install', () => {
  const realTrack = Moderok.track;
  let trackedInPage;

  beforeEach(() => {
    trackedInPage = createSpy();
    Moderok.track = trackedInPage;
  });

  afterEach(() => {
    Moderok.track = realTrack;
  });

  test('a locale that uses Celsius is stored and shown, without counting as a choice', async () => {
    const { sent } = await openPage({ language: 'de-DE' });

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
    installNavigator(globalThis.window, { language: 'fr-FR' });
    globalThis.fetch = () => new Promise(() => {});

    onboarding.initialize();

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

  test('someone who already finished setup is left without a stored unit', async () => {
    localStorage.setItem('onboardingComplete', 'true');
    await openPage({ language: 'de-DE' });

    expect(localStorage.getItem('unit')).toBeNull();
    expect(checkedUnit()).toBe('fahrenheit');
  });

  test.each([
    ['sww.telemetry', '{"id":"user-1","date":"2026-12-01"}'],
    ['sww.lastKnownWeather', '{"planet":"HOTH"}'],
    ['sww.visitedPlanets', '["hoth"]'],
    ['sww.cache', '{"planet":"HOTH"}']
  ])('an existing user who never finished setup keeps Fahrenheit, known by %s', async (key, value) => {
    // openPage() clears the telemetry record, so load the page here instead
    installNavigator(globalThis.window, { language: 'de-DE' });
    globalThis.fetch = createFetchMock([{ json: {} }]);
    localStorage.setItem(key, value);

    await onboarding.initialize();

    expect(localStorage.getItem('unit')).toBeNull();
    expect(checkedUnit()).toBe('fahrenheit');
  });

  test('a new install that reloads the page keeps its default', async () => {
    installNavigator(globalThis.window, { language: 'de-DE' });
    globalThis.fetch = createFetchMock([{ json: {} }, { json: {} }]);

    await onboarding.initialize();
    await onboarding.initialize();

    expect(localStorage.getItem('unit')).toBe('celsius');
    expect(checkedUnit()).toBe('celsius');
  });

  test('a full disk does not stop setup', async () => {
    const setItem = localStorage.setItem;
    localStorage.setItem = (key, value) => {
      if (key === 'unit') throw new Error('QuotaExceededError');
      setItem(key, value);
    };
    await openPage({ language: 'de-DE' });

    click('startSetup');
    expect(document.querySelector('[data-step="2"]').classList.contains('step--active')).toBe(true);
  });
});

describe('setup tracking', () => {
  test('each step is reported once, and completion says how the location was set', async () => {
    const { page, sent } = await openPage();
    expect(sent('onboarding_step')).toEqual([{ step: 1 }]);

    click('startSetup');
    click('startSetup');
    expect(sent('onboarding_step')).toEqual([{ step: 1 }, { step: 2 }]);

    globalThis.fetch = createFetchMock([
      { json: { locations: [{ name: 'Tokyo', country: 'JP', lat: 35.68, lon: 139.69 }] } }
    ]);
    await page.handleManualSearch('Tokyo');
    // finding cities is not an outcome until one is picked
    expect(sent('onboarding_location')).toEqual([]);
    document.querySelector('#manualSearchResults .selection-option').dispatchEvent(new Event('click'));
    expect(sent('onboarding_location')).toEqual([{ method: 'manual', result: 'selected' }]);
    expect(sent('onboarding_step')).toEqual([{ step: 1 }, { step: 2 }, { step: 3 }]);

    click('prefsNext');
    expect(sent('onboarding_step')).toEqual([{ step: 1 }, { step: 2 }, { step: 3 }, { step: 4 }]);
    expect(sent('onboarding_completed')).toEqual([{
      durationMs: expect.any(Number),
      locationMode: 'manual',
      unit: 'fahrenheit',
      language: 'en',
      searchBar: false,
      shortcuts: false,
      googleApps: true
    }]);
  });

  test('reopening the page after finishing reports no step', async () => {
    localStorage.setItem('onboardingComplete', 'true');
    const { sent } = await openPage();

    expect(document.querySelector('[data-step="4"]').classList.contains('step--active')).toBe(true);
    expect(sent('onboarding_step')).toEqual([]);
  });

  test('completion without a location set reports none', async () => {
    const { sent } = await openPage();
    click('prefsNext');
    expect(sent('onboarding_completed')[0].locationMode).toBe('none');
  });

  test.each([
    ['no_results', { json: { locations: [] } }],
    ['error', { ok: false, status: 500, json: {} }]
  ])('a manual search ending in %s is reported without the query', async (result, response) => {
    const { page, sent } = await openPage();
    globalThis.fetch = createFetchMock([response]);

    await page.handleManualSearch('Nowhere');

    expect(sent('onboarding_location')).toEqual([{ method: 'manual', result }]);
  });

  const TOKYO = { json: { locations: [{ name: 'Tokyo', country: 'JP', lat: 35.68, lon: 139.69 }] } };
  const searchResults = () => document.getElementById('manualSearchResults');

  /** Searches that wait until the test answers them, in the order they were made. */
  function pendingSearches() {
    const answers = [];
    globalThis.fetch = () => new Promise((resolve) => {
      answers.push({ reply: async (response) => resolve(await createFetchMock([response])('')) });
    });
    return answers;
  }

  test.each([
    ['finds nothing', { json: { locations: [] } }],
    ['fails', { ok: false, status: 400, json: {} }],
    ['finds a city', TOKYO]
  ])('a search abandoned with Back that then %s is ignored', async (_label, response) => {
    const { page, sent } = await openPage();
    const answers = pendingSearches();
    click('chooseManualLocation');
    const search = page.handleManualSearch('Nowhere');
    await nextTask();
    click('manualBackToChoices');

    await answers[0].reply(response);
    await search;

    expect(sent('onboarding_location')).toEqual([]);
    expect(searchResults().childElementCount).toBe(0);
  });

  test('a slow search does not replace or report over a newer one', async () => {
    const { page, sent } = await openPage();
    const answers = pendingSearches();
    const older = page.handleManualSearch('Nowhere');
    const newer = page.handleManualSearch('Tokyo');
    await nextTask();

    await answers[1].reply(TOKYO);
    await newer;
    await answers[0].reply({ json: { locations: [] } });
    await older;

    expect(searchResults().textContent).toBe('Tokyo, JP');
    expect(sent('onboarding_location')).toEqual([]);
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

describe('automatic location attempts', () => {
  const STANDARD = { enableHighAccuracy: false, timeout: 10000, maximumAge: 3600000 };
  const RETRY = { enableHighAccuracy: false, timeout: 5000, maximumAge: Infinity };

  test('a timeout is retried once, and only the success is reported', async () => {
    const { requests, getCurrentPosition } = pendingGeolocation();
    const { sent } = await openPage({ getCurrentPosition });
    click('chooseAutoLocation');

    requests[0].fail({ code: 3 });
    expect(requests.map(({ options }) => options)).toEqual([STANDARD, RETRY]);
    expect(isHidden('autoSpinner')).toBe(false);
    expect(sent('onboarding_location')).toEqual([]);

    globalThis.fetch = createFetchMock([{ json: { location: { name: 'Austin', state: 'Texas', country: 'US' } } }]);
    requests[1].succeed(AUSTIN);
    await nextTask();

    expect(sent('onboarding_location')).toEqual([{ method: 'auto', result: 'found' }]);
    expect(document.getElementById('autoLocationMessage').textContent).toBe('Location found: Austin, TX');
    document.querySelector('#autoLocationActions button').dispatchEvent(new Event('click'));
    expect(sent('onboarding_step')).toEqual([{ step: 1 }, { step: 3 }]);
    click('prefsNext');
    expect(sent('onboarding_completed')[0].locationMode).toBe('auto');
  });

  test('two failures end in the error state, reporting the last code', async () => {
    const { requests, getCurrentPosition } = pendingGeolocation();
    const { sent } = await openPage({ getCurrentPosition });
    click('chooseAutoLocation');

    requests[0].fail({ code: 3 });
    requests[1].fail({ code: 2 });

    expect(requests).toHaveLength(2);
    expect(isHidden('troubleshoot')).toBe(false);
    expect(sent('onboarding_location')).toEqual([{ method: 'auto', result: 'error', errorCode: '2' }]);
  });

  test('a blocked location is not retried', async () => {
    const { requests, getCurrentPosition } = pendingGeolocation();
    const { sent } = await openPage({ getCurrentPosition });
    click('chooseAutoLocation');

    requests[0].fail({ code: 1 });

    expect(requests).toHaveLength(1);
    expect(isHidden('troubleshoot')).toBe(false);
    expect(sent('onboarding_location')).toEqual([{ method: 'auto', result: 'error', errorCode: '1' }]);
  });

  test('a browser without geolocation is reported as unsupported', async () => {
    const { sent } = await openPage();
    delete globalThis.navigator.geolocation;
    click('chooseAutoLocation');

    expect(sent('onboarding_location')).toEqual([{ method: 'auto', result: 'error', errorCode: 'unsupported' }]);
  });

  test.each([
    ['a position', ({ succeed }) => succeed(AUSTIN)],
    ['a timeout', ({ fail }) => fail({ code: 3 })],
    ['a refusal', ({ fail }) => fail({ code: 1 })]
  ])('%s arriving after going back and picking a city changes nothing', async (_label, answer) => {
    const { requests, getCurrentPosition } = pendingGeolocation();
    const { page, sent } = await openPage({ getCurrentPosition });
    click('chooseAutoLocation');
    click('autoBackToChoices');
    click('chooseManualLocation');
    globalThis.fetch = createFetchMock([
      { json: { locations: [{ name: 'Tokyo', country: 'JP', lat: 35.68, lon: 139.69 }] } }
    ]);
    await page.handleManualSearch('Tokyo');
    document.querySelector('#manualSearchResults .selection-option').dispatchEvent(new Event('click'));

    answer(requests[0]);
    await nextTask();

    expect(requests).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem('manualLocation')).name).toBe('Tokyo');
    expect(sent('onboarding_location')).toEqual([{ method: 'manual', result: 'selected' }]);
    click('prefsNext');
    expect(sent('onboarding_completed')[0].locationMode).toBe('manual');
  });

  test('going back while the place name loads keeps the city picked instead', async () => {
    const { requests, getCurrentPosition } = pendingGeolocation();
    await openPage({ getCurrentPosition });
    click('chooseAutoLocation');
    let answerName;
    globalThis.fetch = () => new Promise((resolve) => { answerName = resolve; });
    requests[0].succeed(AUSTIN);
    await nextTask();

    click('autoBackToChoices');
    setManualLocation({ name: 'Tokyo', country: 'JP', lat: 35.68, lon: 139.69 });
    answerName(await createFetchMock([{ json: { location: { name: 'Austin', country: 'US' } } }])(''));
    await nextTask();

    expect(JSON.parse(localStorage.getItem('manualLocation')).name).toBe('Tokyo');
    expect(document.getElementById('autoLocationMessage').textContent).not.toContain('Austin');
  });

  test('after going back, a new lookup starts and the old one cannot answer for it', async () => {
    const { requests, getCurrentPosition } = pendingGeolocation();
    const { sent } = await openPage({ getCurrentPosition });
    click('chooseAutoLocation');
    click('autoBackToChoices');
    click('chooseAutoLocation');
    expect(requests).toHaveLength(2);

    requests[0].fail({ code: 1 });
    expect(isHidden('troubleshoot')).toBe(true);
    expect(sent('onboarding_location')).toEqual([]);

    requests[1].fail({ code: 1 });
    expect(sent('onboarding_location')).toHaveLength(1);
  });
});
