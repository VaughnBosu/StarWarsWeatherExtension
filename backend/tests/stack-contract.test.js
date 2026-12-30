import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as documentModule from '@aws-sdk/lib-dynamodb';
import { getReverseLocation, getWeather, searchLocations } from '../../src/backend-client.js';
import { loadConfig } from '../src/config.js';
import { DynamoStore } from '../src/dynamo-store.js';
import { UpstreamError } from '../src/errors.js';
import { createHandler } from '../src/handler.js';
import { CUSTOM_METRICS, RequestMetrics } from '../src/metrics.js';
import { ProviderClient } from '../src/provider.js';
import { createWeatherService } from '../src/service.js';
import { MemoryStore } from './helpers.js';

const backend = join(import.meta.dir, '..');
const read = (...path) => readFileSync(join(backend, ...path), 'utf8');

// Bun drops the CloudFormation tags, so `!Ref X` reads as 'X' and `!Sub '${X}'` as '${X}'.
const { Parameters, Resources } = Bun.YAML.parse(read('infra', 'template.yaml'));
const resourcesOf = (type) => Object.values(Resources).filter((resource) => resource.Type === type);
const lambda = Resources.BackendFunction.Properties;

/** The Lambda environment the stack creates, with parameters at their defaults unless given. */
function deployedEnvironment(parameters = {}) {
  const parameter = (name) => parameters[name] ?? Parameters[name]?.Default ?? name;
  return Object.fromEntries(Object.entries(lambda.Environment.Variables).map(([name, value]) => [
    name,
    parameter(value.replace(/\$\{(\w+)\}/g, (_match, reference) => parameter(reference)))
  ]));
}
const PEPPER = { ClientRatePepper: 'p'.repeat(32) };

