/** Site tiles for the new tab, and the site icons its search suggestions share. */
import { isPrivateHost } from './links.js';
import {
  FAVICON_SIZE,
  MAX_SHORTCUTS,
  SHORTCUT_GAP,
  SHORTCUT_ROW_MAX_WIDTH,
  SHORTCUT_TILE_WIDTH
} from './config.js';
import { trackBeforeLeaving, wakeWorker } from './telemetry.js';

/** Empty for a host on the user's own network, whose name stays off Google's icon service. */
export function getFaviconUrl(siteUrl, size = FAVICON_SIZE) {
  try {
    const { hostname } = new URL(siteUrl);
    if (isPrivateHost(hostname)) {
      return '';
    }
    return `https://www.google.com/s2/favicons?sz=${size}&domain_url=${encodeURIComponent(hostname)}`;
  } catch {
    return '';
  }
}

export function getShortcutLabel(site) {
  if (site.title && site.title.trim()) {
    // by character here and in getInitial, as a name can contain emoji
    return [...site.title.trim()].slice(0, 12).join('');
  }

  try {
    const { hostname } = new URL(site.url);
    return hostname.replace(/^www\./, '');
  } catch {
    return site.url || '';
  }
}

export function getInitial(site) {
  if (site.title && site.title.trim()) {
    return [...site.title.trim()][0].toUpperCase();
  }

  try {
    const { hostname } = new URL(site.url);
    const name = hostname.replace(/^www\./, '');
    return name[0] ? name[0].toUpperCase() : '?';
  } catch {
    return '?';
  }
}

function getVisibleShortcutCount(container) {
  const measuredWidth = [
    container.getBoundingClientRect?.().width,
    container.clientWidth,
    container.parentElement?.getBoundingClientRect?.().width,
    container.parentElement?.clientWidth,
  ].find((value) => Number.isFinite(value) && value > 0);

  const availableWidth = Math.min(measuredWidth ?? SHORTCUT_ROW_MAX_WIDTH, SHORTCUT_ROW_MAX_WIDTH);
  const count = Math.floor((availableWidth + SHORTCUT_GAP) / (SHORTCUT_TILE_WIDTH + SHORTCUT_GAP));
  return Math.max(0, Math.min(MAX_SHORTCUTS, count));
}

export function renderShortcuts(sites, container) {
  if (!container || !Array.isArray(sites)) {
    return;
  }

  container.innerHTML = '';
  const limited = sites.slice(0, getVisibleShortcutCount(container));

  for (const [index, site] of limited.entries()) {
    if (!site.url) continue;

    const tile = document.createElement('a');
    tile.href = site.url;
    tile.className = 'shortcut-tile';
    tile.title = site.title || site.url;

    const iconWrapper = document.createElement('div');
    iconWrapper.className = 'shortcut-icon';

    // letter tile when there is no favicon, or it fails to load
    const appendInitial = () => {
      const initial = document.createElement('span');
      initial.className = 'shortcut-initial';
      initial.textContent = getInitial(site);
      iconWrapper.appendChild(initial);
    };

    const faviconUrl = getFaviconUrl(site.url);
    if (faviconUrl) {
      const img = document.createElement('img');
      img.src = faviconUrl;
      img.alt = '';
      img.loading = 'lazy';
      img.addEventListener('error', () => {
        img.remove();
        appendInitial();
      });
      iconWrapper.appendChild(img);
    } else {
      appendInitial();
    }

    const label = document.createElement('span');
    label.className = 'shortcut-label';
    label.textContent = getShortcutLabel(site);

    // hovering, tabbing to or touching a tile comes just before opening it
    tile.addEventListener('pointerenter', wakeWorker);
    tile.addEventListener('focus', wakeWorker);
    tile.addEventListener('click', () => trackBeforeLeaving('shortcut_clicked', {
      slot: index + 1,
      pinned: Boolean(site.pinned)
    }));
    tile.appendChild(iconWrapper);
    tile.appendChild(label);
    container.appendChild(tile);
  }
}

/** The most visited sites. Empty without the topSites permission. */
export async function getTopSites() {
  try {
    const api = (typeof browser !== 'undefined' && browser.topSites)
      || (typeof chrome !== 'undefined' && chrome.topSites);
    if (api) {
      return await api.get();
    }
  } catch (error) {
    console.warn('[StarWarsWeather] topSites unavailable', error);
  }
  return [];
}
