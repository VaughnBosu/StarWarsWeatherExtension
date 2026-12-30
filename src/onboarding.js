import {
  clearBackendRetryAt,
  clearWeatherCache,
  defaultUnitForLocale,
  getManualLocation,
  getPreferredLanguage,
  getPreferredUnit,
  getShowGoogleApps,
  getShowHyperspace,
  getShowSearchBar,
  getShowShortcuts,
  hasEarlierUse,
  hasStoredSearchBar,
  hasStoredUnit,
  isOnboardingComplete,
  isOnboardingUnreported,
  markOnboardingComplete,
  prefersReducedMotion,
  readWeatherCache,
  setManualLocation,
  setOnboardingUnreported,
  setPreferredLanguage,
  setPreferredUnit,
  setShowGoogleApps,
  setShowSearchBar,
  setShowShortcuts
} from './storage.js';
import { applyTranslations, formatMessage, getExtensionRuntime, loadLocalization } from './i18n.js';
import { formatDisplayName } from './geo.js';
import { PLANET_RULES, localizedPlanetName } from './planets.js';
import {
  DEBOUNCE_MS,
  DEGREE_SYMBOL,
  GEOLOCATION_OPTIONS,
  GEOLOCATION_PERMISSION_DENIED,
  GEOLOCATION_RETRY_OPTIONS,
  HYPERSPACE_VIDEO_PATH,
  SETUP_HYPERSPACE_MIN_MS
} from './config.js';
import { debounce } from './debounce.js';
import { fetchLocationDetails, fetchLocationSuggestions } from './location-details.js';
import { hasOptionalPermissions, requestOptionalPermissions } from './permissions.js';
import { formatTemperatureLabel } from './temperature.js';
import { installErrorReporting, trackBeforeLeaving, wakeWorker } from './telemetry.js';
import {
  currentLocationKey,
  fetchAutomaticWeatherViewModel,
  fetchManualWeatherViewModel,
  localizeViewModel,
  safeStorageWrite,
  saveWeather
} from './weather.js';

/** What the first screen shows, in order. It comes back to the first one and stays there. */
const IDEAS = [
  { scene: 'tatooine', planetId: 'tatooine', weatherKey: 'onboarding_start_hot', holdMs: 3500 },
  { scene: 'kamino', planetId: 'kamino', weatherKey: 'onboarding_start_rain', holdMs: 3000 },
  { scene: 'hoth', planetId: 'hoth', weatherKey: 'onboarding_start_snow', holdMs: 3000 }
];

/** Behind anything that has no planet of its own yet. */
const NEUTRAL_SCENE = 'coruscantNight';

/** The headline for each way planets.js can match. */
const REASON_HEADLINES = {
  planet_reason_hoth_snow: 'onboarding_found_snowing',
  planet_reason_hoth_cold: 'onboarding_found_freezing',
  planet_reason_kamino_rain: 'onboarding_found_raining',
  planet_reason_endor_fog: 'onboarding_found_foggy',
  planet_reason_ahchTo_squall: 'onboarding_found_stormy',
  planet_reason_ahchTo_overcast: 'onboarding_found_overcast',
  planet_reason_bespin_wind: 'onboarding_found_windy',
  planet_reason_geonosis_sandstorm: 'onboarding_found_dusty',
  planet_reason_scarif_tropical: 'onboarding_found_warm',
  planet_reason_dagobah_humid: 'onboarding_found_muggy',
  planet_reason_nevarro_ash: 'onboarding_found_hazy',
  planet_reason_naboo_chilly: 'onboarding_found_chilly',
  planet_reason_coruscant_mild: 'onboarding_found_mild',
  planet_reason_tatooine_hot: 'onboarding_found_hot',
  planet_reason_mustafar_scorching: 'onboarding_found_scorching'
};

/** The city service matches whole names, so half a name finds nothing. Not worth saying mid-word. */
const TYPING_PAUSE_MS = 900;
/** Both match transitions in onboarding.css. */
const HYPERSPACE_FADE_MS = 500;
const LEAVE_MS = 250;

