import {
  clearWeatherCache,
  getManualLocation,
  getPinnedLinks,
  getPreferredLanguage,
  getPreferredUnit,
  getShowExtrasInHyperspace,
  getShowGoogleApps,
  getShowHyperspace,
  getShowSearchBar,
  getShowShortcuts,
  readLastKnownWeather,
  setManualLocation,
  setPreferredLanguage,
  setPreferredUnit,
  setShowExtrasInHyperspace,
  setShowGoogleApps,
  setShowHyperspace,
  setShowSearchBar,
  setShowShortcuts
} from './storage.js';
import { applyTranslations, invalidateLocalizationCache, loadLocalization } from './i18n.js';
import { formatDisplayName } from './geo.js';
import { fetchLocationSuggestions } from './location-details.js';
import {
  hasOptionalPermissions,
  releaseOptionalPermissions,
  requestOptionalPermissions
} from './permissions.js';
import { initPinnedLinks, renderPinnedLinks } from './pinnedLinks.js';
import { installErrorReporting, trackBeforeLeaving } from './telemetry.js';

const NEUTRAL_SCENE = 'coruscantNight';
const FIREFOX_LISTING = 'https://addons.mozilla.org/firefox/addon/star-wars-weather/';

let currentLocalization = null;
let manualLocationStatus = null;
let manualLocationSearchId = 0;

const SHOULD_INIT = !(typeof globalThis !== 'undefined' && globalThis.__SWW_SKIP_INIT__ === true);

if (SHOULD_INIT && typeof document !== 'undefined') {
  installErrorReporting(currentPage());
  showPlanet();
  document.addEventListener('DOMContentLoaded', initialize);
}

async function initialize() {
  pointToFirefoxListing();
  countTriviaClicks();
  countSettingsClicks();
  attachUnitHandlers();
  attachLanguageHandlers();
  attachNewtabHandlers();
  attachManualLocationHandlers();
  initPinnedLinks({ getLocalization: () => currentLocalization, onChange: syncHyperspaceCheckboxUi });
  await refreshLocalization(getPreferredLanguage());
  focusLinkedSection();
}

/** The planet from the last reading, in the colours theme.css keeps for it. */
function showPlanet() {
  const scene = readLastKnownWeather()?.planetClass ?? NEUTRAL_SCENE;
  document.documentElement.dataset.scene = scene;
  const picture = document.getElementById('planetPicture');
  if (picture) {
    picture.dataset.picture = scene;
    picture.src = `/public/assets/${scene}.webp`;
  }
}

/** The link in the page is Chrome's. */
function pointToFirefoxListing() {
  const link = document.getElementById('rateLink');
  if (link && /Firefox\//.test(navigator.userAgent)) {
    link.href = FIREFOX_LISTING;
  }
}

/** The toolbar popup and the settings page both run this file. */
function currentPage() {
  return window.location.pathname.endsWith('/popup.html') ? 'popup' : 'settings';
}

/** Only the settings page has the link. */
function countTriviaClicks() {
  document.getElementById('triviaLink')?.addEventListener('click', () => {
    trackBeforeLeaving('trivia_opened', { surface: 'settings' });
  });
}

/** Only the popup links to the settings page. */
function countSettingsClicks() {
  document.querySelectorAll('a[href^="./options.html"]').forEach((link) => {
    link.addEventListener('click', () => {
      trackBeforeLeaving('settings_opened', { surface: link.hash ? 'popup_pinned_links' : 'popup' });
    });
  });
}

/** Where a manual location change came from, to tell whether the new tab's prompt works. */
function manualLocationSource() {
  return isOpenedFromLocationPrompt() ? 'location_prompt' : currentPage();
}

/** The new tab's location prompt is the only link to `#location`. */
function isOpenedFromLocationPrompt() {
  return window.location.hash === '#location';
}

/** Coming from that prompt, or from the popup's pinned links entry, the box is ready to type in. */
function focusLinkedSection() {
  const inputIds = { '#location': 'manualLocationInput', '#pinnedLinks': 'pinnedLinkUrl' };
  const input = document.getElementById(inputIds[window.location.hash] ?? '');
  if (!input) {
    return;
  }

  input.scrollIntoView({ block: 'center' });
  input.focus();
}

function attachUnitHandlers() {
  const unitRadios = document.querySelectorAll('input[name="temp"]');
  unitRadios.forEach((radio) => {
    radio.addEventListener('change', (event) => {
      const value = event.target.value === 'celsius' ? 'celsius' : 'fahrenheit';
      setPreferredUnit(value);
      clearWeatherCache();
      trackBeforeLeaving('setting_changed', { setting: 'unit', value, surface: currentPage() });
    });
  });
}

