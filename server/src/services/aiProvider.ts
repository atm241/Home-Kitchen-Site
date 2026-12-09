// One place every AI call goes through, so the server can run on Anthropic,
// OpenAI (or any OpenAI-compatible endpoint), Google Gemini, or a local
// Ollama model without each feature knowing which.
//
// Pick the provider with AI_PROVIDER (default: anthropic). Keys come from
// AI_API_KEY, or the provider's usual variable (ANTHROPIC_API_KEY,
// OPENAI_API_KEY, GEMINI_API_KEY). AI_MODEL / AI_FAST_MODEL override the
// default "smart" and "fast" models; AI_BASE_URL points OpenAI, Gemini or
// Ollama somewhere else.
//
// Callers choose a tier, not a model: 'smart' for turning messy video text
// into a recipe, 'fast' for cheap jobs like categorizing an ingredient.
import Anthropic from '@anthropic-ai/sdk';
import axios, { AxiosError } from 'axios';
import { ImportError } from './importError';

export type AiProviderName = 'anthropic' | 'openai' | 'gemini' | 'ollama';
export type AiTier = 'fast' | 'smart';

const PROVIDERS: readonly AiProviderName[] = ['anthropic', 'openai', 'gemini', 'ollama'];

const LABELS: Record<AiProviderName, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Gemini',
  ollama: 'Ollama',
};

// Local models on modest hardware can take a while, especially with images.
const TIMEOUT_MS = 120000;

/** The configured provider. Unknown values fall back to Anthropic. */
export function getAiProviderName(): AiProviderName {
  const raw = (process.env.AI_PROVIDER || '').trim().toLowerCase();
  return (PROVIDERS as readonly string[]).includes(raw) ? (raw as AiProviderName) : 'anthropic';
}

function apiKey(provider: AiProviderName): string | undefined {
  const own = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY', ollama: '' }[provider];
  return process.env.AI_API_KEY || (own ? process.env[own] : undefined) || undefined;
}

/** Whether AI features can run at all. Background helpers skip themselves when not. */
export function isAiConfigured(): boolean {
  const provider = getAiProviderName();
  switch (provider) {
    case 'anthropic': return Boolean(process.env.AI_API_KEY || process.env.ANTHROPIC_API_KEY);
    case 'openai': return Boolean(process.env.AI_API_KEY || process.env.OPENAI_API_KEY);
    case 'gemini': return Boolean(process.env.AI_API_KEY || process.env.GEMINI_API_KEY);
    case 'ollama': return Boolean(process.env.AI_BASE_URL || process.env.OLLAMA_BASE_URL || process.env.AI_PROVIDER === 'ollama');
  }
}

/** The model a request will use. Read per call so .env changes and tests take effect. */
export function modelFor(provider: AiProviderName, tier: AiTier, vision = false): string {
  const env = process.env;
  switch (provider) {
    case 'anthropic':
      // VIDEO_IMPORT_MODEL predates AI_MODEL and still works.
      return tier === 'smart'
        ? env.AI_MODEL || env.VIDEO_IMPORT_MODEL || 'claude-sonnet-5-5'
        : env.AI_FAST_MODEL || 'claude-haiku-5-5';
    case 'openai':
      return tier === 'smart' ? env.AI_MODEL || 'gpt-4o' : env.AI_FAST_MODEL || 'gpt-4o-mini';
    case 'gemini':
      return tier === 'smart' ? env.AI_MODEL || 'gemini-2.5-flash' : env.AI_FAST_MODEL || 'gemini-2.5-flash';
    case 'ollama': {
      // Most local text models can't see images, so vision has its own model.
      if (vision) return env.AI_VISION_MODEL || env.AI_MODEL || 'llama3.2-vision';
      const smart = env.AI_MODEL || 'llama3.2';
      return tier === 'smart' ? smart : env.AI_FAST_MODEL || smart;
    }
  }
}

