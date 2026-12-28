import { describe, expect, test } from 'bun:test';
import { DynamoStore } from '../src/dynamo-store.js';

class GetCommand { constructor(input) { this.input = input; } }
class UpdateCommand { constructor(input) { this.input = input; } }
const conditional = () => Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });

function quotaClient() {
  let item = null;
  const calls = [];
  return {
    calls,
    get item() { return item; },
    async send(command) {
      calls.push(command);
      const input = command.input;
      if (command instanceof GetCommand) return { Item: item ? structuredClone(item) : undefined };
      if (input.Key.pk !== 'CONTROL#PROVIDER_QUOTA') return {};
      if (input.ExpressionAttributeValues[':cooldownUntil'] !== undefined) {
        const requested = input.ExpressionAttributeValues[':cooldownUntil'];
        if (item?.cooldownUntil >= requested) throw conditional();
        item = item ?? { pk: 'CONTROL#PROVIDER_QUOTA' };
        item.cooldownUntil = requested;
        item.updatedAt = input.ExpressionAttributeValues[':updatedAt'];
        item.version = (item.version ?? 0) + 1;
        return {};
      }
      const expected = input.ExpressionAttributeValues[':expectedVersion'];
      if (expected === undefined ? item !== null : item?.version !== expected) throw conditional();
      item = item ?? { pk: 'CONTROL#PROVIDER_QUOTA' };
      for (const [placeholder, name] of Object.entries(input.ExpressionAttributeNames)) {
        const valueKey = placeholder === '#version' ? ':nextVersion' : `:${placeholder.slice(1)}`;
        if (valueKey in input.ExpressionAttributeValues) item[name] = input.ExpressionAttributeValues[valueKey];
      }
      return {};
    }
  };
}

const storeFor = (client, options = {}) => new DynamoStore({
  tableName: 'cache', client, commands: { GetCommand, UpdateCommand }, ...options
});

/** A client that records each command and answers from `respond`. */
function recordingClient(respond = () => ({})) {
  const commands = [];
  return { commands, send: async (command) => { commands.push(command); return respond(command); } };
}

