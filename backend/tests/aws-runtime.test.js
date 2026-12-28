import { describe, expect, test } from 'bun:test';
import { createSecretLoader } from '../src/aws-runtime.js';

class GetSecretValueCommand {
  constructor(input) { this.input = input; }
}

test('a rejected cached secret is fetched again without poisoning the warm container', async () => {
  let stored = JSON.stringify({ apiKey: 'old-key' });
  let reads = 0;
  const loader = createSecretLoader({
    client: { send: async () => { reads += 1; return { SecretString: stored }; } },
    GetSecretValueCommand,
    secretId: 'provider-key',
    jsonField: 'apiKey'
  });

  expect(await loader()).toBe('old-key');
  stored = JSON.stringify({ apiKey: 'new-key' });
  expect(await loader()).toBe('old-key');
  loader.invalidate('old-key');
  expect(await loader()).toBe('new-key');
  expect(reads).toBe(2);

  // A late response made with the old key cannot evict the newly fetched key.
  loader.invalidate('old-key');
  expect(await loader()).toBe('new-key');
  expect(reads).toBe(2);
});

describe('secret formats', () => {
  const loaderFor = (result) => createSecretLoader({
    client: { send: async (command) => { loaderFor.lastInput = command.input; return result; } },
    GetSecretValueCommand,
    secretId: 'provider-key',
    jsonField: 'apiKey'
  });

  test('reads the plain-string secret the deploy script stores', async () => {
    expect(await loaderFor({ SecretString: '  plain-key\n' })()).toBe('plain-key');
    expect(loaderFor.lastInput).toEqual({ SecretId: 'provider-key' });
  });

  test('reads a JSON secret by the configured field and a binary secret as UTF-8', async () => {
    expect(await loaderFor({ SecretString: '{"apiKey":"json-key","other":"x"}' })()).toBe('json-key');
    expect(await loaderFor({ SecretBinary: new TextEncoder().encode('binary-key') })()).toBe('binary-key');
  });

  test.each([
    [{}, 'Provider secret is empty'],
    [{ SecretString: '' }, 'Provider secret is empty'],
    [{ SecretString: '{"wrongField":"x"}' }, 'Provider API key is missing'],
    [{ SecretString: '{"apiKey":"   "}' }, 'Provider API key is missing']
  ])('rejects an unusable secret %j', async (result, message) => {
    await expect(loaderFor(result)()).rejects.toThrow(message);
  });

  test('a failed load is retried on the next request rather than cached', async () => {
    let attempts = 0;
    const loader = createSecretLoader({
      client: {
        send: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('throttled');
          return { SecretString: 'key' };
        }
      },
      GetSecretValueCommand,
      secretId: 'provider-key',
      jsonField: 'apiKey'
    });
    await expect(loader()).rejects.toThrow('throttled');
    expect(await loader()).toBe('key');
  });

  test('concurrent first requests share one Secrets Manager read', async () => {
    let reads = 0;
    const loader = createSecretLoader({
      client: { send: async () => { reads += 1; return { SecretString: 'key' }; } },
      GetSecretValueCommand,
      secretId: 'provider-key',
      jsonField: 'apiKey'
    });
    expect(await Promise.all([loader(), loader(), loader()])).toEqual(['key', 'key', 'key']);
    expect(reads).toBe(1);
  });
});