function baseUrl(provider: AiProviderName): string {
  const env = process.env;
  const url = provider === 'openai' ? env.AI_BASE_URL || 'https://api.openai.com/v1'
    : provider === 'gemini' ? env.AI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta'
    : env.AI_BASE_URL || env.OLLAMA_BASE_URL || 'http://localhost:11434';
  return url.replace(/\/+$/, '');
}

// ---------------------------------------------------------------------------
// Errors. Billing, key and quota problems are the server owner's to fix, so
// they become a 503 with a plain message instead of a generic failure.
// ---------------------------------------------------------------------------

function keyHint(provider: AiProviderName): string {
  return provider === 'anthropic' ? 'AI_API_KEY (or ANTHROPIC_API_KEY)'
    : provider === 'openai' ? 'AI_API_KEY (or OPENAI_API_KEY)'
    : 'AI_API_KEY (or GEMINI_API_KEY)';
}

const missingKey = (p: AiProviderName) =>
  new ImportError(`AI features aren't set up: the server has no ${LABELS[p]} API key. Set ${keyHint(p)}.`, 503);
const badKey = (p: AiProviderName) =>
  new ImportError(`The ${LABELS[p]} API key on the server is missing or invalid. Check ${keyHint(p)}.`, 503);
const noCredits = (p: AiProviderName) =>
  new ImportError(`The ${LABELS[p]} account is out of credits or over its quota. Check billing for that account, then try again.`, 503);
const rateLimited = (p: AiProviderName) =>
  new ImportError(`${LABELS[p]} is rate-limiting requests right now. Try again in a minute.`, 503);

function mapAnthropicError(error: unknown): never {
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    throw badKey('anthropic');
  }
  if (error instanceof Anthropic.BadRequestError && /credit balance/i.test(error.message)) {
    throw noCredits('anthropic');
  }
  if (error instanceof Anthropic.RateLimitError) throw rateLimited('anthropic');
  throw error;
}

function mapHttpError(provider: AiProviderName, error: unknown, model: string): never {
  if (!axios.isAxiosError(error)) throw error;
  const err = error as AxiosError<any>;
  const status = err.response?.status;
  const body = err.response?.data;
  const detail = JSON.stringify(body ?? '').toLowerCase();

  if (provider === 'ollama') {
    if (!err.response) {
      throw new ImportError(`Couldn't reach the Ollama server at ${baseUrl('ollama')}. Check that it's running.`, 503);
    }
    if (status === 404 || /not found|pull/.test(detail)) {
      throw new ImportError(`Ollama doesn't have the model "${model}". Run \`ollama pull ${model}\` on the server.`, 503);
    }
    throw new Error(`Ollama request failed (${status}): ${detail.slice(0, 200)}`);
  }

  if (status === 401 || status === 403) throw badKey(provider);
  // Gemini answers a bad key with 400 INVALID_ARGUMENT rather than 401.
  if (status === 400 && /api key not valid|api_key_invalid/.test(detail)) throw badKey(provider);
  if (status === 402) throw noCredits(provider);
  // OpenAI's "insufficient_quota" and Gemini's "RESOURCE_EXHAUSTED" are both
  // 429s, but waiting won't fix them.
  if (status === 429) {
    throw /insufficient_quota|resource_exhausted|quota|billing/.test(detail) ? noCredits(provider) : rateLimited(provider);
  }
  throw new Error(`${LABELS[provider]} request failed (${status ?? err.code}): ${detail.slice(0, 200)}`);
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

interface Request {
  prompt: string;
  maxTokens: number;
  model: string;
  image?: { base64: string; mediaType: string };
}

// One client per key and base URL; a new key in .env (or a test) gets a new client.
const anthropicClients = new Map<string, Anthropic>();

function anthropicClient(key: string): Anthropic {
  const baseURL = process.env.ANTHROPIC_BASE_URL || undefined;
  const cacheKey = `${key}\n${baseURL ?? ''}`;
  let client = anthropicClients.get(cacheKey);
  if (!client) {
    client = new Anthropic({ apiKey: key, baseURL });
    anthropicClients.set(cacheKey, client);
  }
  return client;
}

async function callAnthropic({ prompt, maxTokens, model, image }: Request): Promise<string> {
  const key = apiKey('anthropic');
  if (!key) throw missingKey('anthropic');
  const content: Anthropic.ContentBlockParam[] = [];
  if (image) {
    content.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: image.mediaType as Anthropic.Base64ImageSource['media_type'],
        data: image.base64,
      },
    });
  }
  content.push({ type: 'text', text: prompt });
  try {
    const message = await anthropicClient(key).messages.create({
      model,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content }],
    });
    return message.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('');
  } catch (error) {
    mapAnthropicError(error);
  }
}

