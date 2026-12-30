import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { PLANET_RULES } from '../planets.js';

const ROOT = join(import.meta.dir, '..', '..');
const LOCALES = readdirSync(join(ROOT, '_locales'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

const messages = Object.fromEntries(LOCALES.map((locale) => [
  locale,
  JSON.parse(readFileSync(join(ROOT, '_locales', locale, 'messages.json'), 'utf8'))
]));

function readAll(directory, extension) {
  return readdirSync(join(ROOT, directory))
    .filter((file) => file.endsWith(extension))
    .map((file) => readFileSync(join(ROOT, directory, file), 'utf8'))
    .join('\n');
}

const sourceText = readAll('src', '.js');
const pageText = readAll('public', '.html');
const manifestText = readFileSync(join(ROOT, 'manifest.json'), 'utf8');

/** Keys the code builds at runtime, so no literal for them appears in the source. */
const dynamicKeys = [
  ...PLANET_RULES.flatMap((rule) => [
    `planet_${rule.id}_name`,
    `planet_${rule.id}_summary`,
    `planet_${rule.id}_description`,
    rule.requirement.key
  ])
];

function referencedKeys() {
  const keys = new Set(dynamicKeys);
  // the first argument can choose between two keys
  for (const [, firstArgument] of sourceText.matchAll(/(?:getMessage|message)\??\.?\(([^,)]*)/g)) {
    for (const match of firstArgument.matchAll(/'(\w+)'/g)) {
      keys.add(match[1]);
    }
  }
  // tables and options that hold a key for later: `key: 'x_y'`, `titleKey: 'x_y'`
  for (const match of sourceText.matchAll(/\b\w*key:\s*'(\w+_\w+)'/gi)) {
    keys.add(match[1]);
  }
  for (const match of pageText.matchAll(/data-i18n(?:-[a-z-]+)?="([\w]+)"/g)) {
    keys.add(match[1]);
  }
  for (const match of manifestText.matchAll(/__MSG_(\w+)__/g)) {
    keys.add(match[1]);
  }
  // the setup page's tables hold keys rather than passing them to getMessage
  for (const match of sourceText.matchAll(/'((?:onboarding_start|onboarding_found)_\w+)'/g)) {
    keys.add(match[1]);
  }
  return keys;
}

describe('i18n keys', () => {
  test('every key the code, pages and manifest reference exists in English', () => {
    const missing = [...referencedKeys()].filter((key) => !messages.en[key]?.message);
    expect(missing).toEqual([]);
  });

  test('every locale defines the same keys, each with a message', () => {
    const englishKeys = Object.keys(messages.en).sort();
    LOCALES.forEach((locale) => {
      expect(Object.keys(messages[locale]).sort()).toEqual(englishKeys);
      const blank = englishKeys.filter((key) => !messages[locale][key].message?.trim());
      expect(blank).toEqual([]);
    });
  });

  test('markup is only in messages the pages insert as HTML', () => {
    const htmlKeys = [...pageText.matchAll(/data-i18n-html="(\w+)"/g)].map((match) => match[1]);
    expect(htmlKeys.length).toBeGreaterThan(0);
    LOCALES.forEach((locale) => {
      const withMarkup = Object.keys(messages[locale])
        .filter((key) => /<\/?[a-z]|&\w+;/i.test(messages[locale][key].message));
      expect(withMarkup.filter((key) => !htmlKeys.includes(key))).toEqual([]);
    });
  });

  // a tag lost or changed in translation breaks the link, or opens it on top of settings
  test('translations keep the tags of the English message', () => {
    const tags = (locale, key) => (messages[locale][key].message.match(/<[^>]+>/g) ?? []).sort();
    LOCALES.forEach((locale) => {
      const changed = Object.keys(messages.en)
        .filter((key) => tags(locale, key).join() !== tags('en', key).join());
      expect(changed).toEqual([]);
    });
  });

  // Chrome Web Store turns away an upload that goes over either
  test('the name and description fit the store limits in every language', () => {
    LOCALES.forEach((locale) => {
      expect(messages[locale].extensionName.message.length).toBeLessThanOrEqual(75);
      expect(messages[locale].extensionDescription.message.length).toBeLessThanOrEqual(132);
    });
  });

  test('translations keep the placeholders of the English message', () => {
    const placeholders = (text) => [...new Set(text.match(/\$\d/g) ?? [])].sort();
    const mismatched = [];
    Object.keys(messages.en).forEach((key) => {
      LOCALES.forEach((locale) => {
        const expected = placeholders(messages.en[key].message);
        const actual = placeholders(messages[locale][key]?.message ?? '');
        if (expected.join() !== actual.join()) {
          mismatched.push(`${locale}:${key}`);
        }
      });
    });
    expect(mismatched).toEqual([]);
  });

  test('no locale key is left unreferenced', () => {
    const referenced = referencedKeys();
    // a key passed around in a variable still appears as a quoted literal somewhere
    const quoted = (key) => sourceText.includes(`'${key}'`);
    const unused = Object.keys(messages.en).filter((key) => !referenced.has(key) && !quoted(key));
    expect(unused).toEqual([]);
  });
});
