import {
  CACHE_TTL_MS,
  GEOCODE_CACHE_MAX_ENTRIES,
  GEOCODE_CACHE_PRECISION,
  GEOCODE_CACHE_TTL_MS,
  GEOCODE_NEGATIVE_CACHE_TTL_MS,
  GEOCODE_QUERY_CACHE_MAX_ENTRIES,
  GEOCODING_RESULT_LIMIT,
  KESSILLION_MIN_AGE_MS,
  MAX_PINNED_LINKS,
  PINNED_TITLE_MAX_LENGTH
} from './config.js';
import { buildLocationSearchText } from './backend-client.js';
import { roundCoordinate } from './coordinates.js';
import { normalizePinnedUrl } from './links.js';

const STORAGE_KEYS = Object.freeze({
  cache: 'sww.cache',
  lastKnownWeather: 'sww.lastKnownWeather',
  language: 'language',
  unit: 'unit',
  manualLocation: 'manualLocation',
  showSearchBar: 'showSearchBar',
  showShortcuts: 'showShortcuts',
  pinnedLinks: 'sww.pinnedLinks',
  showHyperspace: 'showHyperspace',
  showExtrasInHyperspace: 'showExtrasInHyperspace',
  showGoogleApps: 'showGoogleApps',
  onboardingComplete: 'onboardingComplete',
  onboardingUnreported: 'sww.onboardingUnreported',
  firstUsedAt: 'sww.firstUsedAt',
  kessillionButton: 'sww.kessillionButton',
  visitedPlanets: 'sww.visitedPlanets',
  geocodeCache: 'sww.geocodeCache',
  geocodeQueryCache: 'sww.geocodeQueryCache',
  telemetry: 'sww.telemetry',
  backendRetryAt: 'sww.backendRetryAt'
});

const LEGACY_CACHE_KEYS = Object.freeze([
  'planet',
  'message',
  'description',
  'planetName',
  'date'
]);

/**
 * localStorage writes throw on quota/blocked storage. Everything here is a cache or
 * preference, and a throw once escaped fetchLocationDetails and lost a fetched place name.
 */
function safeSetItem(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (error) {
    console.warn(`Failed to persist ${key}`, error);
    return false;
  }
}

function safeRemoveItem(key) {
  try {
    localStorage.removeItem(key);
    return true;
  } catch (error) {
    console.warn(`Failed to remove ${key}`, error);
    return false;
  }
}

function isWithinTtl(timestamp, ttlMs = CACHE_TTL_MS) {
  if (!timestamp) {
    return false;
  }

  const updatedAt = new Date(timestamp);
  return Number.isFinite(updatedAt.getTime()) && (Date.now() - updatedAt.getTime()) < ttlMs;
}

export function readWeatherCache({ language, unit, locationKey } = {}) {
  const raw = localStorage.getItem(STORAGE_KEYS.cache);
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw);
    // `lastUpdated` is the provider observation time (it can lag by an hour or more
    // when the backend serves stale data); the local TTL counts from the write.
    if (!isWithinTtl(parsed.cachedAt ?? parsed.lastUpdated)) {
      clearWeatherCache();
      return null;
    }

    // serving an offline fallback as a hit would show "Sensors offline" to a user
    // who is back online, and suppress the refresh that would fix it
    if (parsed.offline) {
      clearWeatherCache();
      return null;
    }

    if (language) {
      if (!parsed.language || parsed.language !== language) {
        return null;
      }
    }

    if (unit && parsed.unit && parsed.unit !== unit) {
      return null;
    }

    if (locationKey) {
      if (locationKey === 'auto') {
        if (parsed.locationKey && parsed.locationKey !== 'auto') {
          return null;
        }
      } else if (!parsed.locationKey || parsed.locationKey !== locationKey) {
        return null;
      }
    }

    // Pre-2.5 records have no cachedAt; their lastUpdated was the fetch time.
    return parsed.cachedAt ? parsed : { ...parsed, cachedAt: parsed.lastUpdated };
  } catch (error) {
    console.warn('Failed to parse cached weather payload', error);
    clearWeatherCache();
    return null;
  }
}

