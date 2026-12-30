import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, posix } from 'path';

const ROOT = join(import.meta.dir, '..', '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

function filesUnder(directory) {
  return readdirSync(directory, { recursive: true })
    .map((path) => path.replaceAll('\\', '/'))
    .filter((path) => statSync(join(directory, path)).isFile());
}

/** Runs the upload workflow's own packaging step on empty stand-ins for the repo's files. */
function buildPackage(workDir) {
  ['public', 'src', '_locales'].forEach((folder) => {
    filesUnder(join(ROOT, folder)).forEach((path) => {
      const copy = join(workDir, folder, path);
      mkdirSync(dirname(copy), { recursive: true });
      writeFileSync(copy, '');
    });
  });
  writeFileSync(join(workDir, 'manifest.json'), '');

  const { steps } = Bun.YAML.parse(read('.github/workflows/upload.yml')).jobs.upload;
  const { run } = steps.find((step) => step.name === 'Build extension package');
  const result = Bun.spawnSync(['bash', '-e', '-c', run], { cwd: workDir, stderr: 'pipe' });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }
  return filesUnder(join(workDir, 'dist'));
}

describe('the package the upload workflow builds', () => {
  let workDir;
  let files;

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), 'extension-package-'));
    files = buildPackage(workDir);
  });

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  // Compared with a list of names, not the disk, as macOS would forgive a wrong capital
  const missing = (references) => {
    expect(references.length).toBeGreaterThan(0);
    return [...new Set(references)].filter((path) => !files.includes(path));
  };
  const shipped = (pattern) => files.filter((path) => pattern.test(path));
  /** A path as written in a file, from the package root; a leading slash means the root. */
  const resolve = (from, path) => (path.startsWith('/')
    ? path.slice(1)
    : posix.join(posix.dirname(from), path)).replace(/[?#].*$/, '');

  test('has everything the manifest names', () => {
    const manifest = JSON.parse(read('manifest.json'));
    const paths = JSON.stringify(manifest).match(/(?<=")(?:\.\/)?(?:public|src)\/[^"]+/g);
    expect(missing([...paths.map((path) => posix.normalize(path)), `_locales/${manifest.default_locale}/messages.json`]))
      .toEqual([]);
  });

  test('has every file its pages and stylesheets load or link to', () => {
    const references = [
      ...shipped(/^public\/.*\.html$/).flatMap((page) =>
        [...read(page).matchAll(/\b(?:src|href)="([^"]+)"/g)].map(([, path]) => [page, path])),
      ...shipped(/^public\/.*\.css$/).flatMap((sheet) =>
        [...read(sheet).matchAll(/url\(\s*["']?([^"')]+)/g)].map(([, path]) => [sheet, path]))
    ].filter(([, path]) => !/^(?:[a-z]+:|#)/i.test(path));

    expect(missing(references.map(([from, path]) => resolve(from, path)))).toEqual([]);
  });

  test('has every file its scripts import or name', () => {
    const transpiler = new Bun.Transpiler({ loader: 'js' });
    const references = shipped(/^src\/(?!vendor\/).*\.js$/).flatMap((script) => {
      const source = read(script);
      return [
        ...transpiler.scanImports(source).map((imported) => resolve(script, imported.path)),
        ...[...source.matchAll(/['"`]\/?(public\/[^'"`$?#]+\.\w+)/g)].map(([, path]) => path)
      ];
    });
    expect(missing(references)).toEqual([]);
  });

  test('leaves out tests and the example settings, and nothing else in src', () => {
    const inRepo = filesUnder(join(ROOT, 'src')).map((path) => `src/${path}`);
    const left = inRepo.filter((path) => !files.includes(path));
    expect(left.filter((path) => !path.startsWith('src/__tests__/'))).toEqual(['src/env.example.js']);
    expect(shipped(/__tests__|\.test\.js$/)).toEqual([]);
  });
});

/** What an env.js gives the pages that load it, read in a process of its own as it sets a global. */
function loadEnv(path) {
  const script = `const { MODEROK_APP_KEY } = await import(${JSON.stringify(path)});
    console.log(JSON.stringify([globalThis.BACKEND_BASE_URL, MODEROK_APP_KEY]));`;
  return JSON.parse(Bun.spawnSync([process.execPath, '-e', script]).stdout.toString());
}

describe('write-env.sh', () => {
  const URL_VALUE = 'https://abc123.execute-api.us-east-1.amazonaws.com';
  let repo;
  let envFile;

  // the script writes into the repo it sits in, so it gets one of its own
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'write-env-'));
    envFile = join(repo, 'src', 'env.js');
    mkdirSync(join(repo, 'src'));
    cpSync(join(ROOT, '.github', 'scripts'), join(repo, '.github', 'scripts'), { recursive: true });
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  /** Runs the script from another directory, with only the given variables set. */
  const writeEnv = (variables) => Bun.spawnSync([join(repo, '.github', 'scripts', 'write-env.sh')], {
    cwd: tmpdir(),
    env: { PATH: process.env.PATH, ...variables },
    stderr: 'pipe'
  });

  test('writes the backend address and the analytics key', () => {
    expect(writeEnv({ BACKEND_BASE_URL: URL_VALUE, MODEROK_APP_KEY: 'mk_123' }).exitCode).toBe(0);
    expect(loadEnv(envFile)).toEqual([URL_VALUE, 'mk_123']);
  });

  test('without a key, writes an empty one, which turns analytics off', () => {
    expect(writeEnv({ BACKEND_BASE_URL: URL_VALUE }).exitCode).toBe(0);
    expect(loadEnv(envFile)).toEqual([URL_VALUE, '']);
  });

  test.each([
    ['no backend address', {}],
    ['an empty backend address', { BACKEND_BASE_URL: '' }],
    ['a quote', { BACKEND_BASE_URL: `${URL_VALUE}"; alert(1); "` }],
    ['a backslash', { BACKEND_BASE_URL: URL_VALUE, MODEROK_APP_KEY: 'mk\\' }],
    ['a newline', { BACKEND_BASE_URL: URL_VALUE, MODEROK_APP_KEY: 'mk\n' }]
  ])('fails on %s and writes nothing', (_name, variables) => {
    const result = writeEnv(variables);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toMatch(/BACKEND_BASE_URL is required|must not contain/);
    expect(existsSync(envFile)).toBe(false);
  });
});

// CI tests and new checkouts run on this file; a key in it would send their events to production
test('the example settings carry no analytics key', () => {
  expect(loadEnv(join(ROOT, 'src', 'env.example.js'))).toEqual([expect.stringMatching(/^https:\/\//), '']);
});
