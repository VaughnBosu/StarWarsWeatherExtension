import {
  closeKessillionButton,
  hideKessillionButtonForToday,
  isKessillionButtonShown
} from './storage.js';
import { recordKessillionShown, track } from './telemetry.js';

/** Shown from a week after install until it is closed for good. Playing hides it until the next day's game. */
export function applyKessillionVisibility(root) {
  root?.classList.toggle('hidden', !isKessillionButtonShown());
}

export function applyKessillionText(root, localization) {
  if (!root || !localization) {
    return;
  }

  root.querySelector('.kessillion-title').textContent = localization.getMessage('trivia_link');
  root.querySelector('.kessillion-line').textContent = localization.getMessage('kessillion_line');
  const close = localization.getMessage('kessillion_close');
  const closeButton = root.querySelector('.kessillion-close');
  closeButton.setAttribute('aria-label', close);
  closeButton.title = close;
}

/** The new tab's Kessillion button. Its link is a plain one, so the browser opens it. */
export function initKessillion(root, localization) {
  if (!root) {
    return;
  }

  applyKessillionText(root, localization);
  applyKessillionVisibility(root);
  if (isKessillionButtonShown()) {
    recordKessillionShown();
  }

  const link = root.querySelector('.kessillion-link');
  const onOpened = () => {
    track('trivia_opened', { surface: 'newtab' });
    hideKessillionButtonForToday();
    root.classList.add('hidden');
  };
  link.addEventListener('click', onOpened);
  // a middle click opens the link without a click event
  link.addEventListener('auxclick', (event) => {
    if (event.button === 1) {
      onOpened();
    }
  });

  root.querySelector('.kessillion-close').addEventListener('click', () => {
    track('trivia_closed');
    closeKessillionButton();
    root.classList.add('hidden');
  });
}
