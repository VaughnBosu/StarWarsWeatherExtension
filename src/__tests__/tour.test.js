import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  cyclePlanetIndex,
  getPlanetBackgroundClass,
  isPlanetVisited,
  openSettingsPage,
  openTourPage
} from '../tour.js';

const realGlobals = ['browser', 'chrome', 'window'].map((name) => [name, globalThis[name]]);

beforeEach(() => {
  realGlobals.forEach(([name]) => delete globalThis[name]);
});

afterEach(() => {
  realGlobals.forEach(([name, value]) => {
    if (value === undefined) {
      delete globalThis[name];
    } else {
      globalThis[name] = value;
    }
  });
});

describe('tour helpers', () => {
  test('cyclePlanetIndex wraps forward and backward', () => {
    expect(cyclePlanetIndex(0, 1, 10)).toBe(1);
    expect(cyclePlanetIndex(9, 1, 10)).toBe(0);
    expect(cyclePlanetIndex(0, -1, 10)).toBe(9);
    expect(cyclePlanetIndex(5, 0, 10)).toBe(5);
  });

  test('cyclePlanetIndex answers the first planet rather than NaN for unusable input', () => {
    expect(cyclePlanetIndex(3, 1, 0)).toBe(0);
    expect(cyclePlanetIndex(undefined, undefined, 10)).toBe(0);
  });

  test('getPlanetBackgroundClass picks day or night art', () => {
    const planet = { backgrounds: { day: 'hoth', night: 'hothNight' } };
    expect(getPlanetBackgroundClass(planet, 'day')).toBe('hoth');
    expect(getPlanetBackgroundClass(planet, 'night')).toBe('hothNight');
    // a planet with only one piece of art uses it for both
    expect(getPlanetBackgroundClass({ backgrounds: { day: 'naboo' } }, 'night')).toBe('naboo');
    expect(getPlanetBackgroundClass({ backgrounds: { night: 'nabooNight' } }, 'day')).toBe('nabooNight');
    expect(getPlanetBackgroundClass({ id: 'naboo' }, 'day')).toBe('');
  });

  test('isPlanetVisited checks visited list', () => {
    expect(isPlanetVisited('hoth', ['hoth', 'naboo'])).toBe(true);
    expect(isPlanetVisited('kamino', ['hoth', 'naboo'])).toBe(false);
    expect(isPlanetVisited('hoth', null)).toBe(false);
  });
});

describe('opening a page of the extension', () => {
  let opened;

  const extensionApi = (scheme, { tabs = true } = {}) => ({
    runtime: { getURL: (path) => `${scheme}://test/${path}` },
    ...(tabs ? { tabs: { create: ({ url }) => opened.push(['tabs.create', url]) } } : {})
  });

  beforeEach(() => {
    opened = [];
    globalThis.window = { open: (url, target) => opened.push([`window.open ${target}`, url]) };
  });

  test('the tour, the settings and a settings section each open in a new tab', () => {
    globalThis.chrome = extensionApi('chrome-extension');

    openTourPage();
    openSettingsPage();
    openSettingsPage({ hash: 'location' });

    expect(opened).toEqual([
      ['tabs.create', 'chrome-extension://test/public/tour.html'],
      ['tabs.create', 'chrome-extension://test/public/options.html'],
      ['tabs.create', 'chrome-extension://test/public/options.html#location']
    ]);
  });

  test('a browser with only the browser namespace opens a tab through it', () => {
    globalThis.browser = extensionApi('moz-extension');
    openTourPage();
    expect(opened).toEqual([['tabs.create', 'moz-extension://test/public/tour.html']]);
  });

  test('without the tabs API the page opens through the window', () => {
    globalThis.chrome = extensionApi('chrome-extension', { tabs: false });
    openTourPage();
    expect(opened).toEqual([['window.open _blank', 'chrome-extension://test/public/tour.html']]);
  });

  test('without window.open either, this tab goes there', () => {
    globalThis.window = { location: { href: '' } };
    openTourPage();
    expect(globalThis.window.location.href).toBe('/public/tour.html');
  });
});
