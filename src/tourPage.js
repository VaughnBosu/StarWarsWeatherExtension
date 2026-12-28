import { getPreferredLanguage, getVisitedPlanets, STORAGE_KEYS } from './storage.js';
import { applyTranslations, invalidateLocalizationCache, loadLocalization } from './i18n.js';
import { PLANET_RULES, localizedPlanetName } from './planets.js';
import { installErrorReporting, track, trackBeforeLeaving, wakeWorker } from './telemetry.js';
import {
  cyclePlanetIndex,
  getOptionsPageUrl,
  getPlanetBackgroundClass,
  getTourPlanet,
  isPlanetVisited
} from './tour.js';

let currentLocalization = null;
let tourPlanetIndex = 0;
let tourTimeOfDay = 'day';
let tourTrackedOpen = false;
let languageStorageAttached = false;
let tourSessionReported = false;
let keepAwakeTimer = null;
const tourPlanetsViewed = new Set();

// under the 30 seconds of idleness after which the browser stops the background worker
const KEEP_AWAKE_MS = 20000;

const SHOULD_INIT = !(typeof globalThis !== 'undefined' && globalThis.__SWW_SKIP_INIT__ === true);

if (SHOULD_INIT && typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initialize);
  } else {
    initialize();
  }
}

async function initialize() {
  installErrorReporting('tour');
  attachTourControls();
  attachKeyboardNavigation();
  attachCloseHandler();
  attachLanguageStorageListener();
  await refreshLocalization(getPreferredLanguage());

  if (!tourTrackedOpen) {
    track('tour_opened');
    tourTrackedOpen = true;
    // The first hide ends the session. Unlike pagehide it also fires on a tab switch, while
    // the page is still alive to deliver the message, and a hidden tab may be discarded
    // without any further event. A visitor who comes back is not counted again, so worlds
    // seen after that are left out.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        reportTourSession();
      }
    });
    keepWorkerAwake();
  }

  renderTourPlanet({ trackView: true });
}

async function refreshLocalization(language) {
  currentLocalization = await loadLocalization(language);
  applyTranslations(currentLocalization, { titleKey: 'popup_tour_title' });
  renderTourPlanet();
}

function attachLanguageStorageListener() {
  if (languageStorageAttached || typeof window === 'undefined') {
    return;
  }

  languageStorageAttached = true;
  window.addEventListener('storage', async (event) => {
    if (event.key !== STORAGE_KEYS.language) {
      return;
    }

    const language = getPreferredLanguage();
    invalidateLocalizationCache(language);
    await refreshLocalization(language);
  });
}

function stepPlanet(delta) {
  tourPlanetIndex = cyclePlanetIndex(tourPlanetIndex, delta);
  renderTourPlanet({ trackView: true });
}

function attachTourControls() {
  document.getElementById('tourPrev')?.addEventListener('click', () => stepPlanet(-1));
  document.getElementById('tourNext')?.addEventListener('click', () => stepPlanet(1));
  document.getElementById('tourDay')?.addEventListener('click', () => setTourTimeOfDay('day'));
  document.getElementById('tourNight')?.addEventListener('click', () => setTourTimeOfDay('night'));

  syncTimeOfDayButtons();
}

// Browser owns these: Cmd/Ctrl+D bookmarks, Ctrl+N opens a window, Alt+← is Back.
function hasCommandModifier(event) {
  return Boolean(event.ctrlKey || event.metaKey || event.altKey);
}

// Shift+Arrow is a text-selection gesture
function isArrowKey(event, name) {
  return !hasCommandModifier(event) && !event.shiftKey
    && (event.key === name || event.code === name);
}

// Shift is fine here: Shift+D (and Caps Lock) still reads as "d"
function isLetterKey(event, letter) {
  return !hasCommandModifier(event)
    && (event.key?.toLowerCase() === letter || event.code === `Key${letter.toUpperCase()}`);
}

function attachKeyboardNavigation() {
  // Capture phase so planet navigation wins before focused controls (e.g. radios).
  document.addEventListener(
    'keydown',
    (event) => {
      if (isArrowKey(event, 'ArrowLeft')) {
        event.preventDefault();
        stepPlanet(-1);
      } else if (isArrowKey(event, 'ArrowRight')) {
        event.preventDefault();
        stepPlanet(1);
      } else if (isLetterKey(event, 'd')) {
        setTourTimeOfDay('day');
      } else if (isLetterKey(event, 'n')) {
        setTourTimeOfDay('night');
      }
    },
    true
  );
}

