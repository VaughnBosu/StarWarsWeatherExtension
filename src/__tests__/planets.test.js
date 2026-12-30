import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { createLocalizationMock } from './testUtils.js';
import { DEFAULT_PLANET_RULE, PLANET_RULES, explainMatch, localizedPlanetName } from '../planets.js';
import { selectPlanetRule } from '../weather.js';

const ROOT = join(import.meta.dir, '..', '..');
const read = (...path) => readFileSync(join(ROOT, ...path), 'utf8');

const calm = { tempF: 60, weatherMain: 'Clouds', weatherDescription: '', humidity: 40, windSpeedMph: 5, isDaytime: true };
const overcast = { ...calm, weatherDescription: 'overcast clouds' };

// Weather that leads to each world. The setup page turns the reason into its headline.
const EXAMPLES = [
  ['hoth', 'planet_reason_hoth_cold', { ...calm, tempF: 20 }],
  ['hoth', 'planet_reason_hoth_snow', { ...calm, weatherMain: 'Snow', tempF: 34 }],
  ['kamino', 'planet_reason_kamino_rain', { ...calm, weatherMain: 'Rain' }],
  ['endor', 'planet_reason_endor_fog', { ...calm, weatherMain: 'Fog' }],
  ['ahchTo', 'planet_reason_ahchTo_squall', { ...calm, weatherMain: 'Squall', windSpeedMph: 40 }],
  ['ahchTo', 'planet_reason_ahchTo_overcast', overcast],
  ['bespin', 'planet_reason_bespin_wind', { ...calm, windSpeedMph: 40 }],
  ['geonosis', 'planet_reason_geonosis_sandstorm', { ...calm, weatherMain: 'Sand', tempF: 95 }],
  ['nevarro', 'planet_reason_nevarro_ash', { ...calm, weatherMain: 'Haze' }],
  ['scarif', 'planet_reason_scarif_tropical', { ...calm, weatherMain: 'Clear', tempF: 75 }],
  ['dagobah', 'planet_reason_dagobah_humid', { ...calm, tempF: 85, humidity: 95 }],
  ['naboo', 'planet_reason_naboo_chilly', { ...calm, tempF: 40 }],
  ['coruscant', 'planet_reason_coruscant_mild', { ...calm, tempF: 55 }],
  ['tatooine', 'planet_reason_tatooine_hot', { ...calm, tempF: 90 }],
  ['mustafar', 'planet_reason_mustafar_scorching', { ...calm, tempF: 100 }]
];

// whole degrees, as the app rounds them
const temperatures = Array.from({ length: 251 }, (_, index) => index - 100);

const ruleFor = (id) => PLANET_RULES.find((rule) => rule.id === id);

describe('planet rules', () => {
  test.each(EXAMPLES)('some weather leads to %s, for %s', (id, reasonKey, context) => {
    const rule = selectPlanetRule(context);
    expect(rule.id).toBe(id);
    expect(explainMatch(rule, context)).toBe(reasonKey);
  });

  // a gap would quietly show Coruscant, the fallback
  test('the temperature bands leave no temperature without a world', () => {
    const unmatched = temperatures.filter((tempF) => !PLANET_RULES.some(({ predicate }) => predicate({ ...calm, tempF })));
    expect(unmatched).toEqual([]);
  });

  // PLANET_RULES is first-match-wins, so a condition rule added after those bands can never
  // match. An example above proves that a world can be reached.
  test('no world is without an example', () => {
    expect([...new Set(EXAMPLES.map(([id]) => id))].sort()).toEqual(PLANET_RULES.map(({ id }) => id).sort());
  });

  test('the Coruscant fallback does not claim mild weather', () => {
    const context = { ...calm, tempF: Number.NaN };
    expect(explainMatch(selectPlanetRule(context), context)).toBe('planet_reason_coruscant_default');
  });
});

describe('what a stamp says unlocks its world', () => {
  // conditions under which only the temperature decides
  const conditions = {
    ahchTo: overcast,
    scarif: { ...calm, weatherMain: 'Clear' },
    dagobah: { ...calm, humidity: 95 }
  };

  test.each(PLANET_RULES.filter(({ requirement }) => requirement.tempsF).map(({ id }) => [id]))(
    'the temperatures shown for %s are the ends of the range that unlocks it',
    (id) => {
      const { predicate, requirement } = ruleFor(id);
      const unlocking = temperatures.filter((tempF) => predicate({ ...(conditions[id] ?? calm), tempF }));
      // a range that runs to the end of the scale has no limit there to show
      const limits = [unlocking.at(0), unlocking.at(-1)]
        .filter((tempF) => tempF !== temperatures.at(0) && tempF !== temperatures.at(-1));

      expect(requirement.tempsF).toEqual(limits);
    }
  );

  // these two thresholds are written out in every translation
  test.each(['en', 'es', 'zh_TW'])('the wind and humidity in the %s text are the ones that unlock the world', (locale) => {
    const messages = JSON.parse(read('_locales', locale, 'messages.json'));
    const lowest = (id, reading) => Array.from({ length: 101 }, (_, value) => value)
      .find((value) => ruleFor(id).predicate({ ...calm, tempF: 90, [reading]: value }));
    const numberIn = (id) => messages[ruleFor(id).requirement.key].message.match(/(\d+)\s*(?:mph|%)/)?.[1];

    expect(numberIn('bespin')).toBe(String(lowest('bespin', 'windSpeedMph')));
    expect(numberIn('dagobah')).toBe(String(lowest('dagobah', 'humidity')));
  });
});

describe('planet artwork and names', () => {
  // the class comes from the rule and its picture from each page's own stylesheet
  test.each(['index.css', 'tour.css'])('%s shows every world its own artwork, by day and by night', (stylesheet) => {
    const css = read('public', stylesheet);
    const imageOf = (name) => css.match(new RegExp(`\\.${name}\\s*\\{[^}]*url\\("/([^"]+)"\\)`))?.[1];

    [...PLANET_RULES, DEFAULT_PLANET_RULE].forEach(({ id, backgrounds }) => {
      const images = [imageOf(backgrounds.day), imageOf(backgrounds.night)];
      expect(images).toEqual([`public/assets/${id}.webp`, `public/assets/${id}Night.webp`]);
      expect(images.filter((image) => !existsSync(join(ROOT, image)))).toEqual([]);
    });
  });

  test('a world is called by its translated name, or its English one without a translation', () => {
    const hoth = ruleFor('hoth');
    expect(localizedPlanetName(hoth, createLocalizationMock({ planet_hoth_name: { message: '霍斯' } }))).toBe('霍斯');
    expect(localizedPlanetName(hoth, createLocalizationMock({}))).toBe('Hoth');
    expect(localizedPlanetName(hoth, null)).toBe('Hoth');
  });
});