let currentLocalization = null;
let view = null;
let ideaIndex = 0;
let ideaTimer = null;
let ideasStopped = false;
let sceneId = 0; // bumped so a picture that decodes late cannot cover a newer one
let languageId = 0; // the same for a language file
let locationMode = null; // 'auto' or 'manual'
let locationProblem = null; // 'blocked' or 'failed', why the city question is being asked
let loadingCity = '';
let loadingSince = 0;
/** What the options screen shows: `{ city, weather }`, where either can be missing. */
let destination = null;
let geolocating = false;
let autoLookupId = 0; // bumped to disown a lookup, or a city's weather, that the user has backed out of
let citySearchId = 0; // the same for a city search, which a newer one also replaces
let cityOptions = [];
let activeCity = -1;
let cityMessage = null;
let leaving = false;
let onboardingStartedAt = 0;
let finishedBefore = false; // and reported, so nothing more is
const trackedSteps = new Set();
const trackedSearchResults = new Set();

const byId = (id) => document.getElementById(id);
const message = (key, substitutions) => currentLocalization?.getMessage(key, substitutions) ?? '';

const SHOULD_INIT = !(typeof globalThis !== 'undefined' && globalThis.__SWW_SKIP_INIT__ === true);

if (SHOULD_INIT && typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', initialize);
}

async function initialize() {
  installErrorReporting('onboarding');
  onboardingStartedAt = Date.now();
  const setUpBefore = isOnboardingComplete();
  finishedBefore = setUpBefore && !isOnboardingUnreported();

  // Before anything that waits: most installs never finish setup, and some leave at once.
  if (!setUpBefore) {
    storeNewInstallDefaults();
    trackStep(1);
  } else {
    // sent before the page was closed on the options
    trackedSteps.add(1).add(2);
  }

  const language = getPreferredLanguage();
  currentLocalization = await loadLocalization(language);
  applyTranslations(currentLocalization, { titleKey: 'popup_title' });
  syncControls();
  await checkSitesPermission();
  attachEventListeners();

  if (!setUpBefore || !(await reopen())) {
    showView('start', { focus: false });
    startIdeas();
  }
}

/**
 * New installs only: a unit for the locale, and the search bar on. Users from before these
 * defaults have nothing stored either, and must keep Fahrenheit and no search bar, so the
 * getters cannot apply them for everyone. Some of those never finished setup, so earlier
 * use is what tells them apart.
 */
function storeNewInstallDefaults() {
  try {
    if (hasEarlierUse()) {
      return;
    }
    if (!hasStoredUnit()) {
      setPreferredUnit(defaultUnitForLocale(navigator.language));
    }
    if (!hasStoredSearchBar()) {
      setShowSearchBar(true);
    }
  } catch (error) {
    console.warn('Failed to store the new install defaults', error);
  }
}

/** Someone who already has a place goes back to it. False when there is nothing to go back to. */
async function reopen() {
  const manualLocation = getManualLocation();
  const weather = readWeatherCache({
    language: currentLocalization.language,
    unit: getPreferredUnit(),
    locationKey: currentLocationKey()
  });

  if (weather) {
    locationMode = manualLocation ? 'manual' : 'auto';
    destination = { city: manualLocation?.name || cityFromLocationName(weather.locationName), weather };
    showView('planet', { focus: false });
    return true;
  }
  if (manualLocation) {
    await travelToCity(manualLocation);
    return true;
  }
  return false;
}

/** First showing only, sent through the worker because people often leave mid-setup. */
function trackStep(step) {
  if (finishedBefore || trackedSteps.has(step)) return;
  trackedSteps.add(step);
  trackBeforeLeaving('onboarding_step', { step });
}

function syncControls() {
  const language = getPreferredLanguage();
  document.querySelectorAll('input[name="onboarding-lang"]').forEach((radio) => {
    radio.checked = radio.value === language;
  });
  const unit = getPreferredUnit();
  document.querySelectorAll('input[name="onboarding-unit"]').forEach((radio) => {
    radio.checked = radio.value === unit;
  });
  byId('onboardingSearchBar').checked = getShowSearchBar();
  byId('onboardingShortcuts').checked = getShowShortcuts();
  byId('onboardingGoogleApps').checked = getShowGoogleApps();
}

/** A switch left on shows nothing once the browser has taken the permission back, so it goes off. */
async function checkSitesPermission() {
  const canAsk = Boolean(globalThis.chrome?.permissions);
  if (getShowShortcuts() && canAsk && !(await hasOptionalPermissions(['topSites']))) {
    byId('onboardingShortcuts').checked = false;
    showSitesNote();
  }
}

