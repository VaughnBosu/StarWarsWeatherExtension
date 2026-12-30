import { describe, expect, test } from 'bun:test';
import { isPrivateHost, linkKey, normalizePinnedUrl } from '../links.js';

describe('normalizePinnedUrl', () => {
  test.each([
    ['example.com', 'https://example.com/'],
    ['  Example.com/Path?q=1#top ', 'https://example.com/Path?q=1#top'],
    ['example.com:8080', 'https://example.com:8080/'],
    ['http://example.com', 'http://example.com/'],
    ['HTTPS://example.com', 'https://example.com/'],
    // local servers rarely have a certificate, so they get http unless told otherwise
    ['localhost', 'http://localhost/'],
    ['localhost:3000/app', 'http://localhost:3000/app'],
    ['localhost:443', 'http://localhost:443/'],
    ['192.168.1.1', 'http://192.168.1.1/'],
    ['192.168.1.1:8443/admin', 'http://192.168.1.1:8443/admin'],
    ['[::1]:8080', 'http://[::1]:8080/'],
    ['[0:0:0:0:0:0:0:1]:3000', 'http://[::1]:3000/'],
    ['https://localhost:3000', 'https://localhost:3000/'],
    ['printer.local', 'https://printer.local/'],
    ['http://intranet/wiki', 'http://intranet/wiki']
  ])('%s becomes %s', (input, expected) => {
    expect(normalizePinnedUrl(input)).toBe(expected);
    // what is saved is read back through the same check
    expect(normalizePinnedUrl(expected)).toBe(expected);
  });

  test.each([
    [''], ['   '], [null], [undefined], [42], ['42'], ['1.5'], ['intranet'], ['intranet.'], ['hello world'], ['https://'],
    ['javascript:alert(1)'], ['javascript:1'], ['javascript://example.com/%0aalert(1)'],
    ['data:text/html,<script>'], ['about:blank'], ['mailto:someone@example.com'], ['someone@example.com'],
    ['chrome://settings'], ['file:///etc/hosts'], ['ftp://example.com'],
    ['https://user:secret@example.com'], ['https://user@example.com']
  ])('rejects %p', (input) => {
    expect(normalizePinnedUrl(input)).toBeNull();
  });

  test('takes an address of up to 2048 characters', () => {
    const longest = 'https://example.com/'.padEnd(2048, 'a');
    expect(normalizePinnedUrl(longest)).toBe(longest);
    expect(normalizePinnedUrl(`${longest}a`)).toBeNull();
  });
});

describe('linkKey', () => {
  test.each([
    ['http://example.com/page'], ['https://www.example.com/page'], ['https://example.com/page/']
  ])('%s is the same page', (url) => {
    expect(linkKey(url)).toBe(linkKey('https://example.com/page'));
  });

  test.each([['https://example.com/other'], ['https://example.com/page?q=1'], ['https://example.com/page#part'],
    ['https://example.com:8443/page'], ['https://sub.example.com/page']])('%s is another page', (url) => {
    expect(linkKey(url)).not.toBe(linkKey('https://example.com/page'));
  });

  test('is empty for something that is not an address', () => {
    expect(linkKey('nope')).toBe('');
  });
});

describe('isPrivateHost', () => {
  test.each([
    ['localhost'], ['intranet'], ['192.168.1.1'], ['[::1]'], ['printer.local'], ['git.corp.internal'], ['nas.lan'],
    ['router.home.arpa'], ['home.arpa'], ['intranet.'], ['printer.local.']
  ])('%s is private', (hostname) => {
    expect(isPrivateHost(hostname)).toBe(true);
  });

  test.each([
    ['example.com'], ['example.com.'], ['local.example.com'], ['atlan.com'], ['notlocal.example'], ['my-lan.org'],
    ['1.2.3.4.example.com']
  ])('%s is public', (hostname) => {
    expect(isPrivateHost(hostname)).toBe(false);
  });
});
