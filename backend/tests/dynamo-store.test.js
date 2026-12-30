import { describe, expect, spyOn, test } from 'bun:test';
import { DynamoStore } from '../src/dynamo-store.js';

class GetCommand { constructor(input) { this.input = input; } }
class UpdateCommand { constructor(input) { this.input = input; } }
const awsError = (name) => Object.assign(new Error(name), { name });

const COMPARE = {
  '=': (left, right) => left === right,
  '<': (left, right) => left < right,
  '<=': (left, right) => left <= right
};

/**
 * An in-memory table that evaluates the expressions the store sends, so the tests check what
 * a write does rather than how it is spelled. Like DynamoDB it applies each write atomically,
 * fails a comparison with a missing attribute, rejects undeclared or unused placeholders, and
 * may answer a read that is not strongly consistent with the previous version of an item.
 */
function fakeTable() {
  const items = new Map();
  const previous = new Map();
  const updates = [];

  function update({ Key, UpdateExpression, ConditionExpression, ExpressionAttributeNames, ExpressionAttributeValues }) {
    const item = items.get(Key.pk) ?? {};
    const unused = new Set([...Object.keys(ExpressionAttributeNames), ...Object.keys(ExpressionAttributeValues)]);
    const resolve = (declared, placeholder) => {
      if (!(placeholder in declared)) throw awsError(`ValidationException: ${placeholder}`);
      unused.delete(placeholder);
      return declared[placeholder];
    };
    const name = (placeholder) => resolve(ExpressionAttributeNames, placeholder);
    const value = (placeholder) => resolve(ExpressionAttributeValues, placeholder);

    const evaluate = (expression) => expression.split(' OR ')
      .map((side) => side.split(' AND ').map((term) => {
        if (term !== 'true' && term !== 'false') throw awsError(`ValidationException: ${term}`);
        return term === 'true';
      }).every(Boolean))
      .some(Boolean);
    let condition = ConditionExpression
      .replace(/attribute_not_exists\((#\w+)\)/g, (_, attribute) => item[name(attribute)] === undefined)
      .replace(/(#\w+) (<=|<|=) (:\w+)/g, (_, attribute, operator, operand) => {
        const [left, right] = [item[name(attribute)], value(operand)];
        return left !== undefined && COMPARE[operator](left, right);
      });
    while (condition.includes('(')) condition = condition.replace(/\(([^()]*)\)/g, (_, inner) => evaluate(inner));
    const allowed = evaluate(condition);

    const next = { ...item, ...Key };
    for (const [, clause, body] of UpdateExpression.matchAll(/(SET|ADD|REMOVE) (.*?)(?= (?:SET|ADD|REMOVE) |$)/g)) {
      for (const action of body.split(', ')) {
        const [, attribute, operand] = action.match(/^(#\w+)(?: (?:= )?(:\w+))?$/) ?? [];
        if (!attribute) throw awsError(`ValidationException: ${action}`);
        if (clause === 'REMOVE') delete next[name(attribute)];
        else if (clause === 'SET') next[name(attribute)] = value(operand);
        else next[name(attribute)] = (next[name(attribute)] ?? 0) + value(operand);
      }
    }
    if (unused.size > 0) throw awsError(`ValidationException: unused ${[...unused]}`);
    if (!allowed) throw awsError('ConditionalCheckFailedException');
    previous.set(Key.pk, items.get(Key.pk));
    items.set(Key.pk, next);
  }

  return {
    updates,
    item: (key) => items.get(key),
    async send(command) {
      const { input } = command;
      if (input.TableName !== 'cache') throw awsError('ResourceNotFoundException');
      if (command instanceof GetCommand) {
        return { Item: structuredClone((input.ConsistentRead ? items : previous).get(input.Key.pk)) };
      }
      updates.push(input);
      update(input);
      return {};
    }
  };
}

const storeFor = (client, options = {}) => new DynamoStore({
  tableName: 'cache', client, commands: { GetCommand, UpdateCommand }, sleep: async () => {}, ...options
});

const seconds = (iso) => Date.parse(iso) / 1000;

describe('provider quota', () => {
  const QUOTA = 'CONTROL#PROVIDER_QUOTA';

  test('a rolling token bucket prevents a fixed-minute boundary burst', async () => {
    const table = fakeTable();
    const store = storeFor(table);
    const limits = { minute: 48, burst: 2, day: 2, month: 3 };
    const first = seconds('2026-08-29T23:59:59Z');
    expect(await store.reserveQuota({ limits, nowEpochSeconds: first })).toEqual({ allowed: true });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: first })).toEqual({ allowed: true });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: first }))
      .toMatchObject({ allowed: false, deniedWindow: 'rate' });

    // Crossing 00:00 only refills 0.8 token; it does not open another fixed bucket.
    expect(await store.reserveQuota({ limits, nowEpochSeconds: first + 1 }))
      .toMatchObject({ allowed: false, deniedWindow: 'rate', retryAfterSeconds: 1 });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: first + 2 })).toEqual({ allowed: true });
    expect(table.item(QUOTA)).toMatchObject({ dayCount: 1, monthCount: 3 });
    expect(table.item(QUOTA).rateTokens).toBeCloseTo(0.6, 8);

    // A long idle spell refills to the burst size and no further.
    const nextMonth = seconds('2026-09-01T00:00:01Z');
    expect(await store.reserveQuota({ limits, nowEpochSeconds: nextMonth })).toEqual({ allowed: true });
    expect(table.item(QUOTA)).toMatchObject({ dayCount: 1, monthCount: 1, rateTokens: 1 });
  });

  test('a rate refusal says how long the next token takes', async () => {
    const store = storeFor(fakeTable());
    const limits = { minute: 6, burst: 1, day: 0, month: 0 };
    await store.reserveQuota({ limits, nowEpochSeconds: 1000 });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: 1000 }))
      .toEqual({ allowed: false, deniedWindow: 'rate', retryAfterSeconds: 10 });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: 1005 }))
      .toEqual({ allowed: false, deniedWindow: 'rate', retryAfterSeconds: 5 });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: 1010 })).toEqual({ allowed: true });

    // 7.5 s to the next token is rounded up, or the retry would come too early.
    const uneven = storeFor(fakeTable());
    await uneven.reserveQuota({ limits: { ...limits, minute: 8 }, nowEpochSeconds: 1000 });
    expect(await uneven.reserveQuota({ limits: { ...limits, minute: 8 }, nowEpochSeconds: 1000 }))
      .toMatchObject({ allowed: false, retryAfterSeconds: 8 });
  });

  test.each(['minute', 'day', 'month'])('a %s limit of zero turns only that window off', async (off) => {
    const table = fakeTable();
    const store = storeFor(table);
    const limits = { minute: 60, burst: 2, day: 2, month: 2, [off]: 0 };
    const reserve = () => store.reserveQuota({ limits, nowEpochSeconds: 1000 });
    expect(await reserve()).toEqual({ allowed: true });
    expect(await reserve()).toEqual({ allowed: true });
    expect(await reserve()).toMatchObject({ allowed: false, deniedWindow: off === 'minute' ? 'day' : 'rate' });
    expect(table.item(QUOTA)).not.toHaveProperty(off === 'minute' ? 'rateTokens' : `${off}Count`);
  });

  test('with every window disabled a reservation is allowed without a write', async () => {
    const table = fakeTable();
    expect(await storeFor(table).reserveQuota({
      limits: { minute: 0, burst: 1, day: 0, month: 0 }, nowEpochSeconds: 1000
    })).toEqual({ allowed: true });
    expect(table.updates).toEqual([]);
  });

  test('enforces UTC day and month caps, and a refusal spends nothing', async () => {
    const store = storeFor(fakeTable());
    const limits = { minute: 0, burst: 1, day: 1, month: 2 };
    const reserveAt = (iso) => store.reserveQuota({ limits, nowEpochSeconds: seconds(iso) });
    expect(await reserveAt('2026-08-01T12:00:00Z')).toEqual({ allowed: true });
    expect(await reserveAt('2026-08-01T23:59:59Z')).toEqual({ allowed: false, deniedWindow: 'day' });
    expect(await reserveAt('2026-08-02T00:00:00Z')).toEqual({ allowed: true });
    expect(await reserveAt('2026-08-31T23:59:59Z')).toEqual({ allowed: false, deniedWindow: 'month' });
    expect(await reserveAt('2026-09-01T00:00:00Z')).toEqual({ allowed: true });
  });

  test('concurrent reservations cannot overshoot a cap', async () => {
    const table = fakeTable();
    const store = storeFor(table);
    const limits = { minute: 0, burst: 1, day: 3, month: 100 };
    const results = await Promise.all(Array.from({ length: 5 }, () => (
      store.reserveQuota({ limits, nowEpochSeconds: 1000 })
    )));
    expect(results.filter((result) => result.allowed)).toHaveLength(3);
    expect(table.item(QUOTA)).toMatchObject({ dayCount: 3, monthCount: 3 });
  });

  test('a reservation stamped before UTC midnight cannot roll the stored day back', async () => {
    const table = fakeTable();
    const store = storeFor(table);
    const limits = { minute: 0, burst: 1, day: 3, month: 100 };
    const afterMidnight = seconds('2026-09-01T00:00:01Z');
    await store.reserveQuota({ limits, nowEpochSeconds: afterMidnight });
    await store.reserveQuota({ limits, nowEpochSeconds: afterMidnight });

    // A slower request (or a Lambda with a lagging clock) stamped 23:59:59 the day before.
    expect(await store.reserveQuota({ limits, nowEpochSeconds: afterMidnight - 2 })).toEqual({ allowed: true });
    expect(table.item(QUOTA))
      .toMatchObject({ dayBucket: '2026-09-01', dayCount: 3, monthBucket: '2026-09', monthCount: 3 });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: afterMidnight + 1 }))
      .toEqual({ allowed: false, deniedWindow: 'day' });
  });

  test('an earlier-stamped reservation does not earn the same second of refill twice', async () => {
    const store = storeFor(fakeTable());
    const limits = { minute: 60, burst: 2, day: 0, month: 0 };
    await store.reserveQuota({ limits, nowEpochSeconds: 1000 });
    await store.reserveQuota({ limits, nowEpochSeconds: 999 });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: 1000 }))
      .toMatchObject({ allowed: false, deniedWindow: 'rate' });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: 1001 })).toEqual({ allowed: true });
  });

  test('lost optimistic writes are retried after a growing, jittered pause', async () => {
    const pausesWith = async (jitter) => {
      const table = fakeTable();
      let conflicts = 2;
      const client = {
        send: (command) => {
          if (command instanceof GetCommand || conflicts === 0) return table.send(command);
          conflicts -= 1;
          return Promise.reject(awsError('ConditionalCheckFailedException'));
        }
      };
      const pauses = [];
      // The default pause is what production uses, so only the timer underneath it is replaced.
      const timer = spyOn(globalThis, 'setTimeout').mockImplementation((resume, milliseconds) => {
        pauses.push(milliseconds);
        queueMicrotask(resume);
      });
      try {
        const store = storeFor(client, { sleep: undefined, random: () => jitter });
        expect(await store.reserveQuota({
          limits: { minute: 48, burst: 6, day: 10, month: 10 }, nowEpochSeconds: 1000
        })).toEqual({ allowed: true });
      } finally {
        timer.mockRestore();
      }
      expect(table.item(QUOTA)).toMatchObject({ dayCount: 1 });
      return pauses;
    };

    const pauses = await pausesWith(0);
    expect(pauses).toHaveLength(2);
    expect(pauses[0]).toBeGreaterThan(0);
    expect(pauses[1]).toBeGreaterThan(pauses[0]);
    expect((await pausesWith(0.9))[0]).toBeGreaterThan(pauses[0]);
  });

  test('gives up with an error, not an approval, when every optimistic retry loses', async () => {
    let writes = 0;
    const store = storeFor({
      send: async (command) => {
        if (command instanceof GetCommand) return {};
        writes += 1;
        throw awsError('ConditionalCheckFailedException');
      }
    }, { quotaRetries: 3 });
    await expect(store.reserveQuota({ limits: { minute: 48, burst: 6, day: 10, month: 10 }, nowEpochSeconds: 1000 }))
      .rejects.toThrow('quota_contention');
    expect(writes).toBe(3);
  });

  test('a provider 429 blocks reservations until the shared cooldown ends', async () => {
    const store = storeFor(fakeTable());
    const limits = { minute: 48, burst: 12, day: 25000, month: 800000 };
    expect(await store.startProviderCooldown({ nowEpochSeconds: 1001, cooldownSeconds: 60 })).toBe(true);
    expect(await store.reserveQuota({ limits, nowEpochSeconds: 1002 })).toEqual({
      allowed: false,
      deniedWindow: 'cooldown',
      cooldownUntil: 1061,
      retryAfterSeconds: 59
    });
    expect((await store.reserveQuota({ limits, nowEpochSeconds: 1060 })).allowed).toBe(false);
    expect(await store.reserveQuota({ limits, nowEpochSeconds: 1061 })).toEqual({ allowed: true });
  });

  test('a cooldown can be extended but never shortened by an older 429', async () => {
    const table = fakeTable();
    const store = storeFor(table);
    expect(await store.startProviderCooldown({ nowEpochSeconds: 1001, cooldownSeconds: 60 })).toBe(true);
    expect(await store.startProviderCooldown({ nowEpochSeconds: 1001, cooldownSeconds: 60 })).toBe(false);
    expect(await store.startProviderCooldown({ nowEpochSeconds: 990, cooldownSeconds: 60 })).toBe(false);
    expect(table.item(QUOTA).cooldownUntil).toBe(1061);
    expect(await store.startProviderCooldown({ nowEpochSeconds: 1010, cooldownSeconds: 60 })).toBe(true);
    expect(table.item(QUOTA).cooldownUntil).toBe(1070);
  });

  test('a reservation read before a 429 cannot commit after it', async () => {
    const table = fakeTable();
    const limits = { minute: 48, burst: 12, day: 25000, month: 800000 };
    await storeFor(table).reserveQuota({ limits, nowEpochSeconds: 1000 });

    let cooldownOpened = false;
    const store = storeFor({
      async send(command) {
        if (command instanceof UpdateCommand && !cooldownOpened) {
          cooldownOpened = await storeFor(table).startProviderCooldown({ nowEpochSeconds: 1001, cooldownSeconds: 60 });
        }
        return table.send(command);
      }
    });
    expect(await store.reserveQuota({ limits, nowEpochSeconds: 1001 }))
      .toMatchObject({ allowed: false, deniedWindow: 'cooldown' });
    expect(table.item(QUOTA).dayCount).toBe(1);
  });
});

