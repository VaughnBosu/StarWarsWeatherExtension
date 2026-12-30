import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from 'bun:test';
import { createLocalizationMock, installDom, installStorageMock, teardownDom } from './testUtils.js';
import { initPassport, updatePassportUi } from '../passport.js';
import { markPlanetVisited, setPreferredUnit } from '../storage.js';
import { PLANET_RULES } from '../planets.js';
import { resetTelemetryForTests } from '../telemetry.js';
import { Moderok } from '../vendor/moderok.js';
import { readFileSync } from 'fs';
import { join } from 'path';

globalThis.__SWW_SKIP_INIT__ = true;

// the real page and strings, so a renamed id or key fails here
const ROOT = join(import.meta.dir, '..', '..');
const PAGE = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8')
  .match(/<body[^>]*>([\s\S]*)<\/body>/)[1].replace(/<script[\s\S]*?<\/script>/g, '');
const localeMessages = (locale) =>
  JSON.parse(readFileSync(join(ROOT, '_locales', locale, 'messages.json'), 'utf8'));
const spanishMessages = localeMessages('es');
const english = createLocalizationMock(localeMessages('en'));
const spanish = createLocalizationMock(spanishMessages, 'es');
const untranslated = createLocalizationMock({});

const realTrack = Moderok.track;
const realChrome = globalThis.chrome;

let newtab = null;
let events;
let openedTabs;

const byId = (id) => document.getElementById(id);
const click = (element) => {
  const event = new Event('click', { bubbles: true, cancelable: true });
  element.dispatchEvent(event);
  return event;
};
const isOpen = (id) => !byId(id).classList.contains('hidden');
const stamps = () => [...document.querySelectorAll('#passportGrid > li')];
const stampOf = (id) => document.querySelector(`#passportGrid > [data-planet="${id}"]`);
const requirementOf = (id) => stampOf(id).querySelector('.passport-stamp-requirement-text')?.textContent;

function openMenu() {
  click(byId('exploreMenuButton'));
}

function openPassport() {
  openMenu();
  click(byId('explorePassportItem'));
}

beforeAll(async () => {
  newtab = await import('../newtab.js');
});

beforeEach(() => {
  installStorageMock();
  resetTelemetryForTests();
  installDom(PAGE);
  events = [];
  openedTabs = [];
  Moderok.track = (name, properties) => events.push([name, properties]);
  globalThis.chrome = {
    runtime: { getURL: (path) => `chrome-extension://id/${path}` },
    tabs: { create: ({ url }) => openedTabs.push(url) }
  };
});

afterEach(() => {
  Moderok.track = realTrack;
  if (realChrome) globalThis.chrome = realChrome; else delete globalThis.chrome;
  teardownDom();
  delete globalThis.localStorage;
});

