import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(import.meta.dir, '..', '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const manifest = JSON.parse(read('manifest.json'));

test('package.json has the same version', () => {
  const threeParts = (version) => [...version.split('.'), '0', '0'].slice(0, 3).join('.');
  expect(threeParts(manifest.version)).toBe(JSON.parse(read('package.json')).version);
});

test('each icon is a PNG of the size it is listed under', () => {
  expect(Object.keys(manifest.icons)).toEqual(expect.arrayContaining(['16', '48', '128']));
  Object.entries(manifest.icons).forEach(([size, path]) => {
    const bytes = readFileSync(join(ROOT, path));
    expect(bytes.subarray(1, 4).toString('ascii')).toBe('PNG');
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([Number(size), Number(size)]);
  });
});

describe('manifest background', () => {
  // Chrome runs only the worker. Firefox refuses to install without `scripts`.
  test('names the same file for Chrome and Firefox', () => {
    expect(manifest.background.scripts).toEqual([manifest.background.service_worker]);
  });

  // Chrome before 121 rejects a manifest that has both, so it must stay on the older release.
  test('is not offered to a Chrome that would reject it', () => {
    expect(Number(manifest.minimum_chrome_version)).toBeGreaterThanOrEqual(121);
  });
});

describe('manifest permissions', () => {
  // A new required permission that carries a warning disables the extension on update until
  // the user accepts it. `search` carries none.
  test('required ones show no warning on update', () => {
    expect([...manifest.permissions].sort()).toEqual(['geolocation', 'search', 'storage']);
    // site access warns too
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.content_scripts).toBeUndefined();
  });

  test('those with a warning are optional, so installing does not ask for them', () => {
    expect([...manifest.optional_permissions].sort()).toEqual(['history', 'topSites']);
  });

  // An undeclared one leaves the API undefined; Chrome Web Store rejects one that is never used.
  test('are exactly the ones the code uses', () => {
    const needNoPermission = ['permissions', 'runtime', 'tabs'];
    const source = ['src', 'src/vendor']
      .flatMap((folder) => readdirSync(join(ROOT, folder))
        .filter((name) => name.endsWith('.js') && name !== 'browser-polyfill.min.js')
        .map((name) => read(join(folder, name))))
      .join('\n');
    const used = new Set([...source.matchAll(/\b(?:chrome|browser)\??\.(\w+)/g)].map((match) => match[1]));
    if (/navigator\.geolocation/.test(source)) {
      used.add('geolocation');
    }

    expect([...used].filter((name) => !needNoPermission.includes(name)).sort())
      .toEqual([...manifest.permissions, ...manifest.optional_permissions].sort());
  });
});