describe('cache items and refresh leases', () => {
  const key = 'WX#1#2';
  const lease = (store, owner, nowEpochSeconds, extra = {}) => (
    store.tryAcquireLease({ key, owner, nowEpochSeconds, leaseSeconds: 5, ...extra })
  );
  const refreshed = { payload: { temp: 70 }, negative: false, freshUntil: 200, staleUntil: 300 };

  test('a written item reads back in the shape the service expects, without its lease', async () => {
    const store = storeFor(fakeTable());
    expect(await store.getCache(key, true)).toBeNull();
    await lease(store, 'a', 100);
    expect(await store.putCache({ key, owner: 'a', ...refreshed })).toBe(true);
    const item = await store.getCache(key, true);
    expect(item).toEqual({ pk: key, ...refreshed, expiresAt: expect.any(Number) });
    // DynamoDB deletes the item at expiresAt (epoch seconds): after the stale window, but not never.
    expect(item.expiresAt).toBeGreaterThan(refreshed.staleUntil);
    expect(item.expiresAt).toBeLessThan(refreshed.staleUntil + 86400);
  });

  test('a cache read is strongly consistent only when asked, because that costs double', async () => {
    const inputs = [];
    const store = storeFor({ send: async ({ input }) => { inputs.push(input); return {}; } });
    await store.getCache(key);
    await store.getCache(key, true);
    expect(inputs.map((input) => input.ConsistentRead)).toEqual([false, true]);
  });

  test('a lease excludes other owners until it has expired, and its owner may renew it', async () => {
    const store = storeFor(fakeTable());
    expect(await lease(store, 'a', 100)).toBe(true);
    expect(await lease(store, 'b', 101)).toBe(false);
    expect(await lease(store, 'a', 102)).toBe(true);
    expect(await lease(store, 'b', 107)).toBe(false);
    expect(await lease(store, 'b', 108)).toBe(true);
  });

  test('only one of several simultaneous requests gets the lease', async () => {
    const store = storeFor(fakeTable());
    const taken = await Promise.all(['a', 'b', 'c'].map((owner) => lease(store, owner, 100)));
    expect(taken.filter(Boolean)).toHaveLength(1);
  });

  // The service polls these two fields to tell a running refresh from an abandoned one.
  test('a leased item shows who is refreshing it and until when', async () => {
    const store = storeFor(fakeTable());
    await lease(store, 'a', 100);
    expect(await store.getCache(key, true)).toMatchObject({ leaseOwner: 'a', leaseUntil: 105 });
  });

  test('an item can be leased again only once it is no longer fresh', async () => {
    const store = storeFor(fakeTable());
    await lease(store, 'a', 100);
    await store.putCache({ key, owner: 'a', ...refreshed });
    expect(await lease(store, 'b', 199)).toBe(false);
    expect(await lease(store, 'b', 200)).toBe(true);
    // The stale payload stays available while the refresh runs.
    expect(await store.getCache(key, true)).toMatchObject(refreshed);
  });

  test('leasing keeps a stale item for its own lifetime and a new key past the lease', async () => {
    const table = fakeTable();
    const store = storeFor(table);
    await lease(store, 'a', 100, { retainUntilEpochSeconds: 9000 });
    expect(table.item(key).expiresAt).toBe(9000);
    // An item about to expire must still outlive the lease placed on it.
    for (const extra of [{}, { retainUntilEpochSeconds: 101 }]) {
      await lease(store, 'a', 100, extra);
      expect(table.item(key).expiresAt).toBeGreaterThan(105);
      expect(table.item(key).expiresAt).toBeLessThan(9000);
    }
  });

  test('a slow refresh that lost its lease cannot overwrite the new holder', async () => {
    const table = fakeTable();
    const store = storeFor(table);
    await lease(store, 'slow', 100);
    await lease(store, 'next', 106);
    const before = structuredClone(table.item(key));
    expect(await store.putCache({ key, owner: 'slow', ...refreshed })).toBe(false);
    expect(table.item(key)).toEqual(before);
  });

  test('releasing a lease frees the key, but only for its owner', async () => {
    const store = storeFor(fakeTable());
    await lease(store, 'a', 100);
    await store.releaseLease({ key, owner: 'b' });
    expect(await lease(store, 'b', 101)).toBe(false);
    await store.releaseLease({ key, owner: 'a' });
    expect(await lease(store, 'b', 101)).toBe(true);
  });
});