describe('the stack and the runtime configuration', () => {
  test('the function handler setting names an export of the packaged entry file', async () => {
    const [file, name] = lambda.Handler.split('.');
    const entry = await import(join(backend, `${file}.js`));
    expect(entry[name]).toBeInstanceOf(Function);
  });

  test('every variable the stack sets is one the backend reads', () => {
    const environment = deployedEnvironment(PEPPER);
    const wasRead = new Set();
    loadConfig(new Proxy(environment, {
      get(target, name) {
        wasRead.add(name);
        return target[name];
      }
    }));
    expect(Object.keys(environment).filter((name) => !wasRead.has(name))).toEqual([]);
  });

  test('each stack limit reaches its own setting', () => {
    expect(loadConfig(deployedEnvironment({
      ...PEPPER,
      ProviderMinuteLimit: '31',
      ProviderDailyLimit: '32',
      ProviderMonthlyLimit: '33',
      ClientUpstreamLimit: '34',
      ClientUpstreamWindowSeconds: '95',
      ClientUpstreamDailyLimit: '36'
    }))).toMatchObject({
      quotaLimits: { minute: 31, day: 32, month: 33 },
      clientUpstreamLimit: 34,
      clientUpstreamWindowSeconds: 95,
      clientUpstreamDailyLimit: 36,
      clientRatePepper: PEPPER.ClientRatePepper
    });
  });

  // A value CloudFormation lets through but config.js refuses turns every request into a 500.
  test.each([
    'ProviderMinuteLimit', 'ProviderDailyLimit', 'ProviderMonthlyLimit',
    'ClientUpstreamLimit', 'ClientUpstreamWindowSeconds', 'ClientUpstreamDailyLimit'
  ])('every %s the template allows is one the backend accepts', (name) => {
    const allowed = new RegExp(Parameters[name].AllowedPattern);
    const edges = [0, 1, 59, 60, 99, 100, 999, 1000, 3600, 3601, 9999, 10000, 10001, 99999, 100000, 100001, 9999999999];
    const accepted = [...edges.map(String), '', '-1', '1.5', '60.0', '1e3'].filter((value) => allowed.test(value));

    expect(accepted).toContain('100');
    for (const value of accepted) {
      expect(() => loadConfig(deployedEnvironment({ ...PEPPER, [name]: value }))).not.toThrow();
    }
  });

  test('the shortest rate pepper the template allows is accepted', () => {
    const ClientRatePepper = 'p'.repeat(Parameters.ClientRatePepper.MinLength);
    expect(loadConfig(deployedEnvironment({ ClientRatePepper })).clientRatePepper).toBe(ClientRatePepper);
  });

  test('the gateway may invoke the function on every route, in the event format it parses', () => {
    // parseRequest reads requestContext.http, which only format 2.0 has
    expect(Resources.HttpApiIntegration.Properties.PayloadFormatVersion).toBe('2.0');

    const [, allowed] = Resources.HttpApiInvokePermission.Properties.SourceArn.split('${HttpApi}/');
    const permitted = new RegExp(`^${allowed.replaceAll('*', '.*')}$`);
    const routes = resourcesOf('AWS::ApiGatewayV2::Route').map(({ Properties }) => Properties.RouteKey.replace(' ', ''));
    expect(routes.length).toBeGreaterThan(0);
    expect(routes.filter((route) => !permitted.test(`stage/${route}`))).toEqual([]);
  });

  test('table calls stay within the function role and use the key and expiry attributes of the table', async () => {
    const sent = [];
    const store = new DynamoStore({
      tableName: 'cache',
      commands: documentModule,
      client: { send: async (command) => { sent.push(command); return {}; } }
    });
    const provider = { reverse: async () => ({ name: 'Detroit' }) };
    const service = createWeatherService({ store, provider, config: loadConfig(deployedEnvironment(PEPPER)) });
    const lookUp = () => service({ kind: 'reverse', lat: 42.33, lon: -83.05 }, { add() {} }, { clientIp: '203.0.113.10' });
    expect((await lookUp()).statusCode).toBe(200);
    // a provider 429 adds the lease release and the cooldown write
    provider.reverse = async () => { throw new UpstreamError('rate_limited', 429); };
    expect((await lookUp()).statusCode).toBe(503);

    const statements = Resources.BackendExecutionRole.Properties.Policies.flatMap((policy) => policy.PolicyDocument.Statement);
    const granted = statements.flatMap(({ Action }) => Action);
    const used = [...new Set(sent.map((command) => `dynamodb:${command.constructor.name.replace('Command', 'Item')}`))];
    expect(used).toContain('dynamodb:UpdateItem');
    expect(used.filter((action) => !granted.includes(action))).toEqual([]);

    const { KeySchema, TimeToLiveSpecification } = Resources.CacheTable.Properties;
    const keyNames = KeySchema.map(({ AttributeName }) => AttributeName);
    for (const { input } of sent) expect(Object.keys(input.Key)).toEqual(keyNames);

    // Without the expiry attribute, address fingerprints and cached places would be kept for ever.
    expect(TimeToLiveSpecification.Enabled).toBe(true);
    const stored = sent.map(({ input }) => input).filter(({ Key, UpdateExpression }) =>
      UpdateExpression?.startsWith('SET') && Key.pk !== 'CONTROL#PROVIDER_QUOTA');
    expect(stored.some(({ Key }) => Key.pk.startsWith('CONTROL#CLIENT_UPSTREAM#'))).toBe(true);
    expect(stored.some(({ Key }) => Key.pk.startsWith('REV#'))).toBe(true);
    for (const input of stored) {
      expect(Object.values(input.ExpressionAttributeNames)).toContain(TimeToLiveSpecification.AttributeName);
    }
  });

  // PRIVACY.md: no coordinates or searches in the logs, which are kept for up to 30 days.
  test('the gateway access log records no address, browser or URL, and logs expire within 30 days', () => {
    const { Format } = Resources.HttpApiStage.Properties.AccessLogSettings;
    const recorded = [...Format.matchAll(/\$context\.([\w.]+)/g)].map((match) => match[1]);
    expect(recorded).toContain('status');
    expect(recorded.filter((name) => /^(identity|path|authorizer)\b/.test(name))).toEqual([]);

    const retention = resourcesOf('AWS::Logs::LogGroup').map(({ Properties }) => Properties.RetentionInDays ?? Infinity);
    expect(retention.length).toBeGreaterThan(0);
    expect(Math.max(...retention)).toBeLessThanOrEqual(30);
  });
});

