/** Checks on server URLs that decide whether credentials may be sent. */

/** Returns why a base URL cannot be used, or undefined when it is fine. */
export function baseUrlProblem(baseUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    return 'Not a valid URL';
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return 'URL must start with http:// or https://';
  }
  if (url.username || url.password) {
    return 'Do not put the username or password in the URL. You are asked for them separately.';
  }
  return undefined;
}

export function normalizeBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl.trim());
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  url.search = '';
  url.hash = '';
  return url.href;
}

/** True for http:// URLs that leave this machine. */
export function isUnencryptedRemote(baseUrl: string): boolean {
  const url = new URL(baseUrl.trim());
  return url.protocol === 'http:' && !isLoopback(url.hostname);
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '[::1]' ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname)
  );
}