function attachEventListeners() {
  document.querySelectorAll('input[name="onboarding-lang"]').forEach((radio) => {
    radio.addEventListener('change', (event) => handleLanguageChange(event.target.value));
  });

  ['pointerdown', 'keydown', 'focusin'].forEach((type) => {
    document.addEventListener(type, stopIdeas);
  });
  document.addEventListener('keydown', (event) => {
    // Escape in the middle of composing Chinese belongs to the input method
    if (event.key === 'Escape' && !event.isComposing) handleEscape();
  });

  byId('chooseAutoLocation').addEventListener('click', handleAutoLocation);
  byId('chooseManualLocation').addEventListener('click', () => askForCity());
  byId('typeCityInstead').addEventListener('click', () => askForCity());
  byId('changeCity').addEventListener('click', () => askForCity());
  byId('cityBack').addEventListener('click', goBack);
  byId('retryLocation').addEventListener('click', handleAutoLocation);
  byId('skipCity').addEventListener('click', handleSkip);
  attachCityField();

  document.querySelectorAll('input[name="onboarding-unit"]').forEach((radio) => {
    radio.addEventListener('change', (event) => handleUnitChange(event.target.value));
  });
  byId('onboardingSearchBar').addEventListener('change', (event) => {
    storeSwitch(event.target, 'searchBar', setShowSearchBar);
  });
  byId('onboardingShortcuts').addEventListener('change', (event) => handleSitesSwitch(event.target));
  byId('onboardingGoogleApps').addEventListener('change', (event) => {
    storeSwitch(event.target, 'googleApps', setShowGoogleApps);
  });

  const openButton = byId('openNewTab');
  // its events go out as the page closes, which only works with the worker already up
  openButton.addEventListener('pointerenter', wakeWorker);
  openButton.addEventListener('focus', wakeWorker);
  openButton.addEventListener('click', finish);

  // coming back with the browser's Back button can restore this page as it was left
  window.addEventListener('pageshow', () => {
    leaving = false;
    byId('page')?.classList.remove('page--leaving');
  });
}

/* ---------- views ---------- */

function showView(next, { focus = true } = {}) {
  view = next;
  byId('page').dataset.view = next;
  document.querySelectorAll('[data-show]').forEach((element) => {
    element.hidden = !element.dataset.show.split(' ').includes(next);
  });

  renderHeadline();
  if (next === 'start') paint(IDEAS[ideaIndex].scene);
  if (next === 'city') {
    renderCityLinks();
    paint(NEUTRAL_SCENE);
  }
  if (next === 'planet') {
    renderOptions();
    paint(destination.weather?.planetClass ?? NEUTRAL_SCENE);
  }
  if (next === 'locating' || next === 'loading') {
    loadingSince = Date.now();
    showHyperspace();
  }

  if (focus) {
    window.scrollTo?.(0, 0);
    byId(next === 'city' ? 'manualLocationInput' : 'headline').focus({ preventScroll: true });
  }
}

function renderHeadline() {
  const lines = headlineLines();
  byId('headline').replaceChildren(...lines.map((parts) => {
    const line = document.createElement('span');
    line.className = 'headline__line';
    line.append(...parts);
    return line;
  }));
}

/** The headline as lines, each a list of text and elements. */
function headlineLines() {
  switch (view) {
    case 'start':
      return ideaLines();
    case 'asking':
      return [[message('onboarding_press_allow')]];
    case 'locating':
      return [[message('newtab_loading')]];
    case 'loading':
      return [[loadingCity || message('newtab_loading')]];
    case 'city':
      return [
        ...(locationProblem === 'blocked' ? [[message('onboarding_blocked')]] : []),
        ...(locationProblem === 'failed' ? [[message('onboarding_failed')]] : []),
        [message('onboarding_which_city')]
      ];
    case 'planet':
      return planetLines();
    default:
      return [];
  }
}