describe('per-client upstream limit', () => {
  const input = { fingerprint: 'opaque-fingerprint', limit: 2, windowSeconds: 300, nowEpochSeconds: 1001 };

  test('refuses a client over its limit until the window ends', async () => {
    const table = fakeTable();
    const store = storeFor(table);
    expect(await store.reserveClientUpstream(input)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(await store.reserveClientUpstream(input)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    // The window is 900-1200.
    expect(await store.reserveClientUpstream(input)).toEqual({ allowed: false, retryAfterSeconds: 199 });
    expect(await store.reserveClientUpstream({ ...input, nowEpochSeconds: 1199 }))
      .toEqual({ allowed: false, retryAfterSeconds: 1 });
    expect((await store.reserveClientUpstream({ ...input, nowEpochSeconds: 1200 })).allowed).toBe(true);
  });

  test('simultaneous requests cannot overshoot the limit', async () => {
    const store = storeFor(fakeTable());
    const results = await Promise.all(Array.from({ length: 5 }, () => store.reserveClientUpstream(input)));
    expect(results.filter((result) => result.allowed)).toHaveLength(2);
  });

  // PRIVACY.md promises these digests become deletable about an hour after their window closes.
  test('a counter outlives its window, then expires soon after', async () => {
    const table = fakeTable();
    await storeFor(table).reserveClientUpstream(input);
    const { expiresAt } = table.item(table.updates[0].Key.pk);
    expect(expiresAt).toBeGreaterThanOrEqual(1200);
    expect(expiresAt).toBeLessThan(1200 + 7200);
  });

  test('one client reaching its limit does not affect another', async () => {
    const store = storeFor(fakeTable());
    await store.reserveClientUpstream({ ...input, limit: 1 });
    expect((await store.reserveClientUpstream({ ...input, limit: 1 })).allowed).toBe(false);
    expect((await store.reserveClientUpstream({ ...input, limit: 1, fingerprint: 'someone-else' })).allowed).toBe(true);
  });

  // The service derives both fingerprints from the window start, so at 00:00-00:05 UTC
  // the short and daily windows hand the store the same fingerprint and start.
  test('short and daily client windows opening at UTC midnight keep separate counters', async () => {
    const store = storeFor(fakeTable());
    const opening = { ...input, limit: 1, nowEpochSeconds: seconds('2026-10-19T00:01:00Z') };
    expect((await store.reserveClientUpstream({ ...opening, windowSeconds: 300 })).allowed).toBe(true);
    expect((await store.reserveClientUpstream({ ...opening, windowSeconds: 86400 })).allowed).toBe(true);
  });
});

// A failed condition is an answer; any other failure must not be mistaken for one.
test.each([
  ['getCache', { key: 'k' }],
  ['tryAcquireLease', { key: 'k', owner: 'a', nowEpochSeconds: 1, leaseSeconds: 5 }],
  ['putCache', { key: 'k', owner: 'a', payload: {}, negative: false, freshUntil: 2, staleUntil: 3 }],
  ['releaseLease', { key: 'k', owner: 'a' }],
  ['reserveClientUpstream', { fingerprint: 'f', limit: 1, windowSeconds: 300, nowEpochSeconds: 1 }],
  ['reserveQuota', { limits: { minute: 48, burst: 6, day: 10, month: 10 }, nowEpochSeconds: 1 }],
  ['startProviderCooldown', { nowEpochSeconds: 1, cooldownSeconds: 60 }]
])('%s surfaces a table failure', async (method, argument) => {
  const store = storeFor({ send: async () => { throw awsError('ProvisionedThroughputExceededException'); } });
  await expect(store[method](argument)).rejects.toThrow('ProvisionedThroughputExceededException');
});
