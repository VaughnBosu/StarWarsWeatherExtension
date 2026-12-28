import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createSpy, installDom, installStorageMock, teardownDom } from './testUtils.js';
import { Moderok } from '../vendor/moderok.js';
import {
  DAILY_ACTIVITY_SAMPLE,
  MAX_OUTBOX,
  MAX_PARTIAL_FLUSHES,
  NEW_TAB_SAMPLE,
  PARTIAL_FLUSH_INTERVAL_MS,
  flushDailyActivity,
  hashBucket,
  installErrorReporting,
  recordError,
  recordGeocodeCall,
  recordLocationRetry,
  recordTabOpen,
  recordTabOutcome,
  recordWeatherCall,
  resetTelemetryForTests,
  track,
  trackBeforeLeaving,
  wakeWorker
} from '../telemetry.js';
import { STORAGE_KEYS, writeTelemetryState } from '../storage.js';

// Buckets are 0..9999. Asserted below so a hash change fails here instead of silently
// reshuffling live cohorts.
const ID_IN_BOTH_COHORTS = 'user-132'; // bucket 5    -> daily_activity + new_tab
const ID_IN_ROLLUP_ONLY = 'user-2'; //    bucket 1357 -> daily_activity only
const ID_IN_NO_COHORT = 'user-0'; //      bucket 6119 -> neither

const realDateNow = Date.now;
let tracked = [];
let realTrack;
let realFlush;
let realChrome;
/** How the background worker answers a rollup; tests swap it for one that never does. */
let answerRollup;
let clock = 0;