/** Only the end of each line differs from the idea before, so only that part fades in. */
function ideaLines() {
  const idea = IDEAS[ideaIndex];
  const weather = message(idea.weatherKey);
  const weatherBefore = message(IDEAS.at(ideaIndex - 1).weatherKey);
  let same = 0;
  while (same < weather.length && weather[same] === weatherBefore[same]) same += 1;

  const [before, after = ''] = message('onboarding_start_planet').split('$1');
  return [
    [weather.slice(0, same), changingText(weather.slice(same))],
    // the full stop goes with the name, or it would be left standing alone
    [before, changingText(`${planetName(idea.planetId)}${after}`)]
  ];
}

function changingText(text) {
  const span = document.createElement('span');
  span.className = 'headline__change';
  span.textContent = text;
  return span;
}

function planetLines() {
  const { city, weather } = destination;
  if (!weather) {
    if (destination.skipped) return [[message('onboarding_skipped')], [message('onboarding_skipped_later')]];
    return [[city ? message('onboarding_no_weather', [city]) : message('onboarding_no_weather_no_city')]];
  }

  const planet = planetName(weather.planetId);
  const key = REASON_HEADLINES[weather.reasonKey];
  if (!city || !key) return [[message('onboarding_found_no_city', [planet])]];

  // Broken after the comma like the first screen, before the names go in as they may hold one too.
  return message(key).split(/(?<=[,\uFF0C])\s*/).map((line) => [formatMessage(line, [city, planet])]);
}

function planetName(planetId) {
  return localizedPlanetName(PLANET_RULES.find(({ id }) => id === planetId), currentLocalization);
}

/** The place name alone, from the "City, ST" label a saved reading carries. */
function cityFromLocationName(locationName) {
  return (locationName ?? '').split(', ')[0];
}

/* ---------- pictures ---------- */

/**
 * Fades to a planet's picture, whose name also selects its colours and crop in onboarding.css.
 * `onShown` runs in the same frame, for words that belong to the picture. `isWanted` is asked
 * once the picture has loaded, for one that can be called off without another taking its place.
 */
async function paint(scene, { onShown = () => {}, isWanted = () => true } = {}) {
  sceneId += 1;
  const id = sceneId;
  const picture = findPicture(scene);
  await decoded(picture);
  if (id !== sceneId || !isWanted()) return;

  // lays the picture out while transparent, or a new one would appear without the fade
  void picture.offsetWidth;
  document.documentElement.dataset.scene = scene;
  // under the clip the pictures swap at once, so it is the clip that fades to the new one
  byId('art').classList.toggle('art--covered', Boolean(document.querySelector('.art__hyperspace--on')));
  document.querySelectorAll('.art__picture').forEach((other) => {
    other.classList.toggle('art__picture--on', other === picture);
  });
  hideHyperspace();
  onShown();
}

function findPicture(scene) {
  const existing = document.querySelector(`[data-picture="${scene}"]`);
  if (existing) return existing;

  const picture = document.createElement('img');
  picture.className = 'art__picture';
  picture.dataset.picture = scene;
  picture.alt = '';
  picture.src = `/public/assets/${scene}.webp`;
  byId('art').append(picture);
  return picture;
}

/** Ready to show without a flash, or as ready as it will get: a picture never holds the page up. */
async function decoded(picture) {
  try {
    await Promise.race([
      picture.decode?.(),
      new Promise((resolve) => { setTimeout(resolve, 1000); })
    ]);
  } catch {
    // the words still work on the scene's plain colour
  }
}

/** With the animation off the page rests on a still picture, and the clip is never fetched. */
function showHyperspace() {
  if (!getShowHyperspace()) {
    paint(NEUTRAL_SCENE);
    return;
  }
  // before anything else, so a picture still loading cannot end the clip
  sceneId += 1;
  if (document.querySelector('.art__hyperspace:not(.art__hyperspace--leaving)')) return;

  const video = document.createElement('video');
  video.className = 'art__hyperspace';
  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  video.src = HYPERSPACE_VIDEO_PATH;
  video.addEventListener('playing', () => video.classList.add('art__hyperspace--on'), { once: true });
  byId('art').append(video);
  document.documentElement.dataset.scene = 'hyperspace';
  // a clip that cannot play leaves the picture that was already there
  Promise.resolve(video.play?.()).catch(() => {});
}

function hideHyperspace() {
  document.querySelectorAll('.art__hyperspace').forEach((video) => {
    video.classList.add('art__hyperspace--leaving');
    setTimeout(() => video.remove(), HYPERSPACE_FADE_MS);
  });
}

