import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createSpy, installDom, teardownDom } from './testUtils.js';
import { DEBOUNCE_MS } from '../config.js';
import { resetTelemetryForTests } from '../telemetry.js';

globalThis.__SWW_SKIP_INIT__ = true;

let search = null;

const searchEvent = (kind) => ({ type: 'track-event', name: 'search_performed', properties: { kind } });

beforeAll(async () => {
  search = await import('../search.js');
});

beforeEach(() => {
  installDom();
  globalThis.chrome = {
    runtime: { sendMessage: createSpy(async ({ type }) => (type === 'history-search' ? [] : { ok: true })) }
  };
});

afterEach(() => {
  teardownDom();
  delete globalThis.chrome;
});

describe('looksLikeUrl', () => {
  test('detects https URLs', () => {
    expect(search.looksLikeUrl('https://example.com')).toBe(true);
  });

  test('detects http URLs', () => {
    expect(search.looksLikeUrl('http://example.com')).toBe(true);
  });

  test('detects www prefix', () => {
    expect(search.looksLikeUrl('www.example.com')).toBe(true);
  });

  test('detects bare domains', () => {
    expect(search.looksLikeUrl('github.com')).toBe(true);
    expect(search.looksLikeUrl('example.co.uk')).toBe(true);
  });

  test('rejects plain text', () => {
    expect(search.looksLikeUrl('weather forecast')).toBe(false);
    expect(search.looksLikeUrl('hello world')).toBe(false);
  });

  test('rejects empty/null input', () => {
    expect(search.looksLikeUrl('')).toBe(false);
    expect(search.looksLikeUrl(null)).toBe(false);
    expect(search.looksLikeUrl(undefined)).toBe(false);
  });

  test('detects domains with paths', () => {
    expect(search.looksLikeUrl('github.com/user/repo')).toBe(true);
  });
});

describe('normalizeUrl', () => {
  test('returns URL unchanged if it has protocol', () => {
    expect(search.normalizeUrl('https://example.com')).toBe('https://example.com');
    expect(search.normalizeUrl('http://example.com')).toBe('http://example.com');
  });

  test('prepends https:// when no protocol', () => {
    expect(search.normalizeUrl('example.com')).toBe('https://example.com');
    expect(search.normalizeUrl('www.example.com')).toBe('https://www.example.com');
  });

  test('handles empty input', () => {
    expect(search.normalizeUrl('')).toBe('https://');
    expect(search.normalizeUrl(null)).toBe('https://');
  });
});

describe('debounce', () => {
  test('delays execution', async () => {
    const spy = createSpy();
    const debounced = search.debounce(spy, 50);
    debounced('a');
    expect(spy.calls.length).toBe(0);
    await new Promise((r) => setTimeout(r, 80));
    expect(spy.calls.length).toBe(1);
    expect(spy.calls[0][0]).toBe('a');
  });

  test('deduplicates rapid calls', async () => {
    const spy = createSpy();
    const debounced = search.debounce(spy, 50);
    debounced('a');
    debounced('b');
    debounced('c');
    await new Promise((r) => setTimeout(r, 80));
    expect(spy.calls.length).toBe(1);
    expect(spy.calls[0][0]).toBe('c');
  });

  test('cancel prevents execution', async () => {
    const spy = createSpy();
    const debounced = search.debounce(spy, 50);
    debounced('a');
    debounced.cancel();
    await new Promise((r) => setTimeout(r, 80));
    expect(spy.calls.length).toBe(0);
  });
});

