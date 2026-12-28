import { describe, expect, test } from 'bun:test';
import { PLANET_RULES, explainMatch } from '../planets.js';

describe('planet rules', () => {
  // PLANET_RULES is first-match-wins and the late temperature-band rules cover every
  // integer temp, so a condition rule placed after them is silently unreachable.
  test('every planet rule is reachable', () => {
    const weatherMains = [
      'Thunderstorm', 'Drizzle', 'Rain', 'Snow', 'Mist', 'Smoke', 'Haze', 'Dust',
      'Fog', 'Sand', 'Ash', 'Squall', 'Tornado', 'Clear', 'Clouds'
    ];
    const descriptions = ['', 'few clouds', 'overcast clouds'];
    const humidities = [0, 50, 95];
    const winds = [0, 40];

    const matched = new Set();

    for (const weatherMain of weatherMains) {
      for (const weatherDescription of descriptions) {
        for (let tempF = -40; tempF <= 130; tempF += 1) {
          for (const humidity of humidities) {
            for (const windSpeedMph of winds) {
              const context = { tempF, weatherMain, weatherDescription, humidity, windSpeedMph };
              const rule = PLANET_RULES.find((candidate) => candidate.predicate(context));
              expect(rule).toBeTruthy();
              matched.add(rule.id);
            }
          }
        }
      }
    }

    expect([...matched].sort()).toEqual(PLANET_RULES.map((rule) => rule.id).sort());
  });

  test('explainMatch names the reason key for each planet rule', () => {
    const cases = {
      hoth: [{ weatherMain: 'Clear', tempF: 20 }, 'planet_reason_hoth_cold'],
      kamino: [{ weatherMain: 'Rain', tempF: 60 }, 'planet_reason_kamino_rain'],
      endor: [{ weatherMain: 'Fog', tempF: 60 }, 'planet_reason_endor_fog'],
      ahchTo: [{ weatherMain: 'Squall', tempF: 55, windSpeedMph: 40 }, 'planet_reason_ahchTo_squall'],
      bespin: [{ windSpeedMph: 40, tempF: 60, weatherMain: 'Clear' }, 'planet_reason_bespin_wind'],
      geonosis: [{ weatherMain: 'Sand', tempF: 95 }, 'planet_reason_geonosis_sandstorm'],
      nevarro: [{ weatherMain: 'Haze', tempF: 70 }, 'planet_reason_nevarro_ash'],
      scarif: [{ tempF: 75, weatherMain: 'Clear' }, 'planet_reason_scarif_tropical'],
      dagobah: [{ humidity: 95, tempF: 85, weatherMain: 'Clouds' }, 'planet_reason_dagobah_humid'],
      naboo: [{ tempF: 40, weatherMain: 'Clear' }, 'planet_reason_naboo_chilly'],
      coruscant: [{ tempF: 65, weatherMain: 'Clear' }, 'planet_reason_coruscant_mild'],
      tatooine: [{ tempF: 90, weatherMain: 'Clear' }, 'planet_reason_tatooine_hot'],
      mustafar: [{ tempF: 100, weatherMain: 'Clear' }, 'planet_reason_mustafar_scorching']
    };

    // a rule added without a case here fails on the missing entry
    PLANET_RULES.forEach((rule) => {
      const [context, expectedKey] = cases[rule.id];
      expect(explainMatch(rule, context)).toBe(expectedKey);
    });
  });

  test('explainMatch separates snow from cold and the Coruscant fallback from a mild day', () => {
    expect(explainMatch({ id: 'hoth' }, { weatherMain: 'Snow', tempF: 20 })).toBe('planet_reason_hoth_snow');
    expect(explainMatch({ id: 'coruscant' }, { tempF: Number.NaN })).toBe('planet_reason_coruscant_default');
    expect(explainMatch({ id: 'coruscant' }, { tempF: 80 })).toBe('planet_reason_coruscant_default');
    expect(explainMatch({ id: 'unknown' }, { tempF: 60 })).toBe('planet_reason_coruscant_default');
  });
});
