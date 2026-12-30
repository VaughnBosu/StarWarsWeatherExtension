import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import {
  applyGoogleAppsVisibility,
  GOOGLE_APPS,
  initGoogleApps
} from '../googleApps.js';
import { STORAGE_KEYS } from '../storage.js';
import { resetTelemetryForTests } from '../telemetry.js';
import {
  createLocalizationMock,
  installDom,
  installStorageMock,
  teardownDom
} from './testUtils.js';

const ROOT = join(import.meta.dir, '..', '..');
const PAGE = readFileSync(join(ROOT, 'public', 'index.html'), 'utf8')
  .match(/<body[^>]*>([\s\S]*)<\/body>/)[1].replace(/<script[\s\S]*?<\/script>/g, '');

let launcher;
let button;
let panel;

beforeEach(() => {
  installStorageMock();
  resetTelemetryForTests();
  installDom(PAGE);
  launcher = document.getElementById('googleAppsLauncher');
  button = document.getElementById('googleAppsButton');
  panel = document.getElementById('googleAppsPanel');
});

afterEach(() => {
  teardownDom();
  delete globalThis.localStorage;
});

const click = (element) => element.dispatchEvent(new Event('click', { bubbles: true }));
const press = (key, target = document) => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));

function expectOpen(open) {
  expect(panel.classList.contains('hidden')).toBe(!open);
  expect(button.getAttribute('aria-expanded')).toBe(String(open));
}

test('hiding the launcher closes its panel, so it comes back closed', () => {
  initGoogleApps({ launcher });
  click(button);

  applyGoogleAppsVisibility(launcher, false);
  expect(launcher.classList.contains('hidden')).toBe(true);
  expectOpen(false);
  applyGoogleAppsVisibility(launcher, true);
  expect(launcher.classList.contains('hidden')).toBe(false);
  expectOpen(false);
});

describe('initGoogleApps', () => {
  test('every app opens in its own tab under its name', () => {
    initGoogleApps({ launcher });
    const links = [...panel.querySelectorAll('.google-apps-grid > a.google-apps-item')];

    expect(links.map((link) => [link.title, link.getAttribute('href')]))
      .toEqual(GOOGLE_APPS.map((app) => [app.name, app.url]));
    links.forEach((link) => {
      expect(link.querySelector('.google-apps-label').textContent).toBe(link.title);
      expect(link.target).toBe('_blank');
      expect(link.rel).toBe('noopener noreferrer');
    });
  });

  test('every bundled app is offered once, under the name its icon file has', () => {
    const bundled = readdirSync(join(ROOT, 'public', 'assets', 'google')).filter((file) => file.endsWith('.png'));
    expect(GOOGLE_APPS.map((app) => app.icon.split('/').pop()).sort()).toEqual(bundled.sort());
    GOOGLE_APPS.forEach((app) => {
      expect(app.icon).toEndWith(`/${app.name.toLowerCase()}.png`);
    });
  });

  test('no two apps share an address, and each address is a secure Google one', () => {
    expect(new Set(GOOGLE_APPS.map((app) => app.url)).size).toBe(GOOGLE_APPS.length);
    GOOGLE_APPS.forEach((app) => {
      expect(app.url).toMatch(/^https:\/\/(\w+\.google|www\.youtube)\.com\//);
    });
  });

  test('every icon shown is a bundled PNG, not fetched from a favicon service', () => {
    initGoogleApps({ launcher });
    const sources = [...panel.querySelectorAll('.google-apps-icon img')].map((img) => img.getAttribute('src'));

    expect(sources).toHaveLength(GOOGLE_APPS.length);
    sources.forEach((src) => {
      expect(src).toStartWith('/public/assets/google/');
      expect(readFileSync(join(ROOT, src)).subarray(1, 4).toString('ascii')).toBe('PNG');
    });
  });

  test('falls back to letter initial when icon fails to load', () => {
    initGoogleApps({ launcher });
    const firstIcon = panel.querySelector('.google-apps-icon');

    firstIcon.querySelector('img').dispatchEvent(new Event('error'));

    expect(firstIcon.querySelector('img')).toBe(null);
    expect(firstIcon.querySelector('.google-apps-initial').textContent).toBe('G');
  });

  test('the button is named in the chosen language', () => {
    initGoogleApps({
      launcher,
      localization: createLocalizationMock({ google_apps_button_label: { message: 'Apps de Google' } })
    });
    expect(button.getAttribute('aria-label')).toBe('Apps de Google');
    expect(button.title).toBe('Apps de Google');
  });

  test('the button opens the panel, and closes it again', () => {
    initGoogleApps({ launcher });
    expectOpen(false);
    click(button);
    expectOpen(true);
    click(button);
    expectOpen(false);
  });

  test('Escape closes the open panel and returns focus to the button', () => {
    initGoogleApps({ launcher });
    click(button);
    panel.querySelector('a').focus();

    // typing elsewhere on the page must not close it
    press('a');
    expectOpen(true);

    press('Escape');
    expectOpen(false);
    expect(document.activeElement).toBe(button);
  });

  test('Escape in the search box leaves focus there while the panel is closed', () => {
    initGoogleApps({ launcher });
    const input = document.getElementById('searchInput');
    input.focus();
    press('Escape', input);
    expect(document.activeElement).toBe(input);
  });

  test('a click inside the open panel keeps it open, and one outside closes it', () => {
    initGoogleApps({ launcher });
    click(button);
    click(panel.querySelector('.google-apps-label'));
    expectOpen(true);
    click(document.getElementById('message'));
    expectOpen(false);
  });

  test('each opening is counted for the daily rollup, and closing is not', () => {
    const opened = () => JSON.parse(localStorage.getItem(STORAGE_KEYS.telemetry) ?? '{}').googleAppsOpened ?? 0;
    initGoogleApps({ launcher });
    expect(opened()).toBe(0);
    click(button);
    click(button);
    expect(opened()).toBe(1);
    click(button);
    expect(opened()).toBe(2);
  });

  test('setting it up again, as on a language change, does not repeat the apps', () => {
    initGoogleApps({ launcher }).destroy();
    initGoogleApps({ launcher });
    expect(panel.querySelectorAll('a')).toHaveLength(GOOGLE_APPS.length);
  });

  test('starts hidden when the user turned the launcher off', () => {
    localStorage.setItem('showGoogleApps', 'false');
    initGoogleApps({ launcher });
    expect(launcher.classList.contains('hidden')).toBe(true);
  });

  test('destroy closes the panel and detaches every listener', () => {
    const controller = initGoogleApps({ launcher });
    click(button);
    expectOpen(true);

    controller.destroy();
    expectOpen(false);

    // a destroyed controller must not react; newtab.js re-creates it on a language change
    click(button);
    expectOpen(false);

    // nor may its document listeners close a panel the next controller opens
    panel.classList.remove('hidden');
    click(document.body);
    press('Escape');
    expect(panel.classList.contains('hidden')).toBe(false);
  });
});