/** Lets the worker's answer land. A macro task drains the microtask chain. */
function settleFlush() {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/** What a fresh page starts with: the stored record and none of the last page's memory. */
function reopenPage() {
  const record = storedState();
  resetTelemetryForTests();
  writeTelemetryState(record);
}

function setToday(dateString) {
  clock = Date.parse(`${dateString}T12:00:00.000Z`);
  Date.now = () => clock;
}

/** Moves time within the same UTC day, which the mid-day flush throttle keys off. */
function advance(ms) {
  clock += ms;
}

function seedUser(id) {
  writeTelemetryState({ id });
}

function eventsNamed(name) {
  return tracked.filter((event) => event.name === name);
}

/** The `key` the worker de-duplicates on, for every rollup sent. */
function rollupKeys() {
  return eventsNamed('daily_activity').map((event) => event.key);
}

function storedState() {
  const raw = localStorage.getItem(STORAGE_KEYS.telemetry);
  return raw ? JSON.parse(raw) : null;
}

beforeEach(() => {
  installStorageMock();
  tracked = [];
  realTrack = Moderok.track;
  Moderok.track = (name, properties) => {
    tracked.push({ name, properties });
  };
  realFlush = Moderok.flush;
  Moderok.flush = () => Promise.resolve();
  realChrome = globalThis.chrome;
  answerRollup = () => Promise.resolve({ ok: true });
  globalThis.chrome = {
    runtime: {
      sendMessage({ type, name, properties, key }) {
        if (type !== 'track-event') {
          return Promise.resolve();
        }
        tracked.push({ name, properties, key });
        return answerRollup();
      }
    }
  };
  setToday('2026-07-28');
  resetTelemetryForTests();
});

afterEach(() => {
  Moderok.track = realTrack;
  Moderok.flush = realFlush;
  if (realChrome) {
    globalThis.chrome = realChrome;
  } else {
    delete globalThis.chrome;
  }
  Date.now = realDateNow;
  teardownDom();
  delete globalThis.localStorage;
});

describe('hashBucket', () => {
  test('is deterministic and stable for the ids the cohort tests rely on', () => {
    expect(hashBucket(ID_IN_BOTH_COHORTS)).toBe(5);
    expect(hashBucket(ID_IN_ROLLUP_ONLY)).toBe(1357);
    expect(hashBucket(ID_IN_NO_COHORT)).toBe(6119);
  });

  // These four numbers set the monthly event volume; a change should be deliberate.
  test('sample rates and flush limits are the documented ones', () => {
    expect({ DAILY_ACTIVITY_SAMPLE, NEW_TAB_SAMPLE, PARTIAL_FLUSH_INTERVAL_MS, MAX_PARTIAL_FLUSHES }).toEqual({
      DAILY_ACTIVITY_SAMPLE: 0.25,
      NEW_TAB_SAMPLE: 0.01,
      PARTIAL_FLUSH_INTERVAL_MS: 15 * 60 * 1000,
      MAX_PARTIAL_FLUSHES: 4
    });
  });

  test('spreads ids roughly evenly so the sample is not biased', () => {
    const sampled = Array.from({ length: 20000 }, (_, i) => hashBucket(`u${i}`) < DAILY_ACTIVITY_SAMPLE * 10000);
    const rate = sampled.filter(Boolean).length / sampled.length;
    expect(Math.abs(rate - DAILY_ACTIVITY_SAMPLE)).toBeLessThan(0.02);
  });

  test('every user who sends raw new_tab events also sends the rollup they are checked against', () => {
    let rawSenders = 0;
    for (let i = 0; i < 3000; i += 1) {
      installStorageMock();
      resetTelemetryForTests();
      tracked = [];
      setToday('2026-07-28');
      seedUser(`u${i}`);
      recordTabOpen();
      recordTabOutcome('loaded', { planetId: 'hoth' });
      const sentRaw = eventsNamed('new_tab').length === 1;

      setToday('2026-07-29');
      recordTabOpen();
      if (sentRaw) {
        rawSenders += 1;
        expect([`u${i}`, eventsNamed('daily_activity').length]).toEqual([`u${i}`, 1]);
      }
    }
    // about 1% of 3000; zero would mean the loop proved nothing
    expect(rawSenders).toBeGreaterThan(10);
    expect(rawSenders).toBeLessThan(60);
  });
});

describe('daily rollup', () => {
  test('emits one rollup for the previous day on the first activity of the next', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    recordTabOutcome('cache_hit');
    recordTabOpen();
    recordWeatherCall();
    recordGeocodeCall();
    recordGeocodeCall();

    setToday('2026-07-29');
    recordTabOpen();

    const rollups = eventsNamed('daily_activity');
    expect(rollups).toHaveLength(1);
    expect(rollups[0].properties).toMatchObject({
      date: '2026-07-28',
      tabs: 2,
      cacheHits: 1,
      weatherCalls: 1,
      geocodeCalls: 2,
      errors: 0,
      sampleRate: DAILY_ACTIVITY_SAMPLE
    });
  });

  test('starts the new day from zero', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    recordWeatherCall();

    setToday('2026-07-29');
    recordTabOpen();
    setToday('2026-07-30');
    recordTabOpen();

    const [, second] = eventsNamed('daily_activity');
    expect(second.properties).toMatchObject({ date: '2026-07-29', tabs: 1, weatherCalls: 0 });
  });

  test('is not emitted for users outside the sample', () => {
    seedUser(ID_IN_NO_COHORT);
    recordTabOpen();
    recordWeatherCall();

    setToday('2026-07-29');
    recordTabOpen();

    expect(eventsNamed('daily_activity')).toHaveLength(0);
  });

  test('skips days with no activity', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    track('search_performed', { kind: 'query' });

    setToday('2026-07-29');
    recordTabOpen();

    expect(eventsNamed('daily_activity')).toHaveLength(0);
  });

  test('carries the settings snapshot and most-seen planet', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    localStorage.setItem(STORAGE_KEYS.unit, 'celsius');
    localStorage.setItem(STORAGE_KEYS.showSearchBar, 'true');
    localStorage.setItem(STORAGE_KEYS.visitedPlanets, JSON.stringify(['hoth', 'tatooine']));

    recordTabOpen();
    recordTabOutcome('loaded', { planetId: 'hoth' });
    recordTabOutcome('loaded', { planetId: 'tatooine' });
    recordTabOutcome('loaded', { planetId: 'tatooine' });

    setToday('2026-07-29');
    recordTabOpen();

    expect(eventsNamed('daily_activity')[0].properties).toMatchObject({
      unit: 'celsius',
      searchBar: true,
      shortcuts: false,
      topPlanet: 'tatooine',
      planetsSeen: 2
    });
  });

  test('has saved the finished day before handing it over', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    setToday('2026-07-29');

    let recordAtSend = null;
    answerRollup = () => {
      recordAtSend = storedState();
      return new Promise(() => {});
    };
    recordTabOpen();

    // a page torn down here leaves the day for the next tab
    expect(recordAtSend).toMatchObject({ date: '2026-07-29', outbox: [{ date: '2026-07-28', tabs: 1 }] });
  });
});

