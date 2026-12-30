import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createFetchMock, installStorageMock } from './testUtils.js';
import { STORAGE_KEYS } from '../storage.js';
import { resetTelemetryForTests } from '../telemetry.js';
import { fetchLocationDetails } from '../location-details.js';

// fetchLocationSuggestions is covered through the settings page in popup.test.js

const ANN_ARBOR = { name: 'Ann Arbor', state: 'Michigan', country: 'US', lat: 42.2808, lon: -83.743 };

const realFetch = globalThis.fetch;
const realBackendBaseUrl = globalThis.BACKEND_BASE_URL;

beforeEach(() => {
  installStorageMock();
  globalThis.BACKEND_BASE_URL = 'https://weather.example.test';
});

afterEach(() => {
  resetTelemetryForTests();
  delete globalThis.localStorage;
  globalThis.fetch = realFetch;
  if (realBackendBaseUrl === undefined) {
    delete globalThis.BACKEND_BASE_URL;
  } else {
    globalThis.BACKEND_BASE_URL = realBackendBaseUrl;
  }
});

const geocodeCalls = () => JSON.parse(localStorage.getItem(STORAGE_KEYS.telemetry)).geocodeCalls;

describe('looking up the name of a position', () => {
  test('one request serves every later position nearby, and only that request is counted', async () => {
    globalThis.fetch = createFetchMock([{ json: { location: ANN_ARBOR } }]);

    expect(await fetchLocationDetails(42.2808, -83.743)).toEqual(ANN_ARBOR);
    expect(await fetchLocationDetails(42.2812, -83.7434)).toEqual(ANN_ARBOR);

    expect(globalThis.fetch.calls).toHaveLength(1);
    expect(geocodeCalls()).toBe(1);
  });

  test('a position with no place name is remembered too', async () => {
    globalThis.fetch = createFetchMock([{ json: { location: null } }]);

    expect(await fetchLocationDetails(0, 0)).toBeNull();
    expect(await fetchLocationDetails(0, 0)).toBeNull();

    expect(globalThis.fetch.calls).toHaveLength(1);
  });

  test('a failed lookup is reported and not remembered, so the next one asks again', async () => {
    globalThis.fetch = createFetchMock([
      { ok: false, status: 500 },
      { json: { location: ANN_ARBOR } }
    ]);

    await expect(fetchLocationDetails(42.2808, -83.743)).rejects.toMatchObject({ status: 500 });
    expect(await fetchLocationDetails(42.2808, -83.743)).toEqual(ANN_ARBOR);
    expect(geocodeCalls()).toBe(2);
  });
});
