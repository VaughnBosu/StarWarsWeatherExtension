import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createHandler } from '../src/handler.js';
import { RequestMetrics, recordUpstreamError } from '../src/metrics.js';
import { UpstreamError } from '../src/errors.js';
import { weatherPayload } from './helpers.js';

const config = { namespace: 'Test/Backend' };
const event = (query, overrides = {}) => ({
  rawPath: '/v1/weather',
  rawQueryString: query,
  requestContext: { http: { method: 'GET', sourceIp: '203.0.113.10' } },
  ...overrides
});

function harness(service, { configProvider = () => config } = {}) {
  const logs = [];
  const state = { runtimeBuilds: 0 };
  const handler = createHandler({
    configProvider,
    serviceProvider: async () => { state.runtimeBuilds += 1; return service; },
    metricsFactory: (options) => new RequestMetrics({ ...options, logger: (line) => logs.push(line), now: () => 1234 })
  });
  return { handler, logs, state };
}

describe('Lambda handler', () => {
  test('returns the service result with the base headers and one EMF document', async () => {
    const { handler, logs } = harness(async (_request, metrics) => {
      metrics.add('CacheFreshHit');
      return {
        statusCode: 200,
        body: { weather: { main: { temp: 72 } } },
        headers: { 'Cache-Control': 'public, s-maxage=1', 'Retry-After': '7' }
      };
    });
    const result = await handler(event('lat=42.33&lon=-83.05'));

    expect(result).toEqual({
      statusCode: 200,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Content-Type': 'application/json; charset=utf-8',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'public, s-maxage=1',
        'Retry-After': '7'
      },
      body: JSON.stringify({ weather: { main: { temp: 72 } } }),
      isBase64Encoded: false
    });
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0])).toEqual({
      _aws: {
        Timestamp: 1234,
        CloudWatchMetrics: [{
          Namespace: 'Test/Backend',
          Dimensions: [['Service']],
          Metrics: [{ Name: 'BackendRequest', Unit: 'Count' }, { Name: 'CacheFreshHit', Unit: 'Count' }]
        }]
      },
      Service: 'WeatherApi',
      Route: 'Weather',
      BackendRequest: 1,
      AcceptedRequest: 1,
      CacheFreshHit: 1,
      SuccessfulResponse: 1
    });
  });

  test.each([
    [200, 'SuccessfulResponse'],
    [429, 'ClientErrorResponse'],
    [503, 'ServerErrorResponse']
  ])('counts a %p service result as %s only', async (statusCode, metric) => {
    const { handler, logs } = harness(async () => ({ statusCode, body: { code: 'x' }, headers: {} }));
    expect((await handler(event('lat=42.33&lon=-83.05'))).statusCode).toBe(statusCode);
    const emf = JSON.parse(logs[0]);
    const outcomes = ['SuccessfulResponse', 'ClientErrorResponse', 'ServerErrorResponse']
      .filter((name) => emf[name] !== undefined);
    expect(outcomes).toEqual([metric]);
  });

  test('invalid requests are counted as backend denials and logs contain no request data', async () => {
    const sensitiveQuery = 'lat=42.33123456&lon=-83.05123456&private=secret-city';
    const { handler, logs, state } = harness(() => { throw new Error('service must not run'); });
    const result = await handler(event(sensitiveQuery));
    const emf = JSON.parse(logs[0]);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toEqual({ code: 'invalid_request' });
    expect(result.headers['Cache-Control']).toBe('private, no-store');
    expect(emf).toMatchObject({ BackendRequest: 1, BackendRejectedRequest: 1, ClientErrorResponse: 1 });
    expect(emf.AcceptedRequest).toBeUndefined();
    expect(state.runtimeBuilds).toBe(0);
    expect(logs[0]).not.toContain('42.33');
    expect(logs[0]).not.toContain('secret-city');
    expect(logs[0]).not.toContain('203.0.113.10');
  });

  test('a refused method carries its Allow header through to the response', async () => {
    const { handler } = harness(async () => ({ statusCode: 200, body: {}, headers: {} }));
    const result = await handler(event('', { requestContext: { http: { method: 'POST' } } }));
    expect(result.statusCode).toBe(405);
    expect(result.headers.Allow).toBe('GET, OPTIONS');
    expect(JSON.parse(result.body)).toEqual({ code: 'method_not_allowed' });
  });

  test('unexpected failures return a sanitized error and still emit metrics', async () => {
    const { handler, logs } = harness(async () => { throw new Error('coordinates 42.33 and provider key abc'); });
    const result = await handler(event('lat=42.33&lon=-83.05'));
    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body)).toEqual({ code: 'internal_error' });
    expect(result.headers['Cache-Control']).toBe('private, no-store');
    expect(logs[0]).not.toContain('provider key');
    expect(JSON.parse(logs[0])).toMatchObject({ UnhandledError: 1, ServerErrorResponse: 1 });
  });

  // A debugging console call would put coordinates and addresses in CloudWatch.
  test('a refused and a crashed request print only their metric document', async () => {
    const printed = [];
    const spies = ['log', 'info', 'warn', 'error', 'debug'].map((method) =>
      spyOn(console, method).mockImplementation((...parts) => { printed.push(parts); }));
    try {
      const handler = createHandler({
        configProvider: () => config,
        serviceProvider: async () => { throw new Error('coordinates 42.33'); }
      });
      expect((await handler(event('lat=42.33&lon=-83.05&debug=1'))).statusCode).toBe(400);
      expect((await handler(event('lat=42.33&lon=-83.05'))).statusCode).toBe(500);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
    expect(printed.map((parts) => parts.length)).toEqual([1, 1]);
    expect(printed.map(([line]) => JSON.parse(line))).toEqual([
      expect.objectContaining({ Route: 'Weather', BackendRejectedRequest: 1 }),
      expect.objectContaining({ Route: 'Weather', UnhandledError: 1 })
    ]);
    expect(JSON.stringify(printed)).not.toMatch(/42\.33|203\.0\.113/);
  });

  test('a broken configuration answers 500 and is counted, without building the runtime', async () => {
    const { handler, logs, state } = harness(async () => ({ statusCode: 200, body: {}, headers: {} }), {
      configProvider: () => { throw new Error('CACHE_TABLE_NAME is required'); }
    });
    const result = await handler(event('lat=42.33&lon=-83.05'));

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body)).toEqual({ code: 'internal_error' });
    expect(result.body).not.toContain('CACHE_TABLE_NAME');
    expect(JSON.parse(logs[0])).toMatchObject({
      Route: 'Weather', BackendRequest: 1, ConfigurationError: 1, ServerErrorResponse: 1
    });
    expect(state.runtimeBuilds).toBe(0);
  });

  test('a logging failure does not change the response', async () => {
    const handler = createHandler({
      configProvider: () => config,
      serviceProvider: async () => async () => ({ statusCode: 200, body: { ok: true }, headers: {} }),
      metricsFactory: (options) => new RequestMetrics({ ...options, logger: () => { throw new Error('stdout closed'); } })
    });
    expect((await handler(event('lat=42.33&lon=-83.05'))).statusCode).toBe(200);
  });

  test('handles preflight without constructing the backend runtime', async () => {
    let serviceCalls = 0;
    const { handler, logs, state } = harness(async () => { serviceCalls += 1; });
    const result = await handler(event('', {
      requestContext: { http: { method: 'OPTIONS' } }
    }));
    expect(result.statusCode).toBe(204);
    expect(result.body).toBe('');
    expect(result.headers['Cache-Control']).toBe('public, max-age=86400');
    expect(state.runtimeBuilds).toBe(0);
    expect(serviceCalls).toBe(0);
    expect(JSON.parse(logs[0])).toMatchObject({ BackendRequest: 1, SuccessfulResponse: 1 });
  });

  test('passes the parsed request and only a validated gateway source address to the service', async () => {
    const seen = [];
    const { handler } = harness(async (request, _metrics, context) => {
      seen.push([request, context]);
      return { statusCode: 200, body: { weather: {} }, headers: {} };
    });

    // a caller can send any X-Forwarded-For, so trusting it would let one address dodge the limiter
    await handler(event('lat=42.3319&lon=-83.0458', { headers: { 'x-forwarded-for': '198.51.100.7' } }));
    await handler(event('lat=42.33&lon=-83.05', {
      requestContext: { http: { method: 'GET', sourceIp: 'not-an-ip' } }
    }));
    await handler(event('lat=42.33&lon=-83.05', {
      requestContext: { http: { method: 'GET', sourceIp: '2001:db8::1' } }
    }));
    await handler(event('lat=42.33&lon=-83.05', { requestContext: { http: { method: 'GET' } } }));

    expect(seen[0][0]).toEqual({ kind: 'weather', lat: 42.33, lon: -83.05 });
    expect(seen.map(([, context]) => context)).toEqual([
      { clientIp: '203.0.113.10' }, { clientIp: null }, { clientIp: '2001:db8::1' }, { clientIp: null }
    ]);
  });
});

