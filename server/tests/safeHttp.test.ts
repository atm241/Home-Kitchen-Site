// Shared links must not make the server fetch anything on the local network.
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSafeHttp, isBlockedAddressError, isPublicAddress } from '../src/utils/safeHttp';
import { signUp } from './helpers';

describe('isPublicAddress', () => {
  it.each([
    '127.0.0.1', '10.1.2.3', '172.17.0.2', '192.168.0.70', '169.254.169.254',
    '100.101.102.103', '0.0.0.0', '255.255.255.255', '::1', '::', 'fd7a:115c:a1e0::1',
    'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '[::1]', 'not-an-ip',
  ])('blocks %s', ip => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each(['93.184.215.14', '8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8'])('allows %s', ip => {
    expect(isPublicAddress(ip)).toBe(true);
  });
});

describe('fetching user-supplied links', () => {
  let server: http.Server;
  let port: number;
  let hits = 0;
  const recipePage = `<html><head><script type="application/ld+json">
    {"@type":"Recipe","name":"Secret Soup","recipeIngredient":["1 cup water","1 tsp salt"]}
  </script></head></html>`;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      hits++;
      res.setHeader('Content-Type', 'text/html');
      res.end(recipePage);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

  const client = createSafeHttp();

  it.each(['127.0.0.1', 'localhost', '[::ffff:127.0.0.1]'])('refuses %s without connecting', async host => {
    const before = hits;
    const error = await client.get(`http://${host}:${port}/`).catch(e => e);
    expect(isBlockedAddressError(error)).toBe(true);
    expect(hits).toBe(before);
  });

  it('refuses non-http schemes', async () => {
    const error = await client.get('file:///etc/passwd').catch(e => e);
    expect(isBlockedAddressError(error)).toBe(true);
  });

  it('a recipe link on the local network is rejected with a clear message', async () => {
    const user = await signUp();
    const before = hits;
    const res = await user.api.post('/api/recipes/import').send({ url: `http://localhost:${port}/soup` });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/private or local network/);
    expect(hits).toBe(before);
    const recipes = await user.api.get('/api/recipes');
    expect(JSON.stringify(recipes.body)).not.toContain('Secret Soup');
  });
});
