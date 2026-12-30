/**
 * Fetching a reading, matching it to a planet and saving it, shared by the new tab and the
 * setup page. Nothing here touches the page or runs on import.
 */
import {
  clearBackendRetryAt,
  getManualLocation,
  getVisitedPlanets,
  markPlanetVisited,
  readBackendRetryAt,
  writeBackendRetryAt,
  writeLastKnownWeather,
  writeWeatherCache
} from './storage.js';
import { formatDisplayName } from './geo.js';
import {
  PLANET_RULES,
  DEFAULT_PLANET_RULE,
  explainMatch,
  localizedPlanetName
} from './planets.js';
import { fahrenheitToCelsius, formatTemperatureLabel } from './temperature.js';
import {
  BACKEND_BACKOFF_DEFAULT_MS,
  BACKEND_BACKOFF_MAX_MS,
  BACKEND_BACKOFF_MIN_MS
} from './config.js';
import {
  BackendRequestError,
  buildWeatherCoordinateKey,
  getWeather
} from './backend-client.js';
import { recordWeatherCall } from './telemetry.js';
import { fetchLocationDetails } from './location-details.js';

const DEBUG = globalThis.SWW_DEBUG === true;
const DEBUG_FORCE_PLANET_ID = null;

function debug(...args) {
  if (DEBUG) {
    console.log('[StarWarsWeather]', ...args);
  }
}

function buildManualLocationKey(location) {
  if (!location || !Number.isFinite(location.lat) || !Number.isFinite(location.lon)) {
    return 'manual:invalid';
  }

  return `manual:${location.lat.toFixed(4)},${location.lon.toFixed(4)}`;
}

/** Which place a cached reading must be for: the chosen city, or wherever the device is. */
function currentLocationKey() {
  const manualLocation = getManualLocation();
  const manualKey = manualLocation ? buildManualLocationKey(manualLocation) : null;
  return manualLocation && manualKey !== 'manual:invalid' ? manualKey : 'auto';
}

function parseFiniteTimestamp(value) {
  const timestamp = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(timestamp) ? timestamp : null;
}

function isNavigatorOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** A full or blocked localStorage must not take the render down with it. */
function safeStorageWrite(label, write) {
  try {
    write();
    return true;
  } catch (error) {
    console.warn(`Unable to persist ${label}`, error);
    return false;
  }
}

/**
 * Shared across open tabs through localStorage so new tabs back off together during
 * an outage. Jitter spreads out retries from installs that failed together.
 */
function noteBackendFailure(error) {
  if (!(error instanceof BackendRequestError) || error.retryable !== true) {
    return;
  }
  // A device with no network says nothing about the service.
  if ((error.code === 'network_error' || error.code === 'timeout') && isNavigatorOffline()) {
    return;
  }
  const requestedMs = Number.isFinite(error.retryAfterSeconds)
    ? error.retryAfterSeconds * 1000
    : BACKEND_BACKOFF_DEFAULT_MS;
  const baseMs = Math.min(BACKEND_BACKOFF_MAX_MS, Math.max(BACKEND_BACKOFF_MIN_MS, requestedMs));
  const delayMs = Math.round(baseMs * (1 + (Math.random() * 0.5)));
  safeStorageWrite('backend retry time', () => writeBackendRetryAt(Date.now() + delayMs));
}

function noteBackendSuccess() {
  safeStorageWrite('backend retry time', () => {
    if (readBackendRetryAt() !== null) {
      clearBackendRetryAt();
    }
  });
}

async function fetchWeather(latitude, longitude) {
  recordWeatherCall();
  try {
    const response = await getWeather(latitude, longitude);
    noteBackendSuccess();
    return response;
  } catch (error) {
    noteBackendFailure(error);
    throw error;
  }
}

function positionAccuracyMeters(position) {
  const accuracy = Number(position?.coords?.accuracy);
  return Number.isFinite(accuracy) && accuracy >= 0 ? Math.round(accuracy) : null;
}

function buildWeatherLocation(position, { highAccuracyCheckedAt = null } = {}) {
  const cell = buildWeatherCoordinateKey(
    position?.coords?.latitude,
    position?.coords?.longitude
  );
  return {
    cell,
    ...(parseFiniteTimestamp(highAccuracyCheckedAt) !== null ? { highAccuracyCheckedAt } : {})
  };
}