describe('mid-day flush', () => {
  test('ships the day so far when a page hides, so an abandoned day is not lost', async () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    recordWeatherCall();
    recordGeocodeCall();

    advance(PARTIAL_FLUSH_INTERVAL_MS);
    flushDailyActivity();

    const rollups = eventsNamed('daily_activity');
    expect(rollups).toHaveLength(1);
    expect(rollups[0].properties).toMatchObject({
      date: '2026-07-28',
      partial: true,
      sequence: 0,
      tabs: 1,
      weatherCalls: 1,
      geocodeCalls: 1
    });

    await settleFlush();
    expect(storedState()).toMatchObject({ tabs: 0, weatherCalls: 0, geocodeCalls: 0, flushes: 1, outbox: [] });
  });

  test('has moved the counters into the outbox before handing them over', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    recordTabOpen();
    recordWeatherCall();

    let recordAtSend = null;
    answerRollup = () => {
      recordAtSend = storedState();
      return new Promise(() => {});
    };
    flushDailyActivity();

    // Out of the counters, or a page dying before the answer has them counted twice; in the
    // outbox, or it has them lost.
    expect(recordAtSend).toMatchObject({ tabs: 0, weatherCalls: 0, outbox: [{ tabs: 2, weatherCalls: 1 }] });
  });

  test('stays quiet until the throttle interval has passed since the last rollup', async () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();

    // The throttle clock starts at the previous rollup, so the first flush never waits.
    flushDailyActivity();
    await settleFlush();
    expect(eventsNamed('daily_activity')).toHaveLength(1);

    recordTabOpen();
    advance(PARTIAL_FLUSH_INTERVAL_MS - 1);
    flushDailyActivity();
    flushDailyActivity();
    flushDailyActivity();
    await settleFlush();

    expect(eventsNamed('daily_activity')).toHaveLength(1);
  });

  test('a session that hides a minute in still reports its day', async () => {
    const window = installDom();
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    recordWeatherCall();

    // Churned user: one short session and never opened again, so nothing after this
    // point will ever close the day out.
    advance(60 * 1000);
    window.dispatchEvent(new Event('pagehide'));
    await settleFlush();

    expect(eventsNamed('daily_activity')).toHaveLength(1);
    expect(eventsNamed('daily_activity')[0].properties).toMatchObject({
      date: '2026-07-28',
      partial: true,
      tabs: 1,
      weatherCalls: 1
    });
  });

  test('stops after MAX_PARTIAL_FLUSHES so an all-day session cannot flood the quota', async () => {
    seedUser(ID_IN_ROLLUP_ONLY);

    for (let i = 0; i < MAX_PARTIAL_FLUSHES + 3; i += 1) {
      recordTabOpen();
      advance(PARTIAL_FLUSH_INTERVAL_MS);
      flushDailyActivity();
      await settleFlush();
    }

    expect(eventsNamed('daily_activity')).toHaveLength(MAX_PARTIAL_FLUSHES);
  });

  test('emits deltas, so the partials and the closing rollup sum to the day', async () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    recordWeatherCall();

    advance(PARTIAL_FLUSH_INTERVAL_MS);
    flushDailyActivity();
    await settleFlush();

    recordTabOpen();
    recordTabOpen();
    recordGeocodeCall();

    setToday('2026-07-29');
    recordTabOpen();

    const rollups = eventsNamed('daily_activity');
    expect(rollups.map((event) => event.properties.tabs)).toEqual([1, 2]);
    expect(rollups[1].properties).toMatchObject({
      date: '2026-07-28',
      partial: false,
      sequence: 1,
      weatherCalls: 0,
      geocodeCalls: 1
    });
  });

  test('a rollup the page never heard back about is sent again unchanged by a later tab', async () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    recordTabOpen();
    recordWeatherCall();
    answerRollup = () => new Promise(() => {});
    flushDailyActivity();

    // the page is gone; a new one opens with the worker answering again
    reopenPage();
    answerRollup = () => Promise.resolve({ ok: true });
    recordTabOpen();
    await settleFlush();

    const [first, second, ...rest] = eventsNamed('daily_activity');
    expect(rest).toEqual([]);
    expect(first.properties).toMatchObject({ sequence: 0, tabs: 2, weatherCalls: 1 });
    // identical, key included, so the worker can tell it is the same one
    expect(second).toEqual(first);
    // the new tab counts towards the next rollup only
    expect(storedState()).toMatchObject({ tabs: 1, weatherCalls: 0, flushes: 1, outbox: [] });

    recordTabOpen();
    await settleFlush();
    expect(eventsNamed('daily_activity')).toHaveLength(2);
  });

  test('totals add up when no page ever hears back', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    answerRollup = () => new Promise(() => {});
    for (let i = 0; i < 7; i += 1) {
      recordTabOpen();
      advance(PARTIAL_FLUSH_INTERVAL_MS);
      flushDailyActivity();
      reopenPage();
    }
    setToday('2026-07-29');
    recordTabOpen();

    const byKey = new Map(eventsNamed('daily_activity').map((event) => [event.key, event.properties]));
    expect(byKey.size).toBe(MAX_PARTIAL_FLUSHES + 1);
    expect([...byKey.values()].reduce((sum, { tabs }) => sum + tabs, 0)).toBe(7);
  });

  test('an unconfirmed rollup survives midnight', async () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    answerRollup = () => new Promise(() => {});
    flushDailyActivity();
    recordTabOpen();

    setToday('2026-07-29');
    reopenPage();
    answerRollup = () => Promise.resolve({ ok: true });
    recordTabOpen();
    await settleFlush();

    expect(rollupKeys().sort()).toEqual([0, 0, 1].map((n) => `${ID_IN_ROLLUP_ONLY}:2026-07-28:${n}`));
    expect(storedState()).toMatchObject({ date: '2026-07-29', tabs: 1, outbox: [] });
  });

  test('one page does not send a rollup again while it waits for the answer', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    answerRollup = () => new Promise(() => {});
    flushDailyActivity();
    recordTabOpen();
    recordTabOpen();

    expect(eventsNamed('daily_activity')).toHaveLength(1);
  });

  test('an outbox nobody empties stays bounded and keeps the newest', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    delete globalThis.chrome;
    for (let day = 1; day <= MAX_OUTBOX + 3; day += 1) {
      setToday(`2026-08-${String(day).padStart(2, '0')}`);
      recordTabOpen();
    }

    const { outbox } = storedState();
    expect(outbox).toHaveLength(MAX_OUTBOX);
    expect(outbox.at(-1).date).toBe(`2026-08-${MAX_OUTBOX + 2}`);
  });

  test('a new tab wakes the worker only while its hide could send a rollup', async () => {
    const wakes = [];
    globalThis.chrome.runtime.sendMessage = (message) => {
      wakes.push(message.type);
      return Promise.resolve({ ok: true });
    };
    seedUser(ID_IN_NO_COHORT);
    recordTabOpen();
    expect(wakes).toEqual([]);

    resetTelemetryForTests();
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    expect(wakes).toEqual(['wake']);

    flushDailyActivity();
    await settleFlush();
    advance(60 * 1000);
    recordTabOpen();
    expect(wakes).toEqual(['wake', 'track-event']);
  });

  test('the two hide events of one teardown send a single rollup', async () => {
    const window = installDom();
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();

    advance(PARTIAL_FLUSH_INTERVAL_MS);
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pagehide'));
    await settleFlush();

    expect(eventsNamed('daily_activity')).toHaveLength(1);
  });

  test('closes out yesterday when a page that sat open overnight hides', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    recordWeatherCall();

    setToday('2026-07-29');
    flushDailyActivity();
    flushDailyActivity();

    const rollups = eventsNamed('daily_activity');
    expect(rollups).toHaveLength(1);
    expect(rollups[0].properties).toMatchObject({
      date: '2026-07-28',
      partial: false,
      tabs: 1,
      weatherCalls: 1
    });
  });

  test('sends nothing for a day with no activity', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    track('search_performed', { kind: 'query' });

    advance(PARTIAL_FLUSH_INTERVAL_MS);
    flushDailyActivity();

    expect(eventsNamed('daily_activity')).toHaveLength(0);
  });

  // visibilitychange is the hook that fires while the page can still send
  test('a tab going to the background flushes the day so far', () => {
    const window = installDom();
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();

    advance(PARTIAL_FLUSH_INTERVAL_MS);
    Object.defineProperty(window.document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    window.document.dispatchEvent(new Event('visibilitychange'));

    expect(eventsNamed('daily_activity')).toHaveLength(1);
    expect(eventsNamed('daily_activity')[0].properties).toMatchObject({ partial: true, tabs: 1 });
  });

  test('activity recorded while the worker is still sending survives the confirmation', async () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    recordWeatherCall();
    let confirm;
    answerRollup = () => new Promise((resolve) => { confirm = () => resolve({ ok: true }); });

    advance(PARTIAL_FLUSH_INTERVAL_MS);
    flushDailyActivity();
    // two more renders land between the send and the answer
    recordTabOpen();
    recordTabOpen();
    confirm();
    await settleFlush();

    expect(storedState()).toMatchObject({ tabs: 2, weatherCalls: 0, flushes: 1, outbox: [] });
  });

  test('a confirmation that arrives after midnight leaves the new day alone', async () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    let confirm;
    answerRollup = () => new Promise((resolve) => { confirm = () => resolve({ ok: true }); });
    advance(PARTIAL_FLUSH_INTERVAL_MS);
    flushDailyActivity();

    setToday('2026-07-29');
    recordTabOpen();
    recordTabOpen();
    confirm();
    await settleFlush();

    expect(storedState()).toMatchObject({ date: '2026-07-29', tabs: 2, flushes: 0, outbox: [] });
  });

  test.each([
    ['refuses it', () => Promise.resolve({ ok: false })],
    ['does not answer', () => Promise.resolve(undefined)],
    ['rejects', () => Promise.reject(new Error('Receiving end does not exist.'))],
    ['throws', () => { throw new Error('Extension context invalidated.'); }]
  ])('a worker that %s leaves the rollup for a later tab', async (_label, answer) => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    answerRollup = answer;
    flushDailyActivity();
    await settleFlush();

    expect(storedState()).toMatchObject({ tabs: 0, flushes: 1, outbox: [{ tabs: 1, sequence: 0 }] });
  });

  test('a visibilitychange that leaves the page visible is not a flush', () => {
    const window = installDom();
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();

    advance(PARTIAL_FLUSH_INTERVAL_MS);
    window.document.dispatchEvent(new Event('visibilitychange'));

    expect(eventsNamed('daily_activity')).toHaveLength(0);
  });
});

