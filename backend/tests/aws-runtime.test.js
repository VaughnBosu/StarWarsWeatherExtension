import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createServer } from 'node:http';
import { createSecretLoader } from '../src/aws-runtime.js';
import { loadConfig } from '../src/config.js';
import { MetricCollector } from './helpers.js';

class GetSecretValueCommand {
  constructor(input) { this.input = input; }
}

const loaderFor = (send) => createSecretLoader({
  client: { send }, GetSecretValueCommand, secretId: 'provider-key', jsonField: 'apiKey'
});

describe('secret loader', () => {
  test('a rejected cached secret is fetched again without poisoning the warm container', async () => {
    let stored = JSON.stringify({ apiKey: 'old-key' });
    let reads = 0;
    const loader = loaderFor(async () => { reads += 1; return { SecretString: stored }; });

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

  test.each([
    ['the plain string the deploy script stores', { SecretString: '  the-key\n' }],
    ['the configured field of a JSON secret', { SecretString: '{"apiKey":"the-key","other":"x"}' }],
    ['a binary secret as UTF-8', { SecretBinary: new TextEncoder().encode('the-key') }]
  ])('reads %s', async (_label, result) => {
    expect(await loaderFor(async () => result)()).toBe('the-key');
  });

  test.each([
    [{}, 'Provider secret is empty'],
    [{ SecretString: '' }, 'Provider secret is empty'],
    [{ SecretString: '{"wrongField":"x"}' }, 'Provider API key is missing'],
    [{ SecretString: '{"apiKey":"   "}' }, 'Provider API key is missing']
  ])('rejects an unusable secret %j', async (result, message) => {
    await expect(loaderFor(async () => result)()).rejects.toThrow(message);
  });

  test('a failed load is retried on the next request rather than cached', async () => {
    let attempts = 0;
    const loader = loaderFor(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('throttled');
      return { SecretString: 'key' };
    });
    await expect(loader()).rejects.toThrow('throttled');
    expect(await loader()).toBe('key');
  });

  test('concurrent first requests share one Secrets Manager read', async () => {
    let reads = 0;
    const loader = loaderFor(async () => { reads += 1; return { SecretString: 'key' }; });
    expect(await Promise.all([loader(), loader(), loader()])).toEqual(['key', 'key', 'key']);
    expect(reads).toBe(1);
  });
});

/** A stand-in reply: accept the request and never respond. */
const NO_ANSWER = Symbol('no answer');

/**
 * Timers for the tests where AWS hangs: `elapsed` adds up the time they stand for, without the
 * wait. Pauses under a second (the SDK's backoff) pass at once. Longer ones are held until
 * `runEarliest`, so a request that does get its answer can never time out on a slow machine.
 */
function controlledTimers() {
  const held = new Map();
  const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;
  const timers = {
    elapsed: 0,
    runEarliest() {
      const [timer, { callback, delay }] = [...held].sort(([, a], [, b]) => a.delay - b.delay)[0];
      held.delete(timer);
      timers.elapsed += delay;
      callback();
    }
  };
  const spies = [
    spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay = 0) => {
      if (delay < 1000) {
        timers.elapsed += delay;
        return realSetTimeout(callback, 0);
      }
      const timer = { unref() {} };
      held.set(timer, { callback, delay });
      return timer;
    }),
    spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
      if (!held.delete(timer)) realClearTimeout(timer);
    }),
    // The longest backoff the SDK can draw.
    spyOn(Math, 'random').mockReturnValue(0.999)
  ];
  timers.restore = () => { for (const spy of spies) spy.mockRestore(); };
  return timers;
}