function attachLanguageHandlers() {
  const languageRadios = document.querySelectorAll('input[name="lang"]');
  languageRadios.forEach((radio) => {
    radio.addEventListener('change', async (event) => {
      const selected = event.target.value.toLowerCase();
      let language = 'en';
      if (selected.startsWith('spanish')) {
        language = 'es';
      } else if (selected.startsWith('chinese')) {
        language = 'zh';
      }
      setPreferredLanguage(language);
      clearWeatherCache();
      trackBeforeLeaving('setting_changed', { setting: 'language', value: language, surface: currentPage() });
      invalidateLocalizationCache(language);
      await refreshLocalization(language);
    });
  });
}

async function refreshLocalization(language) {
  currentLocalization = await loadLocalization(language);
  applyTranslations(currentLocalization, { titleKey: 'popup_title' });
  synchroniseControls();
  renderPinnedLinks(currentLocalization);

  // A search outcome on screen (no results, an error) stays, in the new language;
  // otherwise the box shows the resting status.
  const status = manualLocationStatus;
  populateManualLocationInput();
  if (status) {
    renderManualLocationMessage(status);
  }
}

function synchroniseControls() {
  const preferredUnit = getPreferredUnit();
  const preferredLanguage = getPreferredLanguage();

  const fahrenheitRadio = document.querySelector('input[name="temp"][value="fahrenheit"]');
  const celsiusRadio = document.querySelector('input[name="temp"][value="celsius"]');

  if (fahrenheitRadio && celsiusRadio) {
    if (preferredUnit === 'celsius') {
      celsiusRadio.checked = true;
      fahrenheitRadio.checked = false;
    } else {
      celsiusRadio.checked = false;
      fahrenheitRadio.checked = true;
    }
  }

  const languageRadioValues = { en: 'English', es: 'Spanish', zh: 'Chinese' };
  const activeLanguageValue = languageRadioValues[preferredLanguage] || 'English';
  const languageRadios = document.querySelectorAll('input[name="lang"]');
  if (languageRadios.length > 0) {
    languageRadios.forEach((radio) => {
      radio.checked = radio.value === activeLanguageValue;
    });
  }

  const showSearch = getShowSearchBar();
  const showShortcutsVal = getShowShortcuts();
  const showGoogleAppsVal = getShowGoogleApps();

  const searchBarCheckbox = document.getElementById('showSearchBar');
  const shortcutsCheckbox = document.getElementById('showShortcuts');
  const googleAppsCheckbox = document.getElementById('showGoogleApps');
  const hyperspaceCheckbox = document.getElementById('showHyperspace');

  if (searchBarCheckbox) {
    searchBarCheckbox.checked = showSearch;
  }
  if (shortcutsCheckbox) {
    shortcutsCheckbox.checked = showShortcutsVal;
  }
  if (googleAppsCheckbox) {
    googleAppsCheckbox.checked = showGoogleAppsVal;
  }
  if (hyperspaceCheckbox) {
    hyperspaceCheckbox.checked = getShowHyperspace();
  }

  syncHyperspaceCheckboxUi();
  syncHistorySuggestionsUi();
}

/** The nested option needs both the animation and something to show during it. */
function syncHyperspaceCheckboxUi() {
  const extrasInHyperspaceCheckbox = document.getElementById('showExtrasInHyperspace');
  if (!extrasInHyperspaceCheckbox) return;
  const hasExtras = getShowSearchBar() || getShowShortcuts() || getPinnedLinks().length > 0;
  const available = hasExtras && getShowHyperspace();
  // Only a missing extra resets the choice; with the animation off it is kept for later.
  if (!hasExtras) {
    setShowExtrasInHyperspace(false);
  }
  extrasInHyperspaceCheckbox.disabled = !available;
  extrasInHyperspaceCheckbox.closest('label').style.display = available ? '' : 'none';
  extrasInHyperspaceCheckbox.checked = getShowExtrasInHyperspace();
}

/**
 * The browser's history permission is the setting itself, so there is nothing to store.
 * Access already given can be given back here even with the search bar off.
 */
async function syncHistorySuggestionsUi() {
  const option = document.getElementById('historySuggestionsOption');
  const checkbox = document.getElementById('showHistorySuggestions');
  if (!option || !checkbox) return;
  const granted = await hasOptionalPermissions(['history']);
  const hadFocus = option.contains(document.activeElement);
  checkbox.checked = granted;
  option.hidden = !granted && !getShowSearchBar();
  // giving access back can hide the box in use; the toggle it hangs from is next to it
  if (option.hidden && hadFocus) {
    document.getElementById('showSearchBar')?.focus();
  }
}

