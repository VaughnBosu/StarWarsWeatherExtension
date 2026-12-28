import { getReverseLocation, searchLocations } from './backend-client.js';
import {
  readGeocodeCache,
  readGeocodeQueryCache,
  writeGeocodeCache,
  writeGeocodeQueryCache
} from './storage.js';
import { recordGeocodeCall } from './telemetry.js';

/**
 * Reverse-geocodes through the shared local cache. Empty results are cached with a
 * shorter TTL; failed requests are not cached.
 */
export async function fetchLocationDetails(latitude, longitude) {
  const cached = readGeocodeCache(latitude, longitude);
  if (cached) return cached.details;

  recordGeocodeCall();
  const details = await getReverseLocation(latitude, longitude);
  writeGeocodeCache(latitude, longitude, details);
  return details;
}

/**
 * City-name search for the settings page and onboarding. It has its own query-keyed
 * cache because the reverse-geocode cache is keyed by coordinates, which a search lacks
 * until it returns. Empty lists are cached too (shorter negative TTL), so retyping a
 * typo does not re-request it.
 */
export async function fetchLocationSuggestions(query) {
  const cached = readGeocodeQueryCache(query);
  if (cached) return cached.results;

  recordGeocodeCall();
  const results = await searchLocations(query);
  writeGeocodeQueryCache(query, results);
  return results;
}
