/**
 * Telemetry facade over the Moderok SDK.
 *
 * Per-render events were ~85% of volume and kept blowing the monthly quota, so
 * activity is accumulated in localStorage and emitted as `daily_activity` rollups per
 * user per UTC day: one at rollover, plus up to MAX_PARTIAL_FLUSHES throttled ones on
 * page hide so a user who stops opening tabs still reports their last day. Counters
 * are deltas since the previous rollup and sum to the day; the rest is a snapshot.
 *
 * Sampling is by user (hash bucket), never by event, so unique-user counts and
 * in-cohort ratios stay valid and totals scale back up by the sample rate. Buckets
 * nest: every `new_tab` user is also a `daily_activity` user, so the raw stream can be
 * reconciled against the same users' rollups.
 *
 * A rollup is frozen when it is made: its counters leave the day record and the finished
 * payload waits in the record's `outbox` until the background worker confirms it. A page
 * often dies before hearing back, so a payload can be handed over twice, always unchanged
 * and under the same key (user, date, sequence), which the worker sends only once.
 * Provider usage is measured by backend metrics.
 */
import { Moderok, utcDateStamp } from './vendor/moderok.js';
import {
  getManualLocation,
  getPreferredLanguage,
  getPreferredUnit,
  getShowExtrasInHyperspace,
  getShowGoogleApps,
  getShowHyperspace,
  getShowSearchBar,
  getShowShortcuts,
  getPinnedLinks,
  getVisitedPlanets,
  isKessillionButtonClosed,
  readTelemetryState,
  writeTelemetryState
} from './storage.js';

/** Share of users that emit the daily rollup. Divide totals by this to scale back up. */
export const DAILY_ACTIVITY_SAMPLE = 0.25;

/**
 * Share of users that also emit raw per-render events, to validate rollup counters
 * against un-aggregated data. Can go to 0 once trusted.
 */
export const NEW_TAB_SAMPLE = 0.01;

const SAMPLE_BUCKETS = 10000;

/**
 * Smallest gap between two rollups for the same day. Pages hide constantly, so without
 * the throttle the hide hook degenerates into a per-render event. It gates on the
 * previous rollup, so a day that has shipped nothing yet flushes on its first hide.
 */
export const PARTIAL_FLUSH_INTERVAL_MS = 15 * 60 * 1000;

/** Hard ceiling on mid-day rollups, so a user who browses all day still costs ~5 events. */
export const MAX_PARTIAL_FLUSHES = 4;

/** Two full days of rollups. Past that the worker is not answering, so drop the oldest. */
export const MAX_OUTBOX = 10;

/** Counters a rollup consumes as deltas. Everything else is snapshot or bookkeeping. */
const COUNTER_KEYS = [
  'tabs',
  'cacheHits',
  'weatherCalls',
  'geocodeCalls',
  'errors',
  'offlineFallbacks',
  'locationRetries',
  'kessillionShown',
  'googleAppsOpened'
];

/** FNV-1a, 32-bit. Per-user sampling needs a hash stable across sessions and platforms. */
export function hashBucket(id) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }

  return hash % SAMPLE_BUCKETS;
}

function isSampled(id, rate) {
  if (!id || rate <= 0) {
    return false;
  }

  return hashBucket(id) < rate * SAMPLE_BUCKETS;
}

function createId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }

  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
}

function emptyDay(date) {
  return {
    date,
    tabs: 0,
    cacheHits: 0,
    weatherCalls: 0,
    geocodeCalls: 0,
    errors: 0,
    offlineFallbacks: 0,
    locationRetries: 0,
    kessillionShown: 0,
    googleAppsOpened: 0,
    planets: {},
    errorsSeen: [],
    // caps `page_error`; kept out of `errors`, which counts weather and location failures
    pageErrorReported: false,
    settings: {},
    // zero rather than `now`, so a short final session still flushes on its first hide
    flushedAt: 0,
    // mid-day rollups made so far, which is also the next one's sequence number
    flushes: 0,
    // finished payloads the worker has not confirmed; outlives the day
    outbox: []
  };
}