// Everything above injects its collaborators; this is the handler as Lambda runs it, with
// only the DynamoDB call replaced.
describe('default wiring', () => {
  const realEnv = { ...process.env };
  let log;
  let send;
  let handler;
  let importCount = 0;

  beforeEach(async () => {
    log = spyOn(console, 'log').mockImplementation(() => {});
    send = spyOn(DynamoDBDocumentClient.prototype, 'send').mockImplementation(async () => ({
      Item: { payload: weatherPayload, freshUntil: Math.floor(Date.now() / 1000) + 600 }
    }));
    // a fresh copy each time, since the module keeps the first configuration it reads
    importCount += 1;
    ({ handler } = await import(`../src/handler.js?wiring=${importCount}`));
  });

  afterEach(() => {
    log.mockRestore();
    send.mockRestore();
    for (const name of ['CACHE_TABLE_NAME', 'PROVIDER_API_KEY', 'METRIC_NAMESPACE']) {
      if (realEnv[name] === undefined) delete process.env[name]; else process.env[name] = realEnv[name];
    }
  });

  test('answers from the cache table and prints one metric document under the configured namespace', async () => {
    Object.assign(process.env, {
      CACHE_TABLE_NAME: 'cache-table', PROVIDER_API_KEY: 'test-key', METRIC_NAMESPACE: 'Test/Wiring'
    });
    const before = Date.now();
    const result = await handler(event('lat=42.3319&lon=-83.0458'));

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({ weather: weatherPayload.weather, cacheStatus: 'fresh-hit' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].input.Key).toEqual({ pk: 'WX#42.33#-83.05' });

    expect(log).toHaveBeenCalledTimes(1);
    const emf = JSON.parse(log.mock.calls[0][0]);
    expect(emf).toMatchObject({ Route: 'Weather', BackendRequest: 1, CacheFreshHit: 1, SuccessfulResponse: 1 });
    expect(emf._aws.CloudWatchMetrics[0].Namespace).toBe('Test/Wiring');
    // CloudWatch drops a document whose timestamp is not current epoch milliseconds
    expect(emf._aws.Timestamp).toBeGreaterThanOrEqual(before);
    expect(emf._aws.Timestamp).toBeLessThanOrEqual(Date.now());
  });

  test('a missing setting answers 500 and touches no AWS service', async () => {
    delete process.env.CACHE_TABLE_NAME;
    const result = await handler(event('lat=42.33&lon=-83.05'));

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ ConfigurationError: 1 });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('EMF telemetry', () => {
  test('limits billed custom metrics while retaining exact structured fields', () => {
    const logs = [];
    const metrics = new RequestMetrics({ logger: (line) => logs.push(line), now: () => 1 });
    metrics.add('UpstreamAttempt');
    metrics.add('UpstreamAttempt');
    metrics.add('UpstreamLatency', 23);
    metrics.emit();
    const document = JSON.parse(logs[0]);
    expect(document._aws.CloudWatchMetrics[0]).toEqual({
      Namespace: 'StarWarsWeather/Backend',
      Dimensions: [['Service']],
      Metrics: [{ Name: 'UpstreamAttempt', Unit: 'Count' }]
    });
    expect(document.UpstreamAttempt).toBe(2);
    expect(document.UpstreamLatency).toBe(23);
  });

  test('emits nothing for a request that recorded nothing, and refuses bad values', () => {
    const logs = [];
    const metrics = new RequestMetrics({ logger: (line) => logs.push(line) });
    metrics.emit();
    expect(logs).toEqual([]);
    expect(() => metrics.add('UpstreamLatency', -1)).toThrow('finite and non-negative');
    expect(() => metrics.add('UpstreamLatency', Number.NaN)).toThrow('finite and non-negative');
  });

  // The service adds the latency right after a success; a throw there would discard the answer.
  test('accepts a zero, as a provider answer within one millisecond records', () => {
    const logs = [];
    const metrics = new RequestMetrics({ logger: (line) => logs.push(line) });
    metrics.add('UpstreamLatency', 0);
    metrics.emit();
    expect(JSON.parse(logs[0]).UpstreamLatency).toBe(0);
  });

  test.each([
    ['rate_limited', 429, 'UpstreamResponse429'],
    ['server_error', 502, 'UpstreamResponse5xx'],
    ['timeout', null, 'UpstreamTimeout'],
    ['network_error', null, 'UpstreamNetworkError'],
    ['invalid_response', null, 'UpstreamInvalidResponse'],
    ['configuration', null, 'UpstreamConfigurationError'],
    ['client_error', 404, 'UpstreamResponse4xx'],
    ['client_error', 401, 'UpstreamAuthDenied'],
    ['client_error', 403, 'UpstreamAuthDenied'],
    ['an unclassified error', null, 'UpstreamUnknownError']
  ])('records %s (status %p) as %s', (kind, status, metric) => {
    const error = metric === 'UpstreamUnknownError' ? new Error(kind) : new UpstreamError(kind, status);
    const values = {};
    recordUpstreamError({ add: (name) => { values[name] = (values[name] ?? 0) + 1; } }, error);
    expect(values).toEqual({ [metric]: 1 });
  });
});
