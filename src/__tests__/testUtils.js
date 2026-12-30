import { Window } from 'happy-dom';
import { formatMessage } from '../i18n.js';

export function createSpy(impl = () => {}) {
  const spy = (...args) => {
    spy.calls.push(args);
    return impl(...args);
  };
  spy.calls = [];
  return spy;
}

function createStorageMock(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    _store: store
  };
}

export function installStorageMock(initial = {}) {
  const storage = createStorageMock(initial);
  globalThis.localStorage = storage;
  return storage;
}

export function installDom(html = '') {
  const window = new Window();
  const { document } = window;
  document.body.innerHTML = html;
  globalThis.window = window;
  globalThis.document = document;
  globalThis.Event = window.Event;
  globalThis.KeyboardEvent = window.KeyboardEvent;
  globalThis.MutationObserver = window.MutationObserver;
  return window;
}

/** Answers the device's reduced-motion query for the current test DOM. */
export function setReducedMotion(reduce) {
  globalThis.window.matchMedia = (query) => ({
    matches: reduce && query === '(prefers-reduced-motion: reduce)'
  });
}

export function teardownDom() {
  delete globalThis.window;
  delete globalThis.document;
  delete globalThis.Event;
  delete globalThis.KeyboardEvent;
  delete globalThis.MutationObserver;
}

export function installNavigator(window, overrides = {}) {
  const base = window?.navigator ?? {};
  globalThis.navigator = { ...base, ...overrides };
  return globalThis.navigator;
}

export function createFetchMock(responses = []) {
  const calls = [];
  const fetchMock = async (input) => {
    calls.push(String(input));
    if (responses.length === 0) {
      throw new Error('Unexpected fetch call');
    }
    const { ok = true, status = 200, headers = {}, json = {} } = responses.shift();
    return {
      ok,
      status,
      headers: { get: (name) => headers[name] ?? null },
      json: async () => json
    };
  };
  fetchMock.calls = calls;
  return fetchMock;
}

export function createLocalizationMock(messages = {}, language = 'en') {
  return {
    language,
    getMessage(key, substitutions = []) {
      const entry = messages[key];
      if (!entry) {
        return '';
      }
      // the production formatter, so tests exercise the real substitution rules
      return formatMessage(entry.message ?? entry, Array.isArray(substitutions) ? substitutions : [substitutions]);
    }
  };
}

export function installRuntimeMock() {
  const runtime = { getURL: (path) => `chrome-extension://test/${path}` };
  globalThis.browser = { runtime };
  delete globalThis.chrome;
  return runtime;
}