describe('fetchHistorySuggestions', () => {
  test('does not query history for fewer than two characters', async () => {
    const sendMessage = createSpy(() => Promise.resolve([{ url: 'https://a.com/', title: 'A', visitCount: 1 }]));
    globalThis.chrome.runtime.sendMessage = sendMessage;
    expect(await search.fetchHistorySuggestions('a')).toEqual([]);
    expect(await search.fetchHistorySuggestions('')).toEqual([]);
    expect(sendMessage.calls.length).toBe(0);
  });

  test('asks the background worker with the history-search message', async () => {
    const sendMessage = createSpy(() => Promise.resolve([{ url: 'https://a.com/x', title: 'A', visitCount: 3 }]));
    globalThis.chrome.runtime.sendMessage = sendMessage;
    expect(await search.fetchHistorySuggestions('ab')).toEqual([{ title: 'A', url: 'https://a.com/x', visitCount: 3 }]);
    expect(sendMessage.calls).toEqual([[{ type: 'history-search', query: 'ab' }]]);
  });

  test('returns empty when chrome.runtime unavailable', async () => {
    delete globalThis.chrome;
    const result = await search.fetchHistorySuggestions('test');
    expect(result).toEqual([]);
  });

  test('deduplicates by hostname+pathname', async () => {
    globalThis.chrome.runtime.sendMessage = createSpy(() =>
      Promise.resolve([
        { url: 'https://github.com/user', title: 'GitHub 1', visitCount: 10 },
        // same page with a query string or fragment is the same suggestion
        { url: 'https://github.com/user?tab=repositories', title: 'GitHub 2', visitCount: 5 },
        { url: 'https://github.com/user#readme', title: 'GitHub 3', visitCount: 4 },
        // a different path on the same host is not
        { url: 'https://github.com/other', title: 'Other', visitCount: 9 },
        { url: 'https://google.com/', title: 'Google', visitCount: 8 },
        { url: 'not a url', title: 'Broken', visitCount: 99 },
        { title: 'No URL', visitCount: 99 }
      ])
    );
    const result = await search.fetchHistorySuggestions('gi');
    expect(result.map((item) => item.title)).toEqual(['GitHub 1', 'Other', 'Google']);
  });

  test('returns max 5 results sorted by visitCount', async () => {
    const items = Array.from({ length: 10 }, (_, i) => ({
      url: `https://site${i}.com/`,
      title: `Site ${i}`,
      visitCount: i
    }));
    globalThis.chrome.runtime.sendMessage = createSpy(() => Promise.resolve(items));
    const result = await search.fetchHistorySuggestions('site');
    expect(result.length).toBe(5);
    expect(result[0].visitCount).toBe(9);
    expect(result[4].visitCount).toBe(5);
  });

  test('returns empty when sendMessage rejects', async () => {
    globalThis.chrome.runtime.sendMessage = createSpy(() =>
      Promise.reject(new Error('Extension context invalidated'))
    );
    const result = await search.fetchHistorySuggestions('test');
    expect(result).toEqual([]);
  });
});

describe('renderSuggestions', () => {
  test('creates list items with favicon, title, url', () => {
    const container = document.createElement('ul');
    container.classList.add('hidden');
    document.body.appendChild(container);

    search.renderSuggestions(
      [{ title: 'GitHub', url: 'https://github.com', visitCount: 10 }],
      container,
      { onSelect: () => {} }
    );

    expect(container.classList.contains('hidden')).toBe(false);
    const items = container.querySelectorAll('.search-suggestion-item');
    expect(items.length).toBe(1);
    expect(items[0].querySelector('.suggestion-title').textContent).toBe('GitHub');
    expect(items[0].querySelector('.suggestion-url').textContent).toBe('https://github.com');
    expect(items[0].querySelector('.suggestion-favicon')).not.toBe(null);
  });

  test('adds hidden class on empty suggestions', () => {
    const container = document.createElement('ul');
    document.body.appendChild(container);

    search.renderSuggestions([], container);
    expect(container.classList.contains('hidden')).toBe(true);
  });

  test('handles null container gracefully', () => {
    expect(() => search.renderSuggestions([], null)).not.toThrow();
  });

  test('calls onSelect on mousedown', () => {
    const container = document.createElement('ul');
    document.body.appendChild(container);
    const spy = createSpy();

    search.renderSuggestions(
      [{ title: 'Test', url: 'https://test.com', visitCount: 1 }],
      container,
      { onSelect: spy }
    );

    const item = container.querySelector('.search-suggestion-item');
    const mousedown = new Event('mousedown', { bubbles: true });
    item.dispatchEvent(mousedown);
    expect(spy.calls.length).toBe(1);
    expect(spy.calls[0][0]).toBe('https://test.com');
  });
});

