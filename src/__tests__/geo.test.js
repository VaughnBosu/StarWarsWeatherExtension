import { describe, expect, test } from 'bun:test';
import { formatDisplayName, stateToAbbreviation } from '../geo.js';

describe('US state names', () => {
  test.each([
    ['California', 'CA'],
    ['new york', 'NY'],
    [' District of Columbia ', 'DC'],
    // two states whose names contain another state's name
    ['West Virginia', 'WV'],
    ['Arkansas', 'AR']
  ])('%p becomes %s', (state, abbreviation) => {
    expect(stateToAbbreviation(state)).toBe(abbreviation);
  });

  test('a two-letter code is upper-cased, listed or not', () => {
    expect(stateToAbbreviation('ca')).toBe('CA');
    expect(stateToAbbreviation('pr')).toBe('PR');
  });

  test('a US region that is not in the state list keeps its name', () => {
    expect(stateToAbbreviation(' Puerto Rico ')).toBe('Puerto Rico');
  });
});

describe('place names', () => {
  test.each([
    ['a US city shows its state and no country', ['Los Angeles', 'California', 'US'], 'Los Angeles, CA'],
    ['the country code may be lower case', ['Los Angeles', 'California', 'us'], 'Los Angeles, CA'],
    ['a US city with no state is just its name', ['Los Angeles', '', 'US'], 'Los Angeles'],
    ['a US city named after its state keeps both', ['New York', 'New York', 'US'], 'New York, NY'],
    ['a city elsewhere shows its region and country', ['Paris', 'Ile-de-France', 'FR'], 'Paris, Ile-de-France, FR'],
    ['a region that repeats the city is dropped', ['Singapore', 'singapore', 'SG'], 'Singapore, SG'],
    ['a region elsewhere is never read as a US state', ['Tbilisi', 'Georgia', 'GE'], 'Tbilisi, Georgia, GE'],
    ['a missing region and country leave no stray commas', ['Atlantis', undefined, null], 'Atlantis'],
    ['surrounding spaces are trimmed', [' Paris ', ' Ile-de-France ', ' FR '], 'Paris, Ile-de-France, FR'],
    ['without a city there is nothing to show', [' ', 'Texas', 'US'], ''],
    ['nor with no name at all', [undefined, 'Texas', 'US'], '']
  ])('%s', (_label, [name, state, country], expected) => {
    expect(formatDisplayName(name, state, country)).toBe(expected);
  });
});
