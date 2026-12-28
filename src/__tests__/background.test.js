import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createSpy } from './testUtils.js';
import { Moderok } from '../vendor/moderok.js';

describe('background service worker', () => {
  let installHandler = null;
  let messageHandler = null;
  let tabsCreateSpy;
  let realChrome;
  let initOptions = null;
  const realInit = Moderok.init;

  afterAll(() => {
    Moderok.init = realInit;
    if (realChrome) {
      globalThis.chrome = realChrome;
    } else {
      delete globalThis.chrome;
    }
  });

  test('registers listeners on import', async () => {
    realChrome = globalThis.chrome;
    const addListenerSpy = createSpy((handler) => { installHandler = handler; });
    const onMessageSpy = createSpy((handler) => { messageHandler = handler; });
    tabsCreateSpy = createSpy();
    Moderok.init = (options) => {
      initOptions = options;
      return realInit(options);
    };

    globalThis.chrome = {
      runtime: {
        OnInstalledReason: { INSTALL: 'install' },
        onInstalled: { addListener: addListenerSpy },
        onMessage: { addListener: onMessageSpy },
        getURL: (path) => `chrome-extension://test/${path}`
      },
      tabs: { create: tabsCreateSpy },
      history: {},
      search: {}
    };

    await import('../background.js');

    // trackErrors would spend the event quota on __error events
    expect({ ...initOptions, appKey: undefined }).toEqual({
      appKey: undefined,
      trackUninstalls: true,
      trackErrors: false
    });
    expect(typeof initOptions.appKey).toBe('string');

    // SDK registers its own onInstalled listener first, the extension's is second
    expect(addListenerSpy.calls.length).toBe(2);
    installHandler = addListenerSpy.calls[1][0];
    expect(typeof installHandler).toBe('function');
    expect(onMessageSpy.calls.length).toBe(1);
    expect(typeof messageHandler).toBe('function');
  });

  test('opens onboarding on install', () => {
    installHandler({ reason: 'install' });
    expect(tabsCreateSpy.calls.length).toBe(1);
    expect(tabsCreateSpy.calls[0][0].url).toBe('chrome-extension://test/public/onboarding.html');
  });

  test('ignores non-install reasons', () => {
    installHandler({ reason: 'update' });
    expect(tabsCreateSpy.calls.length).toBe(1);
  });

  test('handles history-search message', async () => {
    const mockResults = [
      { url: 'https://example.com', title: 'Example', visitCount: 5 }
    ];
    globalThis.chrome.history.search = createSpy(() => Promise.resolve(mockResults));

    const sendResponse = createSpy();
    const keepOpen = messageHandler({ type: 'history-search', query: 'ex' }, {}, sendResponse);
    expect(keepOpen).toBe(true);

    await new Promise((r) => setTimeout(r, 10));

    expect(globalThis.chrome.history.search.calls.length).toBe(1);
    expect(globalThis.chrome.history.search.calls[0][0]).toEqual({ text: 'ex', maxResults: 10, startTime: 0 });
    expect(sendResponse.calls.length).toBe(1);
    expect(sendResponse.calls[0][0]).toEqual(mockResults);
  });

  test('handles history-search failure gracefully', async () => {
    globalThis.chrome.history.search = createSpy(() => Promise.reject(new Error('fail')));

    const sendResponse = createSpy();
    messageHandler({ type: 'history-search', query: 'fail' }, {}, sendResponse);

    await new Promise((r) => setTimeout(r, 10));
    expect(sendResponse.calls.length).toBe(1);
    expect(sendResponse.calls[0][0]).toEqual([]);
  });

  test('handles search-query message, defaulting to the current tab', async () => {
    globalThis.chrome.search.query = createSpy(() => Promise.resolve());

    const sendResponse = createSpy();
    expect(messageHandler({ type: 'search-query', text: 'weather', disposition: 'NEW_TAB' }, {}, sendResponse)).toBe(true);
    messageHandler({ type: 'search-query', text: 'wind' }, {}, sendResponse);
    await new Promise((r) => setTimeout(r, 0));

    expect(globalThis.chrome.search.query.calls).toEqual([
      [{ text: 'weather', disposition: 'NEW_TAB' }],
      [{ text: 'wind', disposition: 'CURRENT_TAB' }]
    ]);
    expect(sendResponse.calls).toEqual([[{ ok: true }], [{ ok: true }]]);
  });

  test.each([
    ['rejects', () => Promise.reject(new Error('No default search provider'))],
    ['throws', () => { throw new Error('Invalid disposition'); }]
  ])('reports a search the browser %s so the page can fall back', async (_label, query) => {
    globalThis.chrome.search.query = createSpy(query);
    const sendResponse = createSpy();
    messageHandler({ type: 'search-query', text: 'weather' }, {}, sendResponse);
    await new Promise((r) => setTimeout(r, 0));
    expect(sendResponse.calls).toEqual([[{ ok: false }]]);
  });

  test('handles history-search when chrome.history is unavailable', () => {
    const savedHistory = globalThis.chrome.history;
    delete globalThis.chrome.history;

    const sendResponse = createSpy();
    const keepOpen = messageHandler({ type: 'history-search', query: 'test' }, {}, sendResponse);
    expect(keepOpen).toBe(true);
    expect(sendResponse.calls.length).toBe(1);
    expect(sendResponse.calls[0][0]).toEqual([]);

    globalThis.chrome.history = savedHistory;
  });

  test('handles search-query when chrome.search is unavailable', () => {
    const savedSearch = globalThis.chrome.search;
    delete globalThis.chrome.search;

    const sendResponse = createSpy();
    messageHandler({ type: 'search-query', text: 'weather', disposition: 'CURRENT_TAB' }, {}, sendResponse);

    expect(sendResponse.calls.length).toBe(1);
    expect(sendResponse.calls[0][0]).toEqual({ ok: false });

    globalThis.chrome.search = savedSearch;
  });

  describe('track-event', () => {
    const realTrack = Moderok.track;
    const realFlush = Moderok.flush;

    afterEach(() => {
      Moderok.track = realTrack;
      Moderok.flush = realFlush;
    });

    test('tracks at once, then replies when the flush has settled', async () => {
      let finishFlush;
      const order = [];
      Moderok.track = createSpy(() => { order.push('track'); });
      Moderok.flush = () => {
        order.push('flush');
        return new Promise((resolve) => { finishFlush = resolve; });
      };

      const sendResponse = createSpy();
      const properties = { surface: 'popup' };
      expect(messageHandler({ type: 'track-event', name: 'tour_opened', properties }, {}, sendResponse)).toBe(true);
      expect(Moderok.track.calls).toEqual([['tour_opened', properties]]);
      expect(order).toEqual(['track', 'flush']);

      await new Promise((r) => setTimeout(r, 0));
      expect(sendResponse.calls).toEqual([]);

      finishFlush();
      await new Promise((r) => setTimeout(r, 0));
      expect(sendResponse.calls).toEqual([[{ ok: true }]]);
    });

    test.each([
      ['rejects', () => Promise.reject(new Error('offline'))],
      ['throws', () => { throw new Error('offline'); }]
    ])('still accepts the event when the flush %s, as the SDK retries it', async (_label, flush) => {
      Moderok.track = createSpy();
      Moderok.flush = flush;
      const realWarn = console.warn;
      console.warn = () => {};
      const sendResponse = createSpy();
      try {
        // properties are optional
        expect(messageHandler({ type: 'track-event', name: 'tour_viewed' }, {}, sendResponse)).toBe(true);
        await new Promise((r) => setTimeout(r, 0));
      } finally {
        console.warn = realWarn;
      }
      expect(Moderok.track.calls).toEqual([['tour_viewed', undefined]]);
      expect(sendResponse.calls).toEqual([[{ ok: true }]]);
    });

    test('refuses the event when the SDK throws, so the page can send it', () => {
      Moderok.track = () => { throw new Error('broken'); };
      Moderok.flush = createSpy();
      const sendResponse = createSpy();
      messageHandler({ type: 'track-event', name: 'tour_opened' }, {}, sendResponse);
      expect(sendResponse.calls).toEqual([[{ ok: false }]]);
      expect(Moderok.flush.calls).toEqual([]);
    });

    test.each([
      ['no name', {}],
      ['an empty name', { name: '' }],
      ['a name that is not a string', { name: 7 }],
      ['a name reserved for the SDK', { name: '__install' }],
      ['array properties', { name: 'tour_opened', properties: ['x'] }],
      ['null properties', { name: 'tour_opened', properties: null }],
      ['string properties', { name: 'tour_opened', properties: 'x' }]
    ])('refuses %s', (_label, fields) => {
      Moderok.track = createSpy();
      const sendResponse = createSpy();
      messageHandler({ type: 'track-event', ...fields }, {}, sendResponse);
      expect(sendResponse.calls).toEqual([[{ ok: false }]]);
      expect(Moderok.track.calls).toEqual([]);
    });
  });

  describe('track-event with a key', () => {
    const realTrack = Moderok.track;
    const realFlush = Moderok.flush;
    const DELIVERED_KEY = 'sww.deliveredRollups';
    let store;

    beforeEach(() => {
      store = {};
      Moderok.track = createSpy();
      Moderok.flush = () => Promise.resolve();
      globalThis.chrome.storage = {
        local: {
          get: async (key) => ({ [key]: store[key] }),
          set: async (values) => { Object.assign(store, values); }
        }
      };
    });

    afterEach(() => {
      Moderok.track = realTrack;
      Moderok.flush = realFlush;
      delete globalThis.chrome.storage;
    });

    function deliver(key, tabs = 1) {
      return new Promise((resolve) => {
        const message = { type: 'track-event', name: 'daily_activity', properties: { tabs }, key };
        expect(messageHandler(message, {}, resolve)).toBe(true);
      });
    }

    test('tracks each key once and confirms every copy', async () => {
      // the first two overlap, as from two pages at once
      expect(await Promise.all([deliver('u:d:0'), deliver('u:d:0')])).toEqual([{ ok: true }, { ok: true }]);
      expect(await deliver('u:d:0')).toEqual({ ok: true });
      expect(await deliver('u:d:1', 2)).toEqual({ ok: true });
      expect(Moderok.track.calls).toEqual([['daily_activity', { tabs: 1 }], ['daily_activity', { tabs: 2 }]]);
    });

    test('remembers keys across worker restarts, but not without limit', async () => {
      store[DELIVERED_KEY] = Array.from({ length: 50 }, (_, i) => `old:${i}`);
      await deliver('old:49');
      expect(Moderok.track.calls).toEqual([]);
      await deliver('new');
      expect(store[DELIVERED_KEY]).toHaveLength(50);
      expect(store[DELIVERED_KEY].at(-1)).toBe('new');
    });

    test('refuses an event the SDK throws on, so it is kept, and still takes the next', async () => {
      const working = Moderok.track;
      Moderok.track = () => { throw new Error('broken'); };
      expect(await deliver('u:d:0')).toEqual({ ok: false });
      Moderok.track = working;
      expect(await deliver('u:d:0')).toEqual({ ok: true });
      expect(working.calls).toHaveLength(1);
    });

    test('still sends when extension storage fails', async () => {
      const fail = async () => { throw new Error('storage'); };
      globalThis.chrome.storage.local = { get: fail, set: fail };
      const realWarn = console.warn;
      console.warn = () => {};
      try {
        expect(await deliver('u:d:0')).toEqual({ ok: true });
      } finally {
        console.warn = realWarn;
      }
      expect(Moderok.track.calls).toHaveLength(1);
    });
  });

  test('ignores messages with no type or an unknown one', () => {
    const sendResponse = createSpy();
    expect(messageHandler({}, {}, sendResponse)).toBeUndefined();
    expect(messageHandler(null, {}, sendResponse)).toBeUndefined();
    expect(messageHandler({ type: 'something-else' }, {}, sendResponse)).toBeUndefined();
    expect(sendResponse.calls.length).toBe(0);
  });
});
