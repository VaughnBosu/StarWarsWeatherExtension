import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createSpy, installDom, installStorageMock, teardownDom } from './testUtils.js';
import { resetTelemetryForTests } from '../telemetry.js';
import { getFaviconUrl, getInitial, getShortcutLabel, getTopSites, renderShortcuts } from '../shortcuts.js';

beforeEach(() => {
  installStorageMock();
  installDom();
});

afterEach(() => {
  teardownDom();
  delete globalThis.localStorage;
});

describe('getFaviconUrl', () => {
  test('asks for an icon by hostname, never sending the path', () => {
    expect(getFaviconUrl('https://example.com/private/page?q=1'))
      .toBe('https://www.google.com/s2/favicons?sz=32&domain_url=example.com');
    expect(getFaviconUrl('https://example.com/', 16))
      .toBe('https://www.google.com/s2/favicons?sz=16&domain_url=example.com');
  });

  test('returns empty string for invalid URL', () => {
    expect(getFaviconUrl('not a url')).toBe('');
  });

  test.each([
    ['http://localhost:3000/'], ['http://intranet/wiki'], ['http://192.168.1.1/'], ['http://[::1]:8080/'],
    ['http://printer.local/'], ['https://git.corp.internal/'], ['http://nas.lan/'], ['http://router.home.arpa/'],
    ['http://printer.local./']
  ])('a private host is not sent to the favicon service: %s', (url) => {
    expect(getFaviconUrl(url)).toBe('');
  });

  test('public names that only resemble private ones keep their icon', () => {
    expect(getFaviconUrl('https://local.example.com/')).toContain('local.example.com');
    expect(getFaviconUrl('https://atlan.com/')).toContain('atlan.com');
  });
});

describe('getShortcutLabel', () => {
  test('uses title when available', () => {
    expect(getShortcutLabel({ title: 'GitHub', url: 'https://github.com' })).toBe('GitHub');
  });

  test('truncates long titles to 12 characters', () => {
    expect(getShortcutLabel({ title: 'A Very Long Title Here', url: 'https://example.com' })).toBe('A Very Long ');
  });

  test('returns url as last resort', () => {
    expect(getShortcutLabel({ title: '', url: 'not-a-url' })).toBe('not-a-url');
  });
});

describe('getInitial', () => {
  test('uses first character of title', () => {
    expect(getInitial({ title: 'gitHub', url: 'https://example.com' })).toBe('G');
  });

  test('returns ? for invalid input', () => {
    expect(getInitial({ title: '', url: '' })).toBe('?');
  });
});

// browsers report pages that never set a title with an empty or missing one
test.each([[''], ['   '], [null], [undefined]])('a site titled %p goes by its hostname without www', (title) => {
  const site = { title, url: 'https://www.example.com/path' };
  expect(getShortcutLabel(site)).toBe('example.com');
  expect(getInitial(site)).toBe('E');
});

test('an emoji at the cut, or as the initial, stays whole', () => {
  const site = { title: '🚀'.repeat(13), url: 'https://example.com' };
  expect(getShortcutLabel(site)).toBe('🚀'.repeat(12));
  expect(getInitial(site)).toBe('🚀');
});

