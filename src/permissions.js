/**
 * Asks for optional manifest permissions. True when granted, or when the browser has no
 * permissions API to ask; false when the user declines or the request throws.
 */
export async function requestOptionalPermissions(permissions) {
  if (typeof chrome === 'undefined' || !chrome.permissions) {
    return true;
  }

  try {
    return Boolean(await chrome.permissions.request({ permissions }));
  } catch {
    return false;
  }
}

/** Whether every listed permission is held now. False when the browser cannot say. */
export async function hasOptionalPermissions(permissions) {
  try {
    return Boolean(await chrome.permissions.contains({ permissions }));
  } catch {
    return false;
  }
}

/** Gives permissions back. True when the browser confirms they are gone. */
export async function releaseOptionalPermissions(permissions) {
  try {
    return Boolean(await chrome.permissions.remove({ permissions }));
  } catch {
    return false;
  }
}
