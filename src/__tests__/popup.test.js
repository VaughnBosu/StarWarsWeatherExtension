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

let popup = null;

const POPUP_LOCALE_MESSAGES = Object.freeze({
  popup_title: { message: 'Star Wars Weather' },
  popup_link_rate: { message: '<strong>Rate</strong>' },
  popup_manual_location_placeholder: { message: 'City or City, Country' },
  popup_manual_location_searching: { message: 'Searching...' },
  popup_manual_location_no_results: { message: 'No matching cities found.' },
  popup_manual_location_error: { message: 'Could not retrieve cities. Please try again.' },
  popup_manual_location_selected: { message: 'Manual location set to $1.' },
  popup_manual_location_auto: { message: 'Using automatic location.' },
  popup_permission_denied_search: { message: 'Permission required. Toggle this on again to re-request.' },
  popup_permission_denied_shortcuts: { message: 'Permission required. Toggle this on again to re-request.' }
});

function createPopupLocalization(overrides = {}) {
  return createLocalizationMock({
    ...POPUP_LOCALE_MESSAGES,
    ...overrides
  });
}

function createPopupLocaleResponse(overrides = {}) {
  return {
    json: {
      ...POPUP_LOCALE_MESSAGES,
      ...overrides
    }
  };
}

const POPUP_DOM = `
    <div data-i18n="popup_title"></div>
    <div data-i18n-html="popup_link_rate"></div>
    <button id="labelled" aria-label="from markup" data-i18n-aria-label="popup_title"></button>
    <button id="unlabelled" aria-label="from markup" data-i18n-aria-label="missing_key"></button>
    <input data-i18n-placeholder="popup_manual_location_placeholder" />
    <input id="manualLocationInput" />
    <button id="manualLocationSearch" type="button">Search</button>
    <button id="manualLocationClear" type="button">Clear</button>
    <div id="manualLocationResults"></div>
    <input type="radio" name="temp" value="fahrenheit" />
    <input type="radio" name="temp" value="celsius" />
    <input type="radio" name="lang" value="English" />
    <input type="radio" name="lang" value="Spanish" />
    <input type="radio" name="lang" value="Chinese" />
    <label class="checkbox-option"><input id="showSearchBar" type="checkbox"><span>Search bar</span></label>
    <label class="checkbox-option"><input id="showShortcuts" type="checkbox"><span>Shortcuts</span></label>
    <label class="checkbox-option"><input id="showGoogleApps" type="checkbox"><span>Google apps</span></label>
    <label class="checkbox-option"><input id="showExtrasInHyperspace" type="checkbox"><span>Hyperspace</span></label>
  `;

/**
 * The popup process dies on every blur: DOM and module state go, localStorage
 * survives. Rebuilding around a storage snapshot proves what actually persisted.
 */
function simulatePopupTeardown() {
  const persisted = Object.fromEntries(globalThis.localStorage._store);
  teardownDom();
  installStorageMock(persisted);
  installDom(POPUP_DOM);
  installNavigator(globalThis.window, { language: 'en-US' });
}

function geocodeCallsRecorded() {
  const raw = globalThis.localStorage.getItem('sww.telemetry');
  return raw ? (JSON.parse(raw).geocodeCalls ?? 0) : 0;
}

const realFetch = globalThis.fetch;
const realBrowser = globalThis.browser;
const realChrome = globalThis.chrome;
const realNavigator = globalThis.navigator;
const realBackendBaseUrl = globalThis.BACKEND_BASE_URL;

beforeAll(async () => {
  popup = await import('../popup.js');
});

beforeEach(() => {
  invalidateLocalizationCache();
  installStorageMock();
  installDom(POPUP_DOM);
  installNavigator(globalThis.window, { language: 'en-US' });
  globalThis.browser = {
    runtime: {
      getURL: (path) => `chrome-extension://test/${path}`
    }
  };
  delete globalThis.chrome;
  // the popup module outlives each test's DOM; drop the status it remembers
  popup.renderManualLocationMessage('none');
  globalThis.BACKEND_BASE_URL = 'https://weather.example.test';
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
  if (realBackendBaseUrl) {
    globalThis.BACKEND_BASE_URL = realBackendBaseUrl;
  } else {
    delete globalThis.BACKEND_BASE_URL;
  }
});

