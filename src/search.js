import { getFaviconUrl } from './shortcuts.js';
import { debounce } from './debounce.js';
import { SUGGESTION_LIMIT, DEBOUNCE_MS } from './config.js';
import { trackBeforeLeaving, wakeWorker } from './telemetry.js';

const SHOULD_INIT = !(typeof globalThis !== 'undefined' && globalThis.__SWW_SKIP_INIT__ === true);

export function looksLikeUrl(input) {
  if (!input || typeof input !== 'string') return false;
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^www\./i.test(trimmed)) return true;
  // bare domain: a dot, no spaces, plausible TLD
  if (/^[^\s/]+\.[a-z]{2,}(\/\S*)?$/i.test(trimmed)) return true;
  return false;
}

export function normalizeUrl(input) {
  const trimmed = (input || '').trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

/** For when no worker answers. Yields nothing without the history permission. */
async function searchHistoryFromPage(query) {
  try {
    return await chrome.history.search({ text: query, maxResults: 10, startTime: 0 });
  } catch {
    return [];
  }
}

export async function fetchHistorySuggestions(query) {
  if (!query || query.length < 2) return [];

  let results;
  try {
    results = await chrome.runtime.sendMessage({ type: 'history-search', query });
  } catch {
    results = await searchHistoryFromPage(query);
  }
  if (!Array.isArray(results)) return [];

  const seen = new Set();
  const unique = [];
  for (const item of results) {
    if (!item.url) continue;
    try {
      const { hostname, pathname } = new URL(item.url);
      const key = hostname + pathname;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push({ title: item.title || '', url: item.url, visitCount: item.visitCount || 0 });
    } catch {
      continue;
    }
  }

  unique.sort((a, b) => b.visitCount - a.visitCount);
  return unique.slice(0, SUGGESTION_LIMIT);
}

export function renderSuggestions(suggestions, container, { onSelect } = {}) {
  if (!container) return;
  container.innerHTML = '';

  if (!Array.isArray(suggestions) || suggestions.length === 0) {
    container.classList.add('hidden');
    return;
  }

  for (const suggestion of suggestions) {
    const li = document.createElement('li');
    li.className = 'search-suggestion-item';
    li.setAttribute('role', 'option');
    li.dataset.url = suggestion.url;

    const faviconUrl = getFaviconUrl(suggestion.url, 16);
    if (faviconUrl) {
      const img = document.createElement('img');
      img.src = faviconUrl;
      img.alt = '';
      img.width = 16;
      img.height = 16;
      img.className = 'suggestion-favicon';
      li.appendChild(img);
    }

    const textWrapper = document.createElement('div');
    textWrapper.className = 'suggestion-text';

    const titleEl = document.createElement('span');
    titleEl.className = 'suggestion-title';
    titleEl.textContent = suggestion.title || suggestion.url;
    textWrapper.appendChild(titleEl);

    const urlEl = document.createElement('span');
    urlEl.className = 'suggestion-url';
    urlEl.textContent = suggestion.url;
    textWrapper.appendChild(urlEl);

    li.appendChild(textWrapper);

    // mousedown + preventDefault so blur doesn't hide the dropdown before click fires
    li.addEventListener('mousedown', (e) => {
      e.preventDefault();
      if (onSelect) onSelect(suggestion.url);
    });

    container.appendChild(li);
  }

  container.classList.remove('hidden');
}

export function handleKeyboardNavigation(event, { suggestionsContainer, searchInput, onSelect }) {
  if (!suggestionsContainer) return;

  const items = suggestionsContainer.querySelectorAll('.search-suggestion-item');
  if (items.length === 0) return;

  const activeItem = suggestionsContainer.querySelector('.search-suggestion-item.active');
  let activeIndex = -1;
  if (activeItem) {
    activeIndex = Array.from(items).indexOf(activeItem);
  }

  if (event.key === 'ArrowDown') {
    event.preventDefault();
    if (activeItem) activeItem.classList.remove('active');
    const next = activeIndex + 1 < items.length ? activeIndex + 1 : 0;
    items[next].classList.add('active');
    if (searchInput) searchInput.value = items[next].dataset.url;
    return;
  }

  if (event.key === 'ArrowUp') {
    event.preventDefault();
    if (activeItem) activeItem.classList.remove('active');
    const prev = activeIndex - 1 >= 0 ? activeIndex - 1 : items.length - 1;
    items[prev].classList.add('active');
    if (searchInput) searchInput.value = items[prev].dataset.url;
    return;
  }

  if (event.key === 'Escape') {
    suggestionsContainer.classList.add('hidden');
    if (activeItem) activeItem.classList.remove('active');
    return;
  }

  if (event.key === 'Enter' && activeItem) {
    event.preventDefault();
    if (onSelect) onSelect(activeItem.dataset.url);
  }
}

/** Still the default search engine; Google is the last resort, so a submit never does nothing. */
async function searchFromPage(query) {
  try {
    await chrome.search.query({ text: query, disposition: 'CURRENT_TAB' });
  } catch {
    window.location.href = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
  }
}

export function handleSearchSubmit(event, { searchInput, selectedUrl }) {
  if (event) event.preventDefault();
  if (!searchInput) return;

  if (selectedUrl) {
    // only Enter after a choice gets here, and selectSuggestion already counted that choice
    window.location.href = selectedUrl;
    return;
  }

  const query = searchInput.value.trim();
  if (!query) return;

  trackBeforeLeaving('search_performed', { kind: looksLikeUrl(query) ? 'url' : 'query' });

  if (looksLikeUrl(query)) {
    window.location.href = normalizeUrl(query);
    return;
  }

  // The background worker hands the query to the browser's default search engine. If it
  // cannot (no worker, or the message fails), the page asks the browser itself.
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    searchFromPage(query);
    return;
  }

  try {
    Promise.resolve(chrome.runtime.sendMessage({ type: 'search-query', text: query, disposition: 'CURRENT_TAB' }))
      .then((response) => {
        if (response?.ok === false) searchFromPage(query);
      }, () => searchFromPage(query));
  } catch {
    searchFromPage(query);
  }
}