// The real AWS SDK against a local stand-in for DynamoDB and Secrets Manager, so the wiring,
// the wire format and the SDK's own error names are exercised without contacting AWS.
describe('getRuntime', () => {
  const originalEnv = { ...process.env };
  const clearAwsEnv = () => {
    for (const name of Object.keys(process.env)) if (name.startsWith('AWS_')) delete process.env[name];
  };
  const request = { kind: 'weather', lat: 42.33, lon: -83.05 };
  const providerBody = {
    main: { temp: 74.25 }, weather: [{ main: 'Clear' }], name: 'Detroit', sys: { country: 'US' }
  };

  let server;
  let awsCalls;
  let awsReplies;
  let fetchSpy;
  let providerUrls;
  let timers;
  let instance = 0;

  /** A new container: `getRuntime` keeps its runtime in module state. */
  const freshGetRuntime = async () => {
    instance += 1;
    return (await import(`../src/aws-runtime.js?container=${instance}`)).getRuntime;
  };
  const config = (overrides = {}) => ({
    ...loadConfig({
      CACHE_TABLE_NAME: 'weather-cache',
      PROVIDER_SECRET_ID: 'provider-secret',
      PROVIDER_SECRET_JSON_FIELD: 'weatherKey',
      PROVIDER_BASE_URL: 'https://weather.invalid'
    }),
    leaseWaitAttempts: 0,
    ...overrides
  });
  const callsTo = (operation) => awsCalls.filter((call) => call.operation === operation);

  beforeEach(async () => {
    awsCalls = [];
    awsReplies = {
      GetItem: () => ({}),
      UpdateItem: () => ({}),
      GetSecretValue: () => ({ SecretString: '{"weatherKey":"key-from-secrets-manager"}' })
    };
    server = createServer((incoming, outgoing) => {
      let text = '';
      incoming.on('data', (chunk) => { text += chunk; });
      incoming.on('end', () => {
        const operation = incoming.headers['x-amz-target'].split('.')[1];
        const input = JSON.parse(text);
        awsCalls.push({ operation, input });
        const reply = awsReplies[operation](input);
        if (reply === NO_ANSWER) { timers.runEarliest(); return; }
        outgoing.writeHead(reply.__type ? 400 : 200, { 'Content-Type': 'application/x-amz-json-1.0' });
        outgoing.end(JSON.stringify(reply));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    // No real profile or credential is read, and the region is not one AWS serves.
    clearAwsEnv();
    Object.assign(process.env, {
      AWS_ENDPOINT_URL: `http://127.0.0.1:${server.address().port}`,
      AWS_REGION: 'nowhere',
      AWS_ACCESS_KEY_ID: 'test',
      AWS_SECRET_ACCESS_KEY: 'test',
      AWS_CONFIG_FILE: '/dev/null',
      AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
      AWS_EC2_METADATA_DISABLED: 'true'
    });

    providerUrls = [];
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      providerUrls.push(new URL(url));
      return Response.json(providerBody);
    });
  });

  afterEach(async () => {
    timers?.restore();
    timers = null;
    fetchSpy.mockRestore();
    clearAwsEnv();
    for (const [name, value] of Object.entries(originalEnv)) if (name.startsWith('AWS_')) process.env[name] = value;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  test('a cache miss calls the provider with the stored secret and writes the result to the table', async () => {
    const service = (await freshGetRuntime())(config());
    const result = await service(request, new MetricCollector());

    expect(result.statusCode).toBe(200);
    expect(result.body).toMatchObject({ weather: { main: { temp: 74.25 } }, cacheStatus: 'refreshed' });
    expect(callsTo('GetSecretValue').map((call) => call.input)).toEqual([{ SecretId: 'provider-secret' }]);
    expect(providerUrls).toHaveLength(1);
    expect(providerUrls[0].origin).toBe('https://weather.invalid');
    expect(providerUrls[0].searchParams.get('appid')).toBe('key-from-secrets-manager');

    const tables = awsCalls.filter((call) => call.operation !== 'GetSecretValue').map((call) => call.input.TableName);
    expect(new Set(tables)).toEqual(new Set(['weather-cache']));
    const written = callsTo('UpdateItem').at(-1).input;
    expect(written.Key).toEqual(callsTo('GetItem')[0].input.Key);
    expect(written.ExpressionAttributeValues[':payload'].M.weather.M.main).toEqual({ M: { temp: { N: '74.25' } } });
  });

  test('a fresh table item is served without reading the secret or calling the provider', async () => {
    awsReplies.GetItem = ({ Key }) => ({
      Item: {
        ...Key,
        payload: { M: { weather: { M: { main: { M: { temp: { N: '61.5' } } } } }, observedAt: { S: 'earlier' } } },
        negative: { BOOL: false },
        freshUntil: { N: String(Math.floor(Date.now() / 1000) + 600) }
      }
    });
    const result = await (await freshGetRuntime())(config())(request, new MetricCollector());
    expect(result.body).toMatchObject({ weather: { main: { temp: 61.5 } }, cacheStatus: 'fresh-hit' });
    expect(awsCalls.map((call) => call.operation)).toEqual(['GetItem']);
    expect(providerUrls).toEqual([]);
  });

  test('a failed condition reported by DynamoDB is contention, not a table error', async () => {
    awsReplies.UpdateItem = () => ({
      __type: 'com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException',
      message: 'The conditional request failed'
    });
    const metrics = new MetricCollector();
    const result = await (await freshGetRuntime())(config())(request, metrics);
    expect(result.statusCode).toBe(503);
    expect(metrics.values).toMatchObject({ CacheLeaseContended: 1 });
    expect(metrics.values).not.toHaveProperty('CacheLeaseError');
  });

  test('an inline API key wins over a configured secret, without contacting Secrets Manager', async () => {
    const service = (await freshGetRuntime())(config({ inlineApiKey: 'inline-key' }));
    expect((await service(request, new MetricCollector())).statusCode).toBe(200);
    expect(providerUrls[0].searchParams.get('appid')).toBe('inline-key');
    expect(callsTo('GetSecretValue')).toEqual([]);
  });

  test('a warm container reuses its runtime, so the secret is read once', async () => {
    const getRuntime = await freshGetRuntime();
    for (const lat of [10, 20]) {
      expect((await getRuntime(config())({ ...request, lat }, new MetricCollector())).statusCode).toBe(200);
    }
    expect(providerUrls).toHaveLength(2);
    expect(callsTo('GetSecretValue')).toHaveLength(1);
  });

  test('the configured response size limit reaches the provider client', async () => {
    const metrics = new MetricCollector();
    const service = (await freshGetRuntime())(config({ upstreamMaxBytes: 20 }));
    expect((await service(request, metrics)).statusCode).toBe(503);
    expect(metrics.values).toMatchObject({ UpstreamInvalidResponse: 1 });
  });

  // The test's own limit is below the 3 s the provider client falls back to.
  test('the configured timeout reaches the provider client', async () => {
    fetchSpy.mockImplementation((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const metrics = new MetricCollector();
    const service = (await freshGetRuntime())(config({ upstreamTimeoutMs: 10 }));
    expect((await service(request, metrics)).statusCode).toBe(503);
    expect(metrics.values).toMatchObject({ UpstreamTimeout: 1 });
  }, 2500);

  // Without an enforced timeout these never settle, so each fails on its own limit.
  describe('when AWS accepts a request and never answers', () => {
    // The Lambda and the extension both give up at 8 s; the rest is for the network and start-up.
    const ANSWER_WITHIN_MS = 7500;
    /** The first `count` calls are answered normally, every later one hangs. */
    const hangAfter = (count, reply) => {
      let calls = 0;
      return () => { calls += 1; return calls > count ? NO_ANSWER : reply; };
    };
    const slowProvider = (reply) => async () => {
      timers.elapsed += config().upstreamTimeoutMs;
      return reply();
    };
    const run = async () => {
      timers = controlledTimers();
      const metrics = new MetricCollector();
      const result = await (await freshGetRuntime())(config())(request, metrics);
      return { result, metrics: metrics.values };
    };

    test('one hung call is retried and the request still succeeds', async () => {
      let reads = 0;
      awsReplies.GetItem = () => { reads += 1; return reads === 1 ? NO_ANSWER : {}; };
      awsReplies.GetSecretValue = () => (
        callsTo('GetSecretValue').length === 1 ? NO_ANSWER : { SecretString: '{"weatherKey":"key"}' }
      );
      const { result, metrics } = await run();
      expect(result.statusCode).toBe(200);
      expect(metrics).not.toHaveProperty('CacheReadError');
      expect(providerUrls).toHaveLength(1);
    }, 2500);

    test.each([
      ['the table from the first read', () => {
        awsReplies.GetItem = () => NO_ANSWER;
      }, 503, { CacheReadError: 1 }],
      ['the table once the lease is held', () => {
        awsReplies.GetItem = hangAfter(1, {});
        awsReplies.UpdateItem = hangAfter(1, {});
      }, 503, { QuotaStoreError: 1, CacheLeaseReleaseError: 1 }],
      ['Secrets Manager, then the table', () => {
        awsReplies.GetSecretValue = () => NO_ANSWER;
        awsReplies.UpdateItem = hangAfter(2, {});
      }, 503, { CacheLeaseReleaseError: 1 }],
      ['the table after a provider that took its whole timeout to answer', () => {
        awsReplies.UpdateItem = hangAfter(2, {});
        fetchSpy.mockImplementation(slowProvider(() => Response.json(providerBody)));
      }, 200, { CacheWriteError: 1, CacheLeaseReleaseError: 1 }],
      ['the table after a provider that took its whole timeout to refuse', () => {
        awsReplies.UpdateItem = hangAfter(2, {});
        fetchSpy.mockImplementation(slowProvider(() => new Response('', { status: 429 })));
      }, 503, { ProviderCooldownWriteError: 1, CacheLeaseReleaseError: 1 }]
    ])('answers in time: %s', async (_label, hang, statusCode, expectedMetrics) => {
      hang();
      const { result, metrics } = await run();
      expect(result.statusCode).toBe(statusCode);
      expect(metrics).toMatchObject(expectedMetrics);
      expect(timers.elapsed).toBeLessThan(ANSWER_WITHIN_MS);
    }, 2500);
  });
});