export function writeWeatherCache(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Weather cache payload must be an object');
  }

  const now = new Date().toISOString();
  const record = {
    ...payload,
    locationKey: payload.locationKey ?? 'auto',
    lastUpdated: payload.lastUpdated ?? now,
    // Re-persisting a cached reading (location metadata, unit toggle) keeps its
    // original fetch time, or the TTL would never expire and nothing would refetch.
    cachedAt: payload.cachedAt ?? now
  };

  localStorage.setItem(STORAGE_KEYS.cache, JSON.stringify(record));
  clearLegacyCache();
}

export function clearWeatherCache() {
  safeRemoveItem(STORAGE_KEYS.cache);
  clearLegacyCache();
}

/** Buckets coordinates so nearby positions share one reverse-geocode entry. */
export function buildGeocodeCacheKey(latitude, longitude) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return null;
  }

  const rounded = (value) => roundCoordinate(value, GEOCODE_CACHE_PRECISION);
  return `${rounded(lat)},${rounded(lon)}`;
}

/**
 * Shared by the two geocode caches, which are capped newest-first lists in one key.
 * Prunes dead entries from storage as a side effect; `isLive` decides per entry.
 */
function readCachedEntries(storageKey, isLive) {
  const raw = localStorage.getItem(storageKey);
  if (!raw) {
    return [];
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.warn(`Failed to parse cached ${storageKey} payload`, error);
    safeRemoveItem(storageKey);
    return [];
  }

  if (!Array.isArray(parsed)) {
    safeRemoveItem(storageKey);
    return [];
  }

  const live = parsed.filter((entry) => entry && typeof entry === 'object' && entry.key && isLive(entry));

  if (live.length !== parsed.length) {
    if (live.length === 0) {
      safeRemoveItem(storageKey);
    } else {
      // best-effort; a failed prune still returns the live entries
      safeSetItem(storageKey, JSON.stringify(live));
    }
  }

  return live;
}

/**
 * Moves `record` to the front and drops the oldest past `maxEntries`. Guarded: a throw
 * here would discard the result the caller just paid a backend request for.
 */
function writeCachedEntry(storageKey, record, maxEntries, isLive) {
  const entries = readCachedEntries(storageKey, isLive).filter((entry) => entry.key !== record.key);
  entries.unshift(record);
  safeSetItem(storageKey, JSON.stringify(entries.slice(0, maxEntries)));
  return record;
}

function isLiveGeocodeEntry(entry) {
  return isWithinTtl(entry.lastUpdated, entry.details ? GEOCODE_CACHE_TTL_MS : GEOCODE_NEGATIVE_CACHE_TTL_MS);
}

function isLiveGeocodeQueryEntry(entry) {
  return Array.isArray(entry.results) && isWithinTtl(
    entry.lastUpdated,
    entry.results.length > 0 ? GEOCODE_CACHE_TTL_MS : GEOCODE_NEGATIVE_CACHE_TTL_MS
  );
}

/** null means nothing cached; an entry with null `details` means "cached: no place here". */
export function readGeocodeCache(latitude, longitude) {
  const key = buildGeocodeCacheKey(latitude, longitude);
  if (!key) {
    return null;
  }

  return readCachedEntries(STORAGE_KEYS.geocodeCache, isLiveGeocodeEntry)
    .find((entry) => entry.key === key) ?? null;
}

/**
 * Null `details` negatively caches a coordinate that geocoded to nothing (shorter TTL).
 * Kept as a capped LRU list so a commute does not evict and re-request the other end.
 */
export function writeGeocodeCache(latitude, longitude, details) {
  const key = buildGeocodeCacheKey(latitude, longitude);
  if (!key) {
    return null;
  }

  return writeCachedEntry(STORAGE_KEYS.geocodeCache, {
    key,
    details: details && typeof details === 'object' ? details : null,
    lastUpdated: new Date().toISOString()
  }, GEOCODE_CACHE_MAX_ENTRIES, isLiveGeocodeEntry);
}