/** A day worth reporting: cacheHits and offlineFallbacks are implied by tabs and errors. */
function hasActivity(state) {
  return Boolean(state.tabs || state.weatherCalls || state.geocodeCalls || state.errors);
}

/** Prevalence across the installed base; toggle events only cover users who changed a setting. */
function currentSettings() {
  try {
    return {
      unit: getPreferredUnit(),
      language: getPreferredLanguage(),
      searchBar: getShowSearchBar(),
      shortcuts: getShowShortcuts(),
      pinnedLinks: getPinnedLinks().length,
      googleApps: getShowGoogleApps(),
      hyperspace: getShowHyperspace(),
      extrasInHyperspace: getShowExtrasInHyperspace(),
      manualLocation: Boolean(getManualLocation()),
      kessillionClosed: isKessillionButtonClosed()
    };
  } catch {
    return {};
  }
}

function topPlanet(planets) {
  const entries = Object.entries(planets || {});
  if (!entries.length) {
    return '';
  }

  return entries.reduce((best, entry) => (entry[1] > best[1] ? entry : best))[0];
}

/**
 * Freeze a day's counters into a payload on `state.outbox`. A date can produce several, so
 * counters are deltas that sum to the day, while `topPlanet`, `planetsSeen` and settings
 * describe the user when it was made; take the highest `sequence` per user per date for
 * those. Returns the payloads added: one, or none for an idle day or an unsampled user.
 */
function queueRollup(state, day, partial) {
  if (!hasActivity(day) || !isSampled(day.id, DAILY_ACTIVITY_SAMPLE)) {
    return [];
  }

  let planetsSeen = 0;
  try {
    planetsSeen = getVisitedPlanets().length;
  } catch {
    planetsSeen = 0;
  }

  const rollup = {
    date: day.date,
    sampleRate: DAILY_ACTIVITY_SAMPLE,
    partial: Boolean(partial),
    sequence: day.flushes || 0,
    tabs: day.tabs,
    cacheHits: day.cacheHits,
    weatherCalls: day.weatherCalls,
    geocodeCalls: day.geocodeCalls,
    errors: day.errors,
    offlineFallbacks: day.offlineFallbacks,
    locationRetries: day.locationRetries || 0,
    kessillionShown: day.kessillionShown,
    googleAppsOpened: day.googleAppsOpened,
    topPlanet: topPlanet(day.planets),
    planetsSeen,
    ...day.settings
  };
  state.outbox = [...outboxOf(state), rollup].slice(-MAX_OUTBOX);
  return [rollup];
}

function outboxOf(state) {
  return Array.isArray(state.outbox) ? state.outbox : [];
}

function rollupKey(id, rollup) {
  return `${id}:${rollup.date}:${rollup.sequence}`;
}

/** Keys this page is waiting to hear about. */
const sendingRollups = new Set();

/**
 * Hand finished rollups to the background worker, which outlives this page. Anything it
 * does not confirm stays in the outbox for a later tab. Never throws.
 */
function sendRollups(id, rollups) {
  for (const rollup of rollups) {
    const key = rollupKey(id, rollup);
    if (sendingRollups.has(key)) {
      continue;
    }

    let reply;
    try {
      reply = chrome.runtime.sendMessage({ type: 'track-event', name: 'daily_activity', properties: rollup, key });
    } catch {
      // no extension API here, or the extension was reloaded under this page
      continue;
    }

    sendingRollups.add(key);
    Promise.resolve(reply)
      .then((answer) => {
        if (answer?.ok) {
          removeFromOutbox(key);
        }
      })
      .catch(() => {})
      .finally(() => sendingRollups.delete(key));
  }
}