describe('unwritable storage', () => {
  // storage.js swallows parse errors and returns {}, so the realistic failure is setItem
  // throwing QuotaExceededError while getItem keeps serving the old record.
  function breakWrites() {
    localStorage.setItem = () => {
      throw new Error('QuotaExceededError');
    };
  }

  test('emits the rollover once, not once per call for the rest of the session', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    recordWeatherCall();

    setToday('2026-07-29');
    breakWrites();

    recordTabOpen();
    recordWeatherCall();
    recordGeocodeCall();
    recordError({ errorType: 'auto_fetch' });
    recordTabOutcome('cache_hit');
    track('search_performed', { kind: 'query' });

    const rollups = eventsNamed('daily_activity');
    expect(rollups).toHaveLength(1);
    expect(rollups[0].properties).toMatchObject({ date: '2026-07-28', tabs: 1, weatherCalls: 1 });
  });

  test('keeps counting in memory instead of freezing the day at zero', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();

    setToday('2026-07-29');
    const realSetItem = localStorage.setItem;
    breakWrites();

    recordTabOpen();
    recordWeatherCall();
    recordGeocodeCall();
    recordGeocodeCall();

    localStorage.setItem = realSetItem;
    setToday('2026-07-30');
    recordTabOpen();

    const [, second] = eventsNamed('daily_activity');
    expect(second.properties).toMatchObject({
      date: '2026-07-29',
      tabs: 1,
      weatherCalls: 1,
      geocodeCalls: 2
    });
  });

  test('a mid-day flush that cannot be persisted is not repeated', async () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    breakWrites();

    advance(PARTIAL_FLUSH_INTERVAL_MS);
    flushDailyActivity();
    await settleFlush();
    advance(PARTIAL_FLUSH_INTERVAL_MS);
    flushDailyActivity();
    await settleFlush();

    expect(eventsNamed('daily_activity')).toHaveLength(1);
  });
});

