// A shared link must not make the server fetch anything on the local network,
// and the person importing it gets told why.
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signUp } from './helpers';

describe('importing a link to a local address', () => {
  let server: http.Server;
  let port: number;
  let hits = 0;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      hits++;
      res.setHeader('Content-Type', 'text/html');
      res.end(`<html><head><script type="application/ld+json">
        {"@type":"Recipe","name":"Secret Soup","recipeIngredient":["1 cup water"]}
      </script></head></html>`);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

  it('is rejected with a clear message, without connecting', async () => {
    const user = await signUp();
    const res = await user.api.post('/api/recipes/import').send({ url: `http://localhost:${port}/soup` });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/private or local network/);
    expect(hits).toBe(0);
    expect(JSON.stringify((await user.api.get('/api/recipes')).body)).not.toContain('Secret Soup');
  });
});
