import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createSpy, installDom, teardownDom } from './testUtils.js';
import { DEBOUNCE_MS } from '../config.js';
import { debounce } from '../debounce.js';
import { resetTelemetryForTests } from '../telemetry.js';

globalThis.__SWW_SKIP_INIT__ = true;

const SEARCH_FORM = readFileSync(join(import.meta.dir, '..', '..', 'public', 'index.html'), 'utf8')
  .match(/<form id="searchForm"[\s\S]*?<\/form>/)[0];

let search = null;

beforeAll(async () => {
  search = await import('../search.js');
});

beforeEach(() => {
  // forgets any wake-up another test file triggered
  resetTelemetryForTests();
  installDom(SEARCH_FORM);
  globalThis.chrome = {
    runtime: { sendMessage: createSpy(async ({ type }) => (type === 'history-search' ? [] : { ok: true })) }
  };
});

afterEach(() => {
  jest.useRealTimers();
  // the fake clock can leave the last wake-up in the future
  resetTelemetryForTests();
  teardownDom();
  delete globalThis.chrome;
});

describe('looksLikeUrl', () => {
  test.each([
    ['https://example.com'], ['HTTP://localhost:3000'], ['www.example.com?page=2'], ['github.com'], ['example.co.uk'],
    ['github.com/user/repo'], ['  github.com  ']
  ])('%p is an address', (input) => {
    expect(search.looksLikeUrl(input)).toBe(true);
  });

  test.each([
    ['weather'], ['weather forecast'], ['what is example.com'], ['example.com is down'], ['either/or'], ['3.14'],
    ['e.g.'], ['']
  ])('%p is something to search for', (input) => {
    expect(search.looksLikeUrl(input)).toBe(false);
  });
});

describe('normalizeUrl', () => {
  test.each([
    ['https://example.com', 'https://example.com'],
    ['HTTP://example.com', 'HTTP://example.com'],
    ['example.com', 'https://example.com'],
    [' www.example.com ', 'https://www.example.com']
  ])('%p opens %s', (input, expected) => {
    expect(search.normalizeUrl(input)).toBe(expected);
  });
});

describe('debounce', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  test('runs once, with the latest arguments, when the calls have stopped for the whole wait', () => {
    const spy = createSpy();
    const debounced = debounce(spy, 50);
    debounced('a', 1);
    jest.advanceTimersByTime(40);
    debounced('b', 2);
    jest.advanceTimersByTime(49);
    expect(spy.calls).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(spy.calls).toEqual([['b', 2]]);
    jest.advanceTimersByTime(500);
    expect(spy.calls).toHaveLength(1);
  });

  test('cancel drops the waiting call, and a later call still runs', () => {
    const spy = createSpy();
    const debounced = debounce(spy, 50);
    debounced('a');
    debounced.cancel();
    jest.advanceTimersByTime(500);
    expect(spy.calls).toEqual([]);
    debounced('b');
    jest.advanceTimersByTime(50);
    expect(spy.calls).toEqual([['b']]);
  });
});

