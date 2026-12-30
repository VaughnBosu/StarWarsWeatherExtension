import {
  getPinnedLinks,
  getPreferredLanguage,
  getShowSearchBar,
  getShowShortcuts,
  getShowExtrasInHyperspace,
  getShowGoogleApps,
  getShowHyperspace,
  STORAGE_KEYS
} from './storage.js';
import { loadLocalization } from './i18n.js';
import { linkKey } from './links.js';
import { getTopSites, renderShortcuts } from './shortcuts.js';
import { applyGoogleAppsVisibility, initGoogleApps } from './googleApps.js';
import { applyKessillionText, applyKessillionVisibility, initKessillion } from './kessillion.js';
import { hasOptionalPermissions } from './permissions.js';
import { recordHistorySuggestions } from './telemetry.js';

const SHOULD_INIT = !(typeof globalThis !== 'undefined' && globalThis.__SWW_SKIP_INIT__ === true);

/** The user's own links first, then the most visited sites not already among them. */
export function mergeShortcuts(pinned, topSites) {
  const pinnedKeys = new Set(pinned.map(({ url }) => linkKey(url)));
  return [...pinned.map((link) => ({ ...link, pinned: true })), ...topSites.filter(({ url }) => !pinnedKeys.has(linkKey(url)))];
}

/** Pinned links show without the most visited sites toggle, which is only about top sites. */
function areShortcutsVisible() {
  return getShowShortcuts() || getPinnedLinks().length > 0;
}

export function applySearchPlaceholder(input, localization) {
  if (!input || !localization) {
    return;
  }

  const placeholder = localization.getMessage('search_placeholder');
  if (placeholder) {
    input.placeholder = placeholder;
  }
}

// The launcher, Kessillion button and Explore menu are fixed-position siblings of .newtab-extras, so they need
// naming or they stay painted over hyperspace. `hidden` is taken by visibility settings.
function getHyperspaceTargets(newtabExtras) {
  return [
    newtabExtras,
    document.getElementById('googleAppsLauncher'),
    document.getElementById('kessillion'),
    document.getElementById('exploreMenu')
  ].filter(Boolean);
}

/** `onReveal` runs once the extras are displayed again, for anything that has to be measured. */
export function applyHyperspaceHidden(newtabExtras, background, onReveal = () => {}) {
  const targets = getHyperspaceTargets(newtabExtras);
  if (targets.length === 0) {
    return;
  }

  const setHidden = (hidden) => {
    targets.forEach((target) => target.classList.toggle('hyperspace-hidden', hidden));
  };

  // with the animation off there is nothing for them to cover
  if (getShowExtrasInHyperspace() || !getShowHyperspace()) {
    setHidden(false);
    return;
  }

  if (background && background.classList.contains('hyperspace')) {
    setHidden(true);

    const observer = new MutationObserver(() => {
      if (!background.classList.contains('hyperspace')) {
        setHidden(false);
        observer.disconnect();
        onReveal();
      }
    });

    observer.observe(background, { attributes: true, attributeFilter: ['class'] });
  } else {
    setHidden(false);
  }
}

export function applyVisibility({ searchForm, shortcutsGrid, newtabExtras, showSearch, showShortcuts }) {
  if (searchForm) {
    searchForm.classList.toggle('hidden', !showSearch);
  }
  if (shortcutsGrid) {
    shortcutsGrid.classList.toggle('hidden', !showShortcuts);
  }
  if (newtabExtras) {
    newtabExtras.classList.toggle('hidden', !showSearch && !showShortcuts);
  }
}

if (SHOULD_INIT) {
  (async function initNewtab() {
    const preferredLanguage = getPreferredLanguage();
    const localization = await loadLocalization(preferredLanguage);

    const showSearch = getShowSearchBar();
    const showShortcuts = areShortcutsVisible();

    const searchForm = document.getElementById('searchForm');
    const searchInput = document.getElementById('searchInput');
    const shortcutsGrid = document.getElementById('shortcutsGrid');
    const newtabExtras = document.querySelector('.newtab-extras');

    const background = document.getElementById('background');
    const googleAppsLauncher = document.getElementById('googleAppsLauncher');

    const kessillion = document.getElementById('kessillion');

    applyVisibility({ searchForm, shortcutsGrid, newtabExtras, showSearch, showShortcuts });
    initKessillion(kessillion, localization);
    hasOptionalPermissions(['history']).then(recordHistorySuggestions);
    applyHyperspaceHidden(newtabExtras, background, renderRevealedShortcuts);
    applySearchPlaceholder(searchInput, localization);

    let googleAppsController = initGoogleApps({
      launcher: googleAppsLauncher,
      localization
    });

    let topSites = [];
    let topSitesLoaded = false;

    function renderCurrentShortcuts() {
      if (!shortcutsGrid) {
        return;
      }

      renderShortcuts(mergeShortcuts(getPinnedLinks(), getShowShortcuts() ? topSites : []), shortcutsGrid);
    }

    // A row drawn while hidden has no width to fit, so it may hold more tiles than the window.
    function renderRevealedShortcuts() {
      if (areShortcutsVisible()) {
        renderCurrentShortcuts();
      }
    }

    async function refreshShortcuts() {
      if (getShowShortcuts() && !topSitesLoaded) {
        topSites = await getTopSites();
        topSitesLoaded = true;
      }
      renderCurrentShortcuts();
    }

    let resizeTimer = null;
    function scheduleShortcutsRender() {
      if (resizeTimer !== null) {
        clearTimeout(resizeTimer);
      }

      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        renderCurrentShortcuts();
      }, 50);
    }

    if (showShortcuts) {
      await refreshShortcuts();
    }

    window.addEventListener('resize', () => {
      if (areShortcutsVisible()) {
        scheduleShortcutsRender();
      }
    });

    window.addEventListener('storage', async (event) => {
      if (event.key === STORAGE_KEYS.showSearchBar
        || event.key === STORAGE_KEYS.showShortcuts
        || event.key === STORAGE_KEYS.pinnedLinks) {
        const updatedShowShortcuts = areShortcutsVisible();
        applyVisibility({
          searchForm,
          shortcutsGrid,
          newtabExtras,
          showSearch: getShowSearchBar(),
          showShortcuts: updatedShowShortcuts
        });

        if (updatedShowShortcuts) {
          await refreshShortcuts();
        }
      }

      // Turning the animation on waits for the next load, so it hides nothing on this page.
      if (event.key === STORAGE_KEYS.showExtrasInHyperspace
        || (event.key === STORAGE_KEYS.showHyperspace && !getShowHyperspace())) {
        applyHyperspaceHidden(newtabExtras, background, renderRevealedShortcuts);
      }

      if (event.key === STORAGE_KEYS.showGoogleApps) {
        applyGoogleAppsVisibility(googleAppsLauncher, getShowGoogleApps());
      }

      if (event.key === STORAGE_KEYS.kessillionButton) {
        applyKessillionVisibility(kessillion);
      }

      if (event.key === STORAGE_KEYS.language) {
        const updatedLocalization = await loadLocalization(getPreferredLanguage());
        applySearchPlaceholder(searchInput, updatedLocalization);
        applyKessillionText(kessillion, updatedLocalization);
        googleAppsController.destroy();
        googleAppsController = initGoogleApps({
          launcher: googleAppsLauncher,
          localization: updatedLocalization
        });
      }
    });
  })();
}
