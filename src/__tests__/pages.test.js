import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { applyTranslations } from '../i18n.js';
import { installDom, teardownDom } from './testUtils.js';

const ROOT = join(import.meta.dir, '..', '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
// sorted, as the order a folder lists in differs between machines
const PAGES = readdirSync(join(ROOT, 'public')).filter((name) => name.endsWith('.html')).sort();
const SCRIPTED_PAGES = PAGES.filter((name) => read(`public/${name}`).includes('<script'));
const transpiler = new Bun.Transpiler({ loader: 'js' });

let parser;

beforeEach(() => {
  parser = new (installDom().DOMParser)();
});

afterEach(teardownDom);

const parse = (name) => parser.parseFromString(read(`public/${name}`), 'text/html');
const all = (page, selector) => [...page.querySelectorAll(selector)];
const pageScripts = (page) => all(page, 'script').map((script) => script.getAttribute('src'));

/** The scripts a page loads and everything they import, as paths under src/. */
function loadedModules(page) {
  const found = new Set();
  const visit = (path) => {
    if (found.has(path)) return;
    found.add(path);
    transpiler.scanImports(read(path)).forEach((imported) => visit(join(path, '..', imported.path)));
  };
  pageScripts(page).filter((src) => !src.includes('/vendor/')).forEach((src) => visit(src.slice(1)));
  return [...found];
}

describe('scripts', () => {
  // the extension's content security policy blocks inline and remote code
  test.each(PAGES)('%s runs only bundled files, as modules where they import or export', (name) => {
    const page = parse(name);

    expect(pageScripts(page).filter((src) => !src?.startsWith('/src/'))).toEqual([]);
    all(page, 'script').forEach((script) => {
      const { imports, exports } = transpiler.scan(read(script.getAttribute('src')));
      if (imports.length || exports.length) {
        expect(script.getAttribute('type')).toBe('module');
      }
    });
    const inlineHandlers = all(page, '*')
      .flatMap((element) => element.getAttributeNames().filter((attribute) => attribute.startsWith('on')));
    expect(inlineHandlers).toEqual([]);
  });
});

describe('elements', () => {
  // popup.js runs both of its pages; only settings has the pinned links form and the trivia link
  const SETTINGS_ONLY = [
    'pinnedLinkName', 'pinnedLinkUrl', 'pinnedLinksForm', 'pinnedLinksList', 'pinnedLinksStatus', 'triviaLink'
  ];

  test.each(SCRIPTED_PAGES)('%s has every id its scripts look up', (name) => {
    const page = parse(name);
    const absent = name === 'popup.html' ? SETTINGS_ONLY : [];
    const lookups = /(?:getElementById|byId)\(\s*'([\w-]+)'|querySelector(?:All)?\(\s*'#([\w-]+)/g;
    const ids = new Set(loadedModules(page)
      .flatMap((path) => [...read(path).matchAll(lookups)])
      .map(([, byId, bySelector]) => byId ?? bySelector));

    expect(ids.size).toBeGreaterThan(absent.length);
    expect([...ids].filter((id) => !page.getElementById(id)).sort()).toEqual(absent);
  });

  // the scripts' own tests mostly use markup of their own, so they miss a class renamed on the page
  test.each(SCRIPTED_PAGES)('%s has every class and input its scripts look up, or a script adds it', (name) => {
    const page = parse(name);
    const source = loadedModules(page).map(read).join('\n');
    const selectors = [...source.matchAll(/querySelector(?:All)?\(\s*'(\.[\w-]+|input\[[^']+)'/g)].map((match) => match[1]);
    const addedByScript = (selector) => selector.startsWith('.')
      && new RegExp(`['"\\s]${selector.slice(1)}['"\\s]`).test(source);

    expect(selectors.filter((selector) => !page.querySelector(selector) && !addedByScript(selector))).toEqual([]);
  });

  test.each(PAGES)('%s has no id twice, and its labels and links point at ids that exist', (name) => {
    const page = parse(name);
    const ids = all(page, '[id]').map((element) => element.id);
    expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);

    const references = ['for', 'aria-controls', 'aria-labelledby', 'aria-describedby']
      .flatMap((attribute) => all(page, `[${attribute}]`)
        .flatMap((element) => element.getAttribute(attribute).split(/\s+/)));
    expect(references.filter((id) => !ids.includes(id))).toEqual([]);
  });

  test('a link to a section of another page finds that section', () => {
    const sources = [
      ...PAGES.map((name) => `public/${name}`),
      ...readdirSync(join(ROOT, 'src')).filter((name) => name.endsWith('.js')).map((name) => `src/${name}`)
    ];
    const links = sources.flatMap((path) => [...read(path).matchAll(/["'`/](\w+\.html)#([\w-]+)/g)]);

    expect(links.length).toBeGreaterThan(0);
    expect(links.filter(([, name, id]) => !parse(name).getElementById(id)).map(([link]) => link)).toEqual([]);
  });
});

describe('translated elements', () => {
  test.each(PAGES)('%s has each one filled in, and none wiped by a translated parent', (name) => {
    const page = parse(name);
    const marked = all(page, '*').flatMap((element) => element.getAttributeNames()
      .filter((attribute) => attribute.startsWith('data-i18n'))
      .map((attribute) => ({ element, target: attribute.replace(/^data-i18n-?/, ''), key: element.getAttribute(attribute) })));
    if (marked.length > 0) {
      expect(loadedModules(page).some((path) => /\bapplyTranslations\(/.test(read(path)) && path !== 'src/i18n.js')).toBe(true);
    }

    globalThis.document = page;
    applyTranslations({ language: 'en', getMessage: (key) => `[${key}]` });

    const unfilled = marked.filter(({ element, target, key }) => {
      const shown = target === '' || target === 'html' ? element.textContent : element.getAttribute(target);
      return !page.contains(element) || shown !== `[${key}]`;
    });
    expect(unfilled.map(({ target, key }) => `${target}: ${key}`)).toEqual([]);
  });
});

describe('links', () => {
  // in the toolbar popup a link that stays in place does nothing
  test.each(PAGES)('%s opens every other site in a new tab', (name) => {
    const page = parse(name);
    // some links are inside messages
    const english = JSON.parse(read('_locales/en/messages.json'));
    all(page, '[data-i18n-html]').forEach((element) => {
      element.innerHTML = english[element.getAttribute('data-i18n-html')].message;
    });

    const inPlace = all(page, 'a[href^="http"]').filter((link) => link.getAttribute('target') !== '_blank');
    expect(inPlace.map((link) => link.getAttribute('href'))).toEqual([]);
  });

  /** Each link says where it was clicked, and nothing about who clicked it. */
  test('every link to Kessillion is tagged with its own place', () => {
    const links = PAGES
      .flatMap((name) => all(parse(name), 'a[href*="kessillion.com"]'))
      .map((link) => link.getAttribute('href'));

    expect(links).toEqual(['newtab', 'explore', 'passport', 'settings'].map((place) =>
      `https://kessillion.com/?utm_source=star-wars-weather&utm_content=${place}`));
  });

  // `a:hover` and `a:visited` outrank a single class, so a color there replaces the link's gold
  test('no rule for links in general recolors the passport link when hovered or visited', () => {
    const link = parse('index.html').getElementById('passportTriviaLink');
    const css = read('public/index.css').replace(/\/\*[\s\S]*?\*\//g, '');
    const state = /:(?:hover|visited|link|any-link)\b/g;
    const recoloring = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, , declarations]) => /(?:^|[;\s])color\s*:/.test(declarations))
      .flatMap(([, selectors]) => selectors.split(',').map((selector) => selector.trim()))
      .filter((selector) => selector.search(state) !== -1 && !selector.includes('.passport-trivia'))
      .filter((selector) => link.matches(selector.replace(state, '')));

    expect(recoloring).toEqual([]);
  });
});
