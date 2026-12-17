// Keep the original spelling, credentials, port and path when substituting the host.
// Parse just the hostname with Expo's WHATWG URL so short IPv4, IPv6 and non-HTTP
// stream schemes all use the same address normalization.
const HOST = /^([a-z][a-z\d+.-]*:\/\/(?:[^/?#|]*@)?)(\[[^\]]+\]|[^:/?#|]+)/i;

function hostname(url: string): string {
  const host = HOST.exec(url)?.[2];
  if (!host) return "";
  try {
    return new URL(`http://${host}`).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

export function isLoopbackUrl(url: string): boolean {
  const host = hostname(url);
  return host === "localhost" || host.endsWith(".localhost") || /^127(?:\.\d+){3}$/.test(host) || host === "[::1]" || /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(host);
}

/** A remote server's loopback belongs to its network namespace, even if the device has a listener on that port. */
export function serverLoopback(url: string, server: string): boolean {
  return isLoopbackUrl(url) && !isLoopbackUrl(server);
}

/** A tuner the server reads on its own loopback is at the server's host on the LAN. */
export function reachableTunerUrl(url: string, server: string): string {
  const host = HOST.exec(server)?.[2];
  return host && isLoopbackUrl(url) ? url.replace(HOST, (_, prefix) => prefix + host) : url;
}