describe('handleKeyboardNavigation', () => {
  function setupSuggestions() {
    const container = document.createElement('ul');
    document.body.appendChild(container);
    search.renderSuggestions(
      [
        { title: 'First', url: 'https://first.com', visitCount: 3 },
        { title: 'Second', url: 'https://second.com', visitCount: 2 },
        { title: 'Third', url: 'https://third.com', visitCount: 1 }
      ],
      container,
      { onSelect: () => {} }
    );
    return container;
  }

  test('ArrowDown activates first item', () => {
    const container = setupSuggestions();
    const input = document.createElement('input');
    document.body.appendChild(input);
    const event = new KeyboardEvent('keydown', { key: 'ArrowDown' });

    search.handleKeyboardNavigation(event, {
      suggestionsContainer: container,
      searchInput: input,
      onSelect: () => {}
    });

    const items = container.querySelectorAll('.search-suggestion-item');
    expect(items[0].classList.contains('active')).toBe(true);
    expect(input.value).toBe('https://first.com');
  });

  test('ArrowDown wraps from last to first', () => {
    const container = setupSuggestions();
    const input = document.createElement('input');
    document.body.appendChild(input);
    const items = container.querySelectorAll('.search-suggestion-item');
    items[2].classList.add('active');

    const event = new KeyboardEvent('keydown', { key: 'ArrowDown' });
    search.handleKeyboardNavigation(event, {
      suggestionsContainer: container,
      searchInput: input,
      onSelect: () => {}
    });

    expect(items[2].classList.contains('active')).toBe(false);
    expect(items[0].classList.contains('active')).toBe(true);
  });

  test('ArrowUp activates last item from no selection', () => {
    const container = setupSuggestions();
    const input = document.createElement('input');
    document.body.appendChild(input);
    const event = new KeyboardEvent('keydown', { key: 'ArrowUp' });

    search.handleKeyboardNavigation(event, {
      suggestionsContainer: container,
      searchInput: input,
      onSelect: () => {}
    });

    const items = container.querySelectorAll('.search-suggestion-item');
    expect(items[2].classList.contains('active')).toBe(true);
    expect(input.value).toBe('https://third.com');
  });

  test('arrow keys step one item at a time and fill the input', () => {
    const container = setupSuggestions();
    const input = document.createElement('input');
    document.body.appendChild(input);
    const items = container.querySelectorAll('.search-suggestion-item');
    const active = () => [...items].map((item) => item.classList.contains('active'));
    const press = (key) => {
      const event = new KeyboardEvent('keydown', { key, cancelable: true });
      search.handleKeyboardNavigation(event, { suggestionsContainer: container, searchInput: input, onSelect: () => {} });
      return event;
    };

    press('ArrowDown');
    // the caret must not jump to the start of the input
    expect(press('ArrowDown').defaultPrevented).toBe(true);
    expect(active()).toEqual([false, true, false]);
    expect(input.value).toBe('https://second.com');

    press('ArrowDown');
    expect(active()).toEqual([false, false, true]);

    expect(press('ArrowUp').defaultPrevented).toBe(true);
    expect(active()).toEqual([false, true, false]);
    expect(input.value).toBe('https://second.com');

    press('ArrowUp');
    press('ArrowUp');
    expect(active()).toEqual([false, false, true]);
  });

  test('Enter with nothing highlighted leaves the form to submit', () => {
    const container = setupSuggestions();
    const spy = createSpy();
    const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
    search.handleKeyboardNavigation(event, { suggestionsContainer: container, searchInput: null, onSelect: spy });
    expect(spy.calls.length).toBe(0);
    expect(event.defaultPrevented).toBe(false);
  });

  test('Escape hides suggestions', () => {
    const container = setupSuggestions();
    const items = container.querySelectorAll('.search-suggestion-item');
    items[0].classList.add('active');
    const event = new KeyboardEvent('keydown', { key: 'Escape' });

    search.handleKeyboardNavigation(event, {
      suggestionsContainer: container,
      searchInput: null,
      onSelect: () => {}
    });

    expect(container.classList.contains('hidden')).toBe(true);
    expect(items[0].classList.contains('active')).toBe(false);
  });

  test('Enter selects active item', () => {
    const container = setupSuggestions();
    const items = container.querySelectorAll('.search-suggestion-item');
    items[1].classList.add('active');
    const spy = createSpy();
    const event = new KeyboardEvent('keydown', { key: 'Enter' });

    search.handleKeyboardNavigation(event, {
      suggestionsContainer: container,
      searchInput: null,
      onSelect: spy
    });

    expect(spy.calls.length).toBe(1);
    expect(spy.calls[0][0]).toBe('https://second.com');
  });

  test('does nothing with empty container', () => {
    const container = document.createElement('ul');
    document.body.appendChild(container);
    const event = new KeyboardEvent('keydown', { key: 'ArrowDown' });
    expect(() =>
      search.handleKeyboardNavigation(event, {
        suggestionsContainer: container,
        searchInput: null,
        onSelect: () => {}
      })
    ).not.toThrow();
  });
});

