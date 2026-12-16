// The pluggable AI provider, against one local fake server standing in for
// Anthropic, OpenAI, Gemini and Ollama. Nothing here reaches the network.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import {
  completeText, getAiProviderName, isAiConfigured, modelFor, visionText,
} from '../src/services/aiProvider';
import { ImportError } from '../src/services/importError';
import { isUncapped, reserveAiCall } from '../src/services/aiQuota';
import { categorizeIngredient } from '../src/services/ingredientCategorizer';
import pool from '../src/config/database';
import { signUp } from './helpers';

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

let server: Server;
let origin = '';
let seen: Seen[] = [];
// What the fake answers with; each test sets it.
let reply: (req: Seen) => { status: number; body: unknown } = () => ({ status: 500, body: {} });

const ENV_KEYS = [
  'AI_PROVIDER', 'AI_API_KEY', 'AI_BASE_URL', 'AI_MODEL', 'AI_FAST_MODEL', 'AI_VISION_MODEL',
  'VIDEO_IMPORT_MODEL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'GEMINI_API_KEY',
  'OLLAMA_BASE_URL', 'AI_DAILY_LIMIT_PHOTO',
];
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  const fake = express();
  fake.use(express.json({ limit: '5mb' }));
  fake.use((req, res) => {
    const entry: Seen = { method: req.method, path: req.path, headers: req.headers, body: req.body };
    seen.push(entry);
    const { status, body } = reply(entry);
    res.status(status).json(body);
  });
  server = await new Promise<Server>((resolve) => {
    const s = fake.listen(0, '127.0.0.1', () => resolve(s));
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  seen = [];
  for (const key of ENV_KEYS) process.env[key] = '';
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function use(provider: string, env: Record<string, string> = {}) {
  process.env.AI_PROVIDER = provider;
  Object.assign(process.env, env);
}

async function failure(promise: Promise<unknown>): Promise<ImportError> {
  const error = await promise.then(() => null, (e) => e);
  expect(error).toBeInstanceOf(ImportError);
  return error as ImportError;
}

describe('provider selection', () => {
  it('defaults to Anthropic and ignores unknown names', () => {
    expect(getAiProviderName()).toBe('anthropic');
    use('OpenAI');
    expect(getAiProviderName()).toBe('openai');
    use('skynet');
    expect(getAiProviderName()).toBe('anthropic');
  });

  it('knows when each provider is configured', () => {
    expect(isAiConfigured()).toBe(false);
    process.env.ANTHROPIC_API_KEY = 'sk-ant';
    expect(isAiConfigured()).toBe(true);

    use('openai');
    expect(isAiConfigured()).toBe(false);
    process.env.OPENAI_API_KEY = 'sk-openai';
    expect(isAiConfigured()).toBe(true);

    use('gemini');
    expect(isAiConfigured()).toBe(false);
    process.env.AI_API_KEY = 'shared-key';
    expect(isAiConfigured()).toBe(true);

    // A local model needs no key at all.
    use('ollama', { AI_API_KEY: '' });
    expect(isAiConfigured()).toBe(true);
  });

  it('picks per-provider default models, overridable from the environment', () => {
    expect(modelFor('anthropic', 'smart')).toBe('claude-sonnet-5-5');
    expect(modelFor('anthropic', 'fast')).toBe('claude-haiku-5-5');
    process.env.VIDEO_IMPORT_MODEL = 'claude-opus-5-5';
    expect(modelFor('anthropic', 'smart')).toBe('claude-opus-5-5');
    process.env.AI_MODEL = 'claude-custom';
    expect(modelFor('anthropic', 'smart')).toBe('claude-custom');

    process.env.AI_MODEL = '';
    expect(modelFor('openai', 'smart')).toBe('gpt-4o');
    expect(modelFor('openai', 'fast')).toBe('gpt-4o-mini');
    expect(modelFor('gemini', 'fast')).toBe('gemini-2.5-flash');
    expect(modelFor('ollama', 'smart')).toBe('llama3.2');
    expect(modelFor('ollama', 'fast')).toBe('llama3.2');
    expect(modelFor('ollama', 'fast', true)).toBe('llama3.2-vision');
    process.env.AI_VISION_MODEL = 'llava';
    expect(modelFor('ollama', 'smart', true)).toBe('llava');
  });
});

describe('anthropic', () => {
  beforeEach(() => {
    use('anthropic', { ANTHROPIC_API_KEY: 'sk-ant-test' });
    process.env.ANTHROPIC_BASE_URL = origin;
  });

  it('sends text and image requests through the SDK', async () => {
    reply = () => ({
      status: 200,
      body: {
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5',
        content: [{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'there' }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    expect(await completeText({ prompt: 'Hi', maxTokens: 50, tier: 'fast' })).toBe('Hello there');
    expect(seen[0].path).toBe('/v1/messages');
    expect(seen[0].headers['x-api-key']).toBe('sk-ant-test');
    expect(seen[0].body).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 50,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    });

    await visionText({ prompt: 'Read this', imageBase64: 'aGVsbG8=', mediaType: 'image/png', maxTokens: 100 });
    expect(seen[1].body.messages[0].content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      { type: 'text', text: 'Read this' },
    ]);
  });

  it('uses AI_API_KEY ahead of ANTHROPIC_API_KEY', async () => {
    process.env.AI_API_KEY = 'shared-key';
    reply = () => ({
      status: 200,
      body: {
        id: 'msg_2', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    await completeText({ prompt: 'Hi', maxTokens: 10, tier: 'smart' });
    expect(seen[0].headers['x-api-key']).toBe('shared-key');
    expect(seen[0].body.model).toBe('claude-sonnet-5-5');
  });

  it('turns key and billing problems into 503s with plain messages', async () => {
    process.env.ANTHROPIC_API_KEY = '';
    let error = await failure(completeText({ prompt: 'Hi', maxTokens: 10, tier: 'fast' }));
    expect(error.status).toBe(503);
    expect(error.message).toMatch(/no Anthropic API key/);
    expect(seen).toHaveLength(0);

    process.env.ANTHROPIC_API_KEY = 'sk-bad';
    reply = () => ({ status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } });
    error = await failure(completeText({ prompt: 'Hi', maxTokens: 10, tier: 'fast' }));
    expect(error).toMatchObject({ status: 503, message: expect.stringMatching(/missing or invalid/) });

    reply = () => ({
      status: 400,
      body: { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } },
    });
    error = await failure(completeText({ prompt: 'Hi', maxTokens: 10, tier: 'fast' }));
    expect(error).toMatchObject({ status: 503, message: expect.stringMatching(/out of credits/) });
  });
});

describe('openai', () => {
  beforeEach(() => use('openai', { OPENAI_API_KEY: 'sk-openai', AI_BASE_URL: `${origin}/openai/v1/` }));

  it('formats chat completions, including images as data URLs', async () => {
    reply = () => ({ status: 200, body: { choices: [{ message: { role: 'assistant', content: 'Produce' } }] } });
    expect(await completeText({ prompt: 'Categorize kale', maxTokens: 50, tier: 'fast' })).toBe('Produce');
    expect(seen[0].path).toBe('/openai/v1/chat/completions');
    expect(seen[0].headers.authorization).toBe('Bearer sk-openai');
    expect(seen[0].body).toEqual({
      model: 'gpt-4o-mini',
      max_tokens: 50,
      messages: [{ role: 'user', content: 'Categorize kale' }],
    });

    await visionText({ prompt: 'Receipt', imageBase64: 'abc=', mediaType: 'image/jpeg', maxTokens: 10, tier: 'smart' });
    expect(seen[1].body.model).toBe('gpt-4o');
    expect(seen[1].body.messages[0].content).toEqual([
      { type: 'text', text: 'Receipt' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,abc=' } },
    ]);
  });

  it('maps bad keys, exhausted quota and rate limits', async () => {
    reply = () => ({ status: 401, body: { error: { message: 'Incorrect API key provided' } } });
    expect(await failure(completeText({ prompt: 'x', maxTokens: 5, tier: 'fast' })))
      .toMatchObject({ status: 503, message: expect.stringMatching(/OpenAI API key .* invalid/) });

    reply = () => ({ status: 429, body: { error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } } });
    expect(await failure(completeText({ prompt: 'x', maxTokens: 5, tier: 'fast' })))
      .toMatchObject({ status: 503, message: expect.stringMatching(/out of credits/) });

    reply = () => ({ status: 429, body: { error: { code: 'rate_limit_exceeded', message: 'Slow down' } } });
    expect(await failure(completeText({ prompt: 'x', maxTokens: 5, tier: 'fast' })))
      .toMatchObject({ status: 503, message: expect.stringMatching(/rate-limiting/) });
  });

  it('reports a missing key without calling out', async () => {
    process.env.OPENAI_API_KEY = '';
    expect(await failure(completeText({ prompt: 'x', maxTokens: 5, tier: 'fast' })))
      .toMatchObject({ status: 503, message: expect.stringMatching(/OPENAI_API_KEY/) });
    expect(seen).toHaveLength(0);
  });

  it('drives the refactored helpers, e.g. ingredient categorizing', async () => {
    reply = () => ({ status: 200, body: { choices: [{ message: { content: '"Snacks."' } }] } });
    expect(await categorizeIngredient('zorblax puffs m2-test')).toBe('Snacks');
    expect(seen[0].body.messages[0].content).toMatch(/zorblax puffs m2-test/);
  });
});

describe('gemini', () => {
  beforeEach(() => use('gemini', { GEMINI_API_KEY: 'g-key', AI_BASE_URL: `${origin}/gemini` }));

  it('formats generateContent requests with inline image data', async () => {
    reply = () => ({ status: 200, body: { candidates: [{ content: { parts: [{ text: 'one ' }, { text: 'two' }] } }] } });
    const text = await visionText({ prompt: 'Read', imageBase64: 'img=', mediaType: 'image/webp', maxTokens: 50 });
    expect(text).toBe('one two');
    expect(seen[0].path).toBe('/gemini/models/gemini-2.5-flash:generateContent');
    expect(seen[0].headers['x-goog-api-key']).toBe('g-key');
    expect(seen[0].body.contents).toEqual([{
      role: 'user',
      parts: [{ inline_data: { mime_type: 'image/webp', data: 'img=' } }, { text: 'Read' }],
    }]);
    // Small budgets get room for Gemini's thinking tokens.
    expect(seen[0].body.generationConfig.maxOutputTokens).toBe(1024);
  });

  it('maps an invalid key (a 400 on Gemini) and exhausted quota', async () => {
    reply = () => ({ status: 400, body: { error: { status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.' } } });
    expect(await failure(completeText({ prompt: 'x', maxTokens: 5, tier: 'fast' })))
      .toMatchObject({ status: 503, message: expect.stringMatching(/Gemini API key/) });

    reply = () => ({ status: 429, body: { error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } } });
    expect(await failure(completeText({ prompt: 'x', maxTokens: 5, tier: 'fast' })))
      .toMatchObject({ status: 503, message: expect.stringMatching(/quota/) });
  });
});

describe('ollama', () => {
  beforeEach(() => use('ollama', { AI_BASE_URL: `${origin}/ollama` }));

  it('calls /api/chat without streaming, with images for the vision model', async () => {
    reply = () => ({ status: 200, body: { message: { role: 'assistant', content: 'Dinner' } } });
    expect(await completeText({ prompt: 'Categorize', maxTokens: 50, tier: 'fast' })).toBe('Dinner');
    expect(seen[0].path).toBe('/ollama/api/chat');
    expect(seen[0].headers.authorization).toBeUndefined();
    expect(seen[0].body).toEqual({
      model: 'llama3.2',
      stream: false,
      messages: [{ role: 'user', content: 'Categorize' }],
      options: { num_predict: 50 },
    });

    await visionText({ prompt: 'Read', imageBase64: 'img=', mediaType: 'image/png', maxTokens: 10 });
    expect(seen[1].body.model).toBe('llama3.2-vision');
    expect(seen[1].body.messages[0].images).toEqual(['img=']);
  });

  it('explains a missing model and an unreachable server', async () => {
    reply = () => ({ status: 404, body: { error: 'model "llama3.2" not found, try pulling it first' } });
    expect(await failure(completeText({ prompt: 'x', maxTokens: 5, tier: 'smart' })))
      .toMatchObject({ status: 503, message: expect.stringMatching(/ollama pull llama3\.2/) });

    process.env.AI_BASE_URL = 'http://127.0.0.1:9';
    expect(await failure(completeText({ prompt: 'x', maxTokens: 5, tier: 'smart' })))
      .toMatchObject({ status: 503, message: expect.stringMatching(/Couldn't reach the Ollama server/) });
  });

  it('leaves a local model uncapped unless a limit is set explicitly', async () => {
    const { householdId } = await signUp();
    const count = async () => Number((await pool.query(
      "SELECT COUNT(*) FROM ai_usage WHERE household_id = $1 AND kind = 'photo'", [householdId]
    )).rows[0].count);

    expect(isUncapped('photo')).toBe(true);
    for (let i = 0; i < 3; i++) await reserveAiCall(householdId, 'photo');
    expect(await count()).toBe(0);

    process.env.AI_DAILY_LIMIT_PHOTO = '1';
    expect(isUncapped('photo')).toBe(false);
    await reserveAiCall(householdId, 'photo');
    await expect(reserveAiCall(householdId, 'photo')).rejects.toMatchObject({ status: 429 });

    // Paid providers keep their default caps.
    process.env.AI_DAILY_LIMIT_PHOTO = '';
    use('anthropic');
    expect(isUncapped('photo')).toBe(false);
  });
});
