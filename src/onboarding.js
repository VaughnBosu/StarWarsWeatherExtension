import {
  clearWeatherCache,
  defaultUnitForLocale,
  getManualLocation,
  getPreferredLanguage,
  getPreferredUnit,
  getShowGoogleApps,
  getShowSearchBar,
  getShowShortcuts,
  hasEarlierUse,
  hasStoredUnit,
  isOnboardingComplete,
  markOnboardingComplete,
  setManualLocation,
  setPreferredLanguage,
  setPreferredUnit,
  setShowGoogleApps,
  setShowSearchBar,
  setShowShortcuts
} from './storage.js';
import { applyTranslations, invalidateLocalizationCache, loadLocalization } from './i18n.js';
import { formatDisplayName } from './geo.js';
import {
  GEOLOCATION_OPTIONS,
  GEOLOCATION_PERMISSION_DENIED,
  GEOLOCATION_RETRY_OPTIONS
} from './config.js';
import { fetchLocationDetails, fetchLocationSuggestions } from './location-details.js';
import { requestOptionalPermissions } from './permissions.js';
import { installErrorReporting, trackBeforeLeaving } from './telemetry.js';

let currentLocalization = null;
let locationMode = null; // 'auto' or 'manual'
let locationDisplayName = '';
let geolocating = false;
let autoLookupId = 0; // bumped to disown a lookup the user has backed out of
let manualSearchId = 0; // the same for a city search, which a newer one also replaces
let onboardingStartedAt = 0;
const trackedSteps = new Set();

const SHOULD_INIT = !(typeof globalThis !== 'undefined' && globalThis.__SWW_SKIP_INIT__ === true);

if (SHOULD_INIT && typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', initialize);
}

async function initialize() {
  installErrorReporting('onboarding');
  onboardingStartedAt = Date.now();

  // Before anything that waits: most installs never finish setup, and some leave at once.
  if (!isOnboardingComplete()) {
    storeDefaultUnit();
    trackStep(1);
  }
  syncUnitRadio(getPreferredUnit());

  const language = getPreferredLanguage();
  currentLocalization = await loadLocalization(language);
  applyTranslations(currentLocalization);
  syncLanguageRadio(language);

  if (isOnboardingComplete()) {
    renderSummary();
    showStep(4);
  }

  attachEventListeners();
}

/**
 * New installs only. Users from before this default have no stored unit either, and must
 * keep Fahrenheit, so getPreferredUnit() cannot apply it for everyone. Some of those never
 * finished setup, so earlier use is what tells them apart.
 */
function storeDefaultUnit() {
  try {
    if (!hasStoredUnit() && !hasEarlierUse()) {
      setPreferredUnit(defaultUnitForLocale(navigator.language));
    }
  } catch (error) {
    console.warn('Failed to store the default unit', error);
  }
}

/** First showing only, sent through the worker because people often leave mid-setup. */
function trackStep(step) {
  if (trackedSteps.has(step)) return;
  trackedSteps.add(step);
  trackBeforeLeaving('onboarding_step', { step });
}

function advanceToStep(n) {
  showStep(n);
  trackStep(n);
}

function showStep(n) {
  document.querySelectorAll('.onboarding-step').forEach((step) => {
    step.classList.remove('step--active');
  });
  const target = document.querySelector(`[data-step="${n}"]`);
  if (target) {
    target.classList.add('step--active');
  }

  document.querySelectorAll('.dot').forEach((dot) => {
    const dotStep = Number(dot.getAttribute('data-dot'));
    dot.classList.toggle('dot--active', dotStep <= n);
  });
}

function syncLanguageRadio(language) {
  const radios = document.querySelectorAll('input[name="onboarding-lang"]');
  radios.forEach((radio) => {
    radio.checked = radio.value === language;
  });
}

function syncUnitRadio(unit) {
  document.querySelectorAll('input[name="onboarding-unit"]').forEach((radio) => {
    radio.checked = radio.value === unit;
  });
}