/**
 * Keyed on the text the search is sent as, so identical backend requests share one local
 * cache entry. null for a query that is refused unsent: its empty answer is not cached.
 */
export function buildGeocodeQueryKey(query) {
  try {
    return buildLocationSearchText(query).toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Provider results can carry a `local_names` map of hundreds of translations;
 * storing it verbatim costs tens of kilobytes per search for data nothing renders.
 */
function normalizeGeocodeQueryResults(results) {
  if (!Array.isArray(results)) {
    return [];
  }

  return results
    .filter((result) => result && typeof result === 'object')
    .map((result) => ({
      name: typeof result.name === 'string' ? result.name : '',
      state: typeof result.state === 'string' ? result.state : '',
      country: typeof result.country === 'string' ? result.country : '',
      lat: Number(result.lat),
      lon: Number(result.lon)
    }))
    .filter((result) => Number.isFinite(result.lat) && Number.isFinite(result.lon))
    .slice(0, GEOCODING_RESULT_LIMIT);
}

/** null means never searched; an entry with empty `results` means "searched: no such city". */
export function readGeocodeQueryCache(query) {
  const key = buildGeocodeQueryKey(query);
  if (!key) {
    return null;
  }

  return readCachedEntries(STORAGE_KEYS.geocodeQueryCache, isLiveGeocodeQueryEntry)
    .find((entry) => entry.key === key) ?? null;
}

/**
 * Empty lists are cached too (short negative TTL) so a typo is not re-requested per keystroke.
 * The popup is torn down on blur, so this has to outlive the page or repeat searches burn quota.
 */
export function writeGeocodeQueryCache(query, results) {
  const key = buildGeocodeQueryKey(query);
  if (!key) {
    return null;
  }

  return writeCachedEntry(STORAGE_KEYS.geocodeQueryCache, {
    key,
    results: normalizeGeocodeQueryResults(results),
    lastUpdated: new Date().toISOString()
  }, GEOCODE_QUERY_CACHE_MAX_ENTRIES, isLiveGeocodeQueryEntry);
}

/** Epoch milliseconds before which new tabs should not call the backend, or null. */
export function readBackendRetryAt() {
  const raw = localStorage.getItem(STORAGE_KEYS.backendRetryAt);
  const value = raw === null ? Number.NaN : Number(raw);
  return Number.isFinite(value) ? value : null;
}

export function writeBackendRetryAt(epochMs) {
  localStorage.setItem(STORAGE_KEYS.backendRetryAt, String(Math.round(epochMs)));
}

export function clearBackendRetryAt() {
  safeRemoveItem(STORAGE_KEYS.backendRetryAt);
}

/** Offline/stale fallback. Unlike the TTL cache, never expired by age. */
export function writeLastKnownWeather(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Last known weather payload must be an object');
  }

  const record = {
    ...payload,
    locationKey: payload.locationKey ?? 'auto',
    lastUpdated: payload.lastUpdated ?? new Date().toISOString()
  };

  localStorage.setItem(STORAGE_KEYS.lastKnownWeather, JSON.stringify(record));
}

/**
 * No TTL check (stale OK). Language/unit mismatches pass on purpose since the caller
 * re-localizes; a locationKey mismatch describes another city and would mislabel it.
 */
export function readLastKnownWeather({ locationKey } = {}) {
  const raw = localStorage.getItem(STORAGE_KEYS.lastKnownWeather);
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }

    // records written before locationKey existed were always auto-located
    if (locationKey && (parsed.locationKey ?? 'auto') !== locationKey) {
      return null;
    }

    return parsed;
  } catch (error) {
    console.warn('Failed to parse last known weather payload', error);
    safeRemoveItem(STORAGE_KEYS.lastKnownWeather);
    return null;
  }
}

