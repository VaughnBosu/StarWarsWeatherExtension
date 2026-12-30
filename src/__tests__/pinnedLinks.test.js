import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createLocalizationMock, createSpy, installDom, installStorageMock, teardownDom } from './testUtils.js';
import { MAX_PINNED_LINKS, PINNED_TITLE_MAX_LENGTH } from '../config.js';
import { initPinnedLinks, renderPinnedLinks } from '../pinnedLinks.js';
import { getPinnedLinks, setPinnedLinks } from '../storage.js';
import { resetTelemetryForTests } from '../telemetry.js';

const ROOT = join(import.meta.dir, '..', '..');
// the real page and strings, so a renamed id or key fails here
const OPTIONS_BODY = readFileSync(join(ROOT, 'public', 'options.html'), 'utf8')
  .match(/<section id="pinnedLinks">[\s\S]*?<\/section>/)[0];
const [english, spanish] = ['en', 'es'].map((locale) => createLocalizationMock(
  JSON.parse(readFileSync(join(ROOT, '_locales', locale, 'messages.json'), 'utf8')),
  locale
));

let onChange;
let sendMessage;
let submits;

const urlInput = () => document.getElementById('pinnedLinkUrl');
const nameInput = () => document.getElementById('pinnedLinkName');
const statusText = () => document.getElementById('pinnedLinksStatus').textContent;
const rows = () => [...document.querySelectorAll('#pinnedLinksList li')];
// ids and labels rather than elements in assertions: a failure would print the whole page
const focusedId = () => document.activeElement.id;
const focusedLabel = () => document.activeElement.getAttribute('aria-label');
const removeButtons = () => [...document.querySelectorAll('#pinnedLinksList button')];

function add(url, name = '') {
  urlInput().value = url;
  nameInput().value = name;
  submits.length = 0;
  document.querySelector('#pinnedLinksForm button').click();
  // or the page would reload with the link in its address
  expect(submits.map((event) => event.defaultPrevented)).toEqual([true]);
}

function refuseToSave() {
  localStorage.setItem = () => {
    throw new Error('quota');
  };
}

function changeInAnotherTab(key) {
  const event = new Event('storage');
  event.key = key;
  window.dispatchEvent(event);
}

function pin(...hosts) {
  setPinnedLinks(hosts.map((host) => ({ title: host.toUpperCase(), url: `https://${host}.example/` })));
  renderPinnedLinks(english);
}

beforeEach(() => {
  resetTelemetryForTests();
  installStorageMock();
  installDom(OPTIONS_BODY);
  onChange = createSpy();
  sendMessage = createSpy(() => Promise.resolve({ ok: true }));
  globalThis.chrome = { runtime: { sendMessage } };
  initPinnedLinks({ getLocalization: () => english, onChange });
  submits = [];
  document.getElementById('pinnedLinksForm').addEventListener('submit', (event) => submits.push(event));
});

afterEach(() => {
  teardownDom();
  delete globalThis.localStorage;
  delete globalThis.chrome;
});

describe('adding', () => {
  test('saves the link, lists it, clears the form and is ready for the next one', () => {
    add('example.com/page', ' Example ');

    expect(getPinnedLinks()).toEqual([{ title: 'Example', url: 'https://example.com/page' }]);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].querySelector('.pinned-item__name').textContent).toBe('Example');
    expect(rows()[0].querySelector('.pinned-item__url').textContent).toBe('https://example.com/page');
    // long addresses are cut short on screen
    expect(rows()[0].querySelector('.pinned-item__url').title).toBe('https://example.com/page');
    expect(removeButtons()[0].textContent).toBe('Remove');
    expect(removeButtons()[0].getAttribute('aria-label')).toBe('Remove Example');
    expect(statusText()).toBe('Example added.');
    expect(urlInput().value).toBe('');
    expect(nameInput().value).toBe('');
    expect(focusedId()).toBe('pinnedLinkUrl');
    expect(onChange.calls).toHaveLength(1);
  });

  test('a link without a name goes by its hostname', () => {
    add('https://www.example.com/page');
    expect(rows()[0].querySelector('.pinned-item__name').textContent).toBe('example.com');
    expect(removeButtons()[0].getAttribute('aria-label')).toBe('Remove example.com');
    expect(statusText()).toBe('example.com added.');
  });

  test('markup in a name is shown as text', () => {
    add('example.com', '<img src=x>');
    expect(document.querySelectorAll('#pinnedLinksList img').length).toBe(0);
    expect(rows()[0].querySelector('.pinned-item__name').textContent).toBe('<img src=x>');
  });

  test('something that is not a web address is explained and kept for fixing', () => {
    add('javascript:alert(1)');
    expect(statusText()).toBe('Enter a web address, such as example.com.');
    expect(urlInput().getAttribute('aria-invalid')).toBe('true');
    expect(urlInput().value).toBe('javascript:alert(1)');
    expect(focusedId()).toBe('pinnedLinkUrl');
    expect(getPinnedLinks()).toEqual([]);
    expect(onChange.calls).toHaveLength(0);

    add('example.com');
    expect(urlInput().hasAttribute('aria-invalid')).toBe(false);
  });

  test('the same address is refused, but another part of the same app is not', () => {
    add('https://mail.google.com/mail/u/0/#label/work');
    add('mail.google.com/mail/u/0/#label/work');
    expect(statusText()).toBe('That link is already pinned.');
    expect(getPinnedLinks()).toHaveLength(1);

    add('https://mail.google.com/mail/u/0/#label/home');
    expect(getPinnedLinks()).toHaveLength(2);
  });

  test('an eighth link is refused, counting ones another tab just added', () => {
    setPinnedLinks(Array.from({ length: MAX_PINNED_LINKS }, (_, i) => ({ title: '', url: `https://site${i}.example/` })));
    add('one-more.example');
    expect(statusText()).toBe('You can pin up to 7 links. Remove one to add another.');
    expect(getPinnedLinks()).toHaveLength(MAX_PINNED_LINKS);
  });

  test('a failed save keeps what was typed', () => {
    refuseToSave();
    add('example.com', 'Example');
    expect(rows()).toHaveLength(0);
    expect(statusText()).toBe('Could not save your pinned links. Please try again.');
    expect(urlInput().value).toBe('example.com');
    expect(nameInput().value).toBe('Example');
    expect(onChange.calls).toHaveLength(0);
  });
});

