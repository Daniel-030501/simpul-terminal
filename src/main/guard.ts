// Pure helpers for deciding whether a URL is this app's own renderer page.

/** Dev: same origin as the Vite dev server. Packaged: exactly the bundled index.html file URL. */
export function isAppUrl(url: string, appUrl: string): boolean {
  let actual: URL;
  let expected: URL;
  try {
    actual = new URL(url);
    expected = new URL(appUrl);
  } catch {
    return false;
  }
  if (expected.protocol === 'file:') {
    return actual.protocol === 'file:' && actual.pathname.toLowerCase() === expected.pathname.toLowerCase();
  }
  return actual.origin === expected.origin;
}