function clearLegacyCache() {
  LEGACY_CACHE_KEYS.forEach((key) => safeRemoveItem(key));
}

export function getPreferredLanguage() {
  const stored = localStorage.getItem(STORAGE_KEYS.language);
  if (stored) {
    return stored.toLowerCase();
  }

  const browserLanguage = navigator.language?.slice(0, 2)?.toLowerCase();
  return browserLanguage === 'es' || browserLanguage === 'zh' ? browserLanguage : 'en';
}

export function setPreferredLanguage(language) {
  localStorage.setItem(STORAGE_KEYS.language, language.toLowerCase());
}

export function getPreferredUnit() {
  // anything else, including the "farenheit" typo older builds stored, is Fahrenheit
  return localStorage.getItem(STORAGE_KEYS.unit)?.toLowerCase() === 'celsius'
    ? 'celsius'
    : 'fahrenheit';
}

export function setPreferredUnit(unit) {
  const normalised = unit.toLowerCase();
  const value = normalised === 'celsius' ? 'celsius' : 'fahrenheit';
  localStorage.setItem(STORAGE_KEYS.unit, value);
}

/** False until a unit is saved, while getPreferredUnit() answers Fahrenheit either way. */
export function hasStoredUnit() {
  return localStorage.getItem(STORAGE_KEYS.unit) !== null;
}

/**
 * Whether this browser has shown the extension before, finished setup or not. The setup
 * page writes a telemetry record too, so ask before it tracks anything.
 */
export function hasEarlierUse() {
  return [
    STORAGE_KEYS.telemetry,
    STORAGE_KEYS.lastKnownWeather,
    STORAGE_KEYS.visitedPlanets,
    STORAGE_KEYS.cache
  ].some((key) => localStorage.getItem(key) !== null);
}

/** The US, its territories and the few other places that read temperatures in Fahrenheit. */
const FAHRENHEIT_REGIONS = new Set([
  'US', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM', 'BS', 'BZ', 'KY', 'PW', 'FM', 'MH', 'LR'
]);

/** Starting unit for a new install. A tag with no region uses its language's likeliest one. */
export function defaultUnitForLocale(locale) {
  try {
    const parsed = new Intl.Locale(locale);
    const region = parsed.region ?? parsed.maximize().region;
    return FAHRENHEIT_REGIONS.has(region) ? 'fahrenheit' : 'celsius';
  } catch {
    // missing or malformed, so nothing better than the long-standing default
    return 'fahrenheit';
  }
}

export function getManualLocation() {
  const stored = localStorage.getItem(STORAGE_KEYS.manualLocation);
  if (!stored) {
    return null;
  }

  try {
    const parsed = JSON.parse(stored);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Manual location is not an object');
    }

    if (typeof parsed.lat !== 'number' || typeof parsed.lon !== 'number' || Number.isNaN(parsed.lat) || Number.isNaN(parsed.lon)) {
      throw new Error('Manual location missing coordinates');
    }

    return {
      name: parsed.name ?? '',
      state: parsed.state ?? '',
      country: parsed.country ?? '',
      lat: parsed.lat,
      lon: parsed.lon,
      displayName: parsed.displayName ?? parsed.name ?? ''
    };
  } catch (error) {
    console.warn('Failed to parse manual location', error);
    safeRemoveItem(STORAGE_KEYS.manualLocation);
    return null;
  }
}

export function setManualLocation(value) {
  if (!value) {
    localStorage.removeItem(STORAGE_KEYS.manualLocation);
    return;
  }

  const latRaw = Number(value.lat);
  const lonRaw = Number(value.lon);
  if (!Number.isFinite(latRaw) || !Number.isFinite(lonRaw)) {
    console.warn('Manual location requires numeric coordinates');
    localStorage.removeItem(STORAGE_KEYS.manualLocation);
    return;
  }

  const lat = Number(latRaw.toFixed(4));
  const lon = Number(lonRaw.toFixed(4));

  const payload = {
    name: value.name ?? '',
    state: value.state ?? '',
    country: value.country ?? '',
    lat,
    lon,
    displayName: value.displayName ?? value.name ?? ''
  };

  localStorage.setItem(STORAGE_KEYS.manualLocation, JSON.stringify(payload));
}