/** The city's name needs a moment to be read; a request that took longer than that adds nothing. */
function holdHyperspace() {
  const remaining = getShowHyperspace() ? loadingSince + SETUP_HYPERSPACE_MIN_MS - Date.now() : 0;
  return remaining > 0 ? new Promise((resolve) => { setTimeout(resolve, remaining); }) : null;
}

/* ---------- first screen ---------- */

function startIdeas() {
  if (prefersReducedMotion()) return;
  IDEAS.forEach(({ scene }) => findPicture(scene));
  scheduleNextIdea();
}

function scheduleNextIdea() {
  ideaTimer = setTimeout(() => {
    const next = (ideaIndex + 1) % IDEAS.length;
    ideaTimer = null;
    paint(IDEAS[next].scene, {
      isWanted: () => !ideasStopped,
      onShown: () => {
        ideaIndex = next;
        renderHeadline();
        if (next !== 0) scheduleNextIdea();
      }
    });
  }, IDEAS[ideaIndex].holdMs);
}

/** The first touch of any kind ends it: nobody should have to act on words that are moving. */
function stopIdeas() {
  ideasStopped = true;
  clearTimeout(ideaTimer);
  ideaTimer = null;
}

/* ---------- location ---------- */

/** 'granted', 'prompt' or 'denied', or null when the browser will not say. */
async function readGeolocationPermission() {
  try {
    return await navigator.permissions.query({ name: 'geolocation' });
  } catch {
    return null;
  }
}

async function handleAutoLocation() {
  if (geolocating) return;
  geolocating = true;
  autoLookupId += 1;
  const lookupId = autoLookupId;
  trackStep(2);

  const [permission, alreadyHeld] = await Promise.all([
    readGeolocationPermission(),
    hasOptionalPermissions(['geolocation'])
  ]);
  if (lookupId !== autoLookupId) return;

  const fail = (errorCode) => {
    geolocating = false;
    trackBeforeLeaving('onboarding_location', { method: 'auto', result: 'error', errorCode });
    askForCity(errorCode === String(GEOLOCATION_PERMISSION_DENIED) ? 'blocked' : 'failed');
  };

  if (!('geolocation' in navigator)) {
    fail('unsupported');
    return;
  }

  // Chromium says 'prompt' even to an extension that holds the permission, then never asks.
  if (permission?.state === 'prompt' && !alreadyHeld) {
    showView('asking');
    permission.addEventListener?.('change', () => {
      if (lookupId === autoLookupId && view === 'asking' && permission.state === 'granted') {
        showView('locating');
      }
    });
  } else if (permission?.state !== 'denied') {
    showView('locating');
  }

  const request = (options, onError) => {
    navigator.geolocation.getCurrentPosition(
      (position) => {
        if (lookupId === autoLookupId) useAutoPosition(position, lookupId);
      },
      (error) => {
        if (lookupId === autoLookupId) onError(error);
      },
      options
    );
  };
  const giveUp = (error) => fail(String(error?.code ?? 'unknown'));

  // The same single retry as the new tab's resolveLocation, for the same reasons.
  request(GEOLOCATION_OPTIONS, (error) => {
    if (error?.code === GEOLOCATION_PERMISSION_DENIED) {
      giveUp(error);
      return;
    }
    request(GEOLOCATION_RETRY_OPTIONS, giveUp);
  });
}

async function useAutoPosition(position, lookupId) {
  geolocating = false;
  // Reported before the lookups, which can outlast the user's patience.
  trackBeforeLeaving('onboarding_location', { method: 'auto', result: 'found' });
  if (view !== 'locating') showView('locating');

  const placeLookup = fetchLocationDetails(position.coords.latitude, position.coords.longitude);
  placeLookup.then((details) => {
    if (lookupId === autoLookupId && details?.name) {
      loadingCity = details.name;
      showView('loading');
    }
  }, () => {
    // location is usable without a city name
  });

  const [weather, details] = await Promise.all([
    loadWeather((settings) => fetchAutomaticWeatherViewModel(position, { ...settings, placeLookup })),
    placeLookup.catch(() => null)
  ]);
  await holdHyperspace();
  if (lookupId !== autoLookupId) return;

  safeStorageWrite('manual location', () => setManualLocation(null));
  locationMode = 'auto';
  arrive({ city: details?.name || cityFromLocationName(weather?.locationName), weather });
}