async function fetchManualWeatherViewModel(location, { localization, language, unit }) {
  const response = await fetchWeather(location.lat, location.lon);

  return buildViewModel({
    weather: response.weather,
    observedAt: response.observedAt,
    stale: response.stale,
    localization,
    language,
    unit,
    locationKey: buildManualLocationKey(location),
    fallbackLocationName: location.displayName
      || location.name
      || formatDisplayName(
        response.location?.name,
        response.location?.state,
        response.location?.country
      )
      || ''
  });
}

/** `placeLookup` is for a caller that also wants the place name on its own, as it arrives. */
async function fetchAutomaticWeatherViewModel(position, {
  localization,
  language,
  unit,
  previousWeatherLocation = null,
  highAccuracyCheckedAt = null,
  placeLookup = null
}) {
  const { latitude, longitude } = position.coords;
  // Run in parallel. Place details are optional: the weather response carries a
  // city/country fallback.
  const [weatherResponse, details] = await Promise.all([
    fetchWeather(latitude, longitude),
    (placeLookup ?? fetchLocationDetails(latitude, longitude)).catch((locationError) => {
      debug('Reverse geocoding lookup failed', locationError?.code ?? 'unknown');
      return null;
    })
  ]);

  const fallbackLocationName = details
    ? formatDisplayName(details.name ?? '', details.state ?? '', details.country ?? '')
    : formatDisplayName(
      weatherResponse.location?.name,
      weatherResponse.location?.state,
      weatherResponse.location?.country
    );

  const cell = buildWeatherCoordinateKey(latitude, longitude);
  // A previous high-accuracy check only carries over while the cell is unchanged.
  const inheritedHighAccuracyCheck = previousWeatherLocation?.cell === cell
    ? previousWeatherLocation.highAccuracyCheckedAt
    : null;

  return buildViewModel({
    weather: weatherResponse.weather,
    observedAt: weatherResponse.observedAt,
    stale: weatherResponse.stale,
    localization,
    language,
    unit,
    locationKey: 'auto',
    fallbackLocationName,
    weatherLocation: buildWeatherLocation(position, {
      highAccuracyCheckedAt: highAccuracyCheckedAt ?? inheritedHighAccuracyCheck
    })
  });
}

function buildViewModel({
  weather,
  observedAt = null,
  stale = false,
  localization,
  language,
  unit,
  locationKey,
  fallbackLocationName,
  weatherLocation = null
}) {
  const now = new Date();
  const temperature = weather?.main?.temp;
  const weatherMain = weather?.weather?.[0]?.main;
  if (typeof temperature !== 'number' || !Number.isFinite(temperature)) {
    throw new Error('Weather payload has no valid temperature');
  }
  if (typeof weatherMain !== 'string' || !weatherMain.trim()) {
    throw new Error('Weather payload has no valid condition');
  }

  const weatherDescription = weather.weather?.[0]?.description ?? '';
  const tempF = Math.round(temperature);
  const tempC = fahrenheitToCelsius(tempF);
  const humidity = Number.isFinite(weather.main?.humidity) ? weather.main.humidity : 0;
  const windSpeedMph = Number.isFinite(weather.wind?.speed) ? weather.wind.speed : 0;
  const sunTimes = extractSunTimes(weather);
  const timeOfDay = resolveTimeOfDay(now, localization, sunTimes);
  const locationName = resolveLocationName(weather, fallbackLocationName);
  const observationTime = observedAt && Number.isFinite(Date.parse(observedAt))
    ? new Date(observedAt)
    : now;

  const matchContext = {
    tempF,
    weatherMain,
    weatherDescription,
    humidity,
    windSpeedMph,
    isDaytime: timeOfDay.isDaytime
  };

  const planetRule = selectPlanetRule(matchContext);
  const reasonKey = explainMatch(planetRule, matchContext);

  const message = buildSummaryMessage({
    planetId: planetRule.id,
    tempF,
    tempC,
    unit,
    timeOfDayLabel: timeOfDay.label
  }, localization);
  const description = localization.getMessage(`planet_${planetRule.id}_description`) || '';

  return {
    planetId: planetRule.id,
    planetClass: selectBackground(planetRule, timeOfDay.id, timeOfDay.isDaytime),
    planetName: localizedPlanetName(planetRule, localization),
    ...headingParts(localization),
    message,
    description,
    lastUpdated: observationTime.toISOString(),
    lastUpdatedLabel: formatLastUpdated(observationTime, localization),
    // The fetch time travels with the reading, so re-persisting it (unit toggle,
    // location metadata) cannot hand an old reading a fresh one-hour TTL.
    cachedAt: now.toISOString(),
    ...(stale === true ? { stale: true } : {}),
    locationKey,
    locationName,
    ...(weatherLocation ? { weatherLocation } : {}),
    language,
    unit,
    tempF,
    tempC,
    timeOfDay: timeOfDay.id,
    timeOfDayLabel: timeOfDay.label,
    sunrise: sunTimes?.sunrise ?? null,
    sunset: sunTimes?.sunset ?? null,
    timezoneOffset: sunTimes?.timezoneOffset ?? null,
    // The last-known fallback picks the artwork again, and this trigger has none for the night.
    ...(reasonKey === 'planet_reason_ahchTo_overcast' ? { dayArtworkOnly: true } : {}),
    reasonKey
  };
}

