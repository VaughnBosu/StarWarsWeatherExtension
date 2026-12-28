const US_STATE_MAP = Object.freeze({
  AL: 'Alabama',
  AK: 'Alaska',
  AZ: 'Arizona',
  AR: 'Arkansas',
  CA: 'California',
  CO: 'Colorado',
  CT: 'Connecticut',
  DE: 'Delaware',
  DC: 'District of Columbia',
  FL: 'Florida',
  GA: 'Georgia',
  HI: 'Hawaii',
  ID: 'Idaho',
  IL: 'Illinois',
  IN: 'Indiana',
  IA: 'Iowa',
  KS: 'Kansas',
  KY: 'Kentucky',
  LA: 'Louisiana',
  ME: 'Maine',
  MD: 'Maryland',
  MA: 'Massachusetts',
  MI: 'Michigan',
  MN: 'Minnesota',
  MS: 'Mississippi',
  MO: 'Missouri',
  MT: 'Montana',
  NE: 'Nebraska',
  NV: 'Nevada',
  NH: 'New Hampshire',
  NJ: 'New Jersey',
  NM: 'New Mexico',
  NY: 'New York',
  NC: 'North Carolina',
  ND: 'North Dakota',
  OH: 'Ohio',
  OK: 'Oklahoma',
  OR: 'Oregon',
  PA: 'Pennsylvania',
  RI: 'Rhode Island',
  SC: 'South Carolina',
  SD: 'South Dakota',
  TN: 'Tennessee',
  TX: 'Texas',
  UT: 'Utah',
  VT: 'Vermont',
  VA: 'Virginia',
  WA: 'Washington',
  WV: 'West Virginia',
  WI: 'Wisconsin',
  WY: 'Wyoming'
});

function stateToAbbreviation(state) {
  if (!state) {
    return '';
  }

  const trimmed = state.trim();
  if (trimmed.length === 2 && /^[A-Za-z]{2}$/.test(trimmed)) {
    return trimmed.toUpperCase();
  }

  const entry = Object.entries(US_STATE_MAP).find(
    ([abbr, fullName]) => fullName.toLowerCase() === trimmed.toLowerCase() || abbr.toLowerCase() === trimmed.toLowerCase()
  );
  return entry ? entry[0] : trimmed;
}

/** "City, ST" for US places; "City, Region, CC" elsewhere. Empty without a city name. */
function formatDisplayName(name, state, country) {
  const cleanedName = (name ?? '').trim();
  const cleanedState = (state ?? '').trim();
  const cleanedCountry = (country ?? '').trim();

  if (!cleanedName) {
    return '';
  }

  const parts = [cleanedName];
  if (cleanedCountry.toUpperCase() === 'US') {
    if (cleanedState) {
      parts.push(stateToAbbreviation(cleanedState));
    }
    return parts.join(', ');
  }

  if (cleanedState && cleanedState.toLowerCase() !== cleanedName.toLowerCase()) {
    parts.push(cleanedState);
  }

  if (cleanedCountry) {
    parts.push(cleanedCountry);
  }

  return parts.join(', ');
}

export { formatDisplayName, stateToAbbreviation };