function attachEventListeners() {
  document.querySelectorAll('input[name="onboarding-lang"]').forEach((radio) => {
    radio.addEventListener('change', (e) => handleLanguageChange(e.target.value));
  });

  const startBtn = document.getElementById('startSetup');
  if (startBtn) {
    startBtn.addEventListener('click', () => advanceToStep(2));
  }

  const autoBtn = document.getElementById('chooseAutoLocation');
  if (autoBtn) {
    autoBtn.addEventListener('click', handleAutoLocation);
  }

  const manualBtn = document.getElementById('chooseManualLocation');
  if (manualBtn) {
    manualBtn.addEventListener('click', showManualSearch);
  }

  const searchBtn = document.getElementById('manualSearchBtn');
  const searchInput = document.getElementById('manualLocationInput');
  if (searchBtn && searchInput) {
    searchBtn.addEventListener('click', () => handleManualSearch(searchInput.value));
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        handleManualSearch(searchInput.value);
      }
    });
  }

  const autoBack = document.getElementById('autoBackToChoices');
  if (autoBack) {
    autoBack.addEventListener('click', resetLocationStep);
  }
  const manualBack = document.getElementById('manualBackToChoices');
  if (manualBack) {
    manualBack.addEventListener('click', resetLocationStep);
  }

  const troubleshootToggle = document.getElementById('troubleshootToggle');
  if (troubleshootToggle) {
    troubleshootToggle.addEventListener('click', () => {
      const container = document.getElementById('troubleshoot');
      if (container) {
        container.classList.toggle('troubleshoot--open');
      }
    });
  }

  document.querySelectorAll('input[name="onboarding-unit"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      setPreferredUnit(e.target.value);
      clearWeatherCache();
      trackBeforeLeaving('setting_changed', { setting: 'unit', value: e.target.value, surface: 'onboarding' });
    });
  });

  const searchBarCheckbox = document.getElementById('onboardingSearchBar');
  if (searchBarCheckbox) {
    searchBarCheckbox.addEventListener('change', (e) => handlePermissionedToggle(e.target, {
      permissions: ['search', 'history'],
      setting: 'searchBar',
      store: setShowSearchBar
    }));
  }

  const shortcutsCheckbox = document.getElementById('onboardingShortcuts');
  if (shortcutsCheckbox) {
    shortcutsCheckbox.addEventListener('change', (e) => handlePermissionedToggle(e.target, {
      permissions: ['topSites'],
      setting: 'shortcuts',
      store: setShowShortcuts
    }));
  }

  const googleAppsCheckbox = document.getElementById('onboardingGoogleApps');
  if (googleAppsCheckbox) {
    googleAppsCheckbox.checked = getShowGoogleApps();
    googleAppsCheckbox.addEventListener('change', (e) => handleGoogleAppsToggle(e.target));
  }

  const prefsNext = document.getElementById('prefsNext');
  if (prefsNext) {
    prefsNext.addEventListener('click', () => {
      markOnboardingComplete();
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
      renderSummary();
      advanceToStep(4);
    });
  }

  const openTab = document.getElementById('openNewTab');
  if (openTab) {
    openTab.addEventListener('click', () => {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL) {
        window.location.href = chrome.runtime.getURL('public/index.html');
      }
    });
  }
}

async function handleLanguageChange(lang) {
  setPreferredLanguage(lang);
  trackBeforeLeaving('setting_changed', { setting: 'language', value: lang, surface: 'onboarding' });
  invalidateLocalizationCache(lang);
  currentLocalization = await loadLocalization(lang);
  applyTranslations(currentLocalization);
}