function getBooleanSetting(key) {
  return localStorage.getItem(key) === 'true';
}

function setBooleanSetting(key, value) {
  localStorage.setItem(key, value ? 'true' : 'false');
}

export function getShowSearchBar() {
  return getBooleanSetting(STORAGE_KEYS.showSearchBar);
}

export function setShowSearchBar(value) {
  setBooleanSetting(STORAGE_KEYS.showSearchBar, value);
}

/** False until the search bar is switched either way, while getShowSearchBar() answers off. */
export function hasStoredSearchBar() {
  return localStorage.getItem(STORAGE_KEYS.showSearchBar) !== null;
}

export function getShowShortcuts() {
  return getBooleanSetting(STORAGE_KEYS.showShortcuts);
}

export function setShowShortcuts(value) {
  setBooleanSetting(STORAGE_KEYS.showShortcuts, value);
}

/** The user's own links as { title, url }, in the order they were added; title may be ''. */
export function getPinnedLinks() {
  // guarded like getVisitedPlanets: this runs in the new-tab render path
  let raw;
  try {
    raw = localStorage.getItem(STORAGE_KEYS.pinnedLinks);
  } catch (error) {
    console.warn('Unable to read pinned links', error);
    return [];
  }

  if (!raw) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('Pinned links is not an array');
    }

    const links = new Map();
    parsed.forEach((entry) => {
      const url = normalizePinnedUrl(entry?.url);
      if (url && !links.has(url)) {
        const title = typeof entry.title === 'string' ? entry.title.trim() : '';
        links.set(url, { title: title.slice(0, PINNED_TITLE_MAX_LENGTH), url });
      }
    });
    return [...links.values()].slice(0, MAX_PINNED_LINKS);
  } catch (error) {
    console.warn('Failed to parse pinned links', error);
    safeRemoveItem(STORAGE_KEYS.pinnedLinks);
    return [];
  }
}

/** False when the browser refused to save them. */
export function setPinnedLinks(links) {
  return safeSetItem(STORAGE_KEYS.pinnedLinks, JSON.stringify(links));
}

export function prefersReducedMotion() {
  return typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
}

/** A stored choice wins either way; until then the animation follows the device's motion preference. */
export function getShowHyperspace() {
  const stored = localStorage.getItem(STORAGE_KEYS.showHyperspace);
  return stored === null ? !prefersReducedMotion() : stored === 'true';
}

export function setShowHyperspace(value) {
  setBooleanSetting(STORAGE_KEYS.showHyperspace, value);
}

export function getShowExtrasInHyperspace() {
  return getBooleanSetting(STORAGE_KEYS.showExtrasInHyperspace);
}

export function setShowExtrasInHyperspace(value) {
  setBooleanSetting(STORAGE_KEYS.showExtrasInHyperspace, value);
}

export function getShowGoogleApps() {
  const stored = localStorage.getItem(STORAGE_KEYS.showGoogleApps);
  if (stored === null) {
    return true;
  }
  return stored === 'true';
}

export function setShowGoogleApps(value) {
  setBooleanSetting(STORAGE_KEYS.showGoogleApps, value);
}

/**
 * When this browser started using the extension. Versions before 3.0 did not record it, so
 * for them it is the oldest date still in storage, which can only be too recent.
 */
