# StarWarsWeather
Open a new tab to see a Star Wars background based on your weather!
This extension is for Firefox and Chrome

## Background
A while back there was a website by Tom Scott that would get the weather in an area and compare it to a Star Wars planet. This website has since stopped working due to reasons listed [here](https://www.tomscott.com/weather/starwars/). My project revives and expands on this idea: there are now 13 planets, each with day and night artwork, matched on temperature, conditions, humidity and wind speed. It supports Fahrenheit and Celsius, and English, Spanish and Traditional Chinese.

## How does it work?
1. Get the user's location, or use a city selected in settings.
2. Fetch the current weather and sunrise/sunset times from the project's [backend](backend/README.md), which caches [OpenWeather](https://openweathermap.org/) data and keeps the provider key out of the extension.
3. Match the conditions to a Star Wars planet.
4. Show the day or night artwork for that planet, following the real sunrise and sunset.

A reading is kept for an hour, so most new tabs render from the local cache. If the location or weather lookup fails, the last known reading is shown instead.

## How it Determines which Planet
The rules in `src/planets.js` are checked **in order**, and the first one that matches wins.

| # | Planet | Matches when |
|---|--------|--------------|
| 1 | **Hoth** | Snow, or temps at or below 32°F |
| 2 | **Kamino** | Rain, drizzle, or thunderstorms |
| 3 | **Endor** | Fog or mist |
| 4 | **Ahch-To** | Squalls, or overcast skies by day at 40–64°F with wind below 35 mph |
| 5 | **Bespin** | Wind at or above 35 mph |
| 6 | **Geonosis** | Sand or dust storms |
| 7 | **Scarif** | 70–85°F with clear skies or few clouds |
| 8 | **Dagobah** | Humidity at or above 93% and temps at or above 80°F |
| 9 | **Nevarro** | Volcanic ash, smoke, or haze |
| 10 | **Naboo** | 33–54°F |
| 11 | **Coruscant** | 55–79°F |
| 12 | **Tatooine** | 80–95°F |
| 13 | **Mustafar** | 96°F and hotter |

Coruscant is also the fallback when nothing matches.

## Development

### Prerequisites
- [Bun](https://bun.sh/) - Fast JavaScript runtime & package manager

### Installation
```bash
bun install
bun install --cwd backend   # the root test run also covers backend/tests
cp src/env.example.js src/env.js
```
`src/env.js` holds the backend URL and the analytics key, and is gitignored. CI generates it with `.github/scripts/write-env.sh` from the `BACKEND_BASE_URL` repository variable (the backend stack's `ApiBaseUrl` output); update that variable whenever the API host changes.

### Running the Extension
No build step required - load the unpacked extension directly:
- **Chrome**: `chrome://extensions` → "Load unpacked" → select project root
- **Firefox**: `about:debugging` → "Load Temporary Add-on" → select manifest.json

### Testing
```bash
bun test                  # extension and backend tests
bun run test:extension    # src/__tests__ only
bun run test:backend      # backend/tests only
```

### Project layout
- `manifest.json`, `_locales/` - extension manifest and the English, Spanish and Traditional Chinese strings
- `public/` - pages, styles and artwork (new tab, settings, popup, onboarding, tour, FAQ)
- `src/` - extension code; `src/planets.js` holds the planet rules, `src/weather.js` fetches and matches the weather, and `src/app.js` runs the new tab
- `backend/` - the weather API (AWS Lambda); see [backend/README.md](backend/README.md)

### CI/CD
- `.github/workflows/test.yml` runs every test on pull requests and pushes.
- `.github/workflows/upload.yml` runs on pushes to `main` that change the extension package: it runs the tests, builds `dist/`, and uploads a staged Chrome Web Store release. Bump `version` in `manifest.json` first; the store rejects a repeated version.

See [CHANGELOG.md](CHANGELOG.md) for release notes and [PRIVACY.md](PRIVACY.md) for the privacy policy.

## Contributing
Like the project? Please consider contributing to this project, lots of improvements and optimizations can be made.

[![Available in the Chrome Web Store](https://user-images.githubusercontent.com/19192015/132961666-64cf372a-ad35-47ad-b378-4de4b4a07d6d.png)](https://chrome.google.com/webstore/detail/star-wars-weather/hjphhbgleggdljkdlmlblbamlnkmdgag)

## Mozilla Add-on Store Status: APPROVED
Working [Link](https://addons.mozilla.org/en-US/firefox/addon/star-wars-weather/)