describe('concurrent pages', () => {
  test('the write that starts the new day also saves the finished one', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    recordWeatherCall();

    setToday('2026-07-29');

    // A page torn down between two writes (an overnight tab) would lose the day.
    const realSetItem = localStorage.setItem.bind(localStorage);
    let firstNewDayRecord = null;
    localStorage.setItem = (key, value) => {
      const record = key === STORAGE_KEYS.telemetry ? JSON.parse(value) : null;
      if (record?.date === '2026-07-29') {
        firstNewDayRecord ??= record;
      }
      realSetItem(key, value);
    };

    recordTabOpen();
    localStorage.setItem = realSetItem;

    expect(firstNewDayRecord.outbox).toMatchObject([{ date: '2026-07-28', tabs: 1, weatherCalls: 1 }]);
  });

  test('a page that reads after the rollover has landed does not close the day again', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    recordWeatherCall();

    setToday('2026-07-29');
    recordTabOpen();

    expect(storedState()).toMatchObject({ lastEmittedDate: '2026-07-28' });

    recordTabOpen();
    recordWeatherCall();
    track('search_performed', { kind: 'query' });

    expect(eventsNamed('daily_activity')).toHaveLength(1);
  });

  test('a page holding a stale record cannot re-close a day another page already closed', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();

    setToday('2026-07-29');

    // Another page rolled the day over while this one was idle.
    writeTelemetryState({
      id: ID_IN_ROLLUP_ONLY,
      date: '2026-07-28',
      tabs: 7,
      lastEmittedDate: '2026-07-28'
    });

    recordTabOpen();

    expect(eventsNamed('daily_activity')).toHaveLength(0);
  });
});

describe('new_tab sampling', () => {
  test('emits a raw event for the validation cohort only', () => {
    seedUser(ID_IN_BOTH_COHORTS);
    recordTabOutcome('cache_hit', { planet: 'Hoth', timeOfDay: 'night' });

    const events = eventsNamed('new_tab');
    expect(events).toHaveLength(1);
    expect(events[0].properties).toMatchObject({
      outcome: 'cache_hit',
      planet: 'Hoth',
      timeOfDay: 'night',
      sampleRate: NEW_TAB_SAMPLE
    });
  });

  test('stays silent for users only in the rollup cohort', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOutcome('loaded', { planet: 'Hoth' });

    expect(eventsNamed('new_tab')).toHaveLength(0);
  });
});

describe('recordError', () => {
  test('emits once per errorType per day but keeps counting in the rollup', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordError({ errorType: 'auto_fetch', fallback: 'last_known' });
    recordError({ errorType: 'auto_fetch', fallback: 'random' });
    recordError({ errorType: 'auto_fetch', fallback: 'random' });

    expect(eventsNamed('weather_failure')).toHaveLength(1);
    expect(eventsNamed('weather_failure')[0].properties).toMatchObject({
      errorType: 'auto_fetch',
      fallback: 'last_known'
    });

    setToday('2026-07-29');
    recordTabOpen();
    expect(eventsNamed('daily_activity')[0].properties).toMatchObject({
      errors: 3,
      offlineFallbacks: 3
    });
  });

  test('reports each distinct errorType once', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordError({ errorType: 'auto_fetch', fallback: 'random' });
    recordError({ errorType: 'geolocation', errorCode: '1' });
    recordError({ errorType: 'geolocation', errorCode: '1' });

    expect(eventsNamed('weather_failure').map((event) => event.properties.errorType))
      .toEqual(['auto_fetch', 'geolocation']);
    expect(eventsNamed('weather_failure')[1].properties).toMatchObject({
      errorCode: '1',
      fallback: 'none'
    });
  });

  test('treats the documented "none" sentinel as no fallback at all', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    // The payload uses 'none' for "recovered without a fallback", so passing it
    // explicitly must not inflate the failure-rate numerator.
    recordError({ errorType: 'auto_fetch', fallback: 'none' });
    recordError({ errorType: 'geolocation' });
    recordError({ errorType: 'offline', fallback: 'random' });

    setToday('2026-07-29');
    recordTabOpen();

    expect(eventsNamed('daily_activity')[0].properties).toMatchObject({
      errors: 3,
      offlineFallbacks: 1
    });
  });

  test('counts recovered location retries in the rollup without recording an error', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();
    recordLocationRetry();
    recordLocationRetry();

    expect(eventsNamed('weather_failure')).toHaveLength(0);

    setToday('2026-07-29');
    recordTabOpen();
    expect(eventsNamed('daily_activity')[0].properties).toMatchObject({
      errors: 0,
      locationRetries: 2
    });
  });

  test('reopens the cap on a new day', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordError({ errorType: 'auto_fetch', fallback: 'random' });

    setToday('2026-07-29');
    recordError({ errorType: 'auto_fetch', fallback: 'random' });

    expect(eventsNamed('weather_failure')).toHaveLength(2);
  });

  test('is sent regardless of sampling cohort', () => {
    seedUser(ID_IN_NO_COHORT);
    recordError({ errorType: 'offline', fallback: 'random' });

    expect(eventsNamed('weather_failure')).toHaveLength(1);
  });
});