describe('fetchHistorySuggestions', () => {
  const answerWith = (items) => {
    globalThis.chrome.runtime.sendMessage = createSpy(async () => items);
  };

  test('does not query history for fewer than two characters', async () => {
    answerWith([{ url: 'https://a.com/', title: 'A', visitCount: 1 }]);
    expect(await search.fetchHistorySuggestions('a')).toEqual([]);
    expect(await search.fetchHistorySuggestions('')).toEqual([]);
    expect(globalThis.chrome.runtime.sendMessage.calls).toEqual([]);
  });

  test('asks the background worker with the history-search message', async () => {
    answerWith([{ url: 'https://a.com/x', title: 'A', visitCount: 3 }]);
    expect(await search.fetchHistorySuggestions('ab')).toEqual([{ title: 'A', url: 'https://a.com/x', visitCount: 3 }]);
    expect(globalThis.chrome.runtime.sendMessage.calls).toEqual([[{ type: 'history-search', query: 'ab' }]]);
  });

  test('lists a page once, and skips entries without a usable address', async () => {
    answerWith([
      { url: 'https://github.com/user', title: 'GitHub 1', visitCount: 10 },
      // same page with a query string or fragment is the same suggestion
      { url: 'https://github.com/user?tab=repositories', title: 'GitHub 2', visitCount: 5 },
      { url: 'https://github.com/user#readme', title: 'GitHub 3', visitCount: 4 },
      // a different path on the same host is not
      { url: 'https://github.com/other', title: 'Other', visitCount: 9 },
      // nor is the same path on another host
      { url: 'https://gitlab.com/user', title: 'GitLab', visitCount: 8 },
      { url: 'not a url', title: 'Broken', visitCount: 99 },
      { title: 'No URL', visitCount: 99 }
    ]);
    const result = await search.fetchHistorySuggestions('gi');
    expect(result.map((item) => item.title)).toEqual(['GitHub 1', 'Other', 'GitLab']);
  });

  test('keeps the five most visited, most visited first', async () => {
    answerWith([3, 7, 1, 6, 2, 5, 4].map((visitCount) => ({ url: `https://site${visitCount}.com/`, visitCount })));
    const result = await search.fetchHistorySuggestions('site');
    expect(result.map((item) => item.visitCount)).toEqual([7, 6, 5, 4, 3]);
  });

  test('takes entries whose title and visit count the browser left out', async () => {
    answerWith([
      { url: 'https://bare.com/' },
      { url: 'https://visited.com/', title: 'Visited', visitCount: 1 }
    ]);
    expect(await search.fetchHistorySuggestions('co')).toEqual([
      { title: 'Visited', url: 'https://visited.com/', visitCount: 1 },
      { title: '', url: 'https://bare.com/', visitCount: 0 }
    ]);
  });

  test('is empty when the worker answers with nothing', async () => {
    answerWith(undefined);
    expect(await search.fetchHistorySuggestions('ab')).toEqual([]);
  });

  test('does not repeat a lookup the worker answered', async () => {
    const historySearch = createSpy(async () => [{ url: 'https://a.com/x', title: 'A', visitCount: 3 }]);
    globalThis.chrome.history = { search: historySearch };
    expect(await search.fetchHistorySuggestions('ab')).toEqual([]);
    expect(historySearch.calls).toEqual([]);
  });

  describe('with no worker to answer', () => {
    beforeEach(() => {
      globalThis.chrome.runtime.sendMessage = createSpy(() => Promise.reject(new Error('no receiver')));
    });

    test('searches all of history from the page', async () => {
      const historySearch = createSpy(async () => [{ url: 'https://a.com/x', title: 'A', visitCount: 3 }]);
      globalThis.chrome.history = { search: historySearch };
      expect(await search.fetchHistorySuggestions('ab')).toEqual([{ title: 'A', url: 'https://a.com/x', visitCount: 3 }]);
      // without a start time the browser only looks at the last day
      expect(historySearch.calls).toEqual([[{ text: 'ab', maxResults: 10, startTime: 0 }]]);
    });

    test.each([
      ['the history permission is missing', undefined],
      ['that rejects', { search: () => Promise.reject(new Error('fail')) }],
      ['that throws', { search: () => { throw new Error('not available in this context'); } }]
    ])('is empty when %s', async (_label, history) => {
      globalThis.chrome.history = history;
      expect(await search.fetchHistorySuggestions('ab')).toEqual([]);
    });

    test('is empty when there are no extension APIs at all', async () => {
      delete globalThis.chrome;
      expect(await search.fetchHistorySuggestions('ab')).toEqual([]);
    });
  });
});

