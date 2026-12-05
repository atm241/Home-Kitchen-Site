// An axios client for fetching addresses that users supply (shared links, the
// recipe pages and thumbnails they point to). It refuses anything on a private
// or local network, so a link can't make the server reach the database, the
// router, the Proxmox host or a tailnet machine, and it caps how long a
// request can take and how much it can download.
import axios, { AxiosInstance, CreateAxiosDefaults } from 'axios';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export class BlockedAddressError extends Error {
  constructor(host: string) {
    super(`Refusing to fetch ${host}: it is a private or local network address`);
    this.name = 'BlockedAddressError';
  }
}

/** True for the error itself, or an axios error wrapping it. */
export function isBlockedAddressError(error: unknown): boolean {
  let e: any = error;
  for (let i = 0; e && i < 3; i++, e = e.cause) {
    if (e instanceof BlockedAddressError) return true;
  }
  return false;
}

const blocked = new net.BlockList();
for (const [net4, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT, which Tailscale uses
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, including cloud metadata
  ['172.16.0.0', 12], // private, including Docker networks
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved and broadcast
] as const) {
  blocked.addSubnet(net4, prefix, 'ipv4');
}
for (const [net6, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['64:ff9b::', 96], // NAT64, which can map to private IPv4
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(net6, prefix, 'ipv6');
}

/** True when an IP address is on the public internet. */
export function isPublicAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, '');
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return isPublicAddress(mapped[1]);
  const family = net.isIP(ip);
  if (family === 4) return !blocked.check(ip, 'ipv4');
  if (family === 6) {
    // ::ffff:7f00:1 is 127.0.0.1 written in hex.
    if (/^::ffff:/i.test(ip)) return false;
    return !blocked.check(ip, 'ipv6');
  }
  return false;
}

// Connecting to an IP literal skips DNS, so those are checked before each
// request and redirect. Hostnames are checked after DNS resolves them, right
// before connecting, so a name can't resolve to one address when checked and
// another when used.
function assertPublicHost(hostname: string | undefined | null): void {
  if (!hostname) return;
  const host = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicAddress(host)) throw new BlockedAddressError(host);
}

function assertPublicUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return; // axios reports the bad URL itself
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BlockedAddressError(parsed.protocol);
  }
  assertPublicHost(parsed.hostname);
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: any, family?: number) => void;

function guardedLookup(hostname: string, options: any, callback: LookupCallback): void {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  dns.lookup(hostname, options, (err, address: any, family?: number) => {
    if (err) return callback(err, address, family);
    const addresses: Array<{ address: string }> = Array.isArray(address) ? address : [{ address }];
    if (addresses.length === 0 || addresses.some(a => !isPublicAddress(a.address))) {
      return callback(new BlockedAddressError(hostname), address, family);
    }
    callback(null, address, family);
  });
}

const httpAgent = new http.Agent({ lookup: guardedLookup as any });
const httpsAgent = new https.Agent({ lookup: guardedLookup as any });

/** Most a single response may download unless a call asks for more. */
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
/** Longest a whole request may take, redirects included. */
const DEADLINE_MS = 20_000;

export function createSafeHttp(config: CreateAxiosDefaults = {}): AxiosInstance {
  const instance = axios.create({
    timeout: 15_000,
    maxRedirects: 5,
    maxContentLength: MAX_RESPONSE_BYTES,
    ...config,
    httpAgent,
    httpsAgent,
    proxy: false,
    beforeRedirect: (options: Record<string, any>) => {
      if (options.protocol !== 'http:' && options.protocol !== 'https:') {
        throw new BlockedAddressError(String(options.protocol));
      }
      assertPublicHost(options.hostname);
    },
  });
  instance.interceptors.request.use(req => {
    assertPublicUrl(axios.getUri(req));
    // axios's own timeout only notices a stalled connection; a server that
    // sends a byte now and then would keep it open forever without this.
    if (!req.signal) req.signal = AbortSignal.timeout(DEADLINE_MS);
    return req;
  });
  return instance;
}
