import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { createSpy, installStorageMock } from './testUtils.js';
import { MODEROK_APP_KEY } from '../env.js';
import { readTelemetryState, writeTelemetryState } from '../storage.js';
import { recordTabOpen, resetTelemetryForTests } from '../telemetry.js';
import { Moderok } from '../vendor/moderok.js';

globalThis.__SWW_SKIP_INIT__ = true;

const real = {
  chrome: globalThis.chrome,
  localStorage: globalThis.localStorage,
  init: Moderok.init,
  track: Moderok.track,
  flush: Moderok.flush,
  warn: console.warn,
  error: console.error
};

let workersStarted = 0;
let onInstalled;
let onMessage;
/** What chrome.storage.local holds; it outlives the worker. */
let stored;

/**
 * A new query string gives a new module, so this is also what the browser does on a restart.
 * Loaded with require because the listeners must be there as soon as the script has run: the
 * browser drops the event that woke the worker if they are added later.
 */
function startWorker() {
  workersStarted += 1;
  onInstalled = undefined;
  onMessage = undefined;
  require(`../background.js?worker=${workersStarted}`);
}

/**
 * chrome.runtime.sendMessage as a page sees it: unless the listener returns true, the channel
 * closes with it and a later answer is lost.
 */
function send(message) {
  return new Promise((resolve) => {
    if (onMessage(message, {}, resolve) !== true) {
      resolve(undefined);
    }
  });
}

beforeEach(() => {
  stored = {};
  globalThis.chrome = {
    runtime: {
      OnInstalledReason: { INSTALL: 'install' },
      onInstalled: { addListener: (listener) => { onInstalled = listener; } },
      onMessage: { addListener: (listener) => { onMessage = listener; } },
      getURL: (path) => `chrome-extension://test/${path}`
    },
    tabs: { create: createSpy() },
    history: { search: createSpy(async () => []) },
    search: { query: createSpy(async () => {}) },
    storage: {
      local: {
        get: async (key) => ({ [key]: stored[key] }),
        set: async (values) => { Object.assign(stored, values); }
      }
    }
  };
  Moderok.init = createSpy();
  Moderok.track = createSpy();
  Moderok.flush = createSpy(async () => {});
  startWorker();
});

afterEach(() => {
  Object.assign(Moderok, { init: real.init, track: real.track, flush: real.flush });
  Object.assign(console, { warn: real.warn, error: real.error });
  for (const name of ['chrome', 'localStorage']) {
    if (real[name] === undefined) delete globalThis[name]; else globalThis[name] = real[name];
  }
});

describe('starting up', () => {
  test('starts analytics without the uncapped error events', () => {
    expect(Moderok.init.calls).toEqual([[{
      appKey: MODEROK_APP_KEY,
      trackUninstalls: true,
      trackErrors: false
    }]]);
  });

  test('still answers pages when analytics cannot start', async () => {
    Moderok.init = () => { throw new Error('broken'); };
    console.error = createSpy();
    startWorker();
    expect(await send({ type: 'search-query', text: 'weather' })).toEqual({ ok: true });
  });

  test('opens the setup page on install', () => {
    onInstalled({ reason: 'install' });
    expect(chrome.tabs.create.calls).toEqual([[{ url: 'chrome-extension://test/public/onboarding.html' }]]);
    expect(existsSync(new URL('../../public/onboarding.html', import.meta.url))).toBe(true);
  });

  test.each(['update', 'chrome_update'])('opens nothing on %s', (reason) => {
    onInstalled({ reason });
    expect(chrome.tabs.create.calls).toEqual([]);
  });
});

test.each([
  ['a wake-up call', { type: 'wake' }],
  ['a message with no type', {}],
  ['an empty message', null]
])('leaves %s unanswered', (_label, message) => {
  const answer = createSpy();
  // returning true would keep the page waiting for an answer that never comes
  expect(onMessage(message, {}, answer)).toBeUndefined();
  expect(answer.calls).toEqual([]);
});

