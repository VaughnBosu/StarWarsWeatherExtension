import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { formatMessage, invalidateLocalizationCache, loadLocalization } from '../i18n.js';
import { createFetchMock } from './testUtils.js';

const realFetch = globalThis.fetch;
const realBrowser = globalThis.browser;
const realChrome = globalThis.chrome;

beforeEach(() => {
  invalidateLocalizationCache();
  globalThis.browser = {
    runtime: {
      getURL: (path) => `chrome-extension://test/${path}`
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

  test('invalidateLocalizationCache forces reload', async () => {
    globalThis.fetch = createFetchMock([
      { json: { greeting: { message: 'Hi' } } },
      { json: { greeting: { message: 'Hola' } } }
    ]);

    const first = await loadLocalization('en');
    invalidateLocalizationCache('en');
    const second = await loadLocalization('en');

    expect(first).not.toBe(second);
    expect(second.getMessage('greeting')).toBe('Hola');
    expect(globalThis.fetch.calls.length).toBe(2);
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

  test.each([
    ['en', '_locales/en/messages.json', 'en'],
    ['es-MX', '_locales/es/messages.json', 'es'],
    ['ZH', '_locales/zh_TW/messages.json', 'zh'],
    ['zh-Hant-TW', '_locales/zh_TW/messages.json', 'zh'],
    ['fr', '_locales/en/messages.json', 'en'],
    [undefined, '_locales/en/messages.json', 'en']
  ])('language %s loads %s', async (requested, path, language) => {
    globalThis.fetch = createFetchMock([{ json: { greeting: { message: 'x' } } }]);
    const localization = await loadLocalization(requested);
    expect(String(globalThis.fetch.calls[0])).toEndWith(path);
    expect(localization.language).toBe(language);
  });
});