/** A reading, or null: the options do not need one, and the new tab tries again for itself. */
async function loadWeather(fetchViewModel) {
  try {
    return await fetchViewModel({
      localization: currentLocalization,
      language: currentLocalization.language,
      unit: getPreferredUnit()
    });
  } catch (error) {
    console.warn('Unable to load the weather during setup', error);
    return null;
  }
}

/** Every way of settling on a place ends here. The options all have defaults, so setup is done. */
function arrive(next) {
  destination = next;
  refreshSavedWeather();
  saveSetupDone();
  showView('planet');
  trackStep(3);
}

function saveSetupDone() {
  safeStorageWrite('setup progress', () => {
    if (!finishedBefore) setOnboardingUnreported(true);
    markOnboardingComplete();
  });
}

/** Drops a lookup still in flight, so its answer cannot override what the user did next. */
function cancelAutoLookup() {
  autoLookupId += 1;
  geolocating = false;
}

function handleSkip() {
  cancelAutoLookup();
  cancelCitySearch();
  arrive({ skipped: true });
}

/** From the city question or a lookup, to wherever it was asked from, with nothing lost. */
function goBack() {
  cancelAutoLookup();
  cancelCitySearch();
  showView(destination ? 'planet' : 'start');
  // a city whose weather was not waited for has not been here yet
  if (destination) trackStep(3);
  byId(destination ? 'changeCity' : 'chooseManualLocation').focus({ preventScroll: true });
}

function handleEscape() {
  if (view === 'city' && cityOptions.length) {
    cancelCitySearch();
  } else if (view === 'loading') {
    askForCity();
  } else if (view === 'city' || view === 'asking' || view === 'locating') {
    goBack();
  }
}

/* ---------- city search ---------- */

function askForCity(problem = null) {
  cancelAutoLookup();
  cancelCitySearch();
  trackStep(2);
  locationProblem = problem;
  byId('manualLocationInput').value = '';
  showView('city');
}

/** What else can be done from here, which depends on how the question came up. */
function renderCityLinks() {
  byId('unblockLink').hidden = locationProblem !== 'blocked';

  const retry = byId('retryLocation');
  // someone changing a city they typed may want this instead; from the first screen it is behind Back
  retry.hidden = !locationProblem && !(destination && locationMode !== 'auto');
  retry.textContent = message(locationProblem ? 'onboarding_try_again' : 'onboarding_use_location');

  const canSkip = locationProblem || cityMessage?.key === 'onboarding_search_error';
  byId('skipCity').hidden = !canSkip || Boolean(destination);
}

const searchSoon = debounce(() => handleCitySearch(byId('manualLocationInput').value), DEBOUNCE_MS);

function attachCityField() {
  const input = byId('manualLocationInput');

  const handleTyping = () => {
    cancelAutoLookup();
    cancelCitySearch({ keepResults: true });
    if (input.value.trim().length < 2) {
      clearCityResults();
      return;
    }
    searchSoon();
  };
  input.addEventListener('input', (event) => {
    if (!event.isComposing) handleTyping();
  });
  input.addEventListener('compositionend', handleTyping);

  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!cityOptions.length) return;
      event.preventDefault();
      moveActiveCity(event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      searchSoon.cancel();
      if (cityOptions[activeCity]) {
        chooseCity(cityOptions[activeCity]);
      } else {
        handleCitySearch(input.value, { submitted: true });
      }
    }
  });
}