function handleAutoLocation() {
  if (geolocating) return;
  geolocating = true;
  autoLookupId += 1;
  const lookupId = autoLookupId;

  const choices = document.getElementById('locationChoices');
  const status = document.getElementById('autoLocationStatus');
  const spinner = document.getElementById('autoSpinner');
  const message = document.getElementById('autoLocationMessage');
  const actions = document.getElementById('autoLocationActions');
  const backBtn = document.getElementById('autoBackToChoices');

  if (choices) choices.classList.add('hidden');
  if (status) status.classList.remove('hidden');
  if (spinner) spinner.classList.remove('hidden');
  if (actions) actions.classList.add('hidden');
  if (backBtn) backBtn.classList.remove('hidden');

  const troubleshoot = document.getElementById('troubleshoot');
  if (troubleshoot) troubleshoot.classList.add('hidden');

  if (message) {
    message.textContent = currentLocalization?.getMessage('onboarding_auto_detecting') || 'Detecting your location...';
    message.className = 'status-message';
  }

  const fail = (errorCode) => {
    geolocating = false;
    showAutoError();
    trackBeforeLeaving('onboarding_location', { method: 'auto', result: 'error', errorCode });
  };

  if (!('geolocation' in navigator)) {
    fail('unsupported');
    return;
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
  const spinner = document.getElementById('autoSpinner');
  const message = document.getElementById('autoLocationMessage');
  const actions = document.getElementById('autoLocationActions');

  geolocating = false;
  // Reported before the name lookup, which can outlast the user's patience.
  trackBeforeLeaving('onboarding_location', { method: 'auto', result: 'found' });
  if (spinner) spinner.classList.add('hidden');

  const { latitude, longitude } = position.coords;
  let cityName = '';

  try {
    cityName = await reverseGeocode(latitude, longitude);
  } catch {
    // location is usable without a city name
  }

  if (lookupId !== autoLookupId) return;

  locationMode = 'auto';
  locationDisplayName = cityName;
  setManualLocation(null);
  clearWeatherCache();

  // No place name (the lookup failed or found nothing): say the location is in use
  // rather than "Location found:" with nothing after it.
  const successText = cityName
    ? (currentLocalization?.getMessage('onboarding_auto_success', [cityName]) || `Location found: ${cityName}`)
    : (currentLocalization?.getMessage('onboarding_done_location_auto') || 'Using your current location');
  if (message) {
    message.textContent = successText;
    message.className = 'status-message status-message--success';
  }

  if (actions) {
    actions.innerHTML = '';
    actions.classList.remove('hidden');
    const continueBtn = document.createElement('button');
    continueBtn.type = 'button';
    continueBtn.className = 'onboarding__btn onboarding__btn--primary';
    continueBtn.textContent = currentLocalization?.getMessage('onboarding_prefs_continue') || 'Continue';
    continueBtn.addEventListener('click', () => advanceToStep(3));
    actions.appendChild(continueBtn);
  }
}

function showAutoError() {
  const spinner = document.getElementById('autoSpinner');
  const message = document.getElementById('autoLocationMessage');
  const actions = document.getElementById('autoLocationActions');
  const troubleshoot = document.getElementById('troubleshoot');

  if (spinner) spinner.classList.add('hidden');

  if (message) {
    message.textContent = currentLocalization?.getMessage('onboarding_auto_error') || "We couldn't access your location.";
    message.className = 'status-message status-message--error';
  }

  if (troubleshoot) troubleshoot.classList.remove('hidden');

  if (actions) {
    actions.innerHTML = '';
    actions.classList.remove('hidden');

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'onboarding__btn';
    retryBtn.textContent = currentLocalization?.getMessage('onboarding_auto_retry') || 'Try Again';
    retryBtn.addEventListener('click', handleAutoLocation);

    const switchBtn = document.createElement('button');
    switchBtn.type = 'button';
    switchBtn.className = 'onboarding__btn--link';
    switchBtn.textContent = currentLocalization?.getMessage('onboarding_auto_switch_manual') || 'Choose a city instead';
    switchBtn.addEventListener('click', () => {
      const status = document.getElementById('autoLocationStatus');
      if (status) status.classList.add('hidden');
      showManualSearch();
    });

    actions.appendChild(retryBtn);
    actions.appendChild(switchBtn);
  }
}

async function reverseGeocode(lat, lon) {
  let details;
  try {
    details = await fetchLocationDetails(lat, lon);
  } catch {
    return '';
  }
  return details ? formatDisplayName(details.name, details.state, details.country) : '';
}

/** Drops a lookup still in flight, so its answer cannot override what the user did next. */
function cancelAutoLookup() {
  autoLookupId += 1;
  geolocating = false;
}

function showManualSearch() {
  cancelAutoLookup();
  const choices = document.getElementById('locationChoices');
  const manual = document.getElementById('manualSearchArea');
  if (choices) choices.classList.add('hidden');
  if (manual) manual.classList.remove('hidden');

  const input = document.getElementById('manualLocationInput');
  if (input) input.focus();
}

async function handleManualSearch(query) {
  const trimmed = (query || '').trim();
  if (!trimmed) return;

  manualSearchId += 1;
  const searchId = manualSearchId;

  const results = document.getElementById('manualSearchResults');
  if (results) {
    showSearchMessage(results, 'onboarding_manual_searching', 'Searching...');
  }

  try {
    const suggestions = await fetchLocationSuggestions(trimmed);
    if (searchId !== manualSearchId) return;
    renderManualResults(suggestions);
  } catch {
    if (searchId !== manualSearchId) return;
    if (results) {
      showSearchMessage(results, 'onboarding_manual_error', 'Could not search for cities.');
    }
    trackBeforeLeaving('onboarding_location', { method: 'manual', result: 'error' });
  }
}

function renderManualResults(results) {
  const container = document.getElementById('manualSearchResults');
  if (!container) return;

  container.innerHTML = '';

  (Array.isArray(results) ? results : []).forEach((result) => {
    if (typeof result.lat !== 'number' || typeof result.lon !== 'number') return;

    const displayName = formatDisplayName(result.name, result.state, result.country);
    if (!displayName) return;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'selection-option';
    button.setAttribute('role', 'option');
    button.textContent = displayName;
    button.addEventListener('click', () => {
      setManualLocation({
        name: result.name ?? '',
        state: result.state ?? '',
        country: result.country ?? '',
        lat: Number(result.lat),
        lon: Number(result.lon),
        displayName
      });
      clearWeatherCache();
      locationMode = 'manual';
      locationDisplayName = displayName;
      trackBeforeLeaving('onboarding_location', { method: 'manual', result: 'selected' });
      advanceToStep(3);
    });

    container.appendChild(button);
  });

  if (!container.childElementCount) {
    showSearchMessage(container, 'onboarding_manual_no_results', 'No matching cities found.');
    trackBeforeLeaving('onboarding_location', { method: 'manual', result: 'no_results' });
  }
}

function showSearchMessage(container, messageKey, fallback) {
  container.innerHTML = '';
  const message = document.createElement('p');
  message.className = 'selection-message';
  message.textContent = currentLocalization?.getMessage(messageKey) || fallback;
  container.appendChild(message);
}

function resetLocationStep() {
  cancelAutoLookup();
  manualSearchId += 1;
  const choices = document.getElementById('locationChoices');
  const autoStatus = document.getElementById('autoLocationStatus');
  const manual = document.getElementById('manualSearchArea');

  if (choices) choices.classList.remove('hidden');
  if (autoStatus) autoStatus.classList.add('hidden');
  if (manual) manual.classList.add('hidden');

  const results = document.getElementById('manualSearchResults');
  if (results) results.innerHTML = '';
}

/** A toggle whose feature needs an optional permission; a declined request unchecks it. */
async function handlePermissionedToggle(checkbox, { permissions, setting, store }) {
  clearPermissionHint(checkbox);

  if (checkbox.checked && !(await requestOptionalPermissions(permissions))) {
    checkbox.checked = false;
    showPermissionHint(checkbox);
    return;
  }
  store(checkbox.checked);
  trackBeforeLeaving('setting_changed', { setting, enabled: checkbox.checked, surface: 'onboarding' });
}

function handleGoogleAppsToggle(checkbox) {
  setShowGoogleApps(checkbox.checked);
  trackBeforeLeaving('setting_changed', { setting: 'googleApps', enabled: checkbox.checked, surface: 'onboarding' });
}

function showPermissionHint(checkbox) {
  const group = checkbox.closest('.preference-group');
  if (!group) return;
  clearPermissionHint(checkbox);
  const hint = document.createElement('p');
  hint.className = 'permission-hint';
  hint.textContent = currentLocalization?.getMessage('onboarding_permission_denied') || 'Permission required. Toggle this on again to re-request.';
  group.appendChild(hint);
}

function clearPermissionHint(checkbox) {
  const group = checkbox.closest('.preference-group');
  if (!group) return;
  const existing = group.querySelector('.permission-hint');
  if (existing) existing.remove();
}

function renderSummary() {
  const container = document.getElementById('summary');
  if (!container) return;

  container.innerHTML = '';

  const manualLoc = getManualLocation();
  let locationText;
  if (manualLoc) {
    locationText = currentLocalization?.getMessage('onboarding_done_location_manual', [manualLoc.displayName || manualLoc.name]) ||
      `Showing weather for ${manualLoc.displayName || manualLoc.name}`;
  } else if (locationMode === 'auto' && locationDisplayName) {
    const autoText = currentLocalization?.getMessage('onboarding_done_location_auto') || 'Using your current location';
    locationText = `${autoText} (${locationDisplayName})`;
  } else {
    locationText = currentLocalization?.getMessage('onboarding_done_location_auto') || 'Using your current location';
  }
  addSummaryItem(container, locationText);

  const unit = getPreferredUnit();
  const unitLabel = unit === 'celsius'
    ? (currentLocalization?.getMessage('units_celsius_label') || 'Celsius')
    : (currentLocalization?.getMessage('units_fahrenheit_label') || 'Fahrenheit');
  const unitsText = currentLocalization?.getMessage('onboarding_done_units', [unitLabel]) || `Units: ${unitLabel}`;
  addSummaryItem(container, unitsText);

  [
    ['search', getShowSearchBar(), 'Search bar'],
    ['shortcuts', getShowShortcuts(), 'Shortcuts'],
    ['google_apps', getShowGoogleApps(), 'Google apps']
  ].forEach(([feature, enabled, fallbackName]) => {
    const state = enabled ? 'on' : 'off';
    addSummaryItem(
      container,
      currentLocalization?.getMessage(`onboarding_done_${feature}_${state}`)
        || `${fallbackName}: ${enabled ? 'On' : 'Off'}`
    );
  });
}

function addSummaryItem(container, text) {
  const p = document.createElement('p');
  p.className = 'summary__item';
  p.textContent = text;
  container.appendChild(p);
}

export {
  attachEventListeners,
  clearPermissionHint,
  handleManualSearch,
  initialize,
  renderSummary,
  resetLocationStep,
  showManualSearch,
  showPermissionHint,
  showStep,
  syncLanguageRadio
};
