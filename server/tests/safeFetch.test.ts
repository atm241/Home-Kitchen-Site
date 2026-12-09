// The SSRF guard for user-supplied import links. No network or database: DNS
// is stubbed and HTTP goes through a fake axios adapter.
import dns from 'dns';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios';
import { UnsafeUrlError, assertSafeUrl, isBlockedIp, safeFetch } from '../src/utils/safeFetch';

describe('isBlockedIp', () => {
  it.each([
    '0.0.0.0', '0.1.2.3',
    '10.0.0.1', '10.255.255.255',
    '100.64.0.1', '100.127.255.254', // CGNAT
    '127.0.0.1', '127.8.8.8',
    '169.254.169.254', '169.254.0.1', // metadata / link-local
    '172.16.0.1', '172.31.255.255',
    '192.168.1.1',
    '224.0.0.1', '239.255.255.250', // multicast
    '240.0.0.1', '255.255.255.255',
  ])('blocks IPv4 %s', ip => expect(isBlockedIp(ip)).toBe(true));

  it.each([
    '::', '::1',
    'fc00::1', 'fd12:3456::1', // ULA
    'fe80::1', 'febf::1', // link-local
    'ff02::1', // multicast
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:10.0.0.1',
    '64:ff9b::a9fe:a9fe', // NAT64 to metadata
    '2002:7f00:1::', // 6to4 wrapping 127.0.0.1
    'fe80::1%eth0',
  ])('blocks IPv6 %s', ip => expect(isBlockedIp(ip)).toBe(true));

  it.each(['8.8.8.8', '1.1.1.1', '93.184.216.34', '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.0',
    '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8'])('allows public %s', ip => {
    expect(isBlockedIp(ip)).toBe(false);
  });

  it('blocks anything that is not an IP', () => {
    expect(isBlockedIp('not-an-ip')).toBe(true);
    expect(isBlockedIp('')).toBe(true);
  });
});

describe('assertSafeUrl', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    'file:///etc/passwd',
    'ftp://example.com/file',
    'gopher://example.com',
    'http://localhost',
    'http://localhost:5001/api',
    'http://api.localhost',
    'http://printer.local',
    'http://metadata.google.internal',
    'http://127.0.0.1',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://0x7f000001/', // WHATWG URL normalizes to 127.0.0.1
    'not a url',
  ])('rejects %s', async url => {
    await expect(assertSafeUrl(url)).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it('rejects a hostname that resolves to a private address', async () => {
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '172.18.0.3', family: 4 }] as any);
    await expect(assertSafeUrl('http://db/')).rejects.toThrow(/Blocked address/);
  });

  it('rejects when any one of several answers is private', async () => {
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ] as any);
    await expect(assertSafeUrl('https://sneaky.example/')).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it('accepts a public host and returns its addresses', async () => {
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);
    const target = await assertSafeUrl('https://recipes.example/pasta');
    expect(target.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });
});

describe('safeFetch redirects', () => {
  afterEach(() => vi.restoreAllMocks());

  // Every hostname resolves to a public address; the redirect target is what's under test.
  const publicDns = () =>
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as any);

  /** Fake transport: answers each URL from a table, never touching the network. */
  function adapter(routes: Record<string, { status: number; location?: string; body?: string }>) {
    const seen: string[] = [];
    const fn: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
      seen.push(config.url!);
      const route = routes[config.url!];
      if (!route) throw new Error(`unexpected request to ${config.url}`);
      const response = {
        data: route.body ?? '',
        status: route.status,
        statusText: '',
        headers: route.location ? { location: route.location } : {},
        config,
        request: {},
      };
      if (!config.validateStatus!(route.status)) throw Object.assign(new Error(`status ${route.status}`), { response });
      return response;
    };
    return { fn, seen };
  }

  it('follows a redirect to another public URL and reports the final URL', async () => {
    publicDns();
    const { fn, seen } = adapter({
      'https://short.example/abc': { status: 301, location: '/recipe?id=1' },
      'https://short.example/recipe?id=1': { status: 200, body: 'ok' },
    });
    const res = await safeFetch('https://short.example/abc', { adapter: fn });
    expect(res).toMatchObject({ status: 200, data: 'ok', finalUrl: 'https://short.example/recipe?id=1' });
    expect(seen).toHaveLength(2);
  });

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:5432/',
    'http://localhost/admin',
    'file:///etc/passwd',
  ])('refuses a redirect to %s without requesting it', async target => {
    publicDns();
    const { fn, seen } = adapter({ 'https://evil.example/': { status: 302, location: target } });
    await expect(safeFetch('https://evil.example/', { adapter: fn })).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(seen).toEqual(['https://evil.example/']);
  });

  it('stops after 5 redirects', async () => {
    publicDns();
    const routes: Record<string, { status: number; location: string }> = {};
    for (let i = 0; i < 10; i++) routes[`https://loop.example/${i}`] = { status: 307, location: `/${i + 1}` };
    const { fn, seen } = adapter(routes);
    await expect(safeFetch('https://loop.example/0', { adapter: fn })).rejects.toThrow(/Too many redirects/);
    expect(seen).toHaveLength(6);
  });

  it('still rejects non-2xx final responses', async () => {
    publicDns();
    const { fn } = adapter({ 'https://gone.example/': { status: 404 } });
    await expect(safeFetch('https://gone.example/', { adapter: fn })).rejects.toThrow(/404/);
  });
});
