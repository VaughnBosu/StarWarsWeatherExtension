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

  test('reads overrides from the environment', () => {
    const config = loadConfig({
      ...required,
      WEATHER_FRESH_SECONDS: '600',
      PROVIDER_BURST_LIMIT: '3',
      CLIENT_UPSTREAM_LIMIT: '60',
      CLIENT_UPSTREAM_DAILY_LIMIT: '300',
      CLIENT_RATE_PEPPER: 'p'.repeat(32)
    });
    expect(config.weatherFreshSeconds).toBe(600);
    expect(config.quotaLimits.burst).toBe(3);
    expect(config.clientUpstreamLimit).toBe(60);
    expect(config.clientUpstreamDailyLimit).toBe(300);
  });

  test('requires a table and a credential source; an inline key takes precedence', () => {
    expect(() => loadConfig({ PROVIDER_SECRET_ID: 'secret' })).toThrow('CACHE_TABLE_NAME');
    expect(() => loadConfig({ CACHE_TABLE_NAME: 'cache' })).toThrow('PROVIDER_SECRET_ID');
    expect(loadConfig({ CACHE_TABLE_NAME: 'cache', PROVIDER_API_KEY: 'inline' }).secretId).toBeNull();
    expect(loadConfig({ ...required, PROVIDER_API_KEY: 'inline-wins' }).inlineApiKey).toBe('inline-wins');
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
