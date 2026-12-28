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
