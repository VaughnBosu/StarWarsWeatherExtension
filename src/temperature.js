import { DEGREE_SYMBOL } from './config.js';

/** Celsius is shown to the nearest half degree. */
export function fahrenheitToCelsius(tempF) {
  return Math.round((((tempF - 32) * 5) / 9) * 2) / 2;
}

export function formatTemperatureLabel(tempF, tempC, unit) {
  return unit === 'celsius'
    ? `${tempC}${DEGREE_SYMBOL}C`
    : `${tempF}${DEGREE_SYMBOL}F`;
}