describe('days without a new tab', () => {
  test('an interaction on another page closes out yesterday', () => {
    seedUser(ID_IN_ROLLUP_ONLY);
    recordTabOpen();

    setToday('2026-07-29');
    track('tour_opened');

    expect(eventsNamed('daily_activity')).toHaveLength(1);
    expect(eventsNamed('daily_activity')[0].properties).toMatchObject({ date: '2026-07-28', tabs: 1 });
  });

  test.each([
    ['a place search', recordGeocodeCall, { geocodeCalls: 1 }],
    ['a weather request', recordWeatherCall, { weatherCalls: 1 }],
    ['an error', () => recordError({ errorType: 'auto_fetch' }), { errors: 1 }]
  ])('a day with only %s is still reported', (_label, record, expected) => {
    seedUser(ID_IN_ROLLUP_ONLY);
    record();

    setToday('2026-07-29');
    recordTabOpen();

    expect(eventsNamed('daily_activity')).toHaveLength(1);
    expect(eventsNamed('daily_activity')[0].properties).toMatchObject({ tabs: 0, ...expected });
  });
});

describe('track', () => {
  test('passes interaction events straight through, unsampled', () => {
    seedUser(ID_IN_NO_COHORT);
    track('setting_changed', { setting: 'unit', value: 'celsius', surface: 'popup' });

    expect(tracked).toEqual([
      { name: 'setting_changed', properties: { setting: 'unit', value: 'celsius', surface: 'popup' } }
    ]);
  });
});