/** `submitted` is Enter, which wants an answer now. Otherwise bad news waits for a pause in typing. */
async function handleCitySearch(query, { submitted = false } = {}) {
  const trimmed = (query || '').trim();
  if (!trimmed) return;

  citySearchId += 1;
  const searchId = citySearchId;
  let cities = [];
  let result = null;

  try {
    cities = toCityOptions(await fetchLocationSuggestions(trimmed));
    result = cities.length ? null : 'no_results';
  } catch {
    result = 'error';
  }
  if (searchId !== citySearchId) return;

  if (!result) {
    renderCityResults(cities);
    // One Enter finds, the next one picks: the first match is often the wrong Portland.
    if (submitted) moveActiveCity(1);
    return;
  }

  renderCityResults([]);
  if (!submitted) {
    await new Promise((resolve) => { setTimeout(resolve, TYPING_PAUSE_MS); });
    if (searchId !== citySearchId) return;
  }
  showCityMessage(result === 'error'
    ? { key: 'onboarding_search_error' }
    : { key: 'onboarding_no_match', substitutions: [trimmed] });
  // the start of a name matches nothing, so a pause in the middle of one is not a failed search
  if (submitted || result === 'error') trackSearchResult(result);
}

/** Once each: searching while typing would otherwise report every attempt at one name. */
function trackSearchResult(result) {
  if (trackedSearchResults.has(result)) return;
  trackedSearchResults.add(result);
  trackBeforeLeaving('onboarding_location', { method: 'manual', result });
}

function toCityOptions(results) {
  return (Array.isArray(results) ? results : [])
    .filter(({ lat, lon }) => typeof lat === 'number' && typeof lon === 'number')
    .map((result) => ({
      name: result.name ?? '',
      state: result.state ?? '',
      country: result.country ?? '',
      lat: result.lat,
      lon: result.lon,
      displayName: formatDisplayName(result.name, result.state, result.country)
    }))
    .filter(({ displayName }) => displayName);
}

function renderCityResults(cities) {
  cityOptions = cities;
  activeCity = -1;
  showCityMessage(null);

  const list = byId('cityResults');
  list.replaceChildren(...cities.map((city, index) => {
    const option = document.createElement('li');
    option.id = `cityResult${index}`;
    option.className = 'city__result';
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', 'false');
    option.textContent = city.displayName;
    // keeps the cursor in the field, so a slip off the option costs nothing
    option.addEventListener('mousedown', (event) => event.preventDefault());
    option.addEventListener('click', () => chooseCity(city));
    return option;
  }));
  list.hidden = cities.length === 0;

  const input = byId('manualLocationInput');
  input.setAttribute('aria-expanded', String(cities.length > 0));
  input.removeAttribute('aria-activedescendant');
}

/** One past either end is the field itself, as in the new tab's search bar. */
function moveActiveCity(step) {
  const positions = cityOptions.length + 1;
  activeCity = ((activeCity + 1 + step + positions) % positions) - 1;

  document.querySelectorAll('.city__result').forEach((option, index) => {
    option.setAttribute('aria-selected', String(index === activeCity));
  });
  const input = byId('manualLocationInput');
  if (activeCity === -1) {
    input.removeAttribute('aria-activedescendant');
  } else {
    input.setAttribute('aria-activedescendant', `cityResult${activeCity}`);
    byId(`cityResult${activeCity}`).scrollIntoView?.({ block: 'nearest' });
  }
}

function clearCityResults() {
  renderCityResults([]);
}

function showCityMessage(next) {
  cityMessage = next;
  byId('cityMessage').textContent = next ? message(next.key, next.substitutions) : '';
  renderCityLinks();
}

function cancelCitySearch({ keepResults = false } = {}) {
  searchSoon.cancel();
  citySearchId += 1;
  // a list still on screen is for the text before this keystroke, so Enter must not pick from it
  if (keepResults) {
    if (activeCity !== -1) moveActiveCity(-1 - activeCity);
  } else {
    clearCityResults();
  }
}

function chooseCity(city) {
  cancelCitySearch();
  safeStorageWrite('manual location', () => setManualLocation(city));
  clearWeatherCache();
  saveSetupDone();
  trackBeforeLeaving('onboarding_location', { method: 'manual', result: 'selected' });
  travelToCity(getManualLocation() ?? city);
}

async function travelToCity(city) {
  cancelAutoLookup();
  const lookupId = autoLookupId;
  locationMode = 'manual';
  // already saved, so it is what Back returns to for someone who does not wait for its weather
  destination = { city: city.name, weather: null };
  loadingCity = city.name;
  showView('loading');
  const weather = await loadWeather((settings) => fetchManualWeatherViewModel(city, settings));
  await holdHyperspace();
  if (lookupId !== autoLookupId) return;
  arrive({ city: city.name, weather });
}

/* ---------- options ---------- */