function removeFromOutbox(key) {
  // reloaded, since any page may have counted more while the worker was sending
  const state = loadState();
  const outbox = outboxOf(state).filter((rollup) => rollupKey(state.id, rollup) !== key);
  if (outbox.length === outboxOf(state).length) {
    return;
  }

  memoryState = { ...state, outbox };
  persist(memoryState);
}

/** Fallback for when localStorage is unavailable or unwritable. */
let memoryState = null;

/** Set when a write did not land, so storage is stale. */
let memoryStateIsAhead = false;

function persist(state) {
  try {
    writeTelemetryState(state);
    memoryStateIsAhead = false;
    return true;
  } catch {
    // the realistic failure is `setItem` throwing QuotaExceededError while `getItem`
    // keeps working, which leaves the two copies disagreeing
    memoryStateIsAhead = true;
    return false;
  }
}

/**
 * Storage normally wins: another page may have advanced the counters, and losing an
 * increment beats emitting a duplicate rollup that the sample rate scales up 4x. After
 * a failed write it holds a day this page already rolled over or flushed, and trusting
 * it would replay that emission on every call for the rest of the session.
 */
function loadState() {
  let stored = null;
  try {
    stored = readTelemetryState();
  } catch {
    stored = null;
  }

  if (!stored || (memoryStateIsAhead && memoryState)) {
    return memoryState || {};
  }

  return stored;
}

/**
 * Load, close out the previous UTC day if the date turned over, apply `mutate`,
 * persist. Every entry point goes through here so any activity flushes yesterday's
 * rollup. Storage failures downgrade to an in-memory rollup rather than propagating;
 * telemetry must never break the page it measures.
 */
function withState(mutate) {
  installFlushHooks();

  const now = Date.now();
  const date = utcDateStamp(now);
  const stored = loadState();
  const id = stored.id || createId();

  let state;
  let closed = [];
  if (stored.date === date) {
    state = { ...emptyDay(date), ...stored, id };
  } else {
    state = { ...emptyDay(date), id, outbox: outboxOf(stored) };
    if (stored.lastEmittedDate) {
      state.lastEmittedDate = stored.lastEmittedDate;
    }

    if (stored.date && stored.date !== stored.lastEmittedDate) {
      const closing = { ...emptyDay(stored.date), ...stored, id };
      // Queued in the same write that starts the new day, so a page torn down here either
      // leaves yesterday's counters in place or leaves them in the outbox, never neither.
      closed = queueRollup(state, closing, false);
      state.lastEmittedDate = stored.date;
    }
  }

  try {
    mutate(state);
  } catch (error) {
    console.warn('Telemetry rollup update failed', error);
  }

  memoryState = state;
  persist(state);
  sendRollups(id, closed);

  return state;
}

/**
 * Ship what today has accumulated and start a fresh delta. Called on page hide, because
 * a rollup that only leaves on the next day's first render never leaves at all for a
 * churned user, dropping their last active day from the historical request projection.
 *
 * `flushedAt` spaces rollups PARTIAL_FLUSH_INTERVAL_MS apart and `flushes` caps the day at
 * MAX_PARTIAL_FLUSHES, so at most MAX_PARTIAL_FLUSHES + 1 per user per day.
 */
export function flushDailyActivity() {
  const now = Date.now();
  const date = utcDateStamp(now);
  const stored = loadState();

  if (stored.date && stored.date !== date) {
    // day turned over while this page sat open; withState closes it out exactly once
    withState(() => {});
    return;
  }

  if (stored.date !== date || !hasActivity(stored)) {
    return;
  }

  if (!isPartialFlushDue(stored, now)) {
    return;
  }

  const state = { ...emptyDay(date), ...stored, flushedAt: now, flushes: (stored.flushes || 0) + 1 };
  const queued = queueRollup(state, { ...emptyDay(date), ...stored }, true);
  for (const key of COUNTER_KEYS) {
    state[key] = 0;
  }

  // Saved before sending: `visibilitychange` and `pagehide` both fire on one teardown, and
  // the page may be gone before the worker answers.
  memoryState = state;
  persist(state);
  sendRollups(state.id, queued);
}

