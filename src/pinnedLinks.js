import { MAX_PINNED_LINKS } from './config.js';
import { normalizePinnedUrl } from './links.js';
import { getPinnedLinks, setPinnedLinks, STORAGE_KEYS } from './storage.js';
import { trackBeforeLeaving } from './telemetry.js';

/** Builds the message on screen from a localization, so a language change can redo it. */
let statusMessage = null;

/** The pinned links form, which only the settings page has; elsewhere this does nothing. */
export function initPinnedLinks({ getLocalization, onChange }) {
  const form = document.getElementById('pinnedLinksForm');
  if (!form) {
    return;
  }

  statusMessage = null;
  const urlInput = document.getElementById('pinnedLinkUrl');
  const nameInput = document.getElementById('pinnedLinkName');

  function showStatus(message) {
    statusMessage = message;
    renderStatus(getLocalization());
  }

  function finishChange(message) {
    renderPinnedLinks(getLocalization());
    showStatus(message);
    onChange();
    // how many, never which
    trackBeforeLeaving('setting_changed', {
      setting: 'pinnedLinks',
      value: getPinnedLinks().length,
      surface: 'settings'
    });
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    urlInput.removeAttribute('aria-invalid');

    // read again on every change, as another settings tab may have made one
    const links = getPinnedLinks();
    if (links.length >= MAX_PINNED_LINKS) {
      showStatus((localization) => localization.getMessage('popup_pinned_full', [MAX_PINNED_LINKS]));
      return;
    }

    const url = normalizePinnedUrl(urlInput.value);
    if (!url) {
      showStatus((localization) => localization.getMessage('popup_pinned_invalid'));
      urlInput.setAttribute('aria-invalid', 'true');
      urlInput.focus();
      return;
    }

    if (links.some((link) => link.url === url)) {
      showStatus((localization) => localization.getMessage('popup_pinned_duplicate'));
      return;
    }

    const link = { title: nameInput.value.trim(), url };
    if (!setPinnedLinks([...links, link])) {
      showStatus((localization) => localization.getMessage('popup_pinned_save_failed'));
      return;
    }

    form.reset();
    finishChange((localization) => localization.getMessage('popup_pinned_added', [getLinkName(link)]));
    urlInput.focus();
  });

  document.getElementById('pinnedLinksList').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-url]');
    if (!button) {
      return;
    }

    const links = getPinnedLinks();
    const index = links.findIndex((link) => link.url === button.dataset.url);
    if (index === -1) {
      renderPinnedLinks(getLocalization());
      urlInput.focus();
      return;
    }

    const [removed] = links.splice(index, 1);
    if (!setPinnedLinks(links)) {
      showStatus((localization) => localization.getMessage('popup_pinned_save_failed'));
      return;
    }

    finishChange((localization) => localization.getMessage('popup_pinned_removed', [getLinkName(removed)]));
    const buttons = document.querySelectorAll('#pinnedLinksList button');
    (buttons[index] ?? buttons[index - 1] ?? urlInput).focus();
  });

  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEYS.pinnedLinks) {
      renderPinnedLinks(getLocalization());
      onChange();
    }
  });
}

/** Draws the saved links, and puts any message on screen into the same language. */
export function renderPinnedLinks(localization) {
  const list = document.getElementById('pinnedLinksList');
  if (!list || !localization) {
    return;
  }

  list.replaceChildren(...getPinnedLinks().map((link) => createRow(link, localization)));
  renderStatus(localization);
}

function renderStatus(localization) {
  const status = document.getElementById('pinnedLinksStatus');
  if (!status || !localization) {
    return;
  }

  const text = statusMessage ? statusMessage(localization) : '';
  // rewriting the same text would have a screen reader say it again
  if (status.textContent !== text) {
    status.textContent = text;
  }
}

function createRow(link, localization) {
  const name = getLinkName(link);

  const nameElement = document.createElement('span');
  nameElement.className = 'pinned-item__name';
  nameElement.textContent = name;

  const urlElement = document.createElement('span');
  urlElement.className = 'pinned-item__url';
  urlElement.textContent = link.url;
  urlElement.title = link.url;

  const text = document.createElement('div');
  text.className = 'pinned-item__text';
  text.append(nameElement, urlElement);

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'link';
  button.dataset.url = link.url;
  button.textContent = localization.getMessage('popup_pinned_remove');
  button.setAttribute('aria-label', localization.getMessage('popup_pinned_remove_label', [name]));

  const row = document.createElement('li');
  row.className = 'pinned-item';
  row.append(text, button);
  return row;
}

function getLinkName({ title, url }) {
  return title || new URL(url).hostname.replace(/^www\./, '');
}