describe('popup translations', () => {
  test('applyTranslations fills text, html, placeholders, labels, title and page language', () => {
    const localization = createPopupLocalization({
      popup_manual_location_placeholder: { message: 'City' }
    });

    applyTranslations(localization, { titleKey: 'popup_title' });

    expect(document.querySelector('[data-i18n="popup_title"]').innerText).toBe('Star Wars Weather');
    expect(document.title).toBe('Star Wars Weather');
    expect(document.querySelector('[data-i18n-html="popup_link_rate"]').innerHTML).toBe('<strong>Rate</strong>');
    expect(document.querySelector('[data-i18n-placeholder]').getAttribute('placeholder')).toBe('City');
    expect(document.getElementById('labelled').getAttribute('aria-label')).toBe('Star Wars Weather');
    // a missing string keeps the label the markup shipped with
    expect(document.getElementById('unlabelled').getAttribute('aria-label')).toBe('from markup');
    expect(document.documentElement.lang).toBe('en');

    applyTranslations(createLocalizationMock({}, 'zh'));
    expect(document.documentElement.lang).toBe('zh-TW');
    // no titleKey: the title is left alone
    expect(document.title).toBe('Star Wars Weather');
  });

  test('refreshLocalization re-renders manual location status', async () => {
    popup.renderManualLocationMessage('auto');

    globalThis.fetch = createFetchMock([
      createPopupLocaleResponse({
        popup_manual_location_placeholder: { message: 'City' },
        popup_manual_location_auto: { message: 'Auto mode' }
      })
    ]);

    await popup.refreshLocalization('en');

    const message = document.querySelector('#manualLocationResults .selection-message').textContent;
    expect(message).toBe('Auto mode');
    expect(document.title).toBe('Star Wars Weather');
  });

  test('a search outcome on screen survives a language switch, translated', async () => {
    setManualLocation({ name: 'Paris', lat: 48.8566, lon: 2.3522, country: 'FR' });
    popup.renderManualLocationMessage('no_results');
    globalThis.fetch = createFetchMock([
      createPopupLocaleResponse({ popup_manual_location_no_results: { message: 'Sin resultados' } })
    ]);

    await popup.refreshLocalization('es');

    expect(document.getElementById('manualLocationResults').textContent).toBe('Sin resultados');
    expect(document.getElementById('manualLocationInput').value).toBe('Paris');
  });

  test('refreshLocalization shows every stored setting on its control', async () => {
    localStorage.setItem('unit', 'celsius');
    localStorage.setItem('language', 'zh');
    localStorage.setItem('showSearchBar', 'true');
    localStorage.setItem('showShortcuts', 'false');
    localStorage.setItem('showGoogleApps', 'false');
    localStorage.setItem('showExtrasInHyperspace', 'true');
    setManualLocation({ name: 'Paris', lat: 48.8566, lon: 2.3522, country: 'FR', displayName: 'Paris, FR' });
    globalThis.fetch = createFetchMock([createPopupLocaleResponse()]);

    await popup.refreshLocalization('zh');

    const checked = (selector) => document.querySelector(selector).checked;
    expect(checked('input[name="temp"][value="celsius"]')).toBe(true);
    expect(checked('input[name="temp"][value="fahrenheit"]')).toBe(false);
    expect([...document.querySelectorAll('input[name="lang"]')].map((radio) => radio.checked)).toEqual([false, false, true]);
    expect(checked('#showSearchBar')).toBe(true);
    expect(checked('#showShortcuts')).toBe(false);
    expect(checked('#showGoogleApps')).toBe(false);
    expect(checked('#showExtrasInHyperspace')).toBe(true);
    expect(document.getElementById('showExtrasInHyperspace').disabled).toBe(false);
    expect(document.getElementById('manualLocationInput').value).toBe('Paris, FR');
    expect(document.getElementById('manualLocationResults').textContent).toBe('Manual location set to Paris, FR.');
  });

  test('the hyperspace option is switched off and hidden when neither extra is shown', async () => {
    localStorage.setItem('showExtrasInHyperspace', 'true');
    globalThis.fetch = createFetchMock([createPopupLocaleResponse()]);

    await popup.refreshLocalization('en');

    const extras = document.getElementById('showExtrasInHyperspace');
    expect(extras.disabled).toBe(true);
    expect(extras.checked).toBe(false);
    expect(extras.closest('label').style.display).toBe('none');
    expect(localStorage.getItem('showExtrasInHyperspace')).toBe('false');
  });
});

