import { PLANET_RULES } from './planets.js';
import { getExtensionRuntime } from './i18n.js';

const TOUR_PAGE_PATH = 'public/tour.html';
const OPTIONS_PAGE_PATH = 'public/options.html';

function cyclePlanetIndex(index, delta, length = PLANET_RULES.length) {
  if (!Number.isFinite(length) || length <= 0) {
    return 0;
  }

  const current = Number.isFinite(index) ? index : 0;
  const step = Number.isFinite(delta) ? delta : 0;
  return ((current + step) % length + length) % length;
}

function getPlanetBackgroundClass(planet, timeOfDay) {
  if (!planet?.backgrounds) {
    return '';
  }

  const isDay = timeOfDay !== 'night';
  return isDay
    ? (planet.backgrounds.day ?? planet.backgrounds.night ?? '')
    : (planet.backgrounds.night ?? planet.backgrounds.day ?? '');
}

function getTourPlanet(index) {
  return PLANET_RULES[cyclePlanetIndex(index, 0)] ?? null;
}

function getExtensionPageUrl(path) {
  const runtime = getExtensionRuntime();
  return runtime?.getURL ? runtime.getURL(path) : `/${path}`;
}

function getOptionsPageUrl() {
  return getExtensionPageUrl(OPTIONS_PAGE_PATH);
}

function isPlanetVisited(planetId, visitedPlanets) {
  return Array.isArray(visitedPlanets) && visitedPlanets.includes(planetId);
}

function openInNewTab(url) {
  if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
    chrome.tabs.create({ url });
  } else if (typeof browser !== 'undefined' && browser.tabs?.create) {
    browser.tabs.create({ url });
  } else if (typeof window !== 'undefined') {
    if (typeof window.open === 'function') {
      window.open(url, '_blank');
    } else {
      window.location.href = url;
    }
  }

  return url;
}

function openTourPage() {
  return openInNewTab(getExtensionPageUrl(TOUR_PAGE_PATH));
}

/**
 * Opens settings in a full tab rather than the cramped options popup. `hash` names a
 * settings section, e.g. `location` focuses the city search.
 */
function openSettingsPage({ hash = '' } = {}) {
  const url = getOptionsPageUrl();
  return openInNewTab(hash ? `${url}#${hash}` : url);
}

export {
  TOUR_PAGE_PATH,
  OPTIONS_PAGE_PATH,
  cyclePlanetIndex,
  getPlanetBackgroundClass,
  getTourPlanet,
  getOptionsPageUrl,
  isPlanetVisited,
  openSettingsPage,
  openTourPage
};