// The extension's real client talking to the real handler and service through the routes and
// CORS rules of the template. Only the provider's network and the DynamoDB table are fakes.
describe('the extension client against the deployed API', () => {
  const START = Date.parse('2026-08-29T16:10:00Z');
  const detroit = { name: 'Detroit', state: 'Michigan', country: 'US', lat: 42.3316, lon: -83.0466 };
  const currentWeather = {
    dt: START / 1000 - 300,
    main: { temp: 74.25, humidity: 61 },
    weather: [{ main: 'Clear', description: 'clear sky' }],
    wind: { speed: 5.5 },
    sys: { sunrise: 1787990000, sunset: 1788039000, country: 'US' },
    timezone: -14400,
    name: 'Detroit'
  };
  const realFetch = globalThis.fetch;
  const realBaseUrl = globalThis.BACKEND_BASE_URL;
  let store;
  let now;
  let provider;
  let gatewayQueries;
  let providerQueries;

  beforeEach(() => {
    store = new MemoryStore();
    now = START;
    provider = () => Response.json([]);
    gatewayQueries = [];
    providerQueries = [];
    const config = loadConfig(deployedEnvironment(PEPPER));
    const service = createWeatherService({
      store,
      config,
      now: () => now,
      provider: new ProviderClient({
        baseUrl: config.providerBaseUrl,
        apiKeyProvider: async () => 'provider-key',
        now: () => now,
        fetchImpl: async (url) => {
          providerQueries.push(Object.fromEntries(url.searchParams));
          return provider();
        }
      })
    });
    const handler = createHandler({
      configProvider: () => config,
      serviceProvider: () => service,
      metricsFactory: (options) => new RequestMetrics({ ...options, logger: () => {} })
    });
    const routes = resourcesOf('AWS::ApiGatewayV2::Route').map((route) => route.Properties.RouteKey);
    // The extension has no host permission, so the browser holds its pages to the CORS rules.
    const cors = Resources.HttpApi.Properties.CorsConfiguration;
    const sendable = ['accept', 'accept-language', 'content-language', ...cors.AllowHeaders];
    const readable = ['cache-control', 'content-type', ...cors.ExposeHeaders];

    globalThis.BACKEND_BASE_URL = 'https://api.example.test';
    globalThis.fetch = async (input, { method, headers }) => {
      if (Object.keys(headers).some((name) => !sendable.includes(name.toLowerCase()))) throw new TypeError('Failed to fetch');
      const { pathname, search } = new URL(input);
      if (!routes.includes(`${method} ${pathname}`)) return Response.json({ message: 'Not Found' }, { status: 404 });
      gatewayQueries.push(search.slice(1));
      const result = await handler({
        rawPath: pathname,
        rawQueryString: search.slice(1),
        requestContext: { http: { method, sourceIp: '203.0.113.10' } }
      });
      return new Response(result.body, {
        status: result.statusCode,
        headers: Object.entries(result.headers).filter(([name]) => readable.includes(name.toLowerCase()))
      });
    };
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
    if (realBaseUrl === undefined) delete globalThis.BACKEND_BASE_URL; else globalThis.BACKEND_BASE_URL = realBaseUrl;
  });

  test('a new tab gets weather for the rounded cell, then the stale reading once the provider fails', async () => {
    provider = () => Response.json(currentWeather);
    expect(await getWeather(42.3319, -83.0458)).toEqual({
      weather: {
        main: { temp: 74.25, humidity: 61 },
        weather: [{ main: 'Clear', description: 'clear sky' }],
        wind: { speed: 5.5 },
        sys: { sunrise: 1787990000, sunset: 1788039000, country: 'US' },
        timezone: -14400,
        name: 'Detroit'
      },
      observedAt: '2026-08-29T16:05:00.000Z',
      stale: false,
      location: { name: 'Detroit', state: '', country: 'US' }
    });
    // the precise position never leaves the browser
    expect(gatewayQueries).toEqual(['lat=42.33&lon=-83.05']);
    expect(providerQueries).toEqual([{ lat: '42.33', lon: '-83.05', units: 'imperial', appid: 'provider-key' }]);

    now += 21 * 60 * 1000;
    provider = () => new Response('', { status: 502 });
    expect(await getWeather(42.3319, -83.0458)).toMatchObject({
      weather: { main: { temp: 74.25 } }, observedAt: '2026-08-29T16:05:00.000Z', stale: true
    });
  });

  test('a position is named on the rounded grid, and one with no place comes back as null', async () => {
    provider = () => Response.json([detroit]);
    expect(await getReverseLocation(42.3319, -83.0458)).toEqual(detroit);
    expect(gatewayQueries).toEqual(['lat=42.33&lon=-83.05']);

    provider = () => Response.json([]);
    expect(await getReverseLocation(0, -140)).toBeNull();
  });

  test.each([
    ['  São   Paulo ', 'São Paulo'],
    ['A&W + Sons', 'A&W + Sons'],
    ['10001, US', '10001, US'],
    ['台北', '台北'],
    ['بندر‌عباس', 'بندر‌عباس']
  ])('a typed search for "%s" reaches the provider intact and returns its places', async (typed, asked) => {
    provider = () => Response.json([detroit]);
    expect(await searchLocations(typed)).toEqual([detroit]);
    expect(providerQueries).toEqual([{ q: asked, limit: '5', appid: 'provider-key' }]);
  });

  test('a search that matches nothing is an empty list, not an error', async () => {
    expect(await searchLocations('Mos Eisley')).toEqual([]);
    expect(providerQueries).toHaveLength(1);
  });

  // Tabs back off for exactly the Retry-After they can read, so it must survive CORS.
  test.each([
    ['the provider budget is spent', { reservation: { allowed: false, deniedWindow: 'day' } }, 503, 300],
    ['one address asked too often', { clientReservation: { allowed: false, retryAfterSeconds: 120 } }, 429, 120]
  ])('when %s the client learns how long to wait', async (_label, refusal, status, retryAfterSeconds) => {
    Object.assign(store, refusal);
    await expect(getWeather(42.33, -83.05)).rejects.toMatchObject({
      code: 'http_error', status, retryable: true, retryAfterSeconds
    });
    expect(providerQueries).toEqual([]);
  });
});