describe('explore menu', () => {
  test('appears closed, with the passport closed too', () => {
    initPassport(english);

    expect(isOpen('exploreMenu')).toBe(true);
    expect(isOpen('exploreMenuPanel')).toBe(false);
    expect(byId('exploreMenuButton').getAttribute('aria-expanded')).toBe('false');
    expect(isOpen('passport')).toBe(true);
    expect(isOpen('passportPanel')).toBe(false);
    expect(byId('passport').classList.contains('is-open')).toBe(false);
  });

  const labels = () => {
    const button = byId('exploreMenuButton');
    return {
      explore_menu_label: [button.getAttribute('aria-label'), button.title, button.textContent.trim()],
      explore_menu_settings: [byId('exploreSettingsItem').textContent.trim()],
      popup_tour_open: [byId('exploreTourItem').textContent.trim()],
      passport_title: [byId('explorePassportItem').textContent.trim(), byId('passportTitle').textContent],
      trivia_link: [byId('exploreTriviaItem').textContent.trim()],
      passport_trivia: [byId('passportTriviaLink').textContent],
      passport_hint: [byId('passportHint').textContent],
      passport_close: [byId('passportClose').getAttribute('aria-label')]
    };
  };

  test('the menu and the passport are translated, and keep their icons', () => {
    initPassport(spanish);

    Object.entries(labels()).forEach(([key, texts]) => {
      texts.forEach((text) => expect(text).toBe(spanishMessages[key].message));
    });
    expect(document.querySelectorAll('.explore-menu-item > img')).toHaveLength(4);
  });

  test('a missing translation leaves an English label, never a blank one', () => {
    initPassport(spanish);
    updatePassportUi(untranslated);

    Object.entries(labels()).forEach(([key, texts]) => {
      texts.forEach((text) => expect(text).toBe(english.getMessage(key)));
    });
  });

  test('the button opens and closes the menu', () => {
    initPassport(english);

    openMenu();
    expect(isOpen('exploreMenuPanel')).toBe(true);
    expect(byId('exploreMenuButton').getAttribute('aria-expanded')).toBe('true');

    click(byId('exploreMenuButton'));
    expect(isOpen('exploreMenuPanel')).toBe(false);
    expect(byId('exploreMenuButton').getAttribute('aria-expanded')).toBe('false');
  });

  test('initialising twice does not double-bind the menu', () => {
    initPassport(english);
    initPassport(english);
    openMenu();
    // two listeners would open and immediately close it
    expect(isOpen('exploreMenuPanel')).toBe(true);
  });

  test.each([
    ['settings', 'exploreSettingsItem', 'public/options.html', [['settings_opened', { surface: 'explore' }]]],
    // the tour page reports its own opening
    ['tour', 'exploreTourItem', 'public/tour.html', []]
  ])('the %s item closes the menu and opens its page in a tab', (_, id, path, expectedEvents) => {
    initPassport(english);
    openMenu();
    click(byId(id));

    expect(isOpen('exploreMenuPanel')).toBe(false);
    expect(openedTabs).toEqual([`chrome-extension://id/${path}`]);
    expect(events).toEqual(expectedEvents);
  });

  test('the passport item swaps the menu for the passport and reports how many worlds are stamped', () => {
    markPlanetVisited('hoth');
    markPlanetVisited('naboo');
    initPassport(english);
    openPassport();

    expect(isOpen('exploreMenuPanel')).toBe(false);
    expect(isOpen('passportPanel')).toBe(true);
    expect(byId('passport').classList.contains('is-open')).toBe(true);
    expect(events).toEqual([['passport_opened', { planetsSeen: 2 }]]);
  });

  test.each([
    ['explore', 'exploreTriviaItem', openMenu],
    ['passport', 'passportTriviaLink', openPassport]
  ])('the trivia link in %s is left to the browser and counted under its place', (surface, id, open) => {
    initPassport(english);
    open();
    const event = click(byId(id));

    expect(event.defaultPrevented).toBe(false);
    expect(isOpen('exploreMenuPanel')).toBe(false);
    expect(events.filter(([name]) => name === 'trivia_opened')).toEqual([['trivia_opened', { surface }]]);
  });
});

describe('closing the menu and the passport', () => {
  const pressKey = (key) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));

  beforeEach(() => initPassport(english));

  test.each([
    ['Escape', () => pressKey('Escape')],
    ['a click elsewhere', () => click(byId('planet'))]
  ])('%s closes the open menu', (_, close) => {
    openMenu();
    close();
    expect(isOpen('exploreMenuPanel')).toBe(false);
    expect(byId('exploreMenuButton').getAttribute('aria-expanded')).toBe('false');
  });

  test.each([
    ['Escape', () => pressKey('Escape')],
    ['a click elsewhere', () => click(byId('planet'))],
    ['its close button', () => click(byId('passportClose'))],
    ['the menu button', () => click(byId('exploreMenuButton'))]
  ])('%s closes the open passport', (_, close) => {
    openPassport();
    close();
    expect(isOpen('passportPanel')).toBe(false);
    expect(byId('passport').classList.contains('is-open')).toBe(false);
  });

  test('clicks inside them and other keys leave them open', () => {
    openMenu();
    click(document.querySelector('.explore-menu-separator'));
    pressKey('Tab');
    expect(isOpen('exploreMenuPanel')).toBe(true);

    click(byId('explorePassportItem'));
    click(stampOf('hoth'));
    pressKey('Tab');
    expect(isOpen('passportPanel')).toBe(true);
  });
});

