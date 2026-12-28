import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { handler as packagedHandler } from '../index.js';
import { createHandler, handler as defaultHandler } from '../src/handler.js';
import { CUSTOM_METRICS, RequestMetrics, recordUpstreamError } from '../src/metrics.js';
import { UpstreamError } from '../src/errors.js';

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
  test('the packaged entry point is the handler the template names', () => {
    expect(packagedHandler).toBe(defaultHandler);
    expect(typeof packagedHandler).toBe('function');
  });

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
    [304, 'SuccessfulResponse'],
    [429, 'ClientErrorResponse'],
    [503, 'ServerErrorResponse']
  ])('counts a %s service result as %s only', async (statusCode, metric) => {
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
    const { handler, state } = harness(async () => { serviceCalls += 1; });
    const result = await handler(event('', {
      requestContext: { http: { method: 'OPTIONS' } }
    }));
    expect(result.statusCode).toBe(204);
    expect(result.body).toBe('');
    expect(result.headers['Cache-Control']).toBe('public, max-age=86400');
    expect(state.runtimeBuilds).toBe(0);
    expect(serviceCalls).toBe(0);
  });

  test('passes the parsed request and only a validated gateway source address to the service', async () => {
    const seen = [];
    const { handler } = harness(async (request, _metrics, context) => {
      seen.push([request, context]);
      return { statusCode: 200, body: { weather: {} }, headers: {} };
    });

    await handler(event('lat=42.3319&lon=-83.0458'));
    await handler(event('lat=42.33&lon=-83.05', {
      requestContext: { http: { method: 'GET', sourceIp: 'not-an-ip' } }
    }));
    await handler(event('lat=42.33&lon=-83.05', {
      requestContext: { http: { method: 'GET', sourceIp: '2001:db8::1' } }
    }));
    await handler(event('lat=42.33&lon=-83.05', { requestContext: { http: { method: 'GET' } } }));

    expect(seen[0][0]).toEqual({ route: 'Weather', kind: 'weather', lat: 42.33, lon: -83.05 });
    expect(seen.map(([, context]) => context)).toEqual([
      { clientIp: '203.0.113.10' }, { clientIp: null }, { clientIp: '2001:db8::1' }, { clientIp: null }
    ]);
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
    expect(() => metrics.add('UpstreamLatency', -1)).toThrow();
    expect(() => metrics.add('UpstreamLatency', Number.NaN)).toThrow();
  });

  test.each([
    [new UpstreamError('rate_limited', 429), 'UpstreamResponse429'],
    [new UpstreamError('server_error', 502), 'UpstreamResponse5xx'],
    [new UpstreamError('timeout'), 'UpstreamTimeout'],
    [new UpstreamError('network_error'), 'UpstreamNetworkError'],
    [new UpstreamError('invalid_response'), 'UpstreamInvalidResponse'],
    [new UpstreamError('configuration'), 'UpstreamConfigurationError'],
    [new UpstreamError('client_error', 404), 'UpstreamResponse4xx'],
    [new UpstreamError('client_error', 401), 'UpstreamAuthDenied'],
    [new UpstreamError('client_error', 403), 'UpstreamAuthDenied'],
    [new Error('unexpected'), 'UpstreamUnknownError']
  ])('records %s as %s', (error, metric) => {
    const values = {};
    recordUpstreamError({ add: (name) => { values[name] = (values[name] ?? 0) + 1; } }, error);
    expect(values).toEqual({ [metric]: 1 });
  });

  // An alarm or status query on a name the code stops publishing goes quiet, not red.
  test('every metric an alarm, the dashboard or the status script reads is published', () => {
    const infra = join(import.meta.dir, '..', 'infra');
    const template = readFileSync(join(infra, 'template.yaml'), 'utf8');
    const queries = JSON.parse(readFileSync(join(infra, 'backend-metric-queries.json'), 'utf8'));

    const alarmMetrics = [...template.matchAll(/Namespace: StarWarsWeather\/Backend\s+MetricName: (\w+)/g)]
      .map((match) => match[1]);
    const dashboardMetrics = [...template.matchAll(/"\$\{MetricNamespace\}", "(\w+)"/g)].map((match) => match[1]);
    const queryMetrics = queries.map((query) => query.MetricStat.Metric.MetricName);

    expect(alarmMetrics.sort()).toEqual(['ProviderBudgetRefused', 'UpstreamAuthDenied', 'UpstreamResponse429']);
    expect(dashboardMetrics.length).toBeGreaterThan(0);
    expect(queryMetrics.length).toBeGreaterThan(0);
    const unpublished = [...new Set([...alarmMetrics, ...dashboardMetrics, ...queryMetrics])]
      .filter((name) => !CUSTOM_METRICS.has(name));
    expect(unpublished).toEqual([]);
    expect(queries.every((query) => query.MetricStat.Metric.Namespace === 'StarWarsWeather/Backend')).toBe(true);
  });
});
