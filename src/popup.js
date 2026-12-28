import {
  clearWeatherCache,
  getManualLocation,
  getPreferredLanguage,
  getPreferredUnit,
  getShowExtrasInHyperspace,
  getShowGoogleApps,
  getShowSearchBar,
  getShowShortcuts,
  setManualLocation,
  setPreferredLanguage,
  setPreferredUnit,
  setShowExtrasInHyperspace,
  setShowGoogleApps,
  setShowSearchBar,
  setShowShortcuts
} from './storage.js';
import { applyTranslations, invalidateLocalizationCache, loadLocalization } from './i18n.js';
import { formatDisplayName } from './geo.js';
import { fetchLocationSuggestions } from './location-details.js';
import { requestOptionalPermissions } from './permissions.js';
import { installErrorReporting, trackBeforeLeaving } from './telemetry.js';

let currentLocalization = null;
let manualLocationStatus = null;

const SHOULD_INIT = !(typeof globalThis !== 'undefined' && globalThis.__SWW_SKIP_INIT__ === true);

if (SHOULD_INIT && typeof document !== 'undefined') {
  installErrorReporting(currentPage());
  document.addEventListener('DOMContentLoaded', initialize);
}

async function initialize() {
  attachUnitHandlers();
  attachLanguageHandlers();
  attachNewtabHandlers();
  attachManualLocationHandlers();
  await refreshLocalization(getPreferredLanguage());
  focusLinkedSection();
}

/** The toolbar popup and the settings page both run this file. */
function currentPage() {
  return window.location.pathname.endsWith('/popup.html') ? 'popup' : 'settings';
}

/** Where a manual location change came from, to tell whether the new tab's prompt works. */
function manualLocationSource() {
  return isOpenedFromLocationPrompt() ? 'location_prompt' : currentPage();
}

/** The new tab's location prompt is the only link to `#location`. */
function isOpenedFromLocationPrompt() {
  return window.location.hash === '#location';
}

/** Coming from that prompt, the city search is ready to type in. */
function focusLinkedSection() {
  if (!isOpenedFromLocationPrompt()) {
    return;
  }

  const input = document.getElementById('manualLocationInput');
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
      trackBeforeLeaving('setting_changed', { setting: 'unit', value, surface: 'popup' });
    });
  });
}

function attachLanguageHandlers() {
  const languageRadios = document.querySelectorAll('input[name="lang"]');
  languageRadios.forEach((radio) => {
    radio.addEventListener('change', async (event) => {
      const selected = event.target.value.toLowerCase();
      let language = 'en';
      if (selected.startsWith('spanish') || selected === 'español') {
        language = 'es';
      } else if (selected.startsWith('chinese') || selected === '中文') {
        language = 'zh';
      }
      setPreferredLanguage(language);
      clearWeatherCache();
      trackBeforeLeaving('setting_changed', { setting: 'language', value: language, surface: 'popup' });
      invalidateLocalizationCache(language);
      await refreshLocalization(language);
    });
  });
}

