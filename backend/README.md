# Backend

The extension uses a small Lambda API for weather and location requests. It keeps the provider key out of the extension and shares recent results between users.

## Routes

```text
GET /v1/weather?lat=42.33&lon=-83.05
GET /v1/locations/reverse?lat=42.33&lon=-83.05
GET /v1/locations/search?q=Detroit%2C%20MI&limit=5
```

Coordinates are rounded to two decimals (about 1.1 km), so nearby users share one cached result. Weather is cached for 20 minutes and can fall back to a result up to 6 hours old when the provider is unavailable. Place lookups are cached for 30 days (1 day when nothing was found). Request limits and a refresh lease prevent one client or a burst of identical requests from exhausting the provider quota: as deployed, each source IP gets a 5-minute and a UTC-day budget of cache misses. Those per-IP limits are off in the code defaults and switched on by the stack parameters. Once the shared daily or monthly provider budget is spent, each warm Lambda container refuses misses until the budget resets or a stack update replaces the container.

The extension calls the backend at most about once an hour per user (sooner after travel, or 15 minutes after a stale result) and backs off across tabs when the API returns 429/5xx with `Retry-After`.

## Development

Install the backend dependencies once, then run the tests from the repository root:

```sh
bun install --cwd backend
```

```sh
bun test backend/tests
```

Where the settings live:

- `src/config.js` reads the runtime settings from the environment and holds their defaults.
- `src/coordinates.js` sets the coordinate precision; `src/validation.js` sets the request limits (a 2 to 80 character search, 1 to 5 results).
- `infra/template.yaml` sets the production values, and `scripts/deploy-backend.sh` passes the rate, budget and capacity parameters explicitly on every deploy, so change those in the script.

`tests/validation.test.js` checks the coordinate rounding and search rules against the extension's own copies in `../src`, so the two cannot drift apart unnoticed.

## Deployment

The helper packages the Lambda, updates the CloudFormation stacks, and runs a smoke test. A first deploy, or a key rotation, stores the provider key from a file; without either key option the script asks for the key on the terminal.

```sh
backend/scripts/deploy-backend.sh --provider-key-file /absolute/path/to/provider-key.txt
```

For an existing deployment, keep the stored key:

```sh
backend/scripts/deploy-backend.sh --reuse-retained-provider-key
backend/scripts/backend-status.sh --hours 24
```

The scripts read `AWS_PROFILE` and `BACKEND_AWS_ACCOUNT_ID` from `backend/.env` (gitignored) and refuse to run against any other account:

```sh
AWS_PROFILE=your-profile
BACKEND_AWS_ACCOUNT_ID=123456789012
```

Both scripts accept `--profile`, `--region`, and `--stack` options; `us-east-1` is the only region they allow. Run either script with `--help` for the full list.