function readFirstUsedAt() {
  const stored = Number(localStorage.getItem(STORAGE_KEYS.firstUsedAt));
  if (stored > 0) {
    return stored;
  }

  const dates = [STORAGE_KEYS.geocodeCache, STORAGE_KEYS.geocodeQueryCache, STORAGE_KEYS.lastKnownWeather]
    .flatMap((key) => [...(localStorage.getItem(key) ?? '').matchAll(/"lastUpdated":"([^"]+)"/g)])
    .map(([, date]) => Date.parse(date))
    .filter((time) => time > 0);
  const firstUsedAt = Math.min(Date.now(), ...dates);
  safeSetItem(STORAGE_KEYS.firstUsedAt, String(firstUsedAt));
  return firstUsedAt;
}

const KESSILLION_CLOSED = 'closed';

/** The local date, because that is when the game moves on to its next route. */
function localDay() {
  return new Date().toDateString();
}

/** Holds 'closed', or the day the game was last opened from the button. */
export function isKessillionButtonShown() {
  if (Date.now() - readFirstUsedAt() < KESSILLION_MIN_AGE_MS) {
    return false;
  }

  const stored = localStorage.getItem(STORAGE_KEYS.kessillionButton);
  return stored !== KESSILLION_CLOSED && stored !== localDay();
}

export function isKessillionButtonClosed() {
  return localStorage.getItem(STORAGE_KEYS.kessillionButton) === KESSILLION_CLOSED;
}

export function hideKessillionButtonForToday() {
  // another tab may have closed it for good
  if (!isKessillionButtonClosed()) {
    safeSetItem(STORAGE_KEYS.kessillionButton, localDay());
  }
}

export function closeKessillionButton() {
  safeSetItem(STORAGE_KEYS.kessillionButton, KESSILLION_CLOSED);
}

export function isOnboardingComplete() {
  return getBooleanSetting(STORAGE_KEYS.onboardingComplete);
}

export function markOnboardingComplete() {
  setBooleanSetting(STORAGE_KEYS.onboardingComplete, true);
}

/**
 * Whether setup is done but its last button is still to be pressed, which is what gets
 * reported. Nothing is stored for people who finished before 3.0, whose finish was.
 */
export function isOnboardingUnreported() {
  return getBooleanSetting(STORAGE_KEYS.onboardingUnreported);
}

export function setOnboardingUnreported(unreported) {
  if (unreported) {
    setBooleanSetting(STORAGE_KEYS.onboardingUnreported, true);
  } else {
    safeRemoveItem(STORAGE_KEYS.onboardingUnreported);
  }
}

export function getVisitedPlanets() {
  // getItem itself throws when storage is blocked, and this runs in the new-tab
  // render path, so an unreadable list has to degrade to "nothing visited"
  let raw;
  try {
    raw = localStorage.getItem(STORAGE_KEYS.visitedPlanets);
  } catch (error) {
    console.warn('Unable to read visited planets', error);
    return [];
  }

  if (!raw) {
    return [];
  }

  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('Visited planets is not an array');
    }

    return [...new Set(parsed.filter((id) => typeof id === 'string' && id.trim()))];
  } catch (error) {
    console.warn('Failed to parse visited planets', error);
    safeRemoveItem(STORAGE_KEYS.visitedPlanets);
    return [];
  }
}

export function markPlanetVisited(planetId) {
  if (!planetId || typeof planetId !== 'string') {
    return getVisitedPlanets();
  }

  const id = planetId.trim();
  if (!id) {
    return getVisitedPlanets();
  }

  const visited = getVisitedPlanets();
  if (!visited.includes(id)) {
    visited.push(id);
    localStorage.setItem(STORAGE_KEYS.visitedPlanets, JSON.stringify(visited));
  }

  return visited;
}

/** Returns {} rather than null so callers can always spread it. */
export function readTelemetryState() {
  const raw = localStorage.getItem(STORAGE_KEYS.telemetry);
  if (!raw) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    console.warn('Failed to parse telemetry state', error);
    safeRemoveItem(STORAGE_KEYS.telemetry);
    return {};
  }
}

export function writeTelemetryState(state) {
  if (!state || typeof state !== 'object') {
    localStorage.removeItem(STORAGE_KEYS.telemetry);
    return;
  }

  localStorage.setItem(STORAGE_KEYS.telemetry, JSON.stringify(state));
}

export { STORAGE_KEYS };