async function handleHistorySuggestionsToggle(checkbox) {
  clearPermissionHint(checkbox);
  const enabled = checkbox.checked;
  // nothing may be awaited before the request, or the browser no longer sees a click behind it
  const done = enabled
    ? await requestOptionalPermissions(['history'])
    : await releaseOptionalPermissions(['history']);
  if (done) {
    trackBeforeLeaving('setting_changed', { setting: 'historySuggestions', enabled, surface: currentPage() });
  } else if (enabled) {
    trackBeforeLeaving('permission_refused', { permission: 'history', surface: currentPage() });
    showPermissionHint(checkbox);
  }
  await syncHistorySuggestionsUi();
}

/** A toggle whose feature needs an optional permission; a declined request unchecks it. */
function attachPermissionedToggle(checkbox, { permissions, setting, store }) {
  if (!checkbox) {
    return;
  }

  checkbox.addEventListener('change', async () => {
    clearPermissionHint(checkbox);
    if (checkbox.checked && !(await requestOptionalPermissions(permissions))) {
      checkbox.checked = false;
      trackBeforeLeaving('permission_refused', { permission: permissions[0], surface: currentPage() });
      showPermissionHint(checkbox);
      return;
    }
    store(checkbox.checked);
    trackBeforeLeaving('setting_changed', { setting, enabled: checkbox.checked, surface: currentPage() });
    syncHyperspaceCheckboxUi();
  });
}

function attachNewtabHandlers() {
  document.getElementById('showSearchBar')?.addEventListener('change', (event) => {
    setShowSearchBar(event.target.checked);
    trackBeforeLeaving('setting_changed', { setting: 'searchBar', enabled: event.target.checked, surface: currentPage() });
    syncHyperspaceCheckboxUi();
    syncHistorySuggestionsUi();
  });

  document.getElementById('showHistorySuggestions')?.addEventListener('change', (event) => {
    handleHistorySuggestionsToggle(event.target);
  });

  attachPermissionedToggle(document.getElementById('showShortcuts'), {
    permissions: ['topSites'],
    setting: 'shortcuts',
    store: setShowShortcuts
  });

  document.getElementById('showGoogleApps')?.addEventListener('change', (event) => {
    setShowGoogleApps(event.target.checked);
    trackBeforeLeaving('setting_changed', { setting: 'googleApps', enabled: event.target.checked, surface: currentPage() });
  });

  document.getElementById('showHyperspace')?.addEventListener('change', (event) => {
    setShowHyperspace(event.target.checked);
    trackBeforeLeaving('setting_changed', { setting: 'hyperspace', enabled: event.target.checked, surface: currentPage() });
    syncHyperspaceCheckboxUi();
  });

  document.getElementById('showExtrasInHyperspace')?.addEventListener('change', (event) => {
    setShowExtrasInHyperspace(event.target.checked);
    trackBeforeLeaving('setting_changed', { setting: 'extrasInHyperspace', enabled: event.target.checked, surface: currentPage() });
  });
}

function showPermissionHint(checkbox) {
  const label = checkbox.closest('label');
  if (!label) return;
  clearPermissionHint(checkbox);
  const hint = document.createElement('p');
  hint.className = 'permission-hint';
  hint.setAttribute('role', 'status');
  hint.textContent = currentLocalization?.getMessage('onboarding_sites_refused') || 'Off until you allow it';
  label.insertAdjacentElement('afterend', hint);
}

function clearPermissionHint(checkbox) {
  const label = checkbox.closest('label');
  if (!label) return;
  const existing = label.nextElementSibling;
  if (existing && existing.classList.contains('permission-hint')) {
    existing.remove();
  }
}

function attachManualLocationHandlers() {
  const input = document.getElementById('manualLocationInput');
  const searchButton = document.getElementById('manualLocationSearch');
  const clearButton = document.getElementById('manualLocationClear');

  if (searchButton && input) {
    searchButton.addEventListener('click', () => handleManualLocationSearch(input));
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        handleManualLocationSearch(input);
      }
    });
  }

  if (clearButton) {
    clearButton.addEventListener('click', handleManualLocationClear);
  }
}

async function handleManualLocationSearch(input) {
  if (!input) {
    return;
  }

  // an answer to an earlier search is out of date from here, even if the box is empty
  manualLocationSearchId += 1;
  const searchId = manualLocationSearchId;
  const query = input.value.trim();
  if (!query) {
    populateManualLocationInput();
    return;
  }

  renderManualLocationMessage('searching');

  try {
    const results = await fetchLocationSuggestions(query);
    if (searchId !== manualLocationSearchId) return;
    renderManualLocationOptions(results);
  } catch (error) {
    console.error('Manual location search failed', error);
    if (searchId !== manualLocationSearchId) return;
    renderManualLocationMessage('error');
  }
}

