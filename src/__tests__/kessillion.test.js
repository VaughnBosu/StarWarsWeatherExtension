import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createLocalizationMock, createSpy, installDom, installStorageMock, teardownDom } from './testUtils.js';
import { STORAGE_KEYS, writeGeocodeCache, writeGeocodeQueryCache, writeLastKnownWeather } from '../storage.js';
import { resetTelemetryForTests } from '../telemetry.js';
import { Moderok } from '../vendor/moderok.js';
import { initKessillion } from '../kessillion.js';

const PAGE = readFileSync(join(import.meta.dir, '..', '..', 'public', 'index.html'), 'utf8')
  .match(/<body[^>]*>([\s\S]*)<\/body>/)[1].replace(/<script[\s\S]*?<\/script>/g, '');

const localization = createLocalizationMock({
  trivia_link: { message: 'Jugar a Kessillion' },
  kessillion_line: { message: 'Trivia nueva' },
  kessillion_close: { message: 'Ocultar' }
});

const realTrack = Moderok.track;

/** A fresh new tab with the button in it. */
function openTab() {
  installDom(PAGE);
  const root = document.getElementById('kessillion');
  initKessillion(root, localization);
  let leftToBrowser = null;
  document.addEventListener('click', (event) => {
    leftToBrowser = !event.defaultPrevented;
    // so the test itself does not open the site
    event.preventDefault();
  });
  return {
    root,
    shown: () => !root.classList.contains('hidden'),
    leftToBrowser: () => leftToBrowser,
    click: (selector, type = 'click', init = {}) =>
      root.querySelector(selector).dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, ...init }))
  };
}

beforeEach(() => {
  installStorageMock();
  resetTelemetryForTests();
  Moderok.track = createSpy();
  setSystemTime(new Date(2026, 11, 29, 20));
  localStorage.setItem('sww.firstUsedAt', String(new Date(2026, 0, 1).getTime()));
});

afterEach(() => {
  Moderok.track = realTrack;
  setSystemTime();
  teardownDom();
  delete globalThis.localStorage;
});

test('shows in the chosen language on every tab until it is used', () => {
  openTab();
  const { root, shown } = openTab();
  const close = root.querySelector('.kessillion-close');

  expect(shown()).toBe(true);
  expect(root.querySelector('.kessillion-title').textContent).toBe('Jugar a Kessillion');
  expect(root.querySelector('.kessillion-line').textContent).toBe('Trivia nueva');
  expect(close.getAttribute('aria-label')).toBe('Ocultar');
  expect(close.title).toBe('Ocultar');
});

test.each([['click', {}], ['auxclick', { button: 1 }]])('a %s on the link hides it until the next day', (type, init) => {
  const tab = openTab();
  tab.click('.kessillion-link', type, init);
  expect(tab.shown()).toBe(false);
  expect(Moderok.track.calls).toEqual([['trivia_opened', { surface: 'newtab' }]]);
  expect(openTab().shown()).toBe(false);

  setSystemTime(new Date(2026, 11, 30, 1));
  expect(openTab().shown()).toBe(true);
});

test('a click on the link is left for the browser to open', () => {
  const tab = openTab();
  tab.click('.kessillion-link');
  expect(tab.leftToBrowser()).toBe(true);
});

test('a right click on the link leaves it', () => {
  const tab = openTab();
  tab.click('.kessillion-link', 'auxclick', { button: 2 });
  expect(tab.shown()).toBe(true);
  expect(Moderok.track.calls).toEqual([]);
});

test('closing it is for good, and is not reported as playing', () => {
  const tab = openTab();
  tab.click('.kessillion-close');
  expect(tab.shown()).toBe(false);
  expect(Moderok.track.calls.map(([name]) => name)).toEqual(['trivia_closed']);

  setSystemTime(new Date(2027, 5, 1));
  expect(openTab().shown()).toBe(false);
});

test('playing from a tab opened before it was closed does not bring it back', () => {
  const older = openTab();
  localStorage.setItem('sww.kessillionButton', 'closed');
  older.click('.kessillion-link');

  setSystemTime(new Date(2026, 11, 31));
  expect(openTab().shown()).toBe(false);
});

test('a new install waits a week, counted from its first new tab', () => {
  localStorage.removeItem('sww.firstUsedAt');
  expect(openTab().shown()).toBe(false);

  setSystemTime(new Date(2027, 0, 5, 19, 59));
  expect(openTab().shown()).toBe(false);
  setSystemTime(new Date(2027, 0, 5, 20));
  expect(openTab().shown()).toBe(true);
});

const AUSTIN = { name: 'Austin', state: 'Texas', country: 'US', lat: 30.27, lon: -97.74 };

test.each([
  ['a place looked up', () => writeGeocodeCache(30.27, -97.74, AUSTIN)],
  ['a city searched for', () => writeGeocodeQueryCache('Austin', [AUSTIN])],
  ['the weather saved', () => writeLastKnownWeather({ planetId: 'tatooine' })]
])('an update from an older version counts from the oldest date it stored: %s', (_name, write) => {
  localStorage.removeItem('sww.firstUsedAt');
  setSystemTime(new Date(2026, 11, 8));
  write();
  setSystemTime(new Date(2026, 11, 27));
  writeGeocodeCache(35.68, 139.69, { name: 'Tokyo' });

  setSystemTime(new Date(2026, 11, 29));
  expect(openTab().shown()).toBe(true);
});

test.each([
  ['only recent dates', '2026-12-27T20:00:00.000Z'],
  ['an unreadable date', 'soon']
])('an update from an older version that stored %s waits like a new install', (_name, lastUpdated) => {
  localStorage.removeItem('sww.firstUsedAt');
  localStorage.setItem('sww.geocodeCache', JSON.stringify([{ key: 'x', lastUpdated }]));
  expect(openTab().shown()).toBe(false);
});

test('only a tab that shows it counts as a view', () => {
  const views = () => JSON.parse(localStorage.getItem(STORAGE_KEYS.telemetry) ?? '{}').kessillionShown ?? 0;
  openTab().click('.kessillion-close');
  expect(views()).toBe(1);
  openTab();
  expect(views()).toBe(1);
});