describe('passport stamps', () => {
  test.each([
    [0, '0%'], [1, '8%'], [13, '100%']
  ])('with %d worlds visited, the count and the progress bar say so', (visits, width) => {
    PLANET_RULES.slice(0, visits).forEach(({ id }) => markPlanetVisited(id));
    updatePassportUi(spanish);

    expect(byId('passportCount').textContent).toBe(`${visits}/13 mundos visitados`);
    expect(byId('passportProgressBar').style.width).toBe(width);
    expect(document.querySelectorAll('.passport-stamp.visited')).toHaveLength(visits);
    expect(document.querySelectorAll('.passport-stamp.locked')).toHaveLength(13 - visits);
  });

  test('a stamp shows its world by its translated name and own picture, and says if it is locked', () => {
    markPlanetVisited('hoth');
    updatePassportUi(createLocalizationMock({ ...spanishMessages, planet_hoth_name: { message: 'Hoth-L10N' } }));

    const hoth = stampOf('hoth');
    expect(hoth.classList.contains('visited')).toBe(true);
    expect(hoth.querySelector('.passport-stamp-name').textContent).toBe('Hoth-L10N');
    expect(hoth.querySelector('img').dataset.art).toBe('/public/assets/passport/hoth.webp');
    expect(hoth.querySelector('.passport-stamp-requirement-label').textContent).toBe('Requiere');
    expect(hoth.getAttribute('aria-label')).toBe('Hoth-L10N visitado requiere: Nieve, o 32°F o menos');

    const kamino = stampOf('kamino');
    expect(kamino.classList.contains('locked')).toBe(true);
    expect(kamino.querySelector('img').dataset.art).toBe('/public/assets/passport/kamino.webp');
    expect(kamino.getAttribute('aria-label')).toBe('Kamino bloqueado requiere: Lluvia, llovizna o tormentas');
  });

  test('the condition that unlocks a world is reachable by hover, keyboard and screen reader', () => {
    markPlanetVisited('hoth');
    updatePassportUi(english);

    expect(stamps()).toHaveLength(13);
    stamps().forEach((stamp) => {
      const tip = stamp.querySelector('.passport-stamp-requirement');
      const condition = tip.querySelector('.passport-stamp-requirement-text').textContent;

      expect(tip.querySelector('.passport-stamp-requirement-label').textContent).toBe('Requires');
      // an unfilled $1 would mean the rule passes too few temperatures for its message
      expect(condition).toMatch(/^[^$]+$/);
      // hover-only would strand keyboard users
      expect(stamp.tabIndex).toBe(0);
      expect(byId(stamp.getAttribute('aria-describedby'))).toBe(tip);
      expect(stamp.getAttribute('aria-label')).toEndWith(`requires: ${condition}`);
    });
    // no world shows the condition of another
    expect(new Set(PLANET_RULES.map(({ id }) => requirementOf(id))).size).toBe(13);
  });

  test('temperatures follow the preferred unit, also when it changes', () => {
    updatePassportUi(english);
    expect(requirementOf('hoth')).toBe('Snow, or 32°F and colder');
    expect(requirementOf('ahchTo')).toBe('Squalls, or 40°F–64°F with overcast skies by day');

    setPreferredUnit('celsius');
    updatePassportUi(english);
    expect(requirementOf('hoth')).toBe('Snow, or 0°C and colder');
    expect(requirementOf('ahchTo')).toBe('Squalls, or 4.5°C–18°C with overcast skies by day');
    expect(byId('passportGrid').textContent).not.toContain('°F');
  });

  test('a locale without the conditions drops the tooltip, and one with them brings it back', () => {
    updatePassportUi(english);
    const hoth = stampOf('hoth');

    updatePassportUi(untranslated);
    expect(stampOf('hoth')).toBe(hoth);
    expect(hoth.querySelector('.passport-stamp-requirement')).toBeNull();
    expect(hoth.hasAttribute('aria-describedby')).toBe(false);
    expect(hoth.tabIndex).toBe(-1);
    expect(hoth.getAttribute('aria-label')).toBe('Hoth locked');

    updatePassportUi(english);
    expect(requirementOf('hoth')).toBe('Snow, or 32°F and colder');
    expect(hoth.tabIndex).toBe(0);
    expect(byId(hoth.getAttribute('aria-describedby'))).toBe(hoth.querySelector('.passport-stamp-requirement'));
  });

  // Every weather render and every new stamp calls updatePassportUi. Rebuilding an open passport
  // would restart every decode from opacity 0 and drop keyboard focus.
  test('a new stamp lands in the open passport without disturbing it', () => {
    initPassport(english);
    openPassport();
    const before = stamps();
    const art = before[0].querySelector('img');
    art.dispatchEvent(new Event('load'));
    before[3].focus();

    markPlanetVisited('hoth');
    updatePassportUi(english);

    expect(stampOf('hoth').classList.contains('visited')).toBe(true);
    expect(stampOf('hoth').classList.contains('locked')).toBe(false);
    expect(byId('passportCount').textContent).toBe('1/13 worlds visited');

    expect(isOpen('passportPanel')).toBe(true);
    expect(byId('passport').classList.contains('is-open')).toBe(true);
    stamps().forEach((stamp, index) => expect(stamp).toBe(before[index]));
    expect(before[0].querySelector('img')).toBe(art);
    expect(art.classList.contains('loaded')).toBe(true);
    expect(document.activeElement).toBe(before[3]);
  });
});

