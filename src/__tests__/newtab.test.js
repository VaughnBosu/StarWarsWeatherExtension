import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  createLocalizationMock,
  createSpy,
  installDom,
  installRuntimeMock,
  installStorageMock,
  teardownDom
} from './testUtils.js';
import { invalidateLocalizationCache } from '../i18n.js';
import { STORAGE_KEYS } from '../storage.js';
import { resetTelemetryForTests } from '../telemetry.js';

globalThis.__SWW_SKIP_INIT__ = true;

const ROOT = join(import.meta.dir, '..', '..');
const PAGE = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8')
  .match(/<body[^>]*>([\s\S]*)<\/body>/)[1].replace(/<script[\s\S]*?<\/script>/g, '');
const readMessages = (locale) => JSON.parse(readFileSync(join(ROOT, '_locales', locale, 'messages.json'), 'utf8'));

const realFetch = globalThis.fetch;
let newtab = null;

beforeAll(async () => {
  newtab = await import('../newtab.js');
});

beforeEach(() => {
  installStorageMock();
  installDom(PAGE);
  resetTelemetryForTests();
});

afterEach(() => {
  teardownDom();
  delete globalThis.localStorage;
});

const byId = (id) => document.getElementById(id);
const extras = () => document.querySelector('.newtab-extras');
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
// queued behind the MutationObserver's own frame, so its callback has run
const nextFrame = () => new Promise((resolve) => window.requestAnimationFrame(resolve));

describe('mergeShortcuts', () => {
  test('pins come first in their own order, and hide the same page among top sites', () => {
    const pinned = [{ title: 'B', url: 'https://b.example/' }, { title: 'A', url: 'https://a.example/page' }];
    const topSites = [
      { title: 'Top A', url: 'https://www.a.example/page/' },
      { title: 'Other A', url: 'https://a.example/other' },
      { title: 'C', url: 'https://c.example/' }
    ];
    const merged = newtab.mergeShortcuts(pinned, topSites);
    expect(merged.map((site) => site.title)).toEqual(['B', 'A', 'Other A', 'C']);
    expect(merged.map((site) => Boolean(site.pinned))).toEqual([true, true, false, false]);
  });
});

test('a missing placeholder string keeps the one in the markup', () => {
  const input = byId('searchInput');
  input.placeholder = 'from markup';
  newtab.applySearchPlaceholder(input, createLocalizationMock({}));
  expect(input.placeholder).toBe('from markup');
});

test.each([
  ['search and shortcuts', true, true, false],
  ['search alone', true, false, false],
  ['shortcuts alone', false, true, false],
  ['neither, so the whole block goes', false, false, true]
])('applyVisibility shows %s', (_name, showSearch, showShortcuts, blockHidden) => {
  const elements = { searchForm: byId('searchForm'), shortcutsGrid: byId('shortcutsGrid'), newtabExtras: extras() };
  // from the opposite state, so each class has to be both added and removed
  newtab.applyVisibility({ ...elements, showSearch: !showSearch, showShortcuts: !showShortcuts });
  newtab.applyVisibility({ ...elements, showSearch, showShortcuts });

  expect(elements.searchForm.classList.contains('hidden')).toBe(!showSearch);
  expect(elements.shortcutsGrid.classList.contains('hidden')).toBe(!showShortcuts);
  expect(elements.newtabExtras.classList.contains('hidden')).toBe(blockHidden);
});

test('applyHyperspaceHidden reports the reveal once, after the extras are displayed again', async () => {
  const hiddenAtReveal = [];
  newtab.applyHyperspaceHidden(extras(), byId('background'), () => {
    hiddenAtReveal.push(extras().classList.contains('hyperspace-hidden'));
  });
  await nextFrame();
  expect(hiddenAtReveal).toEqual([]);

  byId('background').className = 'tatooine';
  await nextFrame();
  byId('background').className = 'hoth';
  await nextFrame();
  expect(hiddenAtReveal).toEqual([false]);
});