describe('DynamoDB store', () => {
  test('a rolling token bucket prevents a fixed-minute boundary burst', async () => {
    const client = quotaClient();
    const store = storeFor(client);
    const limits = { minute: 48, burst: 2, day: 2, month: 3 };
    const first = Date.parse('2026-08-29T23:59:59Z') / 1000;
    expect(await store.reserveQuota({ limits, nowEpochSeconds: first }))
      .toMatchObject({ allowed: true });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: first }))
      .toMatchObject({ allowed: true });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: first }))
      .toMatchObject({ allowed: false, deniedWindow: 'rate' });

    // Crossing 00:00 only refills 0.8 token; it does not open another fixed bucket.
    expect(await store.reserveQuota({ limits, nowEpochSeconds: first + 1 }))
      .toMatchObject({ allowed: false, deniedWindow: 'rate', retryAfterSeconds: 1 });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: first + 2 }))
      .toMatchObject({ allowed: true });
    expect(client.item).toMatchObject({ dayCount: 1, monthCount: 3 });
    expect(client.item.rateTokens).toBeCloseTo(0.6, 8);

    const nextMonth = Date.parse('2026-09-01T00:00:01Z') / 1000;
    expect(await store.reserveQuota({ limits, nowEpochSeconds: nextMonth }))
      .toMatchObject({ allowed: true });
    expect(client.item).toMatchObject({ dayCount: 1, monthCount: 1, rateTokens: 1 });
  });

  test('disabled quota windows are omitted', async () => {
    const client = quotaClient();
    const store = storeFor(client);
    await store.reserveQuota({ limits: { minute: 2, burst: 1, day: 0, month: 0 }, nowEpochSeconds: 1000 });
    expect(client.item).toHaveProperty('rateTokens', 0);
    expect(client.item).not.toHaveProperty('dayCount');
    expect(client.item).not.toHaveProperty('monthCount');
  });

  test('preserves atomic UTC day and month hard caps alongside the token bucket', async () => {
    const client = quotaClient();
    const store = storeFor(client);
    const limits = { minute: 0, burst: 1, day: 1, month: 2 };
    const dayOne = Date.parse('2026-08-01T12:00:00Z') / 1000;
    expect(await store.reserveQuota({ limits, nowEpochSeconds: dayOne })).toMatchObject({ allowed: true });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: dayOne + 1 }))
      .toMatchObject({ allowed: false, deniedWindow: 'day' });
    const dayTwo = Date.parse('2026-08-02T12:00:00Z') / 1000;
    expect(await store.reserveQuota({ limits, nowEpochSeconds: dayTwo })).toMatchObject({ allowed: true });
    const dayThree = Date.parse('2026-08-03T12:00:00Z') / 1000;
    expect(await store.reserveQuota({ limits, nowEpochSeconds: dayThree }))
      .toMatchObject({ allowed: false, deniedWindow: 'month' });
  });

  test('a reservation stamped before UTC midnight cannot roll the stored day back', async () => {
    const client = quotaClient();
    const store = storeFor(client);
    const limits = { minute: 0, burst: 1, day: 3, month: 100 };
    const afterMidnight = Date.parse('2026-09-01T00:00:01Z') / 1000;
    await store.reserveQuota({ limits, nowEpochSeconds: afterMidnight });
    await store.reserveQuota({ limits, nowEpochSeconds: afterMidnight });

    // A slower request (or a Lambda with a lagging clock) stamped one second earlier.
    expect(await store.reserveQuota({ limits, nowEpochSeconds: afterMidnight - 2 }))
      .toMatchObject({ allowed: true });
    expect(client.item).toMatchObject({ dayBucket: '2026-09-01', dayCount: 3, monthBucket: '2026-09', monthCount: 3 });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: afterMidnight + 1 }))
      .toMatchObject({ allowed: false, deniedWindow: 'day' });
  });

  test('an earlier-stamped reservation does not move the refill clock backward', async () => {
    const client = quotaClient();
    const store = storeFor(client);
    const limits = { minute: 60, burst: 2, day: 0, month: 0 };
    await store.reserveQuota({ limits, nowEpochSeconds: 1000 });
    await store.reserveQuota({ limits, nowEpochSeconds: 999 });
    expect(client.item.rateUpdatedAt).toBe(1000);
    expect(client.item.rateTokens).toBeCloseTo(0, 8);
  });

  test('optimistic-lock retries pause with jitter instead of spinning', async () => {
    const client = quotaClient();
    const pauses = [];
    let conflicts = 2;
    const send = client.send.bind(client);
    client.send = async (command) => {
      if (command instanceof UpdateCommand && conflicts > 0) {
        conflicts -= 1;
        throw conditional();
      }
      return send(command);
    };
    const store = storeFor(client, {
      sleep: async (milliseconds) => { pauses.push(milliseconds); },
      random: () => 0.5
    });
    expect(await store.reserveQuota({ limits: { minute: 48, burst: 6, day: 10, month: 10 }, nowEpochSeconds: 1000 }))
      .toMatchObject({ allowed: true });
    expect(pauses).toEqual([15, 30]);
  });

  test('a provider 429 creates a shared cooldown that blocks later reservations', async () => {
    const client = quotaClient();
    const store = storeFor(client);
    const limits = { minute: 48, burst: 12, day: 25000, month: 800000 };
    await store.reserveQuota({ limits, nowEpochSeconds: 1000 });
    expect(await store.startProviderCooldown({ nowEpochSeconds: 1001, cooldownSeconds: 60 })).toBe(true);
    // The version bump is what stops a reservation read before the 429 from committing
    // after it, and the condition is what stops an older 429 shortening a newer cooldown.
    expect(client.calls.at(-1).input).toEqual({
      TableName: 'cache',
      Key: { pk: 'CONTROL#PROVIDER_QUOTA' },
      UpdateExpression: 'SET #cooldownUntil = :cooldownUntil, #updatedAt = :updatedAt ADD #version :one',
      ConditionExpression: 'attribute_not_exists(#cooldownUntil) OR #cooldownUntil < :cooldownUntil',
      ExpressionAttributeNames: { '#cooldownUntil': 'cooldownUntil', '#updatedAt': 'updatedAt', '#version': 'version' },
      ExpressionAttributeValues: { ':cooldownUntil': 1061, ':updatedAt': 1001, ':one': 1 }
    });
    // a second 429 inside the same cooldown does not reopen it
    expect(await store.startProviderCooldown({ nowEpochSeconds: 1001, cooldownSeconds: 60 })).toBe(false);
    expect(await store.reserveQuota({ limits, nowEpochSeconds: 1002 })).toMatchObject({
      allowed: false,
      deniedWindow: 'cooldown',
      cooldownUntil: 1061,
      retryAfterSeconds: 59
    });
    // the cooldown ends at its stated second, not one later
    expect((await store.reserveQuota({ limits, nowEpochSeconds: 1060 })).allowed).toBe(false);
    expect((await store.reserveQuota({ limits, nowEpochSeconds: 1061 })).allowed).toBe(true);
  });

  test('a reservation commits only against the version it read', async () => {
    const client = quotaClient();
    const store = storeFor(client);
    const limits = { minute: 48, burst: 6, day: 10, month: 10 };
    await store.reserveQuota({ limits, nowEpochSeconds: 1000 });
    await store.reserveQuota({ limits, nowEpochSeconds: 1001 });

    const [first, second] = client.calls.filter((command) => command instanceof UpdateCommand).map((c) => c.input);
    expect(first.ConditionExpression).toBe('attribute_not_exists(#version)');
    expect(first.ExpressionAttributeValues[':nextVersion']).toBe(1);
    expect(second.ConditionExpression).toBe('#version = :expectedVersion');
    expect(second.ExpressionAttributeValues).toMatchObject({ ':expectedVersion': 1, ':nextVersion': 2 });
    expect(second.UpdateExpression).toContain('#dayCount = :dayCount');
    expect(second.UpdateExpression).toContain('#rateTokens = :rateTokens');
    // the budget read must be strongly consistent or two containers both see the old count
    expect(client.calls.filter((command) => command instanceof GetCommand).every((c) => c.input.ConsistentRead)).toBe(true);
  });

  test('gives up with an error, not an approval, when every optimistic retry loses', async () => {
    const client = {
      send: async (command) => {
        if (command instanceof GetCommand) return {};
        throw conditional();
      }
    };
    const store = storeFor(client, { quotaRetries: 3, sleep: async () => {} });
    await expect(store.reserveQuota({ limits: { minute: 48, burst: 6, day: 10, month: 10 }, nowEpochSeconds: 1000 }))
      .rejects.toThrow('quota_contention');
  });

  test('with every window disabled a reservation is allowed without a write', async () => {
    const client = recordingClient();
    const store = storeFor(client);
    expect(await store.reserveQuota({ limits: { minute: 0, burst: 1, day: 0, month: 0 }, nowEpochSeconds: 1000 }))
      .toEqual({ allowed: true });
    expect(client.commands.some((command) => command instanceof UpdateCommand)).toBe(false);
  });

  test('reads a cache item by key, consistently only when asked', async () => {
    const client = recordingClient(() => ({ Item: { pk: 'WX#1#2', payload: 1 } }));
    const store = storeFor(client);
    expect(await store.getCache('WX#1#2')).toEqual({ pk: 'WX#1#2', payload: 1 });
    await store.getCache('WX#1#2', true);
    expect(client.commands.map((command) => command.input)).toEqual([
      { TableName: 'cache', Key: { pk: 'WX#1#2' }, ConsistentRead: false },
      { TableName: 'cache', Key: { pk: 'WX#1#2' }, ConsistentRead: true }
    ]);
    expect(await storeFor(recordingClient()).getCache('missing')).toBeNull();
  });

  test('a lease is taken only when the key is unleased, expired or ours, and not already fresh', async () => {
    const client = recordingClient();
    const store = storeFor(client);
    expect(await store.tryAcquireLease({
      key: 'WX#1#2', owner: 'a', nowEpochSeconds: 100, leaseSeconds: 5, retainUntilEpochSeconds: 9000
    })).toBe(true);
    await store.tryAcquireLease({ key: 'WX#1#2', owner: 'a', nowEpochSeconds: 100, leaseSeconds: 5 });

    expect(client.commands[0].input).toEqual({
      TableName: 'cache',
      Key: { pk: 'WX#1#2' },
      UpdateExpression: 'SET #leaseOwner = :owner, #leaseUntil = :until, #expiresAt = :leaseExpiry',
      ConditionExpression: '(attribute_not_exists(#leaseUntil) OR #leaseUntil < :now OR #leaseOwner = :owner) AND (attribute_not_exists(#freshUntil) OR #freshUntil <= :now)',
      ExpressionAttributeNames: {
        '#leaseOwner': 'leaseOwner', '#leaseUntil': 'leaseUntil', '#expiresAt': 'expiresAt', '#freshUntil': 'freshUntil'
      },
      // the stale item keeps its own expiry while it is being refreshed
      ExpressionAttributeValues: { ':owner': 'a', ':until': 105, ':now': 100, ':leaseExpiry': 9000 }
    });
    // a cold key expires a minute after the lease would
    expect(client.commands[1].input.ExpressionAttributeValues[':leaseExpiry']).toBe(165);
  });

  test('releasing a lease only clears it for its owner, and other failures surface', async () => {
    const client = recordingClient();
    await storeFor(client).releaseLease({ key: 'WX#1#2', owner: 'a' });
    expect(client.commands[0].input).toEqual({
      TableName: 'cache',
      Key: { pk: 'WX#1#2' },
      UpdateExpression: 'REMOVE #leaseOwner, #leaseUntil',
      ConditionExpression: '#leaseOwner = :owner',
      ExpressionAttributeNames: { '#leaseOwner': 'leaseOwner', '#leaseUntil': 'leaseUntil' },
      ExpressionAttributeValues: { ':owner': 'a' }
    });

    // someone else holds it now: nothing to do
    await expect(storeFor({ send: async () => { throw conditional(); } }).releaseLease({ key: 'k', owner: 'a' }))
      .resolves.toBeUndefined();
    const throttled = Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
    for (const call of [
      (store) => store.releaseLease({ key: 'k', owner: 'a' }),
      (store) => store.tryAcquireLease({ key: 'k', owner: 'a', nowEpochSeconds: 1, leaseSeconds: 5 }),
      (store) => store.putCache({ key: 'k', owner: 'a', payload: {}, negative: false, freshUntil: 2, staleUntil: 3 }),
      (store) => store.startProviderCooldown({ nowEpochSeconds: 1, cooldownSeconds: 60 }),
      (store) => store.reserveClientUpstream({ fingerprint: 'f', limit: 1, windowSeconds: 300, nowEpochSeconds: 1 })
    ]) {
      await expect(call(storeFor({ send: async () => { throw throttled; } }))).rejects.toThrow('throttled');
    }
  });

  test('lease contention returns false without surfacing an exception', async () => {
    const client = { send: async () => { throw conditional(); } };
    const store = storeFor(client);
    expect(await store.tryAcquireLease({ key: 'WX#1#2', owner: 'a', nowEpochSeconds: 10, leaseSeconds: 5 })).toBe(false);
  });

  test('a cache write is conditional on retaining the refresh lease', async () => {
    const calls = [];
    const client = { send: async (command) => { calls.push(command.input); throw conditional(); } };
    const store = storeFor(client);
    const written = await store.putCache({
      key: 'WX#1#2', owner: 'slow-owner', payload: {}, negative: false, freshUntil: 20, staleUntil: 30
    });
    expect(written).toBe(false);
    expect(calls[0]).toMatchObject({
      Key: { pk: 'WX#1#2' },
      ConditionExpression: '#leaseOwner = :owner',
      // the write also drops the lease, and the item outlives its stale window by an hour
      UpdateExpression: 'SET #payload = :payload, #negative = :negative, #freshUntil = :freshUntil, #staleUntil = :staleUntil, #expiresAt = :expiresAt REMOVE #leaseOwner, #leaseUntil',
      ExpressionAttributeValues: {
        ':owner': 'slow-owner', ':payload': {}, ':negative': false, ':freshUntil': 20, ':staleUntil': 30, ':expiresAt': 3630
      }
    });
  });

  test('client upstream buckets count atomically, expire, and are keyed by window and fingerprint', async () => {
    const calls = [];
    let count = 0;
    const client = {
      async send(command) {
        calls.push(command.input);
        if (count >= 2) throw conditional();
        count += 1;
        return {};
      }
    };
    const store = storeFor(client);
    const input = {
      fingerprint: 'opaque-fingerprint',
      limit: 2,
      windowSeconds: 300,
      nowEpochSeconds: 1001
    };
    expect(await store.reserveClientUpstream(input)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(await store.reserveClientUpstream(input)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(await store.reserveClientUpstream(input)).toEqual({ allowed: false, retryAfterSeconds: 199 });
    // increment and limit check are one conditional write, so concurrent misses cannot overshoot
    expect(calls[0]).toEqual({
      TableName: 'cache',
      Key: { pk: 'CONTROL#CLIENT_UPSTREAM#300#900#opaque-fingerprint' },
      UpdateExpression: 'SET #expiresAt = :expiresAt, #windowStart = :windowStart ADD #count :one',
      ConditionExpression: 'attribute_not_exists(#count) OR #count < :limit',
      ExpressionAttributeNames: { '#count': 'count', '#expiresAt': 'expiresAt', '#windowStart': 'windowStart' },
      ExpressionAttributeValues: { ':one': 1, ':limit': 2, ':windowStart': 900, ':expiresAt': 4800 }
    });
  });

  // The service derives both fingerprints from the window start, so at 00:00-00:05 UTC
  // the short and daily windows hand the store the same fingerprint and start.
  test('short and daily client windows opening at UTC midnight keep separate counters', async () => {
    const keys = [];
    const client = { async send(command) { keys.push(command.input.Key.pk); return {}; } };
    const store = storeFor(client);
    const oneMinutePastMidnight = Date.UTC(2026, 9, 19, 0, 1) / 1000;

    for (const windowSeconds of [300, 86400]) {
      await store.reserveClientUpstream({
        fingerprint: 'same-fingerprint',
        limit: 60,
        windowSeconds,
        nowEpochSeconds: oneMinutePastMidnight
      });
    }

    expect(new Set(keys).size).toBe(2);
  });
});
