// ~1.1 km cells. Finer cells fragment the shared cache and turn geolocation
// jitter into cache misses.
export const WEATHER_COORDINATE_PRECISION = 2;
export const REVERSE_COORDINATE_PRECISION = 2;

/**
 * Rounds to a cache cell. The extension applies the identical formula
 * (src/coordinates.js) before it builds a request; tests/validation.test.js pins the
 * two together.
 */
export function roundCoordinate(value, precision) {
  const factor = 10 ** precision;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function coordinateCacheKey(latitude, longitude, precision) {
  return `${latitude.toFixed(precision)}#${longitude.toFixed(precision)}`;
}