/** Whether this user's next page hide may send a rollup. */
function isPartialFlushDue(state, now) {
  return isSampled(state.id, DAILY_ACTIVITY_SAMPLE)
    && (state.flushes || 0) < MAX_PARTIAL_FLUSHES
    && now - (state.flushedAt || 0) >= PARTIAL_FLUSH_INTERVAL_MS;
}

let flushHooksInstalled = false;

/**
 * Attach the hide hooks once per page. `visibilitychange` is the one that matters: it
 * fires while the page can still send, where `pagehide` often only reaches the SDK
 * queue. Installed from `withState`, so non-newtab pages arm them too; the caps live in
 * the shared record, so extra surfaces cost no extra events.
 */
function installFlushHooks() {
  if (flushHooksInstalled || typeof document === 'undefined' || !document.addEventListener) {
    return;
  }

  flushHooksInstalled = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushDailyActivity();
    }
  });

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('pagehide', () => {
      flushDailyActivity();
    });
  }
}

/** One new-tab render. Also refreshes the settings snapshot the rollup carries. */
export function recordTabOpen() {
  const state = withState((current) => {
    current.tabs += 1;
    const { historySuggestions } = current.settings;
    current.settings = { ...currentSettings(), historySuggestions };
  });

  // whatever an earlier page left before hearing back about
  sendRollups(state.id, outboxOf(state));

  // A new tab is often left within seconds, and a sleeping worker would miss its rollup.
  if (isPartialFlushDue(state, Date.now())) {
    wakeWorker();
  }
}

/** The history permission is that setting, and the browser answers too late for currentSettings(). */
export function recordHistorySuggestions(enabled) {
  withState((state) => {
    state.settings = { ...state.settings, historySuggestions: enabled };
  });
}

/** A new tab opened with the Kessillion button on it: what its clicks and closes are a share of. */
export function recordKessillionShown() {
  withState((state) => {
    state.kessillionShown += 1;
  });
}

/** The Google apps panel was opened. Counted here, as an event for each would be frequent. */
export function recordGoogleAppsOpened() {
  withState((state) => {
    state.googleAppsOpened += 1;
  });
}

/** How a render resolved: `cache_hit`, `loaded` or `error`. */
export function recordTabOutcome(outcome, { planetId, planet, timeOfDay } = {}) {
  const state = withState((current) => {
    if (outcome === 'cache_hit') {
      current.cacheHits += 1;
    }

    if (planetId) {
      current.planets[planetId] = (current.planets[planetId] || 0) + 1;
    }
  });

  if (!isSampled(state.id, NEW_TAB_SAMPLE)) {
    return;
  }

  Moderok.track('new_tab', {
    outcome,
    sampleRate: NEW_TAB_SAMPLE,
    planet: planet || '',
    timeOfDay: timeOfDay || ''
  });
}

/** An extension-to-backend weather request is about to be issued. */
export function recordWeatherCall() {
  withState((state) => {
    state.weatherCalls += 1;
  });
}

/** A location lookup failed once and its retry succeeded, so no failure was recorded. */
export function recordLocationRetry() {
  withState((state) => {
    state.locationRetries = (state.locationRetries || 0) + 1;
  });
}

/** An extension-to-backend location request is about to be issued (forward or reverse). */
export function recordGeocodeCall() {
  withState((state) => {
    state.geocodeCalls += 1;
  });
}

/**
 * The rollup keeps the exact count; the real-time `weather_failure` event fires once
 * per `errorType` per user per day, so an outage stays cheap and the metric reads as
 * "users affected today". `errors` includes failures a retry recovered from; use
 * `offlineFallbacks` for a failure rate.
 */