describe('renderSuggestions', () => {
  const render = (suggestions) => {
    const container = document.getElementById('searchSuggestions');
    search.renderSuggestions(suggestions, container);
    return container;
  };

  test('shows the title, address and site icon of each suggestion', () => {
    const container = render([{ title: 'GitHub', url: 'https://github.com/private/page' }, { title: 'B', url: 'https://b.com/' }]);

    expect(container.classList.contains('hidden')).toBe(false);
    const items = container.querySelectorAll('[role="option"]');
    expect(items).toHaveLength(2);
    expect(items[0].querySelector('.suggestion-text .suggestion-title').textContent).toBe('GitHub');
    expect(items[0].querySelector('.suggestion-text .suggestion-url').textContent).toBe('https://github.com/private/page');
    // the icon service learns the site, never the page
    expect(items[0].querySelector('img.suggestion-favicon').src).toBe('https://www.google.com/s2/favicons?sz=16&domain_url=github.com');
  });

  test('a site on the home network has no icon, rather than a broken one', () => {
    const container = render([{ title: 'Router', url: 'http://192.168.1.1/' }]);
    expect(container.querySelector('.suggestion-title').textContent).toBe('Router');
    expect(container.querySelectorAll('img')).toHaveLength(0);
  });

  test('a page without a title is named by its address', () => {
    const container = render([{ title: '', url: 'https://a.com/x' }]);
    expect(container.querySelector('.suggestion-title').textContent).toBe('https://a.com/x');
  });

  test('the title and address of a page are shown as text, never as markup', () => {
    const title = '<b>hi</b>';
    const url = 'http://localhost/?a=<b>1</b>&amp;b=2';
    const container = render([{ title, url }]);
    expect(container.querySelector('.suggestion-title').textContent).toBe(title);
    expect(container.querySelector('.suggestion-url').textContent).toBe(url);
  });

  test('new suggestions replace the old ones, and none hides the list', () => {
    render([{ title: 'Old', url: 'https://old.com/' }]);
    const container = render([{ title: 'New', url: 'https://new.com/' }]);
    expect([...container.querySelectorAll('.suggestion-title')].map((el) => el.textContent)).toEqual(['New']);

    render([]);
    expect(container.children).toHaveLength(0);
    expect(container.classList.contains('hidden')).toBe(true);
  });
});