describe('handleSearchSubmit', () => {
  test('navigates to selectedUrl when provided', () => {
    const input = document.createElement('input');
    input.value = 'something';
    document.body.appendChild(input);
    const event = new Event('submit');
    const locationSpy = { href: '' };
    const origLocation = globalThis.window.location;
    Object.defineProperty(globalThis.window, 'location', { value: locationSpy, writable: true, configurable: true });

    search.handleSearchSubmit(event, { searchInput: input, selectedUrl: 'https://github.com' });
    expect(locationSpy.href).toBe('https://github.com');
    // the choice itself was counted when it was made
    expect(globalThis.chrome.runtime.sendMessage.calls).toEqual([]);

    Object.defineProperty(globalThis.window, 'location', { value: origLocation, writable: true, configurable: true });
  });

  test('navigates to URL when input looks like a URL', () => {
    const input = document.createElement('input');
    input.value = 'github.com';
    document.body.appendChild(input);
    const event = new Event('submit');
    const locationSpy = { href: '' };
    const origLocation = globalThis.window.location;
    Object.defineProperty(globalThis.window, 'location', { value: locationSpy, writable: true, configurable: true });

    search.handleSearchSubmit(event, { searchInput: input, selectedUrl: null });
    expect(locationSpy.href).toBe('https://github.com');
    expect(globalThis.chrome.runtime.sendMessage.calls).toEqual([[searchEvent('url')]]);

    Object.defineProperty(globalThis.window, 'location', { value: origLocation, writable: true, configurable: true });
  });

  test('sends search-query message for plain text', () => {
    const input = document.createElement('input');
    input.value = 'weather forecast';
    document.body.appendChild(input);
    const event = new Event('submit');

    search.handleSearchSubmit(event, { searchInput: input, selectedUrl: null });
    expect(globalThis.chrome.runtime.sendMessage.calls).toEqual([
      [searchEvent('query')],
      [{ type: 'search-query', text: 'weather forecast', disposition: 'CURRENT_TAB' }]
    ]);
  });

  test('does nothing for empty input', () => {
    const input = document.createElement('input');
    input.value = '   ';
    document.body.appendChild(input);
    const event = new Event('submit');

    search.handleSearchSubmit(event, { searchInput: input, selectedUrl: null });
    expect(globalThis.chrome.runtime.sendMessage.calls.length).toBe(0);
  });

  describe('falls back to a web search', () => {
    let locationSpy;
    let origLocation;

    beforeEach(() => {
      locationSpy = { href: '' };
      origLocation = globalThis.window.location;
      Object.defineProperty(globalThis.window, 'location', { value: locationSpy, writable: true, configurable: true });
    });

    afterEach(() => {
      Object.defineProperty(globalThis.window, 'location', { value: origLocation, writable: true, configurable: true });
    });

    const submit = async (text) => {
      const input = document.createElement('input');
      input.value = text;
      const event = new Event('submit', { cancelable: true });
      search.handleSearchSubmit(event, { searchInput: input, selectedUrl: null });
      await new Promise((resolve) => setTimeout(resolve, 0));
      return event;
    };
    const GOOGLE = 'https://www.google.com/search?q=weather%20%26%20wind';

    test('never when the background worker accepts the query', async () => {
      globalThis.chrome.runtime.sendMessage = createSpy(() => Promise.resolve({ ok: true }));
      const event = await submit('weather & wind');
      expect(locationSpy.href).toBe('');
      // the page must not reload with the form's default GET
      expect(event.defaultPrevented).toBe(true);
    });

    test.each([
      ['the worker reports it cannot search', () => Promise.resolve({ ok: false })],
      ['the message is rejected', () => Promise.reject(new Error('no receiver'))],
      ['sending throws', () => { throw new Error('context invalidated'); }]
    ])('when %s', async (_label, sendMessage) => {
      globalThis.chrome.runtime.sendMessage = createSpy(sendMessage);
      await submit('weather & wind');
      expect(locationSpy.href).toBe(GOOGLE);
    });

    test('when there is no extension runtime at all', async () => {
      delete globalThis.chrome;
      await submit('weather & wind');
      expect(locationSpy.href).toBe(GOOGLE);
    });
  });
});