export function recordError({ errorType, errorCode, fallback } = {}) {
  const type = errorType || 'unknown';
  let firstToday = false;

  withState((state) => {
    state.errors += 1;
    // `'none'` is the payload's value for "no fallback", so it must not count here
    if (fallback && fallback !== 'none') {
      state.offlineFallbacks += 1;
    }

    if (!state.errorsSeen.includes(type)) {
      state.errorsSeen.push(type);
      firstToday = true;
    }
  });

  if (!firstToday) {
    return;
  }

  const properties = { errorType: type, fallback: fallback || 'none' };
  if (errorCode) {
    properties.errorCode = errorCode;
  }

  Moderok.track('weather_failure', properties);
}

/** Pass-through for interaction events, which are low volume and sent unsampled. */
export function track(name, properties) {
  // empty mutate: closes out yesterday from pages that never call recordTabOpen()
  withState(() => {});
  Moderok.track(name, properties);
}

/** In-page route with an immediate best-effort drain. Never throws. */
function trackAndFlush(name, properties) {
  try {
    Moderok.track(name, properties);
    Promise.resolve(Moderok.flush()).catch(() => {});
  } catch {
    // losing the event is better than breaking the page
  }
}

/**
 * Rejections that mean the worker took the message and only its reply got lost: it holds
 * the channel open after `track`, so the event is already queued there. Chrome's wording,
 * then Firefox's.
 */
const REPLY_LOST = /message channel (is )?closed|went out of scope/i;

/** Hand an event to the background worker, or send it from the page if that fails. */
function sendThroughWorker(name, properties) {
  let reply;
  try {
    reply = chrome.runtime.sendMessage({ type: 'track-event', name, properties });
  } catch {
    // no extension API here, or the extension was reloaded under this page
    trackAndFlush(name, properties);
    return;
  }

  if (typeof reply?.then !== 'function') {
    // dispatched but unconfirmable; sending again could count the event twice
    return;
  }

  reply.then(
    (answer) => {
      if (!answer?.ok) {
        trackAndFlush(name, properties);
      }
    },
    (error) => {
      if (!REPLY_LOST.test(error?.message)) {
        trackAndFlush(name, properties);
      }
    }
  );
}

// The browser stops the worker after 30 idle seconds. Well under that, so it is still up
// if the user lingers before leaving, without a message per keystroke.
const WAKE_INTERVAL_MS = 5000;
let lastWakeAt = -Infinity;

/**
 * Start the background worker, or keep it up. Call this when the user looks about to
 * leave, so that trackBeforeLeaving gets through. Not free of analytics: starting the
 * worker starts its SDK, which sends the day's `__daily_ping` if none went out yet, so
 * whoever triggers this counts as active that day.
 */
export function wakeWorker() {
  const now = Date.now();
  if (now - lastWakeAt < WAKE_INTERVAL_MS) {
    return;
  }

  lastWakeAt = now;
  try {
    // no such handler: receiving any message is what starts the worker
    chrome.runtime.sendMessage({ type: 'wake' })?.catch?.(() => {});
  } catch {
    // no worker to wake, and trackBeforeLeaving has its own fallback
  }
}

/**
 * `track` for an event sent as the page navigates or closes. There the SDK makes one
 * best-effort send on `pagehide`; the background worker outlives the page, so it can confirm
 * the delivery and retry it. The message leaves synchronously, so callers can navigate on
 * the next line, but only if the worker is already running: one sent to a sleeping worker
 * is dropped when the page goes first. Such callers need wakeWorker().
 */
export function trackBeforeLeaving(name, properties) {
  try {
    withState(() => {});
  } catch {
    // the event below matters more than yesterday's rollup
  }

  sendThroughWorker(name, properties);
}

/**
 * Class of a thrown value, never its content: `name` is only trusted on real errors, as
 * a rejected plain object (a place, say) can carry a city there.
 */
function errorNameOf(error) {
  const names = [error instanceof Error ? error.name : null, error?.constructor?.name];
  return names.find((name) => typeof name === 'string' && /^[A-Za-z_$][\w$]{0,39}$/.test(name)) || 'unknown';
}

