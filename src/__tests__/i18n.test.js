import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { applyTranslations, formatMessage, invalidateLocalizationCache, loadLocalization } from '../i18n.js';
import { createFetchMock, createLocalizationMock, installDom, teardownDom } from './testUtils.js';

const EXTENSION_ORIGIN = 'chrome-extension://test/';

const realFetch = globalThis.fetch;
const realBrowser = globalThis.browser;
const realChrome = globalThis.chrome;

beforeEach(() => {
  invalidateLocalizationCache();
  globalThis.browser = {
    runtime: {
      getURL: (path) => `${EXTENSION_ORIGIN}${path}`
    }
  };
  delete globalThis.chrome;
});

afterEach(() => {
  invalidateLocalizationCache();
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
});

describe('formatMessage', () => {
  test('replaces placeholders', () => {
    expect(formatMessage('Hello $1 $1', ['there'])).toBe('Hello there there');
    expect(formatMessage('$2 after $1', ['first', 'second'])).toBe('second after first');
    expect(formatMessage('$1 of $2', [3, 13])).toBe('3 of 13');
  });

  test('inserts values literally and leaves unmatched placeholders alone', () => {
    // a place name is arbitrary text; "$&" and "$1" in it are not replacement patterns
    expect(formatMessage('Weather in: $1', ['A$&B'])).toBe('Weather in: A$&B');
    expect(formatMessage('$1 and $2', ['$2', 'x'])).toBe('$2 and x');
    expect(formatMessage('$1 costs $10', ['It'])).toBe('It costs $10');
    expect(formatMessage('$1 $2', ['only'])).toBe('only $2');
  });

  test('returns template when no substitutions', () => {
    expect(formatMessage('Hello', null)).toBe('Hello');
    expect(formatMessage(null, ['x'])).toBe('');
  });
});

describe('loadLocalization', () => {
  test('loads and caches locale', async () => {
    globalThis.fetch = createFetchMock([
      {
        json: {
          greeting: { message: 'Hello $1' }
        }
      }
    ]);

    const first = await loadLocalization('en');
    const second = await loadLocalization('en');

    expect(first).toBe(second);
    expect(first.getMessage('greeting', ['World'])).toBe('Hello World');
    expect(globalThis.fetch.calls.length).toBe(1);
  });

  test('invalidating one language reloads that one and leaves the others cached', async () => {
    globalThis.fetch = createFetchMock([
      { json: { greeting: { message: 'Hi' } } },
      { json: { greeting: { message: 'Hola' } } },
      { json: { greeting: { message: 'Hello' } } }
    ]);

    const first = await loadLocalization('en');
    await loadLocalization('es');
    invalidateLocalizationCache('en');
    const second = await loadLocalization('en');

    expect(first).not.toBe(second);
    expect(second.getMessage('greeting')).toBe('Hello');
    expect((await loadLocalization('es')).getMessage('greeting')).toBe('Hola');
    expect(globalThis.fetch.calls.length).toBe(3);
  });

  test('falls back to default locale on failure', async () => {
    globalThis.fetch = createFetchMock([
      { ok: false, status: 404, json: {} },
      { json: { greeting: { message: 'Hello' } } }
    ]);

    const localization = await loadLocalization('es');
    expect(localization.language).toBe('en');
    expect(localization.getMessage('greeting')).toBe('Hello');
    expect(globalThis.fetch.calls.length).toBe(2);
  });

  test('rejects when English itself cannot be loaded', async () => {
    globalThis.fetch = createFetchMock([{ ok: false, status: 404 }]);

    await expect(loadLocalization('en')).rejects.toThrow('Failed to load locale file: 404');
    expect(globalThis.fetch.calls.length).toBe(1);
  });

  test('returns empty string for missing keys', async () => {
    globalThis.fetch = createFetchMock([
      { json: {} }
    ]);

    const localization = await loadLocalization('en');
    expect(localization.getMessage('missing_key')).toBe('');
  });

  test('throws when runtime missing', async () => {
    delete globalThis.browser;
    delete globalThis.chrome;
    globalThis.fetch = createFetchMock([{ json: {} }]);

    await expect(loadLocalization('en')).rejects.toThrow('Browser runtime is not available');
    expect(globalThis.fetch.calls.length).toBe(0);
  });

  // served from the repo, so a language whose folder is missing or misnamed fails here
  test.each([
    ['en', 'en', 'en'],
    ['es-MX', 'es', 'es'],
    ['ZH', 'zh_TW', 'zh'],
    ['zh-Hant-TW', 'zh_TW', 'zh'],
    ['fr', 'en', 'en'],
    [undefined, 'en', 'en']
  ])('language %s loads the bundled %s messages', async (requested, folder, language) => {
    const bundled = (path) => JSON.parse(readFileSync(join(import.meta.dir, '..', '..', path), 'utf8'));
    globalThis.fetch = async (url) => ({ ok: true, json: async () => bundled(url.slice(EXTENSION_ORIGIN.length)) });

    const localization = await loadLocalization(requested);

    expect(localization.language).toBe(language);
    expect(localization.getMessage('popup_all_settings'))
      .toBe(bundled(`_locales/${folder}/messages.json`).popup_all_settings.message);
  });

  // Chrome has no `browser`, and only the new tab loads the polyfill that adds it
  test('works through chrome.runtime when there is no browser global', async () => {
    globalThis.chrome = globalThis.browser;
    delete globalThis.browser;
    globalThis.fetch = createFetchMock([{ json: { greeting: { message: 'Hello' } } }]);

    expect((await loadLocalization('en')).getMessage('greeting')).toBe('Hello');
    expect(globalThis.fetch.calls).toEqual([`${EXTENSION_ORIGIN}_locales/en/messages.json`]);
  });
});

describe('applyTranslations', () => {
  afterEach(teardownDom);

  test('fills each kind of marked element, the tab title and the page language', () => {
    installDom(`
      <p data-i18n="text"></p>
      <div data-i18n-html="html"></div>
      <input data-i18n-placeholder="placeholder">
      <button data-i18n-aria-label="label"></button>
    `);

    applyTranslations(createLocalizationMock({
      text: '1 < 2 & <b>plain</b>',
      html: 'By <a href="https://example.com">me</a>',
      placeholder: 'City',
      label: 'Close',
      title: 'Settings'
    }, 'zh'), { titleKey: 'title' });

    expect(document.querySelector('p').textContent).toBe('1 < 2 & <b>plain</b>');
    expect(document.querySelector('div a').textContent).toBe('me');
    expect(document.querySelector('input').getAttribute('placeholder')).toBe('City');
    expect(document.querySelector('button').getAttribute('aria-label')).toBe('Close');
    expect(document.title).toBe('Settings');
    // `zh` alone would let the browser pick Simplified Chinese glyphs
    expect(document.documentElement.lang).toBe('zh-TW');
  });

  test('a missing message keeps the label and title already in the markup', () => {
    installDom('<button data-i18n-aria-label="missing" aria-label="Back"></button>');
    document.title = 'Tour the Galaxy';

    applyTranslations(createLocalizationMock({}, 'es'), { titleKey: 'missing' });

    expect(document.querySelector('button').getAttribute('aria-label')).toBe('Back');
    expect(document.title).toBe('Tour the Galaxy');
    expect(document.documentElement.lang).toBe('es');
  });
});