function handleManualLocationClear() {
  manualLocationSearchId += 1;
  setManualLocation(null);
  clearWeatherCache();
  trackBeforeLeaving('manual_location_changed', { action: 'cleared', source: manualLocationSource() });
  populateManualLocationInput();
  // the button that was pressed is gone now
  document.getElementById('manualLocationInput')?.focus();
}

function populateManualLocationInput() {
  const input = document.getElementById('manualLocationInput');
  if (!input) {
    return;
  }

  const manualLocation = getManualLocation();
  input.value = manualLocation ? (manualLocation.displayName || manualLocation.name || '') : '';
  renderManualLocationStatus();
}

/** A chosen city is already in the box, so only automatic location has something to say. */
function renderManualLocationStatus() {
  const isAutomatic = !getManualLocation();
  const clearButton = document.getElementById('manualLocationClear');
  if (clearButton) {
    clearButton.hidden = isAutomatic;
  }
  renderManualLocationMessage(isAutomatic ? 'auto' : 'none');
  if (isAutomatic) {
    warnIfLocationIsBlocked();
  }
}

async function warnIfLocationIsBlocked() {
  let permission = null;
  try {
    permission = await navigator.permissions.query({ name: 'geolocation' });
  } catch {
    // the browser will not say
  }
  if (permission?.state === 'denied' && manualLocationStatus === 'auto') {
    renderManualLocationMessage('blocked');
  }
}

function renderManualLocationOptions(results) {
  const container = getManualLocationResultsContainer();
  if (!container) {
    return;
  }

  container.innerHTML = '';
  manualLocationStatus = null;

  if (!Array.isArray(results) || results.length === 0) {
    renderManualLocationMessage('no_results');
    return;
  }

  results.forEach((result) => {
    if (typeof result.lat !== 'number' || typeof result.lon !== 'number') {
      return;
    }

    const displayName = formatDisplayName(result.name, result.state, result.country);
    if (!displayName) {
      return;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'selection-option';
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
      trackBeforeLeaving('manual_location_changed', {
        action: 'set',
        country: result.country || 'unknown',
        source: manualLocationSource()
      });
      populateManualLocationInput();
      // the option that was pressed is gone now
      document.getElementById('manualLocationInput')?.focus();
    });

    container.appendChild(button);
  });

  if (!container.childElementCount) {
    renderManualLocationMessage('no_results');
  }
}

function getManualLocationResultsContainer() {
  return document.getElementById('manualLocationResults');
}

function renderManualLocationMessage(type) {
  const container = getManualLocationResultsContainer();
  if (!container) {
    return;
  }

  manualLocationStatus = type === 'none' ? null : type;

  if (type === 'none') {
    container.innerHTML = '';
    return;
  }

  const messageText = getManualLocationStatusText(type);
  container.innerHTML = '';

  if (!messageText) {
    return;
  }

  const messageElement = document.createElement('p');
  messageElement.className = 'selection-message';
  messageElement.textContent = messageText;
  if (type === 'blocked') {
    const help = document.createElement('a');
    help.href = './FAQ.html#location-services';
    help.target = '_blank';
    help.rel = 'noopener';
    help.textContent = currentLocalization?.getMessage('onboarding_unblock') || 'How to unblock it';
    messageElement.append(' ', help);
  }
  container.appendChild(messageElement);
}

function getManualLocationStatusText(type) {
  const localization = currentLocalization;

  switch (type) {
    case 'searching':
      return localization?.getMessage('popup_manual_location_searching') || 'Searching…';
    case 'no_results':
      return localization?.getMessage('popup_manual_location_no_results') || 'Can’t find that city.';
    case 'error':
      return localization?.getMessage('onboarding_search_error') || 'City search isn’t working. Try again in a minute.';
    case 'auto':
      return localization?.getMessage('popup_manual_location_auto') || 'Using your location.';
    case 'blocked':
      return localization?.getMessage('onboarding_blocked') || 'Your location is blocked.';
    case 'none':
    default:
      return '';
  }
}

export {
  attachLanguageHandlers,
  attachNewtabHandlers,
  attachUnitHandlers,
  countSettingsClicks,
  handleManualLocationClear,
  handleManualLocationSearch,
  initialize,
  pointToFirefoxListing,
  refreshLocalization,
  renderManualLocationMessage,
  renderManualLocationOptions,
  showPlanet
};