if (SHOULD_INIT && typeof document !== 'undefined') {
  const form = document.getElementById('searchForm');
  const searchInput = document.getElementById('searchInput');
  const suggestionsContainer = document.getElementById('searchSuggestions');

  if (form && searchInput && suggestionsContainer) {
    let selectedSuggestion = null;
    // closed by Escape or by leaving the box, until typing or coming back
    let listClosed = false;

    function selectSuggestion(url) {
      // Enter can repeat the same choice while the page is still loading; count it once
      if (url !== selectedSuggestion) {
        trackBeforeLeaving('search_performed', { kind: 'suggestion' });
      }
      selectedSuggestion = url;
      window.location.href = url;
    }

    form.addEventListener('submit', (e) => {
      handleSearchSubmit(e, { searchInput, selectedUrl: selectedSuggestion });
    });

    const debouncedFetch = debounce(async (query) => {
      const suggestions = await fetchHistorySuggestions(query);
      // the text has changed since, or an arrow key has put a suggestion in the box
      if (query !== searchInput.value.trim()) return;
      renderSuggestions(suggestions, suggestionsContainer, { onSelect: selectSuggestion });
      // kept up to date while closed, for when focus reopens it
      if (listClosed) suggestionsContainer.classList.add('hidden');
    }, DEBOUNCE_MS);

    searchInput.addEventListener('input', () => {
      wakeWorker();
      selectedSuggestion = null;
      listClosed = false;
      // Enter must act on the new text, not on what was highlighted before it
      suggestionsContainer.querySelector('.search-suggestion-item.active')?.classList.remove('active');
      const query = searchInput.value.trim();
      if (query.length < 2) {
        suggestionsContainer.classList.add('hidden');
        suggestionsContainer.innerHTML = '';
        debouncedFetch.cancel();
        return;
      }
      debouncedFetch(query);
    });

    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') listClosed = true;
      handleKeyboardNavigation(e, {
        suggestionsContainer,
        searchInput,
        onSelect: selectSuggestion
      });
    });

    let blurTimer = null;
    searchInput.addEventListener('blur', () => {
      listClosed = true;
      blurTimer = setTimeout(() => {
        suggestionsContainer.classList.add('hidden');
      }, 150);
    });

    searchInput.addEventListener('focus', () => {
      listClosed = false;
      if (blurTimer) {
        clearTimeout(blurTimer);
        blurTimer = null;
      }
      if (searchInput.value.trim().length >= 2 && suggestionsContainer.children.length > 0) {
        suggestionsContainer.classList.remove('hidden');
      }
    });
  }
}