// An alarm, graph or status query on a name the code stops publishing goes quiet, not red.
describe('monitoring', () => {
  const namespace = deployedEnvironment().METRIC_NAMESPACE;
  const [dashboardJson, substitutions] = Resources.HttpApiOperationsDashboard.Properties.DashboardBody;
  const { widgets } = JSON.parse(dashboardJson.replace(/\$\{(\w+)\}/g, (_match, name) => substitutions[name]));

  /** Every [namespace, metric, dimension name, dimension value] the dashboard graphs. */
  const dashboardMetrics = widgets.flatMap(({ properties }) => {
    let previous = [];
    return (properties.metrics ?? []).filter((row) => typeof row[0] === 'string').map((row) => {
      // "." repeats the value above it
      previous = row.filter((part) => typeof part === 'string')
        .map((part, index) => (part === '.' ? previous[index] : part));
      return previous;
    });
  });
  const metricRow = ({ Namespace, MetricName, Dimensions }) =>
    [Namespace, MetricName, ...Dimensions.flatMap(({ Name, Value }) => [Name, Value])];
  const isBackendMetric = ([rowNamespace]) => !rowNamespace.startsWith('AWS/');

  // Names the code records; CUSTOM_METRICS alone would still list one nothing adds any more.
  const recordingCode = [
    read('src', 'handler.js'), read('src', 'service.js'), read('src', 'metrics.js').split('export class')[1]
  ].join('\n');
  const isRecorded = (name) => recordingCode.includes(`'${name}'`);

  test.each([
    ['the alarms', resourcesOf('AWS::CloudWatch::Alarm')
      .filter(({ Properties }) => Properties.MetricName).map(({ Properties }) => metricRow(Properties))],
    ['the dashboard', dashboardMetrics],
    ['the status script', JSON.parse(read('infra', 'backend-metric-queries.json'))
      .map(({ MetricStat }) => metricRow(MetricStat.Metric))]
  ])('every backend metric in %s is published under that namespace, name and dimension', (_label, rows) => {
    let document;
    const metrics = new RequestMetrics({ namespace, logger: (line) => { document = JSON.parse(line); } });
    for (const name of CUSTOM_METRICS) if (isRecorded(name)) metrics.add(name);
    metrics.emit();
    const [{ Namespace, Dimensions: [dimensions], Metrics }] = document._aws.CloudWatchMetrics;
    const published = Metrics.map(({ Name }) =>
      [Namespace, Name, ...dimensions.flatMap((dimension) => [dimension, document[dimension]])].join(' '));

    const wanted = rows.filter(isBackendMetric).map((row) => row.join(' '));
    expect(wanted.length).toBeGreaterThan(0);
    expect(wanted.filter((row) => !published.includes(row))).toEqual([]);
  });

  test('an alarm watches provider refusals, a rejected key and the spent budget', () => {
    const watched = resourcesOf('AWS::CloudWatch::Alarm').map(({ Properties }) => Properties.MetricName);
    expect(watched).toEqual(expect.arrayContaining(['UpstreamResponse429', 'UpstreamAuthDenied', 'ProviderBudgetRefused']));
  });

  test.each([
    ['dashboard', widgets.map(({ properties }) => properties.query ?? '').find((query) => query.includes('BackendRequest'))],
    ['status script', read('scripts', 'backend-status.sh').match(/client_query='([^']+)'/)?.[1]]
  ])('every field the %s log query reads is one the code writes', (_label, query) => {
    const fields = query.match(/fields ([^|]+)/)[1].split(',').map((field) => field.trim());
    const summed = [...query.matchAll(/sum\((\w+)\)/g)].map((match) => match[1]);
    expect(summed).toContain('BackendRequest');
    expect([...fields, ...summed].filter((name) => name !== 'Route' && !isRecorded(name))).toEqual([]);
  });
});
