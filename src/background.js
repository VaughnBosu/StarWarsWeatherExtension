import { Moderok } from './vendor/moderok.js';
import { MODEROK_APP_KEY } from './env.js';

try {
  Moderok.init({
    appKey: MODEROK_APP_KEY,
    trackUninstalls: true,
    // defaults on and is uncapped; pages report capped page_error events instead
    trackErrors: false,
  });
} catch (error) {
  console.error('[StarWarsWeather] Moderok initialization failed', error);
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === chrome.runtime.OnInstalledReason.INSTALL) {
    chrome.tabs.create({ url: chrome.runtime.getURL('public/onboarding.html') });
  }
});

/** `__` names are reserved for the SDK's own events. */
function isTrackableEvent(name, properties) {
  return typeof name === 'string' && name !== '' && !name.startsWith('__')
    && (properties === undefined || Object.prototype.toString.call(properties) === '[object Object]');
}

/** A failed flush is not a lost event: the SDK keeps it queued and retries. */
async function flushEvents() {
  try {
    await Moderok.flush();
  } catch (error) {
    console.warn('[StarWarsWeather] Moderok flush failed', error);
  }
}

const DELIVERED_KEY = 'sww.deliveredRollups';
const MAX_DELIVERED = 50;
let lastDelivery = Promise.resolve();

/**
 * Track an event unless its key was already tracked. A page that closes before hearing back
 * leaves the event for the next one to send again. One at a time, so two pages sending the
 * same key cannot both find it missing.
 */
function trackOnce(name, properties, key) {
  const delivery = lastDelivery.then(async () => {
    const delivered = await readDelivered();
    if (delivered.includes(key)) {
      return;
    }

    Moderok.track(name, properties);
    try {
      await chrome.storage.local.set({ [DELIVERED_KEY]: [...delivered, key].slice(-MAX_DELIVERED) });
    } catch (error) {
      console.warn('[StarWarsWeather] Unable to remember a sent event', error);
    }
  });
  lastDelivery = delivery.catch(() => {});
  return delivery;
}

async function readDelivered() {
  try {
    const stored = (await chrome.storage.local.get(DELIVERED_KEY))?.[DELIVERED_KEY];
    return Array.isArray(stored) ? stored : [];
  } catch {
    // a possible duplicate is better than a lost event
    return [];
  }
}

// Pages also send a 'wake' message, which needs no handler: receiving it starts this worker.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === 'history-search') {
    if (!chrome.history) {
      sendResponse([]);
      return true;
    }
    // Once the permission is given back, a worker still running keeps chrome.history, and
    // calling it throws.
    try {
      chrome.history.search({ text: message.query, maxResults: 10, startTime: 0 })
        .then((results) => sendResponse(results), () => sendResponse([]));
    } catch {
      sendResponse([]);
    }
    return true;
  }

  if (message.type === 'search-query') {
    if (!chrome.search) {
      sendResponse({ ok: false });
      return;
    }
    // The page falls back to a web search on `ok: false`, so a refused query must say so.
    try {
      Promise.resolve(chrome.search.query({ text: message.text, disposition: message.disposition || 'CURRENT_TAB' }))
        .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    } catch {
      sendResponse({ ok: false });
    }
    return true;
  }

  // From a page that is navigating away or closing, where the SDK gets one unconfirmed send.
  // The page sends it itself on `ok: false`, so that must mean the SDK never got it.
  if (message.type === 'track-event') {
    if (!isTrackableEvent(message.name, message.properties)) {
      sendResponse({ ok: false });
      return;
    }
    if (typeof message.key === 'string') {
      trackOnce(message.name, message.properties, message.key)
        .then(flushEvents)
        .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
      return true;
    }
    try {
      Moderok.track(message.name, message.properties);
    } catch {
      sendResponse({ ok: false });
      return;
    }
    // replying only after the flush keeps the worker alive until the event is out
    flushEvents().then(() => sendResponse({ ok: true }));
    return true;
  }
});