describe('choosing a suggestion', () => {
  const FIRST = 'https://first.example/secret';
  const SECOND = 'https://second.example/';
  let pageLoads = 0;
  let locationSpy;
  let input;

  beforeEach(async () => {
    installDom(`
      <form id="searchForm"><input id="searchInput"><ul id="searchSuggestions" class="hidden"></ul></form>
    `);
    globalThis.chrome.runtime.sendMessage = createSpy(async ({ type }) => (type === 'history-search'
      ? [{ url: FIRST, title: 'First', visitCount: 2 }, { url: SECOND, title: 'Second', visitCount: 1 }]
      : { ok: true }));
    locationSpy = { href: '' };
    Object.defineProperty(globalThis.window, 'location', { value: locationSpy, writable: true, configurable: true });

    globalThis.__SWW_SKIP_INIT__ = false;
    try {
      // a query makes a second copy of the module, which runs its page start-up
      pageLoads += 1;
      await import(`../search.js?load=${pageLoads}`);
    } finally {
      globalThis.__SWW_SKIP_INIT__ = true;
    }

    input = document.getElementById('searchInput');
    await type('secret');
  });

  async function type(text) {
    input.value = text;
    input.dispatchEvent(new Event('input'));
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS + 30));
  }

  const press = (key) => input.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true }));
  const pick = (index) => document.querySelectorAll('.search-suggestion-item')[index]
    .dispatchEvent(new Event('mousedown', { cancelable: true }));
  const submit = () => document.getElementById('searchForm').dispatchEvent(new Event('submit', { cancelable: true }));
  const events = () => globalThis.chrome.runtime.sendMessage.calls
    .map(([message]) => message)
    .filter((message) => message.type === 'track-event');

  test('with the mouse is reported once, even if Enter follows before the page leaves', () => {
    pick(0);
    submit();
    expect(locationSpy.href).toBe(FIRST);
    // the whole message, so neither the address nor the typed text can ride along
    expect(events()).toEqual([searchEvent('suggestion')]);
  });

  test('with the keyboard is reported once, even if Enter repeats', () => {
    press('ArrowDown');
    press('ArrowDown');
    expect(events()).toEqual([]);
    press('Enter');
    press('Enter');
    expect(locationSpy.href).toBe(SECOND);
    expect(events()).toEqual([searchEvent('suggestion')]);
  });

  test('again after typing something new is a new choice', async () => {
    pick(0);
    await type('secrets');
    pick(0);
    expect(events()).toEqual([searchEvent('suggestion'), searchEvent('suggestion')]);
  });

  test('typing over a choice makes the submit an ordinary search', async () => {
    pick(0);
    await type('weather forecast');
    submit();
    expect(events()).toEqual([searchEvent('suggestion'), searchEvent('query')]);
  });
});

test('typing wakes the worker ahead of the submit', async () => {
  installDom('<form id="searchForm"><input id="searchInput"><ul id="searchSuggestions"></ul></form>');
  // forgets any wake-up an earlier test triggered
  resetTelemetryForTests();
  globalThis.__SWW_SKIP_INIT__ = false;
  try {
    await import('../search.js?wake');
    const input = document.getElementById('searchInput');
    input.value = 'g';
    input.dispatchEvent(new Event('input'));
    expect(globalThis.chrome.runtime.sendMessage.calls).toEqual([[{ type: 'wake' }]]);
  } finally {
    globalThis.__SWW_SKIP_INIT__ = true;
  }
});