function headingParts(localization, stored = {}) {
  return {
    headingPrefix: localization.getMessage('center_heading_prefix') || stored.headingPrefix || "IT'S LIKE",
    headingSuffix: localization.getMessage('center_heading_suffix') || stored.headingSuffix || 'OUTSIDE'
  };
}

/**
 * Derives only from the persisted temperatures, so a stored view model can be
 * re-rendered in the current language and unit. Null for payloads written before that.
 */
function buildSummaryMessage({ planetId, tempF, tempC, unit, timeOfDayLabel }, localization) {
  if (typeof tempF !== 'number' || typeof tempC !== 'number') {
    return null;
  }

  const temperature = formatTemperatureLabel(tempF, tempC, unit);
  const summaryKey = `planet_${planetId || DEFAULT_PLANET_RULE.id}_summary`;
  return localization?.getMessage(summaryKey, [temperature, timeOfDayLabel || '']) || temperature;
}

function rebuildViewModelForUnit(viewModel, unit, localization) {
  if (!viewModel) {
    return null;
  }

  const message = buildSummaryMessage({
    planetId: viewModel.planetId,
    tempF: viewModel.tempF,
    tempC: viewModel.tempC,
    unit,
    timeOfDayLabel: viewModel.timeOfDayLabel
  }, localization);

  if (!message) {
    return null;
  }

  return {
    ...viewModel,
    unit,
    message
  };
}

/** The same reading in another language or unit, so switching either needs no new request. */
function localizeViewModel(viewModel, { localization, language, unit }) {
  const rule = PLANET_RULES.find(({ id }) => id === viewModel.planetId) ?? DEFAULT_PLANET_RULE;
  const timeOfDay = resolveTimeOfDay(new Date(), localization, extractSunTimes(viewModel));

  return rebuildViewModelForUnit({
    ...viewModel,
    planetClass: selectBackground(rule, timeOfDay.id, viewModel.dayArtworkOnly === true || timeOfDay.isDaytime),
    planetName: localizedPlanetName(rule, localization),
    ...headingParts(localization),
    description: localization.getMessage(`planet_${rule.id}_description`) || '',
    lastUpdatedLabel: formatLastUpdated(viewModel.lastUpdated, localization),
    language,
    timeOfDay: timeOfDay.id,
    timeOfDayLabel: timeOfDay.label
  }, unit, localization);
}

/** Saves a live reading for the next new tab. True when it is the first visit to its planet. */
function saveWeather(viewModel) {
  const isNewStamp = Boolean(viewModel.planetId)
    && !getVisitedPlanets().includes(viewModel.planetId);
  const marked = Boolean(viewModel.planetId)
    && safeStorageWrite('visited planets', () => markPlanetVisited(viewModel.planetId));

  safeStorageWrite('weather cache', () => writeWeatherCache(viewModel));
  // Only the live cache carries the cell; the last-known fallback omits location metadata.
  const { weatherLocation, ...lastKnownViewModel } = viewModel;
  safeStorageWrite('last known weather', () => writeLastKnownWeather(lastKnownViewModel));

  return marked && isNewStamp;
}