describe('removing', () => {
  test('focus moves to the next link, then the previous, then the address box', () => {
    pin('a', 'b', 'c');

    removeButtons()[1].click();
    expect(statusText()).toBe('B removed.');
    expect(getPinnedLinks().map((link) => link.title)).toEqual(['A', 'C']);
    expect(focusedLabel()).toBe('Remove C');

    removeButtons()[1].click();
    expect(focusedLabel()).toBe('Remove A');

    removeButtons()[0].click();
    expect(rows()).toHaveLength(0);
    expect(focusedId()).toBe('pinnedLinkUrl');
    expect(onChange.calls).toHaveLength(3);
  });

  test('a removal that cannot be saved is explained and keeps the link listed', () => {
    pin('a');
    refuseToSave();
    removeButtons()[0].click();
    expect(statusText()).toBe('Could not save your pinned links. Please try again.');
    expect(rows()).toHaveLength(1);
    expect(onChange.calls).toHaveLength(0);
  });

  test('clicking the link itself removes nothing', () => {
    const errors = createSpy();
    window.addEventListener('error', errors);
    pin('a');
    rows()[0].querySelector('.pinned-item__name').click();
    expect(getPinnedLinks()).toHaveLength(1);
    expect(errors.calls).toHaveLength(0);
  });

  test('a link another tab already removed takes nothing else with it', () => {
    pin('a', 'b');
    setPinnedLinks(getPinnedLinks().slice(1));
    removeButtons()[0].click();
    expect(getPinnedLinks().map((link) => link.title)).toEqual(['B']);
    expect(rows()).toHaveLength(1);
    // the pressed button is gone
    expect(focusedId()).toBe('pinnedLinkUrl');
    expect(sendMessage.calls).toHaveLength(0);
  });
});

test('analytics get the number of links and nothing about them', () => {
  add('https://secret.example/private', 'Secret');
  removeButtons()[0].click();
  expect(sendMessage.calls.map(([message]) => message)).toEqual([1, 0].map((value) => ({
    type: 'track-event',
    name: 'setting_changed',
    properties: { setting: 'pinnedLinks', value, surface: 'settings' }
  })));
});

test('links changed in another tab are listed, and its other changes leave the list alone', () => {
  pin('a');
  const row = rows()[0];
  changeInAnotherTab('unit');
  // the same element, so a keyboard user on its button keeps their place
  expect(rows()[0] === row).toBe(true);
  expect(onChange.calls).toHaveLength(0);

  setPinnedLinks([{ title: 'Elsewhere', url: 'https://elsewhere.example/' }]);
  changeInAnotherTab('sww.pinnedLinks');
  expect(rows().map((item) => item.querySelector('.pinned-item__name').textContent)).toEqual(['Elsewhere']);
  expect(onChange.calls).toHaveLength(1);
});

test('a language change translates the list and the message on screen', () => {
  add('example.com', 'Example');
  renderPinnedLinks(spanish);
  expect(removeButtons()[0].textContent).toBe('Quitar');
  expect(statusText()).toBe('Se agregó Example.');
});

test('redrawing the list does not have a screen reader repeat the message', () => {
  add('example.com', 'Example');
  const status = document.getElementById('pinnedLinksStatus');
  expect(status.getAttribute('role')).toBe('status');
  const message = status.firstChild;
  changeInAnotherTab('sww.pinnedLinks');
  expect(statusText()).toBe('Example added.');
  expect(status.firstChild === message).toBe(true);
});

test('the name box allows as much as is stored', () => {
  expect(nameInput().getAttribute('maxlength')).toBe(String(PINNED_TITLE_MAX_LENGTH));
});