function syncTimeOfDayButtons() {
  document.getElementById('tourDay')
    ?.setAttribute('aria-pressed', String(tourTimeOfDay === 'day'));
  document.getElementById('tourNight')
    ?.setAttribute('aria-pressed', String(tourTimeOfDay === 'night'));
}

function setTourTimeOfDay(timeOfDay) {
  const next = timeOfDay === 'night' ? 'night' : 'day';
  if (tourTimeOfDay === next) {
    return;
  }

  tourTimeOfDay = next;
  syncTimeOfDayButtons();
  renderTourPlanet({ trackView: true });
}

function attachCloseHandler() {
  const closeLink = document.getElementById('tourClose');
  if (!closeLink) {
    return;
  }

  closeLink.addEventListener('click', (event) => {
    event.preventDefault();
    reportTourSession();
    closeTourPage();
  });
}

/**
 * A message to a sleeping worker is dropped if this page closes before the worker has
 * started, which is exactly when the summary is sent. So keep it up until then.
 */
function keepWorkerAwake() {
  wakeWorker();
  keepAwakeTimer = setInterval(wakeWorker, KEEP_AWAKE_MS);
}

function stopKeepingWorkerAwake() {
  if (keepAwakeTimer !== null) {
    clearInterval(keepAwakeTimer);
    keepAwakeTimer = null;
  }
}

function reportTourSession() {
  if (tourSessionReported || !tourPlanetsViewed.size) {
    return;
  }

  tourSessionReported = true;
  stopKeepingWorkerAwake();
  trackBeforeLeaving('tour_viewed', {
    planetsViewed: tourPlanetsViewed.size,
    totalPlanets: PLANET_RULES.length,
    timeOfDay: tourTimeOfDay
  });
}

function closeTourPage() {
  window.close();

  // Popup-spawned tabs often cannot close themselves; fall back to options.
  window.setTimeout(() => {
    if (!window.closed) {
      window.location.href = getOptionsPageUrl();
    }
  }, 150);
}

function renderTourPlanet({ trackView = false } = {}) {
  const planet = getTourPlanet(tourPlanetIndex);
  if (!planet) {
    return;
  }

  const stage = document.getElementById('tourStage');
  const nameElement = document.getElementById('tourPlanetName');
  const descriptionElement = document.getElementById('tourPlanetDescription');
  const stampElement = document.getElementById('tourVisitedStamp');
  const counterElement = document.getElementById('tourCounter');
  const backgroundClass = getPlanetBackgroundClass(planet, tourTimeOfDay);

  if (stage) {
    stage.className = backgroundClass ? `tour-stage ${backgroundClass}` : 'tour-stage';
    stage.dataset.planet = planet.id;
    stage.dataset.timeOfDay = tourTimeOfDay;
  }

  const localization = currentLocalization;
  const name = localizedPlanetName(planet, localization);
  const description = localization?.getMessage(`planet_${planet.id}_description`) || '';

  if (nameElement) {
    nameElement.textContent = name;
  }

  if (descriptionElement) {
    descriptionElement.textContent = description;
  }

  if (counterElement) {
    counterElement.textContent = `${tourPlanetIndex + 1} / ${PLANET_RULES.length}`;
  }

  if (stampElement) {
    const visited = isPlanetVisited(planet.id, getVisitedPlanets());
    if (visited) {
      stampElement.hidden = false;
      stampElement.textContent =
        localization?.getMessage('passport_stamp_visited', [name]) || `${name} visited`;
    } else {
      stampElement.hidden = true;
      stampElement.textContent = '';
    }
  }

  if (trackView) {
    tourPlanetsViewed.add(planet.id);
  }
}

function resetTourPageStateForTests() {
  currentLocalization = null;
  tourPlanetIndex = 0;
  tourTimeOfDay = 'day';
  tourTrackedOpen = false;
  languageStorageAttached = false;
  tourSessionReported = false;
  stopKeepingWorkerAwake();
  tourPlanetsViewed.clear();
}

export {
  attachKeyboardNavigation,
  attachLanguageStorageListener,
  attachTourControls,
  closeTourPage,
  initialize,
  refreshLocalization,
  renderTourPlanet,
  resetTourPageStateForTests
};