async function refreshLocalization(language) {
  currentLocalization = await loadLocalization(language);
  applyTranslations(currentLocalization, { titleKey: 'popup_title' });
  synchroniseControls();

  // A search outcome on screen (no results, an error) stays, in the new language;
  // otherwise the box shows the resting status.
  const status = manualLocationStatus;
  populateManualLocationInput();
  if (status) {
    renderManualLocationMessage(status.type, status.value);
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

  if (searchBarCheckbox) {
    searchBarCheckbox.checked = showSearch;
  }
  if (shortcutsCheckbox) {
    shortcutsCheckbox.checked = showShortcutsVal;
  }
  if (googleAppsCheckbox) {
    googleAppsCheckbox.checked = showGoogleAppsVal;
  }

  syncHyperspaceCheckboxUi(showSearch || showShortcutsVal);
}

function syncHyperspaceCheckboxUi(eitherVisible) {
  const extrasInHyperspaceCheckbox = document.getElementById('showExtrasInHyperspace');
  if (!extrasInHyperspaceCheckbox) return;
  extrasInHyperspaceCheckbox.disabled = !eitherVisible;
  extrasInHyperspaceCheckbox.closest('label').style.display = eitherVisible ? '' : 'none';
  if (!eitherVisible) {
    extrasInHyperspaceCheckbox.checked = false;
    setShowExtrasInHyperspace(false);
  } else {
    extrasInHyperspaceCheckbox.checked = getShowExtrasInHyperspace();
  }
}

/** A toggle whose feature needs an optional permission; a declined request unchecks it. */
function attachPermissionedToggle(checkbox, { permissions, deniedKey, setting, store }) {
  if (!checkbox) {
    return;
  }

  checkbox.addEventListener('change', async () => {
    clearPermissionHint(checkbox);
    if (checkbox.checked && !(await requestOptionalPermissions(permissions))) {
      checkbox.checked = false;
      showPermissionHint(checkbox, deniedKey);
      return;
    }
    store(checkbox.checked);
    trackBeforeLeaving('setting_changed', { setting, enabled: checkbox.checked, surface: 'popup' });
    syncHyperspaceCheckboxUi(getShowSearchBar() || getShowShortcuts());
  });
}

function attachNewtabHandlers() {
  attachPermissionedToggle(document.getElementById('showSearchBar'), {
    permissions: ['search', 'history'],
    deniedKey: 'popup_permission_denied_search',
    setting: 'searchBar',
    store: setShowSearchBar
  });
  attachPermissionedToggle(document.getElementById('showShortcuts'), {
    permissions: ['topSites'],
    deniedKey: 'popup_permission_denied_shortcuts',
    setting: 'shortcuts',
    store: setShowShortcuts
  });

  document.getElementById('showGoogleApps')?.addEventListener('change', (event) => {
    setShowGoogleApps(event.target.checked);
    trackBeforeLeaving('setting_changed', { setting: 'googleApps', enabled: event.target.checked, surface: 'popup' });
  });

  document.getElementById('showExtrasInHyperspace')?.addEventListener('change', (event) => {
    setShowExtrasInHyperspace(event.target.checked);
    trackBeforeLeaving('setting_changed', { setting: 'extrasInHyperspace', enabled: event.target.checked, surface: 'popup' });
  });
}

function showPermissionHint(checkbox, messageKey) {
  const label = checkbox.closest('label');
  if (!label) return;
  clearPermissionHint(checkbox);
  const hint = document.createElement('p');
  hint.className = 'permission-hint';
  const localized = currentLocalization?.getMessage(messageKey);
  hint.textContent = localized || 'Permission required. Toggle this on again to re-request.';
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

  const query = input.value.trim();
  if (!query) {
    renderManualLocationStatus();
    return;
  }

  renderManualLocationMessage('searching');

  try {
    const results = await fetchLocationSuggestions(query);
    renderManualLocationOptions(results);
  } catch (error) {
    console.error('Manual location search failed', error);
    renderManualLocationMessage('error');
  }
}

function handleManualLocationClear() {
  setManualLocation(null);
  clearWeatherCache();
  trackBeforeLeaving('manual_location_changed', { action: 'cleared', source: manualLocationSource() });
  populateManualLocationInput();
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

/** The resting message under the search box: the chosen city, or automatic location. */
function renderManualLocationStatus() {
  const manualLocation = getManualLocation();
  if (manualLocation) {
    renderManualLocationMessage('selected', manualLocation.displayName || manualLocation.name || '');
  } else {
    renderManualLocationMessage('auto');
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

  results.forEach((result, index) => {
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
    button.setAttribute('role', 'option');
    button.setAttribute('data-index', String(index));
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

function renderManualLocationMessage(type, value) {
  const container = getManualLocationResultsContainer();
  if (!container) {
    return;
  }

  if (type !== 'none') {
    manualLocationStatus = { type, value };
  } else {
    manualLocationStatus = null;
  }

  if (type === 'none') {
    container.innerHTML = '';
    return;
  }

  const messageText = getManualLocationStatusText(type, value);
  container.innerHTML = '';

  if (!messageText) {
    return;
  }

  const messageElement = document.createElement('p');
  messageElement.className = 'selection-message';
  messageElement.textContent = messageText;
  container.appendChild(messageElement);
}

function getManualLocationStatusText(type, value) {
  const localization = currentLocalization;

  switch (type) {
    case 'searching':
      return localization?.getMessage('popup_manual_location_searching') || 'Searching...';
    case 'no_results':
      return localization?.getMessage('popup_manual_location_no_results') || 'No matching cities found.';
    case 'error':
      return localization?.getMessage('popup_manual_location_error') || 'Could not retrieve cities. Please try again.';
    case 'selected': {
      const name = value || '';
      return localization?.getMessage('popup_manual_location_selected', [name]) || `Manual location set to ${name}.`;
    }
    case 'auto':
      return localization?.getMessage('popup_manual_location_auto') || 'Using automatic location.';
    case 'none':
    default:
      return '';
  }
}

export {
  attachLanguageHandlers,
  attachNewtabHandlers,
  attachUnitHandlers,
  clearPermissionHint,
  handleManualLocationClear,
  handleManualLocationSearch,
  initialize,
  refreshLocalization,
  renderManualLocationMessage,
  renderManualLocationOptions,
  showPermissionHint
};
