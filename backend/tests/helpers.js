import { DynamoStore } from '../src/dynamo-store.js';

export const baseConfig = Object.freeze({
  weatherFreshSeconds: 1200,
  weatherStaleSeconds: 21600,
  placePositiveSeconds: 2592000,
  placeNegativeSeconds: 86400,
  leaseSeconds: 5,
  leaseWaitMs: 1,
  leaseWaitAttempts: 2,
  quotaLimits: { minute: 48, burst: 6, day: 25000, month: 800000 },
  providerCooldownSeconds: 60,
  clientUpstreamLimit: 0,
  clientUpstreamWindowSeconds: 300,
  clientUpstreamDailyLimit: 0,
  clientRatePepper: null
});

/** baseConfig with the per-address limiter switched on. */
export const limiterConfig = (overrides = {}) => ({
  ...baseConfig,
  clientUpstreamLimit: 60,
  clientUpstreamWindowSeconds: 300,
  clientRatePepper: '0123456789abcdef0123456789abcdef',
  ...overrides
});

export class MetricCollector {
  constructor() {
    this.values = {};
  }

  add(name, value = 1) {
    this.values[name] = (this.values[name] ?? 0) + value;
  }
}

class GetCommand { constructor(input) { this.input = input; } }
class UpdateCommand { constructor(input) { this.input = input; } }

/**
 * An in-memory DynamoDB table that evaluates the expressions it is sent, so a wrong
 * condition or a misspelled placeholder fails here as it would in AWS. Anything the
 * adapter does not use today is a syntax or reference error rather than a silent pass.
 */
class MemoryTable {
  constructor() {
    this.items = new Map();
  }

  async send(command) {
    const { Key, ...input } = command.input;
    const item = this.items.get(Key.pk);
    if (command instanceof GetCommand) return item ? { Item: structuredClone(item) } : {};

    const used = new Set();
    const lookup = (source, placeholder) => {
      if (source?.[placeholder] === undefined) throw new Error(`ValidationException: ${placeholder} is not defined`);
      used.add(placeholder);
      return source[placeholder];
    };
    const name = (placeholder) => lookup(input.ExpressionAttributeNames, placeholder);
    const value = (placeholder) => structuredClone(lookup(input.ExpressionAttributeValues, placeholder));

    // Both halves are resolved before either is applied, as DynamoDB validates first.
    const next = { ...item, pk: Key.pk };
    for (const [, action, body] of input.UpdateExpression.matchAll(/\b(SET|ADD|REMOVE)\b(.*?)(?=\b(?:SET|ADD|REMOVE)\b|$)/g)) {
      for (const part of body.split(',')) {
        const [target, operand] = part.trim().split(action === 'SET' ? /\s*=\s*/ : /\s+/);
        if (action === 'REMOVE') delete next[name(target)];
        else if (action === 'ADD') next[name(target)] = (next[name(target)] ?? 0) + value(operand);
        else next[name(target)] = value(operand);
      }
    }
    const condition = input.ConditionExpression.replace(
      /attribute_not_exists\((#\w+)\)|#\w+|:\w+|\bAND\b|\bOR\b|<=|<|=/g,
      (token, missing) => {
        if (missing) return `(item?.[${JSON.stringify(name(missing))}] === undefined)`;
        if (token.startsWith('#')) return `item?.[${JSON.stringify(name(token))}]`;
        if (token.startsWith(':')) return JSON.stringify(value(token));
        return { AND: '&&', OR: '||', '=': '===' }[token] ?? token;
      }
    );
    for (const placeholder of Object.keys({ ...input.ExpressionAttributeNames, ...input.ExpressionAttributeValues })) {
      if (!used.has(placeholder)) throw new Error(`ValidationException: ${placeholder} is unused`);
    }
    if (!new Function('item', `return ${condition}`)(item)) {
      throw Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
    }
    this.items.set(Key.pk, next);
    return {};
  }
}

/**
 * The real DynamoStore over a MemoryTable, recording each call. Seed `items` to set up a
 * situation (keyed by `pk`). For what a table cannot be seeded into, set an `...Error` to
 * make that call throw, `readSequence` to script the next reads, or `reservation` or
 * `clientReservation` to fix that answer.
 */
export class MemoryStore extends DynamoStore {
  constructor(items = new Map()) {
    const table = new MemoryTable();
    table.items = items;
    super({ tableName: 'cache', client: table, commands: { GetCommand, UpdateCommand }, sleep: async () => {} });
    this.items = items;
    this.calls = [];
    this.readSequence = [];
  }

  async getCache(key, consistent = false) {
    this.calls.push(['get', key, consistent]);
    if (this.readError) throw this.readError;
    if (this.readSequence.length) return this.readSequence.shift();
    return super.getCache(key, consistent);
  }

  async tryAcquireLease(input) {
    this.calls.push(['lease', input]);
    if (this.leaseError) throw this.leaseError;
    return super.tryAcquireLease(input);
  }

  async reserveQuota(input) {
    this.calls.push(['quota', input]);
    if (this.quotaError) throw this.quotaError;
    return this.reservation ?? super.reserveQuota(input);
  }

  async reserveClientUpstream(input) {
    this.calls.push(['clientQuota', input]);
    if (this.clientQuotaError) throw this.clientQuotaError;
    return this.clientReservation ?? super.reserveClientUpstream(input);
  }

  async startProviderCooldown(input) {
    this.calls.push(['cooldown', input]);
    if (this.cooldownError) throw this.cooldownError;
    return super.startProviderCooldown(input);
  }

  async putCache(input) {
    this.calls.push(['put', input]);
    if (this.putError) throw this.putError;
    return super.putCache(input);
  }

  async releaseLease(input) {
    this.calls.push(['release', input]);
    if (this.releaseError) throw this.releaseError;
    return super.releaseLease(input);
  }
}

export const weatherPayload = Object.freeze({
  weather: {
    weather: [{ main: 'Clear', description: 'clear sky' }],
    main: { temp: 72, humidity: 45 },
    wind: { speed: 4.2 },
    sys: { sunrise: 1700000000, sunset: 1700040000, country: 'US' },
    timezone: -14400,
    name: 'Detroit'
  },
  observedAt: '2026-08-29T16:00:00.000Z',
  location: { name: 'Detroit', state: '', country: 'US' }
});