describe('history-search', () => {
  test('answers with matches from the whole history, not just the last day', async () => {
    const matches = [{ url: 'https://example.com', title: 'Example', visitCount: 5 }];
    chrome.history.search = createSpy(async () => matches);
    expect(await send({ type: 'history-search', query: 'ex' })).toEqual(matches);
    // the browser only looks back 24 hours without a startTime
    expect(chrome.history.search.calls).toEqual([[{ text: 'ex', maxResults: 10, startTime: 0 }]]);
  });

  test.each([
    ['the permission was never given', undefined],
    ['the lookup rejects', { search: () => Promise.reject(new Error('fail')) }],
    // as in a worker still running after the permission was given back
    ['the lookup throws', { search: () => { throw new Error("'history.search' is not available in this context."); } }]
  ])('answers with nothing when %s', async (_label, history) => {
    chrome.history = history;
    expect(await send({ type: 'history-search', query: 'ex' })).toEqual([]);
  });
});

describe('search-query', () => {
  test.each([
    ['where the page asked', { disposition: 'NEW_TAB' }, 'NEW_TAB'],
    ['in the current tab by default', {}, 'CURRENT_TAB']
  ])('searches %s', async (_label, fields, disposition) => {
    expect(await send({ type: 'search-query', text: 'weather', ...fields })).toEqual({ ok: true });
    expect(chrome.search.query.calls).toEqual([[{ text: 'weather', disposition }]]);
  });

  test.each([
    ['has no search API', undefined],
    ['rejects', { query: () => Promise.reject(new Error('No default search provider')) }],
    ['throws', { query: () => { throw new Error('Invalid disposition'); } }]
  ])('reports a search the browser %s, so the page can fall back', async (_label, search) => {
    chrome.search = search;
    expect(await send({ type: 'search-query', text: 'weather' })).toEqual({ ok: false });
  });
});

describe('track-event', () => {
  test.each([
    ['without a key', undefined],
    ['with a key', 'u:d:0']
  ])('an event %s is answered only once it has been sent', async (_label, key) => {
    const order = [];
    Moderok.track = (...args) => { order.push(args); };
    Moderok.flush = async () => {
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      order.push('sent');
    };
    const properties = { surface: 'popup' };
    const answer = await send({ type: 'track-event', name: 'tour_opened', properties, key });
    order.push(answer);
    expect(order).toEqual([['tour_opened', properties], 'sent', { ok: true }]);
  });

  test('is with the SDK before the listener returns, as pages assume when the reply is lost', () => {
    send({ type: 'track-event', name: 'tour_viewed' });
    expect(Moderok.track.calls).toEqual([['tour_viewed', undefined]]);
  });

  test.each([
    ['rejects', () => Promise.reject(new Error('offline'))],
    ['throws', () => { throw new Error('offline'); }]
  ])('is still accepted when the flush %s, as the SDK retries it', async (_label, flush) => {
    Moderok.flush = flush;
    console.warn = createSpy();
    expect(await send({ type: 'track-event', name: 'tour_viewed' })).toEqual({ ok: true });
    expect(Moderok.track.calls).toHaveLength(1);
  });

  test('is refused when the SDK throws, so the page can send it', async () => {
    Moderok.track = () => { throw new Error('broken'); };
    expect(await send({ type: 'track-event', name: 'tour_opened' })).toEqual({ ok: false });
  });

  test.each([
    ['no name', {}],
    ['an empty name', { name: '' }],
    ['a name that is not a string', { name: 7 }],
    ['a name reserved for the SDK', { name: '__install' }],
    ['array properties', { name: 'tour_opened', properties: ['x'] }],
    ['null properties', { name: 'tour_opened', properties: null }],
    ['string properties', { name: 'tour_opened', properties: 'x' }]
  ])('is refused with %s', async (_label, fields) => {
    expect(await send({ type: 'track-event', ...fields })).toEqual({ ok: false });
    expect(Moderok.track.calls).toEqual([]);
  });
});