function selectPlanetRule(context) {
  const matchedRule = PLANET_RULES.find((rule) => rule.predicate(context)) ?? DEFAULT_PLANET_RULE;

  if (DEBUG_FORCE_PLANET_ID) {
    const overrideRule = PLANET_RULES.find((rule) => rule.id === DEBUG_FORCE_PLANET_ID);
    if (overrideRule) {
      debug('Forcing planet override', DEBUG_FORCE_PLANET_ID);
      return overrideRule;
    }
  }

  return matchedRule;
}

/** Sunrise/sunset as unix UTC seconds, from a backend weather payload or a persisted view model. */
function extractSunTimes(source) {
  if (!source || typeof source !== 'object') {
    return null;
  }

  const sunrise = Number(source.sys?.sunrise ?? source.sunrise);
  const sunset = Number(source.sys?.sunset ?? source.sunset);
  if (!Number.isFinite(sunrise) || !Number.isFinite(sunset) || sunset === sunrise) {
    return null;
  }

  const timezoneOffset = Number(source.timezone ?? source.timezoneOffset);
  return {
    sunrise,
    sunset,
    timezoneOffset: Number.isFinite(timezoneOffset) ? timezoneOffset : null
  };
}

function resolveTimezoneOffsetSeconds(date, timezoneOffset) {
  if (Number.isFinite(timezoneOffset)) {
    return timezoneOffset;
  }

  // Device offset is minutes west of UTC; callers want seconds east.
  return -date.getTimezoneOffset() * 60;
}

function secondsOfDay(unixSeconds, timezoneOffsetSeconds) {
  const localSeconds = unixSeconds + timezoneOffsetSeconds;
  return ((localSeconds % 86400) + 86400) % 86400;
}

/**
 * Seconds-of-day, so persisted sunrise/sunset stay usable offline on later days.
 * Null when sun times are unavailable; caller falls back to hour buckets.
 */
function resolveIsDaytime(date, sunTimes) {
  if (!sunTimes) {
    return null;
  }

  const tz = resolveTimezoneOffsetSeconds(date, sunTimes.timezoneOffset);
  const nowSod = secondsOfDay(Math.floor(date.getTime() / 1000), tz);
  const sunriseSod = secondsOfDay(sunTimes.sunrise, tz);
  const sunsetSod = secondsOfDay(sunTimes.sunset, tz);

  if (sunriseSod < sunsetSod) {
    return nowSod >= sunriseSod && nowSod < sunsetSod;
  }

  // Polar / wrap-around: day is anything outside the night window.
  return nowSod >= sunriseSod || nowSod < sunsetSod;
}

function localHourForSunTimes(date, sunTimes) {
  if (!sunTimes || !Number.isFinite(sunTimes.timezoneOffset)) {
    return date.getHours();
  }

  const localMs = date.getTime() + sunTimes.timezoneOffset * 1000;
  return new Date(localMs).getUTCHours();
}

function selectBackground(rule, timeOfDay, isDaytime = null) {
  const daytime = typeof isDaytime === 'boolean'
    ? isDaytime
    : (timeOfDay === 'morning' || timeOfDay === 'afternoon');
  return daytime
    ? (rule.backgrounds.day ?? rule.backgrounds.night)
    : (rule.backgrounds.night ?? rule.backgrounds.day);
}

const TIME_OF_DAY_LABELS = Object.freeze({
  morning: { id: 'morning', key: 'time_of_day_morning', fallback: 'Morning' },
  afternoon: { id: 'afternoon', key: 'time_of_day_afternoon', fallback: 'Afternoon' },
  evening: { id: 'evening', key: 'time_of_day_evening', fallback: 'Evening' },
  night: { id: 'night', key: 'time_of_day_night', fallback: 'Night' },
  // the small hours get their own label but use the night artwork
  preDawn: { id: 'night', key: 'time_of_day_pre_dawn', fallback: 'Late Night' }
});

function timeOfDayResult(period, localization, isDaytime) {
  const { id, key, fallback } = TIME_OF_DAY_LABELS[period];
  return { id, label: localization.getMessage(key) || fallback, isDaytime };
}