// Serial decoding keeps the grid smooth on low-end devices.
describe('passport stamp art loading', () => {
  const stampArt = () => [...document.querySelectorAll('.passport-stamp-art')];
  const requested = () => stampArt().map((art) => art.getAttribute('src')).filter(Boolean);
  const urls = () => stampArt().map((art) => art.dataset.art);

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('tiles load one at a time, with a pause between them', () => {
    updatePassportUi(english);
    const art = stampArt();
    expect(requested()).toEqual(urls().slice(0, 1));

    art[0].dispatchEvent(new Event('load'));
    expect(art[0].classList.contains('loaded')).toBe(true);
    // not in the same frame as the one before
    expect(requested()).toHaveLength(1);

    jest.advanceTimersByTime(100);
    expect(requested()).toEqual(urls().slice(0, 2));
  });

  test('a missing asset does not stall the rest of the queue', () => {
    updatePassportUi(english);
    const art = stampArt();
    art[0].dispatchEvent(new Event('error'));
    jest.advanceTimersByTime(100);

    expect(art[0].classList.contains('loaded')).toBe(false);
    expect(requested()).toEqual(urls().slice(0, 2));
  });

  // the queue only moves on load or error, so a request that fires neither would
  // leave every other tile blank
  test('a request that never settles is given up on, and settling late starts nothing extra', () => {
    updatePassportUi(english);
    const [first] = stampArt();

    jest.advanceTimersByTime(20000);
    expect(requested()).toEqual(urls().slice(0, 2));

    first.dispatchEvent(new Event('load'));
    jest.advanceTimersByTime(100);
    expect(requested()).toHaveLength(2);
  });

  // A discarded tile keeps its load listener until the request resolves; if that late
  // completion advances the new queue, every rebuild adds another concurrent decode.
  test('art still in flight from a discarded grid cannot advance the new queue', () => {
    updatePassportUi(english);
    const [stale] = stampArt();

    // tiles gone, so the next render rebuilds instead of updating in place
    byId('passportGrid').innerHTML = '';
    updatePassportUi(english);
    expect(requested()).toHaveLength(1);

    stale.dispatchEvent(new Event('load'));
    jest.advanceTimersByTime(100);
    expect(requested()).toHaveLength(1);
  });

  describe('with IntersectionObserver', () => {
    const realObserver = globalThis.IntersectionObserver;
    let observers;

    beforeEach(() => {
      observers = [];
      globalThis.IntersectionObserver = class {
        constructor(callback) {
          this.callback = callback;
          this.watched = new Set();
          observers.push(this);
        }
        observe(element) { this.watched.add(element); }
        unobserve(element) { this.watched.delete(element); }
        disconnect() { this.watched.clear(); }
      };
    });

    afterEach(() => {
      if (realObserver) globalThis.IntersectionObserver = realObserver; else delete globalThis.IntersectionObserver;
    });

    test('art loads only for tiles that scroll into view, once each', () => {
      updatePassportUi(english);
      const [observer] = observers;
      const art = stampArt();

      expect(observers).toHaveLength(1);
      expect([...observer.watched]).toEqual(art);
      expect(requested()).toEqual([]);

      observer.callback([
        { isIntersecting: false, target: art[0] },
        { isIntersecting: true, target: art[2] }
      ], observer);

      expect(requested()).toEqual(['/public/assets/passport/endor.webp']);
      expect(observer.watched.has(art[0])).toBe(true);
      expect(observer.watched.has(art[2])).toBe(false);
    });
  });
});

// These float over the page outside .newtab-extras, so hyperspace hiding has to reach them
// explicitly, and has to survive updatePassportUi un-hiding the menu.
describe('explore menu during hyperspace', () => {
  const floating = () => ['.newtab-extras', '#googleAppsLauncher', '#kessillion', '#exploreMenu']
    .map((selector) => document.querySelector(selector));
  const hidden = () => floating().map((element) => element.classList.contains('hyperspace-hidden'));

  let background;

  beforeEach(() => {
    background = byId('background');
    background.classList.add('hyperspace');
    localStorage.setItem('showExtrasInHyperspace', 'false');
  });

  test('everything over the animation hides for it and comes back after it', async () => {
    newtab.applyHyperspaceHidden(document.querySelector('.newtab-extras'), background);
    expect(hidden()).toEqual([true, true, true, true]);

    // observers are told in the order they were added, so the page has reacted by then
    const changed = new Promise((resolve) => {
      new MutationObserver(resolve).observe(background, { attributes: true });
    });
    background.classList.replace('hyperspace', 'tatooine');
    await changed;
    expect(hidden()).toEqual([false, false, false, false]);
  });

  test('updatePassportUi revealing the menu does not undo hyperspace hiding', () => {
    newtab.applyHyperspaceHidden(document.querySelector('.newtab-extras'), background);
    updatePassportUi(english);

    expect(isOpen('exploreMenu')).toBe(true);
    expect(byId('exploreMenu').classList.contains('hyperspace-hidden')).toBe(true);
  });

  test('the setting keeps everything visible through hyperspace', () => {
    localStorage.setItem('showExtrasInHyperspace', 'true');
    // as left behind by a render before the user switched the setting on
    floating().forEach((element) => element.classList.add('hyperspace-hidden'));

    newtab.applyHyperspaceHidden(document.querySelector('.newtab-extras'), background);
    expect(hidden()).toEqual([false, false, false, false]);
  });
});
