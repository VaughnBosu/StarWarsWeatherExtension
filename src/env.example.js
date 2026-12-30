// Copy to env.js for local development. env.js is ignored and generated in CI.
const BACKEND_BASE_URL = 'https://q2a9oetm2h.execute-api.us-east-1.amazonaws.com';
const MODEROK_APP_KEY = '';

globalThis.BACKEND_BASE_URL = BACKEND_BASE_URL;

export { MODEROK_APP_KEY };