function resolveTimeOfDayByHour(date, localization) {
  const hour = date.getHours();

  if (hour >= 5 && hour < 12) {
    return timeOfDayResult('morning', localization, true);
  }

  if (hour >= 12 && hour < 17) {
    return timeOfDayResult('afternoon', localization, true);
  }

  if (hour >= 17 && hour <= 20) {
    return timeOfDayResult('evening', localization, false);
  }

  return timeOfDayResult(hour > 0 && hour < 5 ? 'preDawn' : 'night', localization, false);
}

/**
 * With sun times, day/night for the background art follows the sun and labels are
 * refined against it. Without them, falls back to hour buckets.
 */
function resolveTimeOfDay(date, localization, sunTimes = null) {
  const isDaytime = resolveIsDaytime(date, sunTimes);
  if (isDaytime === null) {
    return resolveTimeOfDayByHour(date, localization);
  }

  const hour = localHourForSunTimes(date, sunTimes);
  if (!isDaytime) {
    return timeOfDayResult(hour > 0 && hour < 5 ? 'preDawn' : 'night', localization, false);
  }

  const tz = resolveTimezoneOffsetSeconds(date, sunTimes.timezoneOffset);
  const nowSod = secondsOfDay(Math.floor(date.getTime() / 1000), tz);
  const sunsetSod = secondsOfDay(sunTimes.sunset, tz);
  const secondsUntilSunset = (sunsetSod - nowSod + 86400) % 86400;
  const eveningWindowSec = 3 * 60 * 60;
  // On the 3h window alone, a December sunset makes lunchtime "Evening": Boston sets
  // at 16:15, Stockholm at 14:48, leaving "Afternoon" unreachable for months.
  const eveningEarliestHour = 15;
  // But Stockholm sets before 15:00 for ~2 months, so the clock floor alone would kill
  // "Evening" there. The last stretch of daylight is evening whatever the hour.
  const eveningSunsetFloorSec = 45 * 60;

  // hour >= 17 catches long summer days where sunset is still hours away
  if (
    secondsUntilSunset <= eveningSunsetFloorSec
    || (secondsUntilSunset <= eveningWindowSec && hour >= eveningEarliestHour)
    || hour >= 17
  ) {
    return timeOfDayResult('evening', localization, true);
  }

  return timeOfDayResult(hour >= 12 ? 'afternoon' : 'morning', localization, true);
}

function formatLastUpdated(timestamp, localization) {
  const placeholder = localization.getMessage('last_updated_placeholder') || 'Last Updated: --';

  if (!timestamp) {
    return placeholder;
  }

  const parsed = new Date(timestamp);
  if (!Number.isFinite(parsed.getTime())) {
    return placeholder;
  }

  const locale = localization.language || 'en';
  const now = new Date();
  const sameDay = now.toDateString() === parsed.toDateString();

  const timeFormatter = new Intl.DateTimeFormat(locale, {
    hour: 'numeric',
    minute: '2-digit'
  });

  const time = timeFormatter.format(parsed);

  if (sameDay) {
    return localization.getMessage('last_updated_time', [time]) || placeholder;
  }

  const dateFormatter = new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric'
  });

  const date = dateFormatter.format(parsed);
  return localization.getMessage('last_updated_date_time', [date, time]) || placeholder;
}

function resolveLocationName(weather, fallbackLocationName) {
  if (fallbackLocationName && fallbackLocationName.trim()) {
    return fallbackLocationName.trim();
  }

  const name = weather?.name ? weather.name.trim() : '';
  const country = weather?.sys?.country ? weather.sys.country.trim() : '';
  const state = weather?.sys?.state ? weather.sys.state.trim() : '';

  return formatDisplayName(name, state, country);
}

export {
  buildManualLocationKey,
  buildSummaryMessage,
  buildViewModel,
  buildWeatherLocation,
  currentLocationKey,
  debug,
  extractSunTimes,
  fetchAutomaticWeatherViewModel,
  fetchManualWeatherViewModel,
  fetchWeather,
  formatLastUpdated,
  headingParts,
  isNavigatorOffline,
  localizeViewModel,
  parseFiniteTimestamp,
  positionAccuracyMeters,
  rebuildViewModelForUnit,
  resolveIsDaytime,
  resolveLocationName,
  resolveTimeOfDay,
  safeStorageWrite,
  saveWeather,
  selectBackground,
  selectPlanetRule
};