function renderOptions() {
  const { weather } = destination;
  const temperature = (unit) => (weather
    ? formatTemperatureLabel(weather.tempF, weather.tempC, unit)
    : `${DEGREE_SYMBOL}${unit === 'celsius' ? 'C' : 'F'}`);
  byId('unitFahrenheit').textContent = temperature('fahrenheit');
  byId('unitCelsius').textContent = temperature('celsius');
  byId('changeCity').textContent = message(destination.skipped ? 'onboarding_type_city' : 'onboarding_change_city');
}

async function handleLanguageChange(language) {
  languageId += 1;
  const id = languageId;
  safeStorageWrite('language', () => setPreferredLanguage(language));
  trackBeforeLeaving('setting_changed', { setting: 'language', value: language, surface: 'onboarding' });

  const localization = await loadLocalization(language);
  if (id !== languageId) return;
  currentLocalization = localization;
  applyTranslations(localization, { titleKey: 'popup_title' });
  refreshSavedWeather();
  renderHeadline();
  showCityMessage(cityMessage);
  if (byId('sitesNote').textContent) showSitesNote();
  if (view === 'planet') showView('planet', { focus: false });
}

function handleUnitChange(unit) {
  safeStorageWrite('unit', () => setPreferredUnit(unit));
  refreshSavedWeather();
  // the reading may be a newer one now
  showView('planet', { focus: false });
  trackBeforeLeaving('setting_changed', { setting: 'unit', value: unit, surface: 'onboarding' });
}

/**
 * Saves the reading for the new tab, which only takes one in its own language and unit, so a
 * change of either saves it again. Otherwise it would load the same weather over hyperspace.
 */
function refreshSavedWeather() {
  if (!destination?.weather) {
    clearWeatherCache();
    return;
  }
  // another tab may have loaded a newer one since this page opened
  const saved = readWeatherCache({ locationKey: destination.weather.locationKey });
  const newest = saved?.cachedAt > destination.weather.cachedAt ? saved : destination.weather;
  destination.weather = localizeViewModel(newest, {
    localization: currentLocalization,
    language: currentLocalization.language,
    unit: getPreferredUnit()
  });
  saveWeather(destination.weather);
}

function storeSwitch(checkbox, setting, store) {
  safeStorageWrite(setting, () => store(checkbox.checked));
  trackBeforeLeaving('setting_changed', { setting, enabled: checkbox.checked, surface: 'onboarding' });
}

async function handleSitesSwitch(checkbox) {
  byId('sitesNote').textContent = '';

  // nothing may be awaited before the request, or the browser no longer sees a click behind it
  if (checkbox.checked && !(await requestOptionalPermissions(['topSites']))) {
    checkbox.checked = false;
    trackBeforeLeaving('permission_refused', { permission: 'topSites', surface: 'onboarding' });
    showSitesNote();
    return;
  }
  storeSwitch(checkbox, 'shortcuts', setShowShortcuts);
}

function showSitesNote() {
  byId('sitesNote').textContent = message('onboarding_sites_refused');
}

function finish() {
  if (leaving) return;
  leaving = true;
  trackStep(4);
  if (!finishedBefore) {
    // Pairs with the SDK's __install for the activation funnel; settings show which defaults stick.
    trackBeforeLeaving('onboarding_completed', {
      durationMs: onboardingStartedAt ? Date.now() - onboardingStartedAt : 0,
      locationMode: locationMode ?? 'none',
      unit: getPreferredUnit(),
      language: getPreferredLanguage(),
      searchBar: getShowSearchBar(),
      shortcuts: getShowShortcuts(),
      googleApps: getShowGoogleApps()
    });
    // Back can restore this page, where the button works again but setup is not finished twice
    finishedBefore = true;
    setOnboardingUnreported(false);
  }

  // A reading that failed here asked every tab to wait. The first new tab should try for
  // itself rather than open on a random planet.
  if (!destination?.weather) clearBackendRetryAt();

  const openNewTab = () => {
    window.location.href = getExtensionRuntime().getURL('public/index.html');
  };
  if (prefersReducedMotion()) {
    openNewTab();
    return;
  }
  byId('page').classList.add('page--leaving');
  setTimeout(openNewTab, LEAVE_MS);
}

export { handleCitySearch, initialize };
