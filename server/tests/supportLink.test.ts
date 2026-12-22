// The account menu's "Support Simmer" link: the developer's page by default,
// changeable or hidden per server, never shown to paying cloud customers.
import { afterEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { DEFAULT_SUPPORT_URL, supportUrl } from '../src/config/deployment';
import { createApp } from '../src/app';

const app = createApp();

const saved = { SUPPORT_URL: process.env.SUPPORT_URL, DEPLOYMENT_MODE: process.env.DEPLOYMENT_MODE };
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('support link', () => {
  it('uses the default when SUPPORT_URL is unset or empty', () => {
    delete process.env.SUPPORT_URL;
    expect(supportUrl()).toBe(DEFAULT_SUPPORT_URL || undefined);
    process.env.SUPPORT_URL = '  ';
    expect(supportUrl()).toBe(DEFAULT_SUPPORT_URL || undefined);
  });

  it('can point somewhere else, or be hidden', () => {
    process.env.SUPPORT_URL = 'https://ko-fi.com/example';
    expect(supportUrl()).toBe('https://ko-fi.com/example');
    process.env.SUPPORT_URL = 'off';
    expect(supportUrl()).toBeUndefined();
  });

  it('only accepts https addresses', () => {
    for (const bad of ['http://ko-fi.com/example', 'javascript:alert(1)', 'not a url']) {
      process.env.SUPPORT_URL = bad;
      expect(supportUrl()).toBeUndefined();
    }
  });

  it('is hidden in cloud mode', () => {
    process.env.SUPPORT_URL = 'https://ko-fi.com/example';
    process.env.DEPLOYMENT_MODE = 'cloud';
    expect(supportUrl()).toBeUndefined();
  });

  it('is part of the public app config', async () => {
    process.env.SUPPORT_URL = 'https://ko-fi.com/example';
    const res = await request(app).get('/api/auth/config');
    expect(res.status).toBe(200);
    expect(res.body.supportUrl).toBe('https://ko-fi.com/example');
  });
});
