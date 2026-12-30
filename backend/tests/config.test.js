import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config.js';

const required = { CACHE_TABLE_NAME: 'cache', PROVIDER_SECRET_ID: 'secret' };

describe('runtime configuration', () => {
  test('loads the documented defaults when only the required settings are present', () => {
    expect(loadConfig(required)).toEqual({
      tableName: 'cache',
      inlineApiKey: null,
      secretId: 'secret',
      secretJsonField: 'apiKey',
      providerBaseUrl: 'https://api.openweathermap.org',
      upstreamTimeoutMs: 3000,
      upstreamMaxBytes: 65536,
      weatherFreshSeconds: 1200,
      weatherStaleSeconds: 21600,
      placePositiveSeconds: 2592000,
      placeNegativeSeconds: 86400,
      leaseSeconds: 5,
      leaseWaitMs: 250,
      leaseWaitAttempts: 8,
      quotaLimits: { minute: 48, burst: 6, day: 25000, month: 800000 },
      providerCooldownSeconds: 60,
      clientUpstreamLimit: 0,
      clientUpstreamWindowSeconds: 300,
      clientUpstreamDailyLimit: 0,
      clientRatePepper: null,
      namespace: 'StarWarsWeather/Backend'
    });
  });

  // A misspelled name would silently leave production on the default.
  test('every setting can be overridden from the environment', () => {
    expect(loadConfig({
      CACHE_TABLE_NAME: 'other-table',
      PROVIDER_API_KEY: 'inline-key',
      PROVIDER_SECRET_ID: 'other-secret',
      PROVIDER_SECRET_JSON_FIELD: 'token',
      PROVIDER_BASE_URL: 'https://provider.example.test',
      UPSTREAM_TIMEOUT_MS: '1500',
      UPSTREAM_MAX_BYTES: '2048',
      WEATHER_FRESH_SECONDS: '600',
      WEATHER_STALE_SECONDS: '7200',
      PLACE_POSITIVE_SECONDS: '100000',
      PLACE_NEGATIVE_SECONDS: '5000',
      CACHE_LEASE_SECONDS: '9',
      CACHE_LEASE_WAIT_MS: '100',
      CACHE_LEASE_WAIT_ATTEMPTS: '4',
      PROVIDER_MINUTE_LIMIT: '11',
      PROVIDER_BURST_LIMIT: '3',
      PROVIDER_DAILY_LIMIT: '222',
      PROVIDER_MONTHLY_LIMIT: '3333',
      PROVIDER_429_COOLDOWN_SECONDS: '90',
      CLIENT_UPSTREAM_LIMIT: '45',
      CLIENT_UPSTREAM_WINDOW_SECONDS: '120',
      CLIENT_UPSTREAM_DAILY_LIMIT: '250',
      CLIENT_RATE_PEPPER: 'p'.repeat(32),
      METRIC_NAMESPACE: 'Other/Namespace'
    })).toEqual({
      tableName: 'other-table',
      inlineApiKey: 'inline-key',
      secretId: 'other-secret',
      secretJsonField: 'token',
      providerBaseUrl: 'https://provider.example.test',
      upstreamTimeoutMs: 1500,
      upstreamMaxBytes: 2048,
      weatherFreshSeconds: 600,
      weatherStaleSeconds: 7200,
      placePositiveSeconds: 100000,
      placeNegativeSeconds: 5000,
      leaseSeconds: 9,
      leaseWaitMs: 100,
      leaseWaitAttempts: 4,
      quotaLimits: { minute: 11, burst: 3, day: 222, month: 3333 },
      providerCooldownSeconds: 90,
      clientUpstreamLimit: 45,
      clientUpstreamWindowSeconds: 120,
      clientUpstreamDailyLimit: 250,
      clientRatePepper: 'p'.repeat(32),
      namespace: 'Other/Namespace'
    });
  });

  test('a blank number or credential counts as unset', () => {
    expect(loadConfig({
      ...required, CACHE_LEASE_SECONDS: '', PROVIDER_API_KEY: '  ', METRIC_NAMESPACE: ' '
    })).toEqual(loadConfig(required));
    expect(() => loadConfig({ ...required, CACHE_TABLE_NAME: '  ' })).toThrow('CACHE_TABLE_NAME');
    expect(() => loadConfig({ CACHE_TABLE_NAME: 'cache', PROVIDER_SECRET_ID: ' ' })).toThrow('PROVIDER_SECRET_ID');
  });

  test('requires a table and either a secret id or an inline key', () => {
    expect(() => loadConfig({ PROVIDER_SECRET_ID: 'secret' })).toThrow('CACHE_TABLE_NAME');
    expect(() => loadConfig({ CACHE_TABLE_NAME: 'cache' })).toThrow('PROVIDER_SECRET_ID');
    expect(loadConfig({ CACHE_TABLE_NAME: 'cache', PROVIDER_API_KEY: ' inline\n' }))
      .toMatchObject({ inlineApiKey: 'inline', secretId: null });
  });

  test.each([
    ['UPSTREAM_TIMEOUT_MS', 'not-a-number'],
    ['UPSTREAM_TIMEOUT_MS', '249'],
    ['UPSTREAM_TIMEOUT_MS', '10001'],
    ['UPSTREAM_TIMEOUT_MS', '1500.5'],
    ['WEATHER_FRESH_SECONDS', '59'],
    ['WEATHER_FRESH_SECONDS', '3601'],
    ['CACHE_LEASE_SECONDS', '1'],
    ['PROVIDER_BURST_LIMIT', '0'],
    ['PROVIDER_DAILY_LIMIT', '-1']
  ])('rejects %s=%s', (name, value) => {
    expect(() => loadConfig({ ...required, [name]: value })).toThrow(name);
  });

  test('accepts the boundary values themselves', () => {
    expect(loadConfig({ ...required, UPSTREAM_TIMEOUT_MS: '250' }).upstreamTimeoutMs).toBe(250);
    expect(loadConfig({ ...required, UPSTREAM_TIMEOUT_MS: '10000' }).upstreamTimeoutMs).toBe(10000);
  });

  test('client limiting needs a pepper of at least 32 characters', () => {
    const limited = { ...required, CLIENT_UPSTREAM_LIMIT: '30' };
    expect(() => loadConfig(limited)).toThrow('CLIENT_RATE_PEPPER');
    expect(() => loadConfig({ ...limited, CLIENT_RATE_PEPPER: 'p'.repeat(31) })).toThrow('CLIENT_RATE_PEPPER');
    expect(loadConfig({ ...limited, CLIENT_RATE_PEPPER: 'p'.repeat(32) }).clientUpstreamLimit).toBe(30);
    // a short pepper is harmless while the limiter is off
    expect(loadConfig({ ...required, CLIENT_RATE_PEPPER: 'short' }).clientUpstreamLimit).toBe(0);
  });
});
