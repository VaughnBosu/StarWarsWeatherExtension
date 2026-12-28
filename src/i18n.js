const SUPPORTED_LANGUAGES = ['en', 'es', 'zh'];
const DEFAULT_LANGUAGE = 'en';

// _locales dirs need full locale codes for regional variants; internal codes stay two letters
const LOCALE_DIRECTORIES = Object.freeze({
  en: 'en',
  es: 'es',
  zh: 'zh_TW',
});

const localeCache = new Map();

/** `browser.runtime` or `chrome.runtime`; null outside an extension page. */
export function getExtensionRuntime() {
  if (typeof browser !== 'undefined' && browser.runtime) {
    return browser.runtime;
  }

  if (typeof chrome !== 'undefined' && chrome.runtime) {
    return chrome.runtime;
  }

  return null;
}

function normaliseLanguage(language) {
  const short = (language || '').toLowerCase().slice(0, 2);
  return SUPPORTED_LANGUAGES.includes(short) ? short : DEFAULT_LANGUAGE;
}

function formatMessage(template, substitutions) {
  if (!template || !Array.isArray(substitutions) || substitutions.length === 0) {
    return template ?? '';
  }

  // One pass with a replacer function: a value containing "$1" or "$&" (a place name
  // can be anything) is inserted as-is, and "$1" is not matched inside "$10".
  return template.replace(/\$(\d+)/g, (placeholder, position) => {
    const value = substitutions[Number(position) - 1];
    return value === undefined ? placeholder : String(value);
  });
}

export async function loadLocalization(language) {
  const normalised = normaliseLanguage(language);

  if (localeCache.has(normalised)) {
    return localeCache.get(normalised);
  }

  const runtime = getExtensionRuntime();
  if (!runtime) {
    throw new Error('Browser runtime is not available.');
  }

  const localeDirectory = LOCALE_DIRECTORIES[normalised] ?? normalised;
  const url = runtime.getURL(`_locales/${localeDirectory}/messages.json`);

  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to load locale file: ${response.status}`);
    }

    const messages = await response.json();
    const localization = {
      language: normalised,
      messages,
      getMessage(key, substitutions = []) {
        const entry = messages[key];
        if (!entry || !entry.message) {
          console.warn(`Missing i18n message for key: ${key}`);
          return '';
        }

        return formatMessage(entry.message, Array.isArray(substitutions) ? substitutions : [substitutions]);
      }
    };

    localeCache.set(normalised, localization);
    return localization;
  } catch (error) {
    console.error(`Unable to load localization for ${normalised}`, error);
    if (normalised !== DEFAULT_LANGUAGE) {
      return loadLocalization(DEFAULT_LANGUAGE);
    }

    throw error;
  }
}

export function invalidateLocalizationCache(language) {
  if (language) {
    localeCache.delete(normaliseLanguage(language));
  } else {
    localeCache.clear();
  }
}

/** BCP 47 tag for `<html lang>`; the internal `zh` code means Traditional Chinese. */
function documentLangForLanguage(language) {
  if (language === 'zh') {
    return 'zh-TW';
  }
  return language || 'en';
}

/**
 * Fills every `data-i18n*` element on the page and sets `<html lang>`. A missing
 * aria-label message leaves the markup's own label in place rather than blanking it.
 * `titleKey` also sets the tab title, since `__MSG_*__` is not expanded in page titles.
 */
export function applyTranslations(localization, { titleKey = null } = {}) {
  if (!localization || typeof document === 'undefined') {
    return;
  }

  if (document.documentElement) {
    document.documentElement.lang = documentLangForLanguage(localization.language);
  }

  const fill = (attribute, apply) => {
    document.querySelectorAll(`[${attribute}]`).forEach((element) => {
      const key = element.getAttribute(attribute);
      if (key) {
        apply(element, localization.getMessage(key) || '');
      }
    });
  };

  fill('data-i18n', (element, message) => {
    element.textContent = message;
  });
  fill('data-i18n-html', (element, message) => {
    element.innerHTML = message;
  });
  fill('data-i18n-placeholder', (element, message) => {
    element.setAttribute('placeholder', message);
  });
  fill('data-i18n-aria-label', (element, message) => {
    if (message) {
      element.setAttribute('aria-label', message);
    }
  });

  const title = titleKey ? localization.getMessage(titleKey) : '';
  if (title) {
    document.title = title;
  }
}

export { formatMessage };
