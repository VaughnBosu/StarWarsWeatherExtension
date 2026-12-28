import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { PLANET_RULES, explainMatch } from '../planets.js';

const ROOT = join(import.meta.dir, '..', '..');
const LOCALES = ['en', 'es', 'zh_TW'];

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
  ]),
  ...['search', 'shortcuts', 'google_apps'].flatMap((feature) => [
    `onboarding_done_${feature}_on`,
    `onboarding_done_${feature}_off`
  ])
];

function referencedKeys() {
  const keys = new Set(dynamicKeys);
  for (const match of sourceText.matchAll(/getMessage\??\.?\(\s*'([\w]+)'/g)) {
    keys.add(match[1]);
  }
  for (const match of pageText.matchAll(/data-i18n(?:-[a-z-]+)?="([\w]+)"/g)) {
    keys.add(match[1]);
  }
  for (const match of manifestText.matchAll(/__MSG_(\w+)__/g)) {
    keys.add(match[1]);
  }
  // explainMatch returns its keys rather than passing them to getMessage
  for (const match of sourceText.matchAll(/'(planet_reason_\w+)'/g)) {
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

  test('every planet rule resolves to a reason key that exists', () => {
    PLANET_RULES.forEach((rule) => {
      expect(messages.en[explainMatch(rule, {})]?.message).toBeTruthy();
    });
  });
});