describe('trackBeforeLeaving', () => {
  const properties = { surface: 'popup' };
  const event = { name: 'tour_opened', properties };
  const message = { type: 'track-event', ...event };
  let flushes;

  beforeEach(() => {
    flushes = 0;
    Moderok.flush = () => {
      flushes += 1;
      return Promise.resolve();
    };
    seedUser(ID_IN_ROLLUP_ONLY);
  });

  function installWorker(sendMessage) {
    const spy = createSpy(sendMessage);
    globalThis.chrome = { runtime: { sendMessage: spy } };
    return spy;
  }

  test('hands the event to the worker before returning, and does not also send it here', async () => {
    const sendMessage = installWorker(() => Promise.resolve({ ok: true }));
    trackBeforeLeaving('tour_opened', properties);
    // no await: the caller may navigate on its next line
    expect(sendMessage.calls).toEqual([[message]]);

    await settleFlush();
    expect(tracked).toEqual([]);
  });

  test.each([
    ['chrome is undefined', () => { delete globalThis.chrome; }],
    ['there is no runtime', () => { globalThis.chrome = {}; }],
    ['sendMessage is missing', () => { globalThis.chrome = { runtime: {} }; }],
    ['sendMessage throws', () => { installWorker(() => { throw new Error('Extension context invalidated.'); }); }]
  ])('sends and flushes in the page when %s', (_label, setup) => {
    setup();
    trackBeforeLeaving('tour_opened', properties);
    expect(tracked).toEqual([event]);
    expect(flushes).toBe(1);
  });

  test.each([
    ['refuses it', () => Promise.resolve({ ok: false })],
    ['does not know the message', () => Promise.resolve(undefined)],
    ['cannot be reached', () => Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'))],
    ['rejects without a reason', () => Promise.reject()]
  ])('falls back to the page once when the worker %s', async (_label, sendMessage) => {
    installWorker(sendMessage);
    trackBeforeLeaving('tour_opened', properties);
    await settleFlush();
    expect(tracked).toEqual([event]);
    expect(flushes).toBe(1);
  });

  test.each([
    ['A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received'],
    ['Promised response from onMessage listener went out of scope']
  ])('does not send twice when only the reply is lost: %s', async (reason) => {
    installWorker(() => Promise.reject(new Error(reason)));
    trackBeforeLeaving('tour_opened', properties);
    await settleFlush();
    expect(tracked).toEqual([]);
  });

  test('survives an SDK that fails in the page', async () => {
    delete globalThis.chrome;
    Moderok.flush = () => Promise.reject(new Error('offline'));
    // called outside expect(), which would swallow the unhandled rejection bun fails on
    trackBeforeLeaving('tour_opened');
    await settleFlush();
    expect(eventsNamed('tour_opened')).toHaveLength(1);

    Moderok.track = () => { throw new Error('broken'); };
    expect(() => trackBeforeLeaving('tour_opened')).not.toThrow();
  });

  test('closes out yesterday through the worker too, since the page is leaving', async () => {
    const sendMessage = installWorker(() => Promise.resolve({ ok: true }));
    recordTabOpen();
    sendMessage.calls.length = 0; // the tab's wake-up
    setToday('2026-07-29');
    trackBeforeLeaving('tour_opened', properties);

    expect(sendMessage.calls.map(([sent]) => sent.name)).toEqual(['daily_activity', 'tour_opened']);
    expect(sendMessage.calls[0][0]).toMatchObject({ type: 'track-event', properties: { date: '2026-07-28', tabs: 1 } });
    expect(storedState().lastEmittedDate).toBe('2026-07-28');

    recordTabOpen();
    await settleFlush();
    expect(tracked).toEqual([]);
  });
});

describe('wakeWorker', () => {
  test.each([
    ['missing', undefined],
    ['broken', { runtime: { sendMessage() { throw new Error('Extension context invalidated.'); } } }],
    ['unreachable', { runtime: { sendMessage: () => Promise.reject(new Error('Receiving end does not exist.')) } }]
  ])('a runtime that is %s does not trouble the page', async (_label, chrome) => {
    const realChrome = globalThis.chrome;
    globalThis.chrome = chrome;
    try {
      // called outside expect(), which would swallow the unhandled rejection bun fails on
      wakeWorker();
      await settleFlush();
    } finally {
      if (realChrome) {
        globalThis.chrome = realChrome;
      } else {
        delete globalThis.chrome;
      }
    }
    expect(tracked).toEqual([]);
  });
});

describe('page errors', () => {
  const ORIGIN = 'chrome-extension://abc';
  let window;

  beforeEach(() => {
    window = openPage();
    seedUser(ID_IN_ROLLUP_ONLY);
  });

  function openPage() {
    const opened = installDom();
    opened.happyDOM.setURL(`${ORIGIN}/public/index.html`);
    return opened;
  }

  function errorWith(stack, error = new TypeError('No planet for Paris at 48.85,2.35')) {
    error.stack = `${error.name}: ${error.message}\n${stack}`;
    return error;
  }

  function dispatchError(fields = {}) {
    window.dispatchEvent(Object.assign(new window.Event('error'), {
      message: 'Uncaught TypeError: No planet for Paris at 48.85,2.35',
      filename: `${ORIGIN}/src/app.js`,
      lineno: 10,
      colno: 5,
      error: errorWith(`    at render (${ORIGIN}/src/app.js:10:5)`),
      ...fields
    }));
  }

  function dispatchRejection(reason) {
    window.dispatchEvent(Object.assign(new window.Event('unhandledrejection'), { reason }));
  }

  test('reports the class and position of an uncaught error and nothing else', () => {
    let flushes = 0;
    Moderok.flush = () => {
      flushes += 1;
      return Promise.resolve();
    };
    installErrorReporting('newtab');
    dispatchError();

    // toEqual on the whole event: an added message or URL field must fail here
    expect(tracked).toEqual([{
      name: 'page_error',
      properties: { page: 'newtab', kind: 'error', errorName: 'TypeError', source: 'app.js:10:5' }
    }]);
    expect(flushes).toBe(1);
  });

  test.each([
    ['Chrome', `    at JSON.parse (<anonymous>)\n    at async load (${ORIGIN}/src/geo.js:7:3)\n    at ${ORIGIN}/src/app.js:1:1`, 'geo.js:7:3'],
    ['Firefox', `load@${ORIGIN}/src/geo.js:7:3\n@${ORIGIN}/src/app.js:1:1`, 'geo.js:7:3'],
    ['a frame with a query', `    at ${ORIGIN}/src/geo.js?q=Paris:48:2:7:3`, 'geo.js:7:3'],
    ['a foreign frame above ours', `    at x (https://other.example/lib.js:1:2)\n    at y (${ORIGIN}/src/geo.js:7:3)`, 'geo.js:7:3'],
    ['no frames', '', '']
  ])('takes a rejection position from its stack: %s', (_label, stack, source) => {
    installErrorReporting('popup');
    dispatchRejection(errorWith(stack));
    expect(tracked.map((sent) => sent.properties)).toEqual([
      { page: 'popup', kind: 'unhandledrejection', errorName: 'TypeError', source }
    ]);
  });

  test('uses the stack when the error event has no filename', () => {
    installErrorReporting('newtab');
    dispatchError({ filename: '', lineno: 0, colno: 0 });
    expect(tracked[0].properties.source).toBe('app.js:10:5');
  });

  test.each([
    ['a plain object that carries a place name', { name: 'Paris' }, 'Object'],
    ['a string', 'Paris', 'String'],
    ['nothing', undefined, 'unknown'],
    ['an error whose name is free text', Object.assign(new RangeError('x'), { name: 'Paris, France' }), 'RangeError']
  ])('never lets content through as the error name: %s', (_label, reason, errorName) => {
    installErrorReporting('newtab');
    dispatchRejection(reason);
    expect(tracked[0].properties.errorName).toBe(errorName);
    expect(JSON.stringify(tracked)).not.toContain('Paris');
  });

  test('does not read a position out of the message', () => {
    installErrorReporting('newtab');
    const error = new Error(`Failed to load ${ORIGIN}/src/Paris.js:48:2`);
    dispatchRejection(errorWith(`    at load (${ORIGIN}/src/geo.js:7:3)`, error));
    expect(tracked[0].properties.source).toBe('geo.js:7:3');
  });

  test('ignores noise and other origins without using up the daily report', () => {
    installErrorReporting('newtab');
    dispatchError({ message: 'ResizeObserver loop completed with undelivered notifications.', error: null });
    dispatchError({ filename: 'https://other.example/lib.js' });
    dispatchError({ filename: `${ORIGIN}def/src/app.js` });
    dispatchError({ message: 'Script error.', filename: '', error: null });
    dispatchRejection(errorWith('    at x (chrome-extension://other/content.js:1:2)'));

    const image = window.document.createElement('img');
    window.document.body.appendChild(image);
    image.dispatchEvent(new window.Event('error', { bubbles: true }));
    expect(tracked).toEqual([]);

    dispatchError();
    expect(eventsNamed('page_error')).toHaveLength(1);
  });

  test('sends one per user per UTC day, across kinds, pages and repeated installs', () => {
    installErrorReporting('newtab');
    installErrorReporting('newtab');
    dispatchError();
    dispatchRejection(new Error('again'));

    window = openPage();
    installErrorReporting('popup');
    dispatchError();
    expect(eventsNamed('page_error')).toHaveLength(1);

    setToday('2026-07-29');
    dispatchError();
    dispatchError();
    expect(eventsNamed('page_error').map((sent) => sent.properties.page)).toEqual(['newtab', 'popup']);
  });

  test.each([
    ['full', () => { localStorage.setItem = () => { throw new Error('QuotaExceededError'); }; }],
    ['blocked', () => {
      localStorage.getItem = localStorage.setItem = () => { throw new Error('SecurityError'); };
    }]
  ])('stays quiet when storage is %s, as every new tab would report again', (_label, breakStorage) => {
    breakStorage();
    installErrorReporting('newtab');
    dispatchError();
    expect(tracked).toEqual([]);
  });

  test('listens once per page however often it is installed', () => {
    const added = [];
    const realAdd = window.addEventListener.bind(window);
    window.addEventListener = (type, ...rest) => {
      added.push(type);
      realAdd(type, ...rest);
    };
    installErrorReporting('newtab');
    installErrorReporting('newtab');
    expect(added.sort()).toEqual(['error', 'unhandledrejection']);
  });

  test('is not a weather error and does not make a day worth reporting', () => {
    installErrorReporting('newtab');
    dispatchError();
    expect(storedState().errors).toBe(0);

    setToday('2026-07-29');
    recordTabOpen();
    expect(eventsNamed('daily_activity')).toHaveLength(0);
  });

  test('a rollup sent the same day does not reopen the cap', async () => {
    recordTabOpen();
    installErrorReporting('newtab');
    dispatchError();
    flushDailyActivity();
    await settleFlush();
    expect(eventsNamed('daily_activity')).toHaveLength(1);

    dispatchError();
    expect(eventsNamed('page_error')).toHaveLength(1);
  });

  test('a failure while reporting neither escapes nor starts another report', () => {
    let attempts = 0;
    Moderok.track = () => {
      attempts += 1;
      // a new day each time, so only the re-entry guard can stop the recursion
      clock += 24 * 60 * 60 * 1000;
      if (attempts < 5) {
        dispatchError();
      }
      throw new Error('broken');
    };
    installErrorReporting('newtab');
    expect(() => dispatchError()).not.toThrow();
    expect(attempts).toBe(1);
  });

  test('does nothing without a window', () => {
    teardownDom();
    expect(() => installErrorReporting('newtab')).not.toThrow();
  });
});

describe('resilience', () => {
  test('does not throw when storage is unavailable', () => {
    delete globalThis.localStorage;

    expect(() => {
      recordTabOpen();
      recordWeatherCall();
      recordTabOutcome('loaded', { planetId: 'hoth' });
      recordError({ errorType: 'auto_fetch', fallback: 'random' });
      track('search_performed', { kind: 'query' });
    }).not.toThrow();

    expect(eventsNamed('search_performed')).toHaveLength(1);
  });
});
