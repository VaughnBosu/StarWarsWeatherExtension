#!/usr/bin/env bash
# Writes src/env.js for a CI test run or a release package.
#   BACKEND_BASE_URL  required; the backend stack's ApiBaseUrl output
#   MODEROK_APP_KEY   optional; left empty, the build sends no analytics events
set -euo pipefail

: "${BACKEND_BASE_URL:?BACKEND_BASE_URL is required}"
MODEROK_APP_KEY="${MODEROK_APP_KEY:-}"

# Both values land inside JavaScript string literals.
for value in "$BACKEND_BASE_URL" "$MODEROK_APP_KEY"; do
  case "$value" in
    *[\"\\]* | *$'\n'*)
      echo "env.js values must not contain quotes, backslashes or newlines" >&2
      exit 1
      ;;
  esac
done

cd "$(dirname "$0")/../.."

cat > src/env.js <<JS
// Generated during packaging. Do not commit this file.
const BACKEND_BASE_URL = "${BACKEND_BASE_URL}";
const MODEROK_APP_KEY = "${MODEROK_APP_KEY}";

globalThis.BACKEND_BASE_URL = BACKEND_BASE_URL;
globalThis.MODEROK_APP_KEY = MODEROK_APP_KEY;

export { BACKEND_BASE_URL, MODEROK_APP_KEY };
JS