describe('popup handlers', () => {
  test('attachUnitHandlers stores unit and clears cache', () => {
    localStorage.setItem('sww.cache', JSON.stringify({ planet: 'old' }));
    const celsiusRadio = document.querySelector('input[name="temp"][value="celsius"]');

    popup.attachUnitHandlers();
    celsiusRadio.dispatchEvent(new Event('change'));

    expect(localStorage.getItem('unit')).toBe('celsius');
    expect(localStorage.getItem('sww.cache')).toBeNull();

    document.querySelector('input[name="temp"][value="fahrenheit"]').dispatchEvent(new Event('change'));
    expect(localStorage.getItem('unit')).toBe('fahrenheit');
  });

  test.each([
    ['English', 'en'],
    ['Spanish', 'es'],
    ['Chinese', 'zh']
  ])('the %s radio stores %s and drops the cached reading', async (value, language) => {
    localStorage.setItem('sww.cache', JSON.stringify({ planet: 'old' }));
    globalThis.fetch = createFetchMock([createPopupLocaleResponse()]);
    popup.attachLanguageHandlers();

    document.querySelector(`input[name="lang"][value="${value}"]`).dispatchEvent(new Event('change'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(localStorage.getItem('language')).toBe(language);
    // the cached message has the old language baked in
    expect(localStorage.getItem('sww.cache')).toBeNull();
  });

  test('attachLanguageHandlers stores language and refreshes localization', async () => {
    globalThis.fetch = createFetchMock([
      createPopupLocaleResponse({
        popup_title: { message: 'Titulo' }
      })
    ]);

    const spanishRadio = document.querySelector('input[name="lang"][value="Spanish"]');
    popup.attachLanguageHandlers();
    spanishRadio.dispatchEvent(new Event('change'));

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(localStorage.getItem('language')).toBe('es');
    expect(document.querySelector('[data-i18n="popup_title"]').innerText).toBe('Titulo');
  });
});

describe('manual location flow', () => {
  test('handleManualLocationSearch shows selected message when input empty', async () => {
    setManualLocation({ name: 'Paris', lat: 48.8566, lon: 2.3522, country: 'FR' });
    const input = document.getElementById('manualLocationInput');
    input.value = '';

    await popup.handleManualLocationSearch(input);

    expect(document.getElementById('manualLocationResults').textContent).toBe('Manual location set to Paris.');
  });

  test('handleManualLocationSearch renders options from results', async () => {
    globalThis.fetch = createFetchMock([
      {
        json: { locations: [
          { name: 'Austin', state: 'Texas', country: 'US', lat: 30.2672, lon: -97.7431 },
          { name: 'Paris', country: 'FR', lat: 48.8566, lon: 2.3522 }
        ] }
      }
    ]);

    const input = document.getElementById('manualLocationInput');
    input.value = 'Paris';

    await popup.handleManualLocationSearch(input);

    const options = document.querySelectorAll('button.selection-option');
    expect(options.length).toBe(2);
    expect(options[0].textContent).toBe('Austin, TX');

    localStorage.setItem('sww.cache', JSON.stringify({ planet: 'old' }));
    options[0].dispatchEvent(new Event('click'));

    expect(document.getElementById('manualLocationResults').textContent).toBe('Manual location set to Austin, TX.');
    expect(JSON.parse(localStorage.getItem('manualLocation'))).toEqual({
      name: 'Austin', state: 'Texas', country: 'US', lat: 30.2672, lon: -97.7431, displayName: 'Austin, TX'
    });
    // the cached reading belongs to the previous place
    expect(localStorage.getItem('sww.cache')).toBeNull();
    expect(input.value).toBe('Austin, TX');
  });

  test('the Search button, Enter and the Clear button are wired to the box', async () => {
    globalThis.fetch = createFetchMock([
      { json: { locations: [{ name: 'Paris', country: 'FR', lat: 48.8566, lon: 2.3522 }] } }
    ]);
    await popup.initialize();
    const input = document.getElementById('manualLocationInput');

    input.value = 'Paris';
    globalThis.fetch = createFetchMock([
      { json: { locations: [{ name: 'Paris', country: 'FR', lat: 48.8566, lon: 2.3522 }] } }
    ]);
    document.getElementById('manualLocationSearch').dispatchEvent(new Event('click'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelectorAll('button.selection-option')).toHaveLength(1);

    document.querySelector('button.selection-option').dispatchEvent(new Event('click'));
    expect(localStorage.getItem('manualLocation')).not.toBeNull();

    document.getElementById('manualLocationClear').dispatchEvent(new Event('click'));
    expect(localStorage.getItem('manualLocation')).toBeNull();
    expect(input.value).toBe('');

    input.value = 'Paris';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // answered from the search cache, so the options are back without a request
    expect(document.querySelectorAll('button.selection-option')).toHaveLength(1);
  });

  test('a repeat search after the popup is torn down issues no second request', async () => {
    globalThis.fetch = createFetchMock([
      {
        json: { locations: [{ name: 'Naboo City', country: 'NB', lat: 10.5, lon: 20.5 }] }
      }
    ]);

    const firstInput = document.getElementById('manualLocationInput');
    firstInput.value = 'Naboo City';
    await popup.handleManualLocationSearch(firstInput);
    expect(document.querySelectorAll('button.selection-option').length).toBe(1);
    expect(geocodeCallsRecorded()).toBe(1);

    simulatePopupTeardown();

    // empty queue, so any fetch throws
    const fetchMock = createFetchMock([]);
    globalThis.fetch = fetchMock;

    const secondInput = document.getElementById('manualLocationInput');
    secondInput.value = 'naboo city';
    await popup.handleManualLocationSearch(secondInput);

    expect(fetchMock.calls.length).toBe(0);
    const options = document.querySelectorAll('button.selection-option');
    expect(options.length).toBe(1);
    expect(options[0].textContent).toBe('Naboo City, NB');
    // telemetry has to keep reflecting real /geo volume
    expect(geocodeCallsRecorded()).toBe(1);
  });

  test('a search that matched nothing is not repeated after teardown', async () => {
    globalThis.fetch = createFetchMock([{ json: { locations: [] } }]);

    const firstInput = document.getElementById('manualLocationInput');
    firstInput.value = 'Alderaan';
    await popup.handleManualLocationSearch(firstInput);

    simulatePopupTeardown();

    const fetchMock = createFetchMock([]);
    globalThis.fetch = fetchMock;

    const secondInput = document.getElementById('manualLocationInput');
    secondInput.value = 'Alderaan';
    await popup.handleManualLocationSearch(secondInput);

    expect(fetchMock.calls.length).toBe(0);
    expect(geocodeCallsRecorded()).toBe(1);
    const message = document.querySelector('#manualLocationResults .selection-message').textContent;
    expect(message.includes('No matching cities')).toBe(true);
  });

  test('a failed search is not cached and retries on the next attempt', async () => {
    const fetchMock = createFetchMock([
      { ok: false, status: 500, json: {} },
      { json: { locations: [{ name: 'Naboo City', country: 'NB', lat: 10.5, lon: 20.5 }] } }
    ]);
    globalThis.fetch = fetchMock;

    const input = document.getElementById('manualLocationInput');
    input.value = 'Naboo City';
    await popup.handleManualLocationSearch(input);

    const failureMessage = document.querySelector('#manualLocationResults .selection-message').textContent;
    expect(failureMessage.includes('Could not retrieve cities')).toBe(true);

    await popup.handleManualLocationSearch(input);

    expect(fetchMock.calls.length).toBe(2);
    expect(document.querySelectorAll('button.selection-option').length).toBe(1);
  });

  test('renderManualLocationOptions ignores invalid entries', () => {
    popup.renderManualLocationOptions([{ name: 'Nowhere' }]);

    const message = document.querySelector('#manualLocationResults .selection-message').textContent;
    expect(message.includes('No matching cities')).toBe(true);
  });

  test('handleManualLocationClear resets manual location', () => {
    setManualLocation({ name: 'Paris', lat: 48.8566, lon: 2.3522, country: 'FR' });
    localStorage.setItem('sww.cache', JSON.stringify({ planet: 'paris weather' }));
    document.getElementById('manualLocationInput').value = 'Paris';

    popup.handleManualLocationClear();

    expect(document.getElementById('manualLocationResults').textContent).toBe('Using automatic location.');
    expect(localStorage.getItem('manualLocation')).toBeNull();
    expect(localStorage.getItem('sww.cache')).toBeNull();
    expect(document.getElementById('manualLocationInput').value).toBe('');
  });
});

describe('page telemetry', () => {
  const realTrack = Moderok.track;
  const realChrome = globalThis.chrome;
  let sendMessage;

  beforeEach(() => {
    Moderok.track = createSpy();
    sendMessage = createSpy(() => Promise.resolve({ ok: true }));
    globalThis.chrome = { runtime: { sendMessage } };
  });

  afterEach(() => {
    Moderok.track = realTrack;
    globalThis.chrome = realChrome;
    globalThis.__SWW_SKIP_INIT__ = true;
    resetTelemetryForTests();
  });

  const PAGES = [
    ['popup', 'public/popup.html'],
    ['settings', 'public/options.html'],
    ['location_prompt', 'public/options.html#location']
  ];

  test.each(PAGES)('a manual location change reports source %s and never the city', (source, path) => {
    window.happyDOM.setURL(`https://extension.test/${path}`);

    popup.renderManualLocationOptions([{ name: 'Paris', state: '', country: 'FR', lat: 48.8566, lon: 2.3522 }]);
    document.querySelector('button.selection-option').dispatchEvent(new Event('click'));
    popup.handleManualLocationClear();

    // through the worker, as the popup closes as soon as it loses focus
    expect(sendMessage.calls).toEqual([
      [{ type: 'track-event', name: 'manual_location_changed', properties: { action: 'set', country: 'FR', source } }],
      [{ type: 'track-event', name: 'manual_location_changed', properties: { action: 'cleared', source } }]
    ]);
    expect(Moderok.track.calls).toEqual([]);
  });

  test('a setting changed just before the popup closes goes through the worker', () => {
    popup.attachNewtabHandlers();
    const checkbox = document.getElementById('showGoogleApps');
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event('change'));

    expect(sendMessage.calls).toEqual([
      [{ type: 'track-event', name: 'setting_changed', properties: { setting: 'googleApps', enabled: false, surface: 'popup' } }]
    ]);
    expect(Moderok.track.calls).toEqual([]);
  });

  test.each(PAGES.slice(0, 2))('uncaught errors on the %s page are reported under its name', async (page, path) => {
    window.happyDOM.setURL(`https://extension.test/${path}`);
    resetTelemetryForTests();
    globalThis.__SWW_SKIP_INIT__ = false;

    // a query makes a second copy of the module, which runs its page start-up
    await import(`../popup.js?init-${page}`);
    const event = new Event('unhandledrejection');
    event.reason = new TypeError('secret city');
    event.reason.stack = '';
    window.dispatchEvent(event);

    expect(Moderok.track.calls.filter(([name]) => name === 'page_error')).toEqual([
      ['page_error', { page, kind: 'unhandledrejection', errorName: 'TypeError', source: '' }]
    ]);
  });
});

describe('newtab handlers', () => {
  test('requests search and history permissions when search bar enabled', async () => {
    const permissionSpy = createSpy(() => Promise.resolve(true));
    globalThis.chrome = {
      permissions: { request: permissionSpy }
    };

    popup.attachNewtabHandlers();
    const checkbox = document.getElementById('showSearchBar');
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));

    await new Promise((r) => setTimeout(r, 0));

    expect(permissionSpy.calls.length).toBe(1);
    expect(permissionSpy.calls[0][0]).toEqual({ permissions: ['search', 'history'] });
    expect(localStorage.getItem('showSearchBar')).toBe('true');
  });

  test('does not request permission when search bar disabled', async () => {
    const permissionSpy = createSpy(() => Promise.resolve(true));
    globalThis.chrome = {
      permissions: { request: permissionSpy }
    };

    popup.attachNewtabHandlers();
    const checkbox = document.getElementById('showSearchBar');
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event('change'));

    await new Promise((r) => setTimeout(r, 0));

    expect(permissionSpy.calls.length).toBe(0);
    expect(localStorage.getItem('showSearchBar')).toBe('false');
  });

  test('reverts checkbox and shows hint when permission request fails', async () => {
    const permissionSpy = createSpy(() => Promise.reject(new Error('denied')));
    globalThis.chrome = {
      permissions: { request: permissionSpy }
    };

    popup.attachNewtabHandlers();
    const checkbox = document.getElementById('showSearchBar');
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));

    await new Promise((r) => setTimeout(r, 0));

    expect(checkbox.checked).toBe(false);
    expect(localStorage.getItem('showSearchBar')).toBeNull();
    const hint = checkbox.closest('label').nextElementSibling;
    expect(hint.classList.contains('permission-hint')).toBe(true);
  });

  test('reverts checkbox when permission request returns false', async () => {
    const permissionSpy = createSpy(() => Promise.resolve(false));
    globalThis.chrome = {
      permissions: { request: permissionSpy }
    };

    popup.attachNewtabHandlers();
    const checkbox = document.getElementById('showSearchBar');
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));

    await new Promise((r) => setTimeout(r, 0));

    expect(checkbox.checked).toBe(false);
    expect(localStorage.getItem('showSearchBar')).toBeNull();
  });

  test('requests topSites permission when shortcuts enabled', async () => {
    const permissionSpy = createSpy(() => Promise.resolve(true));
    globalThis.chrome = {
      permissions: { request: permissionSpy }
    };

    popup.attachNewtabHandlers();
    const checkbox = document.getElementById('showShortcuts');
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));

    await new Promise((r) => setTimeout(r, 0));

    expect(permissionSpy.calls.length).toBe(1);
    expect(permissionSpy.calls[0][0]).toEqual({ permissions: ['topSites'] });
    expect(localStorage.getItem('showShortcuts')).toBe('true');
  });

  test('shortcuts toggle does not request permission when disabled', async () => {
    const permissionSpy = createSpy(() => Promise.resolve(true));
    globalThis.chrome = {
      permissions: { request: permissionSpy }
    };

    popup.attachNewtabHandlers();
    const checkbox = document.getElementById('showShortcuts');
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event('change'));

    await new Promise((r) => setTimeout(r, 0));

    expect(permissionSpy.calls.length).toBe(0);
    expect(localStorage.getItem('showShortcuts')).toBe('false');
  });

  test.each([
    ['a refusal', () => Promise.resolve(false)],
    ['an error', () => Promise.reject(new Error('denied'))]
  ])('shortcuts stay off after %s from the permission prompt', async (_label, respond) => {
    globalThis.chrome = { permissions: { request: createSpy(respond) } };
    popup.attachNewtabHandlers();
    const checkbox = document.getElementById('showShortcuts');
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 0));

    expect(checkbox.checked).toBe(false);
    expect(localStorage.getItem('showShortcuts')).toBeNull();
    expect(checkbox.closest('label').nextElementSibling.textContent)
      .toBe('Permission required. Toggle this on again to re-request.');
  });

  test('the hyperspace option is stored, and follows the extras it depends on', async () => {
    popup.attachNewtabHandlers();
    const extras = document.getElementById('showExtrasInHyperspace');
    extras.checked = true;
    extras.dispatchEvent(new Event('change'));
    expect(localStorage.getItem('showExtrasInHyperspace')).toBe('true');

    // turning on an extra enables the option; turning the last one off clears it
    const shortcuts = document.getElementById('showShortcuts');
    shortcuts.checked = true;
    shortcuts.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 0));
    expect(extras.disabled).toBe(false);
    expect(extras.checked).toBe(true);

    shortcuts.checked = false;
    shortcuts.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 0));
    expect(extras.disabled).toBe(true);
    expect(localStorage.getItem('showExtrasInHyperspace')).toBe('false');
  });

  test('google apps toggle stores preference', () => {
    popup.attachNewtabHandlers();
    const checkbox = document.getElementById('showGoogleApps');
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event('change'));
    expect(localStorage.getItem('showGoogleApps')).toBe('false');

    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));
    expect(localStorage.getItem('showGoogleApps')).toBe('true');
  });
});