describe('the search box on the page', () => {
  const FIRST = 'https://first.example/secret';
  const SECOND = 'https://second.example/';
  const THIRD = 'https://third.example/';
  const searchEvent = (kind) => ({ type: 'track-event', name: 'search_performed', properties: { kind } });
  const searchQuery = (text) => ({ type: 'search-query', text, disposition: 'CURRENT_TAB' });

  let pageLoads = 0;
  let locationSpy;
  let input;
  let list;

  beforeEach(async () => {
    globalThis.chrome.runtime.sendMessage = createSpy(async ({ type }) => (type === 'history-search'
      ? [
        { url: FIRST, title: 'First', visitCount: 3 },
        { url: SECOND, title: 'Second', visitCount: 2 },
        { url: THIRD, title: 'Third', visitCount: 1 }
      ]
      : { ok: true }));
    locationSpy = { href: '' };
    Object.defineProperty(globalThis.window, 'location', { value: locationSpy, writable: true, configurable: true });
    input = document.getElementById('searchInput');
    list = document.getElementById('searchSuggestions');

    globalThis.__SWW_SKIP_INIT__ = false;
    try {
      // a query makes a second copy of the module, which runs its page start-up
      pageLoads += 1;
      await import(`../search.js?load=${pageLoads}`);
    } finally {
      globalThis.__SWW_SKIP_INIT__ = true;
    }
    jest.useFakeTimers();
  });

  /** Lets promise callbacks run; the clock itself is stopped. */
  const settle = async () => {
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }
  };
  const type = (text) => {
    input.value = text;
    input.dispatchEvent(new Event('input'));
  };
  const pause = async (ms = DEBOUNCE_MS) => {
    jest.advanceTimersByTime(ms);
    await settle();
  };
  const typeAndPause = async (text) => {
    type(text);
    await pause();
  };
  const submit = () => {
    const event = new Event('submit', { cancelable: true });
    document.getElementById('searchForm').dispatchEvent(event);
    return event;
  };
  /** As in a browser, Enter submits the form unless the page handled the key. */
  const press = (key) => {
    const event = new KeyboardEvent('keydown', { key, cancelable: true });
    input.dispatchEvent(event);
    if (key === 'Enter' && !event.defaultPrevented) submit();
    return event;
  };
  const pick = (index) => {
    const event = new Event('mousedown', { cancelable: true });
    list.children[index].dispatchEvent(event);
    return event;
  };
  const listIsOpen = () => !list.classList.contains('hidden');
  const highlighted = () => [...list.children].map((item) => item.classList.contains('active'));
  const sent = (...types) => globalThis.chrome.runtime.sendMessage.calls
    .map(([message]) => message)
    .filter((message) => types.includes(message.type));

  describe('while typing', () => {
    test('looks up the last text once typing pauses, and opens the list', async () => {
      type('s');
      type('se');
      type(' sec ');
      await pause(DEBOUNCE_MS - 1);
      expect(sent('history-search')).toEqual([]);
      expect(listIsOpen()).toBe(false);

      await pause(1);
      expect(sent('history-search')).toEqual([{ type: 'history-search', query: 'sec' }]);
      expect(listIsOpen()).toBe(true);
      expect(list.children).toHaveLength(3);
    });

    test('two characters are enough for a lookup', async () => {
      await typeAndPause('se');
      expect(sent('history-search')).toHaveLength(1);
    });

    test('deleting back to one character closes the list and drops the waiting lookup', async () => {
      await typeAndPause('sec');
      type('se');
      type('s ');
      expect(listIsOpen()).toBe(false);
      expect(list.children).toHaveLength(0);
      await pause();
      expect(sent('history-search')).toHaveLength(1);
      expect(listIsOpen()).toBe(false);
    });

    test('wakes the worker ahead of the submit', () => {
      type('g');
      expect(globalThis.chrome.runtime.sendMessage.calls).toEqual([[{ type: 'wake' }]]);
    });
  });

  describe('keyboard', () => {
    test('arrow keys step through the list, wrap at both ends and fill the box', async () => {
      await typeAndPause('secret');
      // the caret must not jump to the start of the input
      expect(press('ArrowDown').defaultPrevented).toBe(true);
      expect(highlighted()).toEqual([true, false, false]);
      expect(input.value).toBe(FIRST);

      press('ArrowDown');
      expect(highlighted()).toEqual([false, true, false]);
      expect(input.value).toBe(SECOND);

      press('ArrowDown');
      press('ArrowDown');
      expect(highlighted()).toEqual([true, false, false]);

      expect(press('ArrowUp').defaultPrevented).toBe(true);
      expect(highlighted()).toEqual([false, false, true]);
      expect(input.value).toBe(THIRD);

      press('ArrowUp');
      expect(highlighted()).toEqual([false, true, false]);
      press('ArrowUp');
      expect(highlighted()).toEqual([true, false, false]);
    });

    test('ArrowUp starts from the last suggestion', async () => {
      await typeAndPause('secret');
      press('ArrowUp');
      expect(highlighted()).toEqual([false, false, true]);
    });

    test('arrow keys are left to the box while there is no list', () => {
      type('se');
      expect(press('ArrowDown').defaultPrevented).toBe(false);
      expect(press('ArrowUp').defaultPrevented).toBe(false);
      expect(input.value).toBe('se');
    });

    test('Enter with nothing highlighted searches for the typed text', async () => {
      await typeAndPause('secret');
      press('Enter');
      expect(sent('search-query')).toEqual([searchQuery('secret')]);
      expect(locationSpy.href).toBe('');
    });

    test('Escape closes the list and forgets the highlighted suggestion', async () => {
      await typeAndPause('secret');
      press('ArrowDown');
      press('Escape');
      expect(listIsOpen()).toBe(false);

      type('weather forecast');
      press('Enter');
      expect(sent('search-query')).toEqual([searchQuery('weather forecast')]);
      expect(locationSpy.href).toBe('');
    });

    test('typing over a highlighted suggestion searches for the new text, without waiting for a lookup', async () => {
      await typeAndPause('secret');
      press('ArrowDown');
      type('weather forecast');
      press('Enter');
      expect(locationSpy.href).toBe('');
      expect(sent('search-query')).toEqual([searchQuery('weather forecast')]);
      expect(highlighted()).toEqual([false, false, false]);
    });
  });

  describe('when a lookup is slow', () => {
    let answers;
    const titles = () => [...list.querySelectorAll('.suggestion-title')].map((el) => el.textContent);
    /** Answers the lookup for `query` with one page, named after it. */
    const answer = async (query) => {
      answers[query]([{ url: `https://${query}.example/`, title: query, visitCount: 1 }]);
      await settle();
    };

    beforeEach(() => {
      answers = {};
      globalThis.chrome.runtime.sendMessage = createSpy(({ type: kind, query }) => (kind === 'history-search'
        ? new Promise((resolve) => { answers[query] = resolve; })
        : Promise.resolve({ ok: true })));
      input.focus();
    });

    test('an answer for older text does not replace the newer one', async () => {
      await typeAndPause('se');
      await typeAndPause('sec');
      await answer('sec');
      await answer('se');
      expect(titles()).toEqual(['sec']);
      expect(listIsOpen()).toBe(true);
    });

    test('an answer after the box was cleared is dropped', async () => {
      await typeAndPause('se');
      type('');
      await answer('se');
      expect(listIsOpen()).toBe(false);
      expect(titles()).toEqual([]);
    });

    test('an answer does not swap the list under a highlighted suggestion', async () => {
      await typeAndPause('se');
      await answer('se');
      await typeAndPause('sec');
      press('ArrowDown');
      await answer('sec');
      expect(titles()).toEqual(['se']);
      expect(highlighted()).toEqual([true]);
    });

    test.each([
      ['Escape', () => press('Escape')],
      ['leaving the box', () => input.blur()]
    ])('an answer after %s leaves the list closed, and is there on coming back', async (_label, close) => {
      await typeAndPause('se');
      await answer('se');
      await typeAndPause('sec');
      close();
      await pause(1000);
      await answer('sec');
      expect(listIsOpen()).toBe(false);

      input.blur();
      input.focus();
      expect(listIsOpen()).toBe(true);
      expect(titles()).toEqual(['sec']);
    });

    test('Escape before the lookup has started keeps the list closed too', async () => {
      type('se');
      press('Escape');
      await pause();
      await answer('se');
      expect(listIsOpen()).toBe(false);
    });

    test('typing on after Escape opens the list again', async () => {
      await typeAndPause('se');
      press('Escape');
      await typeAndPause('sec');
      // only Escape closes it
      press('ArrowLeft');
      await answer('sec');
      expect(listIsOpen()).toBe(true);
    });

    test('an answer after leaving and coming back opens the list', async () => {
      await typeAndPause('se');
      input.blur();
      await pause(1000);
      input.focus();
      await answer('se');
      expect(listIsOpen()).toBe(true);
    });
  });

  describe('losing and regaining focus', () => {
    const LONGER_THAN_THE_HIDE_DELAY = 1000;

    beforeEach(async () => {
      input.focus();
      await typeAndPause('se');
    });

    test('leaving the box closes the list, and coming back reopens it', async () => {
      input.blur();
      await pause(LONGER_THAN_THE_HIDE_DELAY);
      expect(listIsOpen()).toBe(false);
      input.focus();
      expect(listIsOpen()).toBe(true);
    });

    test('coming straight back keeps the list open', async () => {
      input.blur();
      input.focus();
      await pause(LONGER_THAN_THE_HIDE_DELAY);
      expect(listIsOpen()).toBe(true);
    });

    test('an empty list stays closed', async () => {
      type('');
      input.blur();
      await pause(LONGER_THAN_THE_HIDE_DELAY);
      type('no matches yet');
      input.focus();
      expect(listIsOpen()).toBe(false);
    });
  });

  describe('choosing a suggestion', () => {
    beforeEach(() => typeAndPause('secret'));

    test('with the mouse is reported once, even if Enter follows before the page leaves', () => {
      // otherwise the box loses focus, which closes the list under the pointer
      expect(pick(0).defaultPrevented).toBe(true);
      expect(locationSpy.href).toBe(FIRST);
      // Enter goes there again, for when the first attempt was stopped
      locationSpy.href = '';
      submit();
      expect(locationSpy.href).toBe(FIRST);
      // the whole message, so neither the address nor the typed text can ride along
      expect(sent('track-event', 'search-query')).toEqual([searchEvent('suggestion')]);
    });

    test('with the keyboard is reported once, even if Enter repeats', () => {
      press('ArrowDown');
      press('ArrowDown');
      expect(sent('track-event')).toEqual([]);
      press('Enter');
      press('Enter');
      expect(locationSpy.href).toBe(SECOND);
      expect(sent('track-event', 'search-query')).toEqual([searchEvent('suggestion')]);
    });

    test('again after typing something new is a new choice', async () => {
      pick(0);
      await typeAndPause('secrets');
      pick(0);
      expect(sent('track-event')).toEqual([searchEvent('suggestion'), searchEvent('suggestion')]);
    });

    test('and then typing over it makes the submit an ordinary search', async () => {
      pick(0);
      await typeAndPause('weather forecast');
      submit();
      expect(sent('track-event', 'search-query'))
        .toEqual([searchEvent('suggestion'), searchEvent('query'), searchQuery('weather forecast')]);
    });
  });

  describe('submitting', () => {
    const GOOGLE = 'https://www.google.com/search?q=weather%20%26%20wind';
    /** Submits a search that the worker answers with `reply`. */
    const submitWithWorkerReply = async (reply) => {
      globalThis.chrome.runtime.sendMessage = createSpy((message) => (message.type === 'search-query'
        ? reply()
        : Promise.resolve({ ok: true })));
      input.value = 'weather & wind';
      const event = submit();
      await settle();
      return event;
    };

    test('an address opens it, and only its kind is reported', () => {
      input.value = ' github.com/secret ';
      submit();
      expect(locationSpy.href).toBe('https://github.com/secret');
      expect(globalThis.chrome.runtime.sendMessage.calls).toEqual([[searchEvent('url')]]);
    });

    test('anything else goes to the worker to search, and only its kind is reported', async () => {
      const event = await submitWithWorkerReply(() => Promise.resolve({ ok: true }));
      expect(globalThis.chrome.runtime.sendMessage.calls).toEqual([
        [searchEvent('query')],
        [searchQuery('weather & wind')]
      ]);
      expect(locationSpy.href).toBe('');
      // the page must not reload with the form's default GET
      expect(event.defaultPrevented).toBe(true);
    });

    test('blank text does nothing', () => {
      input.value = '   ';
      expect(submit().defaultPrevented).toBe(true);
      expect(globalThis.chrome.runtime.sendMessage.calls).toEqual([]);
      expect(locationSpy.href).toBe('');
    });

    test.each([
      ['the worker reports it cannot search', () => Promise.resolve({ ok: false })],
      ['the message is rejected', () => Promise.reject(new Error('no receiver'))],
      ['sending throws', () => { throw new Error('context invalidated'); }]
    ])('when %s, the page uses the default search engine itself', async (_label, reply) => {
      globalThis.chrome.search = { query: createSpy(() => Promise.resolve()) };
      await submitWithWorkerReply(reply);
      expect(globalThis.chrome.search.query.calls).toEqual([[{ text: 'weather & wind', disposition: 'CURRENT_TAB' }]]);
      expect(locationSpy.href).toBe('');
    });

    test.each([
      ['is missing', undefined],
      ['rejects', { query: () => Promise.reject(new Error('No default search provider')) }],
      ['throws', { query: () => { throw new Error('unavailable'); } }]
    ])('when the search API of the page %s too, it opens Google', async (_label, api) => {
      globalThis.chrome.search = api;
      await submitWithWorkerReply(() => Promise.resolve({ ok: false }));
      expect(locationSpy.href).toBe(GOOGLE);
    });

    test('without any extension APIs it opens Google', async () => {
      delete globalThis.chrome;
      input.value = 'weather & wind';
      submit();
      await settle();
      expect(locationSpy.href).toBe(GOOGLE);
    });
  });
});