describe('the page', () => {
  const PINS = JSON.stringify([{ title: 'Pin', url: 'https://pin.example/' }]);
  let topSites;
  let copies = 0;

  beforeEach(() => {
    installRuntimeMock();
    topSites = createSpy(async () => [
      { title: 'Pinned too', url: 'https://www.pin.example' },
      { title: 'Top', url: 'https://top.example/' }
    ]);
    globalThis.browser.topSites = { get: topSites };
    globalThis.fetch = async (url) => ({
      ok: true,
      json: async () => readMessages(String(url).match(/_locales\/(\w+)\/messages\.json$/)[1])
    });
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete globalThis.browser;
    delete globalThis.chrome;
    invalidateLocalizationCache();
  });

  const labels = () => [...document.querySelectorAll('.shortcut-label')].map((label) => label.textContent);
  const isShown = (element) => element.closest('.hidden, .hyperspace-hidden') === null;

  /** Opens on a planet, as with cached weather, or in hyperspace while the weather loads. */
  async function openPage({ background = 'tatooine' } = {}) {
    byId('background').className = background;
    globalThis.__SWW_SKIP_INIT__ = false;
    try {
      copies += 1;
      // a query makes a second copy of the module, which runs its page start-up
      await import(`../newtab.js?init-${copies}`);
      await settle();
    } finally {
      globalThis.__SWW_SKIP_INIT__ = true;
    }
  }

  /** A setting changed on another page. */
  async function change(key, value) {
    localStorage.setItem(key, value);
    const event = new Event('storage');
    event.key = key;
    window.dispatchEvent(event);
    await settle();
  }

  test('pins show with the most visited sites toggle off, and top sites are never read', async () => {
    localStorage.setItem('sww.pinnedLinks', PINS);
    localStorage.setItem('showSearchBar', 'false');
    await openPage();
    expect(labels()).toEqual(['Pin']);
    expect(isShown(byId('shortcutsGrid'))).toBe(true);
    expect(topSites.calls).toHaveLength(0);
  });

  test('the daily rollup hears whether history suggestions are on', async () => {
    const contains = async ({ permissions }) => permissions.join() === 'history';
    globalThis.chrome = { permissions: { contains } };
    await openPage();
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.telemetry)).settings.historySuggestions).toBe(true);
  });

  test('shortcuts follow both settings as they change, reading top sites once', async () => {
    await openPage();
    expect(isShown(byId('shortcutsGrid'))).toBe(false);

    await change('sww.pinnedLinks', PINS);
    expect(isShown(byId('shortcutsGrid'))).toBe(true);
    expect(labels()).toEqual(['Pin']);

    await change('showShortcuts', 'true');
    expect(labels()).toEqual(['Pin', 'Top']);

    await change('showShortcuts', 'false');
    expect(labels()).toEqual(['Pin']);

    await change('showShortcuts', 'true');
    expect(labels()).toEqual(['Pin', 'Top']);

    await change('showShortcuts', 'false');
    await change('sww.pinnedLinks', '[]');
    expect(isShown(byId('shortcutsGrid'))).toBe(false);
    expect(topSites.calls).toHaveLength(1);
  });

  test('pins still show when access to top sites was taken away', async () => {
    globalThis.browser.topSites.get = () => Promise.reject(new Error('revoked'));
    localStorage.setItem('sww.pinnedLinks', PINS);
    localStorage.setItem('showShortcuts', 'true');
    const realWarn = console.warn;
    console.warn = () => {};
    try {
      await openPage();
    } finally {
      console.warn = realWarn;
    }
    expect(labels()).toEqual(['Pin']);
  });

  test('a resized window refits the row, once for a burst of resizes', async () => {
    let width = 560;
    let redraws = 0;
    Object.defineProperty(byId('shortcutsGrid'), 'clientWidth', {
      get() {
        redraws += 1;
        return width;
      }
    });
    topSites = createSpy(async () => Array.from({ length: 9 }, (_, i) => ({ title: `${i}`, url: `https://${i}.example/` })));
    globalThis.browser.topSites.get = topSites;
    // turned on only after opening, so the page cannot go by the setting it started with
    await openPage();
    await change('showShortcuts', 'true');
    expect(labels()).toHaveLength(7);

    // the real wait is only there to skip redraws
    window.setTimeout = (callback) => setTimeout(callback, 0);
    redraws = 0;
    width = 304;
    for (let i = 0; i < 3; i += 1) {
      window.dispatchEvent(new Event('resize'));
    }
    await settle();
    expect(labels()).toHaveLength(4);
    expect(redraws).toBe(1);
  });

  test.each([
    ['search bar', 'showSearchBar', 'searchForm'],
    ['Google apps button', 'showGoogleApps', 'googleAppsLauncher']
  ])('the %s follows its setting as it changes', async (_name, key, id) => {
    // keeps the block around the search bar shown, so only the bar itself can go
    localStorage.setItem('sww.pinnedLinks', PINS);
    localStorage.setItem(key, 'true');
    await openPage();
    expect(isShown(byId(id))).toBe(true);

    await change(key, 'false');
    expect(isShown(byId(id))).toBe(false);
    await change(key, 'true');
    expect(isShown(byId(id))).toBe(true);
  });

  test('closing the Kessillion button in one tab closes it in the others', async () => {
    localStorage.setItem('sww.firstUsedAt', '1');
    await openPage();
    expect(isShown(byId('kessillion'))).toBe(true);

    await change('sww.kessillionButton', 'closed');
    expect(isShown(byId('kessillion'))).toBe(false);
  });

  test('is in the chosen language, and follows it as it changes', async () => {
    const shownText = () => [
      byId('searchInput').placeholder,
      byId('googleAppsButton').getAttribute('aria-label'),
      document.querySelector('.kessillion-title').textContent
    ];
    const textIn = (locale) => {
      const messages = readMessages(locale);
      return ['search_placeholder', 'google_apps_button_label', 'trivia_link'].map((key) => messages[key].message);
    };

    localStorage.setItem('language', 'es');
    await openPage();
    expect(shownText()).toEqual(textIn('es'));

    await change('language', 'zh');
    expect(shownText()).toEqual(textIn('zh_TW'));

    // the launcher was set up again, and must not answer each click twice
    byId('googleAppsButton').click();
    expect(isShown(byId('googleAppsPanel'))).toBe(true);
  });

  describe('during hyperspace', () => {
    const TARGETS = ['searchForm', 'shortcutsGrid', 'googleAppsLauncher', 'kessillion', 'exploreMenu'];
    const shownTargets = () => TARGETS.filter((id) => isShown(byId(id)));

    beforeEach(() => {
      localStorage.setItem('sww.firstUsedAt', '1');
      localStorage.setItem('showSearchBar', 'true');
      localStorage.setItem('sww.pinnedLinks', PINS);
      // passport.js shows the menu
      byId('exploreMenu').classList.remove('hidden');
    });

    test('everything over the animation is hidden until it ends', async () => {
      await openPage({ background: 'hyperspace' });
      expect(shownTargets()).toEqual([]);

      byId('background').className = 'tatooine';
      await nextFrame();
      expect(shownTargets()).toEqual(TARGETS);
    });

    test.each([
      ['the page opens on a planet', { background: 'tatooine' }, {}],
      ['the extras are set to stay', { background: 'hyperspace' }, { showExtrasInHyperspace: 'true' }],
      ['the animation is off', { background: 'hyperspace' }, { showHyperspace: 'false' }]
    ])('nothing is hidden when %s', async (_name, page, settings) => {
      Object.entries(settings).forEach(([key, value]) => localStorage.setItem(key, value));
      await openPage(page);
      expect(shownTargets()).toEqual(TARGETS);
    });

    test('an open page shows everything once the extras are set to stay', async () => {
      await openPage({ background: 'hyperspace' });
      await change('showExtrasInHyperspace', 'true');
      expect(shownTargets()).toEqual(TARGETS);
    });

    test('an open page shows everything when the animation is switched off, and hides nothing when it is switched on', async () => {
      await openPage({ background: 'hyperspace' });
      await change('showHyperspace', 'false');
      expect(shownTargets()).toEqual(TARGETS);
      await change('showHyperspace', 'true');
      expect(shownTargets()).toEqual(TARGETS);
    });

    test('a row drawn while hidden is fitted to the window once it can be measured', async () => {
      // an element that is not displayed measures 0
      Object.defineProperty(byId('shortcutsGrid'), 'clientWidth', {
        get: () => (isShown(byId('shortcutsGrid')) ? 304 : 0)
      });
      localStorage.setItem('sww.pinnedLinks', JSON.stringify(
        Array.from({ length: 7 }, (_, i) => ({ title: `${i}`, url: `https://${i}.example/` }))
      ));
      await openPage({ background: 'hyperspace' });

      byId('background').className = 'tatooine';
      await nextFrame();
      expect(labels()).toEqual(['0', '1', '2', '3']);
    });
  });
});