/** Compared as a string because `URL.origin` is unreliable for extension schemes. */
function ownUrlPrefix() {
  return `${window.location.protocol}//${window.location.host}/`;
}

/** `file.js:line:col` for a position in one of our own files, else an empty string. */
function ownPosition(text) {
  const start = text.indexOf(ownUrlPrefix());
  if (start < 0) {
    return '';
  }

  const path = text.slice(start + ownUrlPrefix().length);
  const match = /^([^?#:]*)(?:[?#].*)?:(\d+):(\d+)\)?$/.exec(path);
  const file = match?.[1].split('/').pop() ?? '';
  return /^[\w.-]{1,64}\.(js|html)$/.test(file) ? `${file}:${match[2]}:${match[3]}` : '';
}

/** Position from a stack; null when it only runs through someone else's code. */
function positionFromStack(stack) {
  // frame lines only, Chrome's or Firefox's: the lines above them hold the message
  const frames = String(stack || '').split('\n').filter((line) => /^\s*at\s|@.*:\d+:\d+$/.test(line));
  const own = frames.map(ownPosition).find(Boolean);
  if (own) {
    return own;
  }

  const foreign = frames.some((line) => line.includes('://') && !line.includes(ownUrlPrefix()));
  return foreign ? null : '';
}

/** The `page_error` payload for a window event, or null when it is not ours to report. */
function describePageError(event, page) {
  const base = { page, kind: event.type };
  if (event.type === 'unhandledrejection') {
    const source = positionFromStack(event.reason?.stack);
    return source === null ? null : { ...base, errorName: errorNameOf(event.reason), source };
  }

  // browser noise about layout timing, not a fault in the page
  if (String(event.message || '').includes('ResizeObserver loop')) {
    return null;
  }

  if (event.filename) {
    if (!event.filename.startsWith(ownUrlPrefix())) {
      return null;
    }

    const source = ownPosition(`${event.filename}:${event.lineno || 0}:${event.colno || 0}`);
    return { ...base, errorName: errorNameOf(event.error), source };
  }

  // neither a file nor an error: a masked cross-origin script or a failed resource load
  const source = event.error ? positionFromStack(event.error.stack) : null;
  return source === null ? null : { ...base, errorName: errorNameOf(event.error), source };
}

/** The window already being listened to; keeps installErrorReporting idempotent per page. */
let reportedWindow = null;

let reportingPageError = false;

/**
 * Report uncaught errors on this page as `page_error`, at most one per user per UTC day
 * across all pages, so a broken release shows up without spending the event quota.
 * Sends the error's class and code position only: messages can hold a city or coordinates.
 */
export function installErrorReporting(page) {
  if (typeof window === 'undefined' || !window.addEventListener || reportedWindow === window) {
    return;
  }

  reportedWindow = window;
  const report = (event) => {
    // an error raised while reporting one must not start another round
    if (reportingPageError) {
      return;
    }

    reportingPageError = true;
    try {
      const properties = describePageError(event, page);
      if (!properties) {
        return;
      }

      let firstToday = false;
      withState((state) => {
        firstToday = !state.pageErrorReported;
        state.pageErrorReported = true;
      });

      // An unsaved claim caps nothing: with storage full or blocked, which can itself be
      // the error, every new tab would report again.
      if (firstToday && !memoryStateIsAhead) {
        trackAndFlush('page_error', properties);
      }
    } catch {
      // reporting is best effort, and throwing here would raise another error event
    } finally {
      reportingPageError = false;
    }
  };

  window.addEventListener('error', report);
  window.addEventListener('unhandledrejection', report);
}

export function resetTelemetryForTests() {
  memoryState = null;
  memoryStateIsAhead = false;
  flushHooksInstalled = false;
  reportedWindow = null;
  lastWakeAt = -Infinity;
  sendingRollups.clear();
  try {
    writeTelemetryState(null);
  } catch {
    // no storage here; the in-memory reset is the whole state
  }
}
