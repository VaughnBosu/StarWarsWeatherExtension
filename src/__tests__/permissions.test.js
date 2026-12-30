import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createSpy } from './testUtils.js';
import {
  hasOptionalPermissions,
  releaseOptionalPermissions,
  requestOptionalPermissions
} from '../permissions.js';

const realChrome = globalThis.chrome;

beforeEach(() => {
  delete globalThis.chrome;
});

afterEach(() => {
  if (realChrome === undefined) {
    delete globalThis.chrome;
  } else {
    globalThis.chrome = realChrome;
  }
});

describe.each([
  ['request', requestOptionalPermissions],
  ['contains', hasOptionalPermissions],
  ['remove', releaseOptionalPermissions]
])('permissions.%s', (method, ask) => {
  test.each([
    ['yes', async () => true, true],
    ['no', async () => false, false],
    ['with a rejection', async () => { throw new Error('unavailable'); }, false],
    ['by throwing', () => { throw new Error('unavailable'); }, false]
  ])('the browser answering %s', async (_label, respond, expected) => {
    const api = createSpy(respond);
    globalThis.chrome = { permissions: { [method]: api } };

    expect(await ask(['history'])).toBe(expected);
    expect(api.calls).toEqual([[{ permissions: ['history'] }]]);
  });
});

test.each([
  ['no extension API', undefined],
  ['no permissions API', {}]
])('with %s there is nothing to ask for, so a feature may go ahead, but nothing is held', async (_label, chrome) => {
  if (chrome) {
    globalThis.chrome = chrome;
  }

  expect(await requestOptionalPermissions(['topSites'])).toBe(true);
  expect(await hasOptionalPermissions(['topSites'])).toBe(false);
  expect(await releaseOptionalPermissions(['topSites'])).toBe(false);
});