describe('track-event with a key', () => {
  const deliver = (key, tabs = 1) => send({ type: 'track-event', name: 'daily_activity', properties: { tabs }, key });

  test('is tracked once however often it is sent, and every copy is confirmed', async () => {
    // the first two overlap, as from two pages at once
    expect(await Promise.all([deliver('u:d:0'), deliver('u:d:0')])).toEqual([{ ok: true }, { ok: true }]);
    expect(await deliver('u:d:0')).toEqual({ ok: true });
    expect(await deliver('u:d:1', 2)).toEqual({ ok: true });
    expect(Moderok.track.calls).toEqual([['daily_activity', { tabs: 1 }], ['daily_activity', { tabs: 2 }]]);
  });

  test('is still known after the worker restarts', async () => {
    await Promise.all([deliver('u:d:0'), deliver('u:d:1')]);
    startWorker();
    expect(await Promise.all([deliver('u:d:0'), deliver('u:d:1')])).toEqual([{ ok: true }, { ok: true }]);
    expect(Moderok.track.calls).toHaveLength(2);
  });

  test('is still known after the update from 2.6, which kept its keys here', async () => {
    stored['sww.deliveredRollups'] = ['u:d:0'];
    expect(await deliver('u:d:0')).toEqual({ ok: true });
    expect(Moderok.track.calls).toEqual([]);
  });

  test('is forgotten in the end, oldest first, so storage does not grow forever', async () => {
    const keys = Array.from({ length: 60 }, (_, index) => `u:d:${index}`);
    for (const key of keys) await deliver(key);
    expect(Object.values(stored).flat().length).toBeLessThanOrEqual(50);

    // a page can be holding this many it has not heard back about
    for (const key of keys.slice(-10)) await deliver(key);
    expect(Moderok.track.calls).toHaveLength(60);
  });

  test('is refused and not remembered when the SDK throws, and the next still gets through', async () => {
    const { track } = Moderok;
    Moderok.track = () => { throw new Error('broken'); };
    expect(await deliver('u:d:0')).toEqual({ ok: false });
    Moderok.track = track;
    expect(await deliver('u:d:0')).toEqual({ ok: true });
    expect(track.calls).toHaveLength(1);
  });

  test.each(['get', 'set'])('is still sent when extension storage fails to %s', async (method) => {
    chrome.storage.local[method] = async () => { throw new Error('storage'); };
    console.warn = createSpy();
    expect(await deliver('u:d:0')).toEqual({ ok: true });
    expect(Moderok.track.calls).toHaveLength(1);
  });
});

// The page tests answer these messages themselves, so only here would a renamed field show up.
describe('with the real pages on the other end', () => {
  let answers;
  let search;

  beforeEach(async () => {
    search = await import('../search.js');
    installStorageMock();
    resetTelemetryForTests();
    answers = [];
    chrome.runtime.sendMessage = (message) => {
      const answer = send(message);
      answers.push(answer);
      return answer;
    };
  });

  afterEach(() => {
    resetTelemetryForTests();
  });

  test('a search typed on the new tab reaches the browser and is counted', async () => {
    search.handleSearchSubmit(null, { searchInput: { value: 'tatooine' } });
    expect(await Promise.all(answers)).toEqual([{ ok: true }, { ok: true }]);
    expect(chrome.search.query.calls).toEqual([[{ text: 'tatooine', disposition: 'CURRENT_TAB' }]]);
    expect(Moderok.track.calls).toEqual([['search_performed', { kind: 'query' }]]);
  });

  test('history suggestions come back to the search box', async () => {
    chrome.history.search = createSpy(async ({ text }) => [{ url: `https://${text}.test/`, title: 'Found', visitCount: 3 }]);
    expect(await search.fetchHistorySuggestions('hoth')).toEqual([
      { url: 'https://hoth.test/', title: 'Found', visitCount: 3 }
    ]);
  });

  test("yesterday's activity is counted once though the page closed and the worker restarted", async () => {
    // user-2 is in the sample that reports daily activity
    writeTelemetryState({ id: 'user-2', date: '2020-01-01', tabs: 3 });
    const { sendMessage } = chrome.runtime;
    chrome.runtime.sendMessage = (message) => {
      sendMessage(message);
      return new Promise(() => {});
    };
    recordTabOpen();
    await Promise.all(answers);
    expect(Moderok.track.calls).toEqual([['daily_activity', expect.objectContaining({ date: '2020-01-01', tabs: 3 })]]);

    // the next tab knows only what the closed one left in storage
    const record = readTelemetryState();
    expect(record.outbox).toHaveLength(1);
    resetTelemetryForTests();
    writeTelemetryState(record);
    startWorker();
    chrome.runtime.sendMessage = sendMessage;
    recordTabOpen();
    await Promise.all(answers);
    expect(Moderok.track.calls).toHaveLength(1);
    expect(readTelemetryState().outbox).toEqual([]);
  });
});