describe('renderShortcuts', () => {
  function createContainer(getWidth = () => 560) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    Object.defineProperty(container, 'clientWidth', { configurable: true, get: getWidth });
    return container;
  }

  test('a tile links to its site under its icon, name and full title', () => {
    const container = createContainer();
    renderShortcuts([
      { title: 'GitHub: where the world builds software', url: 'https://github.com' },
      { title: '', url: 'https://untitled.example/' }
    ], container);

    const [tile, untitled, ...others] = container.querySelectorAll('.shortcut-tile');
    expect(others).toEqual([]);
    expect(tile.href).toBe('https://github.com/');
    expect(tile.title).toBe('GitHub: where the world builds software');
    expect(tile.querySelector('.shortcut-label').textContent).toBe('GitHub: wher');
    expect(tile.querySelector('.shortcut-icon img').src).toBe(getFaviconUrl('https://github.com'));
    expect(tile.querySelector('.shortcut-initial')).toBe(null);
    expect(untitled.title).toBe('https://untitled.example/');
  });

  test('an icon that fails to load is replaced by the letter', () => {
    const container = createContainer();
    renderShortcuts([{ title: 'GitHub', url: 'https://github.com' }], container);
    const icon = container.querySelector('.shortcut-icon');

    icon.querySelector('img').dispatchEvent(new Event('error'));
    expect(icon.querySelector('img')).toBe(null);
    expect(icon.querySelector('.shortcut-initial').textContent).toBe('G');
  });

  test('a private site gets the letter without asking for an icon', () => {
    const container = createContainer();
    renderShortcuts([{ title: 'Router', url: 'http://192.168.1.1/' }], container);
    expect(container.querySelector('img')).toBe(null);
    expect(container.querySelector('.shortcut-icon .shortcut-initial').textContent).toBe('R');
  });

  test('fills one row, and refits it when the width changes', () => {
    let width = 1920;
    const container = createContainer(() => width);
    const sites = Array.from({ length: 12 }, (_, i) => ({ title: `Site ${i}`, url: `https://site${i}.com` }));
    const tileCount = () => container.querySelectorAll('.shortcut-tile').length;

    renderShortcuts(sites, container);
    expect(tileCount()).toBe(7);

    // four 64px tiles and three 16px gaps take 304px
    width = 304;
    renderShortcuts(sites, container);
    expect(tileCount()).toBe(4);

    width = 303;
    renderShortcuts(sites, container);
    expect(tileCount()).toBe(3);
  });

  test('skips sites without url', () => {
    const container = createContainer();
    renderShortcuts([{ title: 'No URL' }, { title: 'Has URL', url: 'https://x.com' }], container);
    expect([...container.querySelectorAll('.shortcut-tile')].map((tile) => tile.href)).toEqual(['https://x.com/']);
  });

  describe('opening a tile', () => {
    let sendMessage;

    beforeEach(() => {
      // also forgets earlier wake-ups, which would throttle the ones here
      resetTelemetryForTests();
      sendMessage = createSpy(() => Promise.resolve({ ok: true }));
      globalThis.chrome = { runtime: { sendMessage } };
    });

    afterEach(() => {
      delete globalThis.chrome;
    });

    function renderTiles() {
      const container = document.createElement('div');
      document.body.appendChild(container);
      renderShortcuts([
        { title: 'Private', url: 'https://private.example/page', pinned: true },
        { title: 'Other', url: 'https://other.example/' }
      ], container);
      return container.querySelectorAll('.shortcut-tile');
    }

    test.each([
      ['a plain click', {}],
      ['a cmd-click', { metaKey: true }],
      ['a ctrl-click', { ctrlKey: true }],
      ['a shift-click', { shiftKey: true }]
    ])('%s is reported through the worker once and left to the browser', (_label, modifiers) => {
      const click = new window.MouseEvent('click', { bubbles: true, cancelable: true, ...modifiers });
      const tile = renderTiles()[1];
      let preventedByPage = null;
      // read before cancelling, so the test itself does not navigate
      document.body.addEventListener('click', (event) => {
        preventedByPage = event.defaultPrevented;
        event.preventDefault();
      });
      tile.dispatchEvent(click);

      expect(preventedByPage).toBe(false);
      expect(tile.href).toBe('https://other.example/');
      expect(sendMessage.calls).toEqual([
        [{ type: 'track-event', name: 'shortcut_clicked', properties: { slot: 2, pinned: false } }]
      ]);
    });

    test('a pinned tile is told apart by a flag, never by its name or address', () => {
      const tile = renderTiles()[0];
      tile.addEventListener('click', (event) => event.preventDefault());
      tile.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
      expect(sendMessage.calls.map(([message]) => message.properties)).toEqual([{ slot: 1, pinned: true }]);
    });

    test('pointing at or tabbing to a tile wakes the worker, at most once per idle period', () => {
      const realNow = Date.now;
      let now = realNow();
      Date.now = () => now;
      try {
        const tiles = renderTiles();
        tiles[0].dispatchEvent(new Event('pointerenter'));
        expect(sendMessage.calls).toEqual([[{ type: 'wake' }]]);
        tiles[1].dispatchEvent(new Event('focus'));
        expect(sendMessage.calls.length).toBe(1);

        // the worker may have been stopped after 30 idle seconds
        now += 30000;
        tiles[1].dispatchEvent(new Event('focus'));
        expect(sendMessage.calls.length).toBe(2);
      } finally {
        Date.now = realNow;
      }
    });
  });
});

// the page tests in newtab.test.js cover browser.topSites, and access being refused
test('top sites come from chrome.* where there is no browser.*', async () => {
  const sites = [{ title: 'Top', url: 'https://top.example/' }];
  globalThis.chrome = { topSites: { get: async () => sites } };
  try {
    expect(await getTopSites()).toEqual(sites);
  } finally {
    delete globalThis.chrome;
  }
});
