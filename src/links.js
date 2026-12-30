const MAX_URL_LENGTH = 2048;
const IPV4_PATTERN = /^\d+(\.\d+){3}$/;
/** Endings that only mean something inside a home or company network. */
const LOCAL_NAME_PATTERN = /(^|\.)(local|internal|lan|home\.arpa)$/;

/**
 * The address to save for what the user typed, or null if it is not a web address. The text
 * is only ever parsed behind a web scheme, which is what rejects javascript:, data: and mailto:.
 */
export function normalizePinnedUrl(input) {
  const text = typeof input === 'string' ? input.trim() : '';
  const hasHttp = /^https?:\/\//i.test(text);
  if (!text || (!hasHttp && /^[a-z][a-z0-9+.-]*:\/\//i.test(text))) {
    return null;
  }

  try {
    let url = new URL(hasHttp ? text : `https://${text}`);
    if (!hasHttp) {
      const { hostname } = url;
      if (hostname === 'localhost' || isIpLiteral(hostname)) {
        // the parser reads a bare number as an IPv4 address, so "42" would become 0.0.0.42
        if (!text.toLowerCase().startsWith(hostname) && !hostname.startsWith('[')) {
          return null;
        }
        // local servers rarely have a certificate
        url = new URL(`http://${text}`);
      } else if (!hasDot(hostname)) {
        return null;
      }
    }

    if (url.username || url.password || url.href.length > MAX_URL_LENGTH) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

/** What makes two addresses the same page for hiding a repeat; '' when unparsable. */
export function linkKey(url) {
  try {
    const { hostname, port, pathname, search, hash } = new URL(url);
    return `${hostname.replace(/^www\./, '')}:${port}${pathname.replace(/\/$/, '')}${search}${hash}`;
  } catch {
    return '';
  }
}

/** A host with no public site, so an outside service has no icon for it and need not learn its name. */
export function isPrivateHost(hostname) {
  const name = hostname.replace(/\.$/, '');
  return !hasDot(name) || isIpLiteral(name) || LOCAL_NAME_PATTERN.test(name);
}

function isIpLiteral(hostname) {
  return hostname.startsWith('[') || IPV4_PATTERN.test(hostname);
}

function hasDot(hostname) {
  return hostname.replace(/\.$/, '').includes('.');
}