async function callOpenAi({ prompt, maxTokens, model, image }: Request): Promise<string> {
  const key = apiKey('openai');
  if (!key) throw missingKey('openai');
  const content = image
    ? [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.base64}` } },
      ]
    : prompt;
  try {
    const res = await axios.post(
      `${baseUrl('openai')}/chat/completions`,
      { model, max_tokens: maxTokens, messages: [{ role: 'user', content }] },
      { headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, timeout: TIMEOUT_MS }
    );
    const text = res.data?.choices?.[0]?.message?.content;
    return typeof text === 'string' ? text : '';
  } catch (error) {
    mapHttpError('openai', error, model);
  }
}

async function callGemini({ prompt, maxTokens, model, image }: Request): Promise<string> {
  const key = apiKey('gemini');
  if (!key) throw missingKey('gemini');
  const parts: unknown[] = [];
  if (image) parts.push({ inline_data: { mime_type: image.mediaType, data: image.base64 } });
  parts.push({ text: prompt });
  try {
    const res = await axios.post(
      `${baseUrl('gemini')}/models/${encodeURIComponent(model)}:generateContent`,
      {
        contents: [{ role: 'user', parts }],
        // Gemini 2.5 models spend output tokens on thinking before they
        // answer, so a tiny budget (categorizing asks for 50) can come back
        // empty. The prompts already ask for short answers.
        generationConfig: { maxOutputTokens: Math.max(maxTokens, 1024) },
      },
      { headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, timeout: TIMEOUT_MS }
    );
    const responseParts: any[] = res.data?.candidates?.[0]?.content?.parts || [];
    return responseParts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
  } catch (error) {
    mapHttpError('gemini', error, model);
  }
}

async function callOllama({ prompt, maxTokens, model, image }: Request): Promise<string> {
  try {
    const res = await axios.post(
      `${baseUrl('ollama')}/api/chat`,
      {
        model,
        stream: false,
        messages: [{ role: 'user', content: prompt, ...(image ? { images: [image.base64] } : {}) }],
        options: { num_predict: maxTokens },
      },
      { headers: { 'Content-Type': 'application/json' }, timeout: TIMEOUT_MS }
    );
    const text = res.data?.message?.content;
    return typeof text === 'string' ? text : '';
  } catch (error) {
    mapHttpError('ollama', error, model);
  }
}

const CALLERS: Record<AiProviderName, (req: Request) => Promise<string>> = {
  anthropic: callAnthropic,
  openai: callOpenAi,
  gemini: callGemini,
  ollama: callOllama,
};

/** Send a text prompt and get the model's text reply. */
export async function completeText({ prompt, maxTokens, tier }: {
  prompt: string;
  maxTokens: number;
  tier: AiTier;
}): Promise<string> {
  const provider = getAiProviderName();
  return CALLERS[provider]({ prompt, maxTokens, model: modelFor(provider, tier) });
}

/** Send an image (base64, no data: prefix) with a prompt and get the text reply. */
export async function visionText({ prompt, imageBase64, mediaType, maxTokens, tier = 'fast' }: {
  prompt: string;
  imageBase64: string;
  mediaType: string;
  maxTokens: number;
  tier?: AiTier;
}): Promise<string> {
  const provider = getAiProviderName();
  return CALLERS[provider]({
    prompt,
    maxTokens,
    model: modelFor(provider, tier, true),
    image: { base64: imageBase64, mediaType },
  });
}
