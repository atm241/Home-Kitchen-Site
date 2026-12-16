import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';

// Outbound GETs to URLs that users (or the pages they share) control. Without
// these checks, "import this recipe" could be pointed at the cloud metadata
// endpoint, the Postgres container, or anything else on the home network.

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_BYTES = 10 * 1024 * 1024;

/** A URL refused because it points somewhere other than the public internet. */
export class UnsafeUrlError extends Error {}

// [network, prefix length]
const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT (Tailscale lives here)
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, incl. cloud metadata
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((n, octet) => (n << 8) + Number(octet), 0) >>> 0;
}

function isBlockedV4(ip: string): boolean {
  const n = v4ToInt(ip);
  return BLOCKED_V4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((v4ToInt(base) & mask) >>> 0);
  });
}

/** Expand any valid IPv6 string (incl. "::" and a dotted IPv4 tail) to 8 hextets. */
function v6Hextets(ip: string): number[] {
  let s = ip.split('%')[0];
  const dotted = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const n = v4ToInt(dotted[2]);
    s = `${dotted[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? [] : Array(8 - h.length - t.length).fill('0');
  return [...h, ...zeros, ...t].map(x => parseInt(x, 16));
}

const v4FromHextets = (hi: number, lo: number) => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');

/** True for any address that isn't a routable public unicast address. Non-IPs are blocked. */
export function isBlockedIp(ip: string): boolean {
  const family = net.isIP(ip.split('%')[0]);
  if (family === 4) return isBlockedV4(ip);
  if (family !== 6) return true;

  const h = v6Hextets(ip);
  // An IPv4 address hidden inside IPv6 gets the IPv4 rules: mapped
  // (::ffff:a.b.c.d), compatible (::a.b.c.d, which also covers :: and ::1),
  // NAT64 (64:ff9b::a.b.c.d) and 6to4 (2002:aabb:ccdd::).
  if (h.slice(0, 5).every(x => x === 0) && (h[5] === 0xffff || h[5] === 0)) return isBlockedV4(v4FromHextets(h[6], h[7]));
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every(x => x === 0)) return isBlockedV4(v4FromHextets(h[6], h[7]));
  if (h[0] === 0x2002) return isBlockedV4(v4FromHextets(h[1], h[2]));

  return (
    (h[0] & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (h[0] & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (h[0] & 0xffc0) === 0xfec0 || // fec0::/10 old site-local
    (h[0] & 0xff00) === 0xff00 // ff00::/8 multicast
  );
}

export function isBlockedHostname(host: string): boolean {
  return host === 'localhost' || /\.(localhost|local|internal)$/.test(host);
}

export interface SafeTarget {
  url: URL;
  /** Every address the hostname resolved to; all of them passed isBlockedIp. */
  addresses: dns.LookupAddress[];
}

/** Throws UnsafeUrlError unless the URL is http(s) and every address it resolves to is public. */
export async function assertSafeUrl(rawUrl: string): Promise<SafeTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError('Invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UnsafeUrlError(`Blocked URL scheme: ${url.protocol}`);
  }

  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host || isBlockedHostname(host)) throw new UnsafeUrlError(`Blocked host: ${host}`);

  let addresses: dns.LookupAddress[];
  const literal = net.isIP(host);
  if (literal) {
    addresses = [{ address: host, family: literal }];
  } else {
    try {
      addresses = await dns.promises.lookup(host, { all: true, verbatim: true });
    } catch {
      throw new UnsafeUrlError(`Could not resolve host: ${host}`);
    }
  }
  // One private answer is enough to refuse: the OS may pick any of them.
  if (addresses.length === 0 || addresses.some(a => isBlockedIp(a.address))) {
    throw new UnsafeUrlError(`Blocked address for host: ${host}`);
  }
  return { url, addresses };
}

// Connect only to the addresses we just validated. Resolving again at connect
// time would let a DNS-rebinding server answer "public" to the check and
// "127.0.0.1" to the socket.
export function pinnedLookup(addresses: dns.LookupAddress[]): net.LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) return (callback as any)(null, addresses);
    const match = addresses.find(a => !options.family || a.family === options.family) || addresses[0];
    callback(null, match.address, match.family);
  };
}

export interface SafeFetchResult<T = any> {
  data: T;
  headers: AxiosResponse['headers'];
  status: number;
  finalUrl: string;
}

/**
 * GET a user-supplied URL, refusing private/internal destinations on the first
 * request and on every redirect hop. Throws UnsafeUrlError for a blocked URL
 * and the usual axios errors for network failures and non-2xx responses.
 */
export async function safeFetch<T = any>(rawUrl: string, config: AxiosRequestConfig = {}): Promise<SafeFetchResult<T>> {
  let current = rawUrl;
  let params = config.params;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const { url, addresses } = await assertSafeUrl(current);
    const lookup = pinnedLookup(addresses);

    const res = await axios.request<T>({
      timeout: 15000,
      maxContentLength: MAX_BYTES,
      maxBodyLength: MAX_BYTES,
      ...config,
      method: 'GET',
      url: url.toString(),
      params,
      headers: { 'User-Agent': 'SimmerRecipeImporter/1.0', ...config.headers },
      // Redirects are followed below, so each hop gets re-validated.
      maxRedirects: 0,
      // An HTTP(S)_PROXY from the environment would do its own DNS and skip the pin.
      proxy: false,
      httpAgent: new http.Agent({ lookup }),
      httpsAgent: new https.Agent({ lookup }),
      validateStatus: s => (s >= 200 && s < 300) || REDIRECT_STATUSES.has(s),
    });

    if (!REDIRECT_STATUSES.has(res.status)) {
      return { data: res.data, headers: res.headers, status: res.status, finalUrl: url.toString() };
    }

    (res.data as any)?.destroy?.(); // streamed redirect bodies aren't needed
    const location = res.headers.location;
    if (!location) throw new Error(`Redirect ${res.status} without a Location header`);
    current = new URL(String(location), url).toString();
    params = undefined; // already baked into the first URL; Location is complete
  }
  throw new UnsafeUrlError(`Too many redirects (max ${MAX_REDIRECTS})`);
}
