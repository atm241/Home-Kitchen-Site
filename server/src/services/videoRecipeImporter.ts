import axios, { AxiosRequestConfig } from 'axios';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import * as cheerio from 'cheerio';
import { UPLOADS_DIR, ensureUploadsDir } from '../config/uploads';
import { safeFetch } from '../utils/safeFetch';
import { detectImageType } from '../utils/imageMagic';
import { scrapeRecipe } from './recipeScraper';
import { normalizeIngredients } from './ingredientNormalizer';
import { ParsedRecipe, RECIPE_JSON_SHAPE, RECIPE_JSON_RULES, parseRecipeResponse } from './recipeJson';
import { reserveAiCall } from './aiQuota';
import { completeText, visionText } from './aiProvider';
import { ImportError } from './importError';

export { ImportError };

// Turns a shared cooking-video link (TikTok, YouTube, Instagram) into a recipe.
//
// Cheapest source first: the creator's caption or description usually has the
// full recipe. If the caption points at a recipe blog, that page is scraped
// instead. YouTube's spoken transcript is the fallback when the caption is thin.
// The AI provider's "smart" model (see aiProvider) turns whatever text we
// found into the app's recipe shape.

/** Where a recipe came from. 'simmer' marks the built-in budget staples. */
export type Platform = 'tiktok' | 'youtube' | 'instagram' | 'web' | 'simmer';

export interface ImportedRecipe extends ParsedRecipe {
  sourceUrl: string;
  platform: Platform;
  author?: string;
  imageUrl?: string;
}

export interface MediaWorkerFrame {
  timestamp_sec: number;
  image_base64: string;
  media_type: string;
}

export interface MediaWorkerResult {
  title?: string | null;
  author?: string | null;
  description?: string | null;
  transcript?: string | null;
  frames?: MediaWorkerFrame[];
  thumbnail_base64?: string | null;
}

/**
 * Call the optional self-hosted media worker (`MEDIA_WORKER_URL/extract`) to
 * download a video with yt-dlp, transcribe its audio, and capture keyframes.
 * Returns null if the worker is not configured or fails.
 */
export async function fetchFromMediaWorker(url: string): Promise<MediaWorkerResult | null> {
  const baseUrl = (process.env.MEDIA_WORKER_URL || '').trim().replace(/\/+$/, '');
  if (!baseUrl) return null;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const secret = (process.env.MEDIA_WORKER_SECRET || '').trim();
  if (secret) headers.Authorization = `Bearer ${secret}`;

  try {
    const res = await axios.post<MediaWorkerResult>(
      `${baseUrl}/extract`,
      { url },
      { headers, timeout: 120000 }
    );
    return res.data && typeof res.data === 'object' ? res.data : null;
  } catch (error) {
    console.error('Media worker extraction failed:', (error as Error).message);
    return null;
  }
}

// Every fetch goes through safeFetch: shared links, caption links, transcript
// URLs and thumbnails all come from users or the pages they point at.
// safeFetch identifies honestly as this app rather than posing as a browser.
const http = {
  get: <T = any>(url: string, config: AxiosRequestConfig = {}) =>
    safeFetch<T>(url, { ...config, headers: { 'Accept-Language': 'en-US,en;q=0.9', ...config.headers } }),
};

export function detectPlatform(url: string): Platform {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return 'web';
  }
  if (host.endsWith('tiktok.com')) return 'tiktok';
  if (host === 'youtu.be' || host.endsWith('youtube.com')) return 'youtube';
  if (host.endsWith('instagram.com')) return 'instagram';
  return 'web';
}

/** Pull the first http(s) URL out of shared text ("Check this out! https://..."). */
export function extractUrl(text: string): string | null {
  const match = text.match(/https?:\/\/[^\s<>"']+/i);
  return match ? match[0].replace(/[).,!?]+$/, '') : null;
}

// Short links (vm.tiktok.com, youtu.be) redirect to the real page; following
// them gives a stable URL to dedupe on.
async function resolveRedirects(url: string): Promise<string> {
  try {
    // Streamed so only the headers are read; the page body is thrown away.
    const res = await http.get(url, { responseType: 'stream' });
    res.data.destroy();
    return res.finalUrl;
  } catch {
    return url;
  }
}

function youtubeId(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.hostname === 'youtu.be') return u.pathname.slice(1).split('/')[0] || null;
    if (u.searchParams.get('v')) return u.searchParams.get('v');
    const m = u.pathname.match(/\/(shorts|embed|live)\/([\w-]{6,})/);
    return m ? m[2] : null;
  } catch {
    return null;
  }
}

/** One URL per video, so re-sharing the same video doesn't save it twice. */
export function canonicalUrl(url: string, platform: Platform): string {
  if (platform === 'youtube') {
    const id = youtubeId(url);
    return id ? `https://www.youtube.com/watch?v=${id}` : url;
  }
  if (platform === 'tiktok' || platform === 'instagram') {
    const u = new URL(url);
    return `${u.origin}${u.pathname.replace(/\/$/, '')}`;
  }
  return url;
}

interface VideoText {
  title?: string;
  caption?: string;
  transcript?: string;
  author?: string;
  thumbnail?: string;
}

async function fetchTikTok(url: string): Promise<VideoText> {
  // The oEmbed "title" is the full caption.
  const { data } = await http.get('https://www.tiktok.com/oembed', { params: { url } });
  return {
    caption: data.title,
    author: data.author_name || data.author_unique_id,
    thumbnail: data.thumbnail_url,
  };
}

// Reads the JSON object assigned to `ytInitialPlayerResponse` in the watch page.
function extractJsonAfter(html: string, marker: string): any | null {
  const start = html.indexOf(marker);
  if (start === -1) return null;
  const open = html.indexOf('{', start);
  if (open === -1) return null;
  let depth = 0;
  let inString = false;
  for (let i = open; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try {
        return JSON.parse(html.slice(open, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function fetchYouTubeTranscript(player: any): Promise<string | undefined> {
  const tracks: any[] = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  if (tracks.length === 0) return undefined;
  const track =
    tracks.find(t => t.languageCode?.startsWith('en') && t.kind !== 'asr') ||
    tracks.find(t => t.languageCode?.startsWith('en')) ||
    tracks[0];
  try {
    const { data } = await http.get(`${track.baseUrl}&fmt=json3`);
    const text = (data?.events || [])
      .flatMap((e: any) => e.segs || [])
      .map((s: any) => s.utf8)
      .join('')
      .replace(/\s+/g, ' ')
      .trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

async function fetchYouTube(url: string): Promise<VideoText> {
  const id = youtubeId(url);
  if (!id) throw new ImportError("That doesn't look like a YouTube video link.", 400);

  const { data: html } = await http.get(`https://www.youtube.com/watch?v=${id}`);
  const player = extractJsonAfter(html, 'ytInitialPlayerResponse');
  const details = player?.videoDetails;

  if (!details) {
    // Page layout changed or blocked: oEmbed still gives title and author.
    const { data } = await http.get('https://www.youtube.com/oembed', {
      params: { url: `https://www.youtube.com/watch?v=${id}`, format: 'json' },
    });
    return { title: data.title, author: data.author_name, thumbnail: data.thumbnail_url };
  }

  const thumbs: any[] = details.thumbnail?.thumbnails || [];
  return {
    title: details.title,
    caption: details.shortDescription,
    author: details.author,
    thumbnail: thumbs.length ? thumbs[thumbs.length - 1].url : `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    transcript: await fetchYouTubeTranscript(player),
  };
}

async function fetchInstagram(url: string): Promise<VideoText> {
  // Instagram's official oEmbed endpoint needs a Meta app token. Without one,
  // fall back to the Open Graph tags on the public page, which Instagram
  // often withholds — so Instagram imports are best effort.
  const token = process.env.INSTAGRAM_OEMBED_TOKEN;
  if (token) {
    const { data } = await http.get('https://graph.facebook.com/v21.0/instagram_oembed', {
      params: { url, access_token: token, omitscript: true },
    });
    return { caption: data.title, author: data.author_name, thumbnail: data.thumbnail_url };
  }

  const { data: html } = await http.get(url);
  const $ = cheerio.load(html);
  const meta = (p: string) => $(`meta[property="${p}"]`).attr('content') || undefined;
  const description = meta('og:description') || '';
  // Usually: `123 likes, 4 comments - creator on May 1, 2026: "the caption"`
  const quoted = description.match(/:\s*"([\s\S]*)"\s*\.?$/);
  const author = description.match(/-\s*([\w.]+)\s+on\s/)?.[1];
  return {
    title: meta('og:title'),
    caption: quoted ? quoted[1] : description,
    author,
    thumbnail: meta('og:image'),
  };
}

// Captions often say "full recipe on my site: https://...". Social and
// link-in-bio hosts never hold the recipe itself, so skip those.
const NON_RECIPE_HOSTS = [
  'tiktok.com', 'instagram.com', 'youtube.com', 'youtu.be', 'facebook.com', 'x.com',
  'twitter.com', 'linktr.ee', 'beacons.ai', 'amzn.to', 'amazon.com', 'stan.store', 'patreon.com',
];

function recipeLinksIn(text: string): string[] {
  const links = text.match(/https?:\/\/[^\s<>"']+/gi) || [];
  return links
    .map(l => l.replace(/[).,!?]+$/, ''))
    .filter(l => {
      try {
        const host = new URL(l).hostname.replace(/^www\./, '');
        return !NON_RECIPE_HOSTS.some(h => host === h || host.endsWith(`.${h}`));
      } catch {
        return false;
      }
    })
    .slice(0, 2);
}

async function recipeFromVideoText(video: VideoText, platform: Platform): Promise<ParsedRecipe | null> {
  const parts = [
    video.title && `Video title: ${video.title}`,
    video.author && `Creator: ${video.author}`,
    video.caption && `Caption / description:\n${video.caption}`,
    video.transcript && `Spoken transcript:\n${video.transcript}`,
  ].filter(Boolean);
  if (parts.length === 0) return null;

  const reply = await completeText({
    tier: 'smart',
    maxTokens: 8000,
    prompt: `Below is the text from a ${platform} cooking video. Turn it into a recipe as JSON.
Return ONLY a JSON object with no other text, in exactly this shape:
${RECIPE_JSON_SHAPE}

Rules:
- Use only ingredients the creator mentions; never add ones they didn't
- If the creator gives an ingredient without an amount, keep it with quantity null
- Write the steps as short, clear instructions based on what the creator says or shows in the caption; skip intros, sponsor reads, and calls to like or follow
- Give the recipe a plain, descriptive name (not clickbait or emoji)
${RECIPE_JSON_RULES}
- If there's no real recipe here (for example the caption just says "recipe in bio" and there's no transcript), return exactly: null

<video_text>
${parts.join('\n\n')}
</video_text>`,
  });

  const recipe = parseRecipeResponse(reply);
  // A name with no ingredients isn't a usable recipe.
  return recipe && recipe.ingredients.length > 0 ? recipe : null;
}

async function recipeFromMediaWorker(
  worker: MediaWorkerResult,
  existingVideo: VideoText | undefined,
  platform: Platform
): Promise<ParsedRecipe | null> {
  const title = existingVideo?.title || worker.title || undefined;
  const author = existingVideo?.author || worker.author || undefined;
  const caption = existingVideo?.caption || worker.description || undefined;
  const transcript = worker.transcript || existingVideo?.transcript || undefined;

  const parts = [
    title && `Video title: ${title}`,
    author && `Creator: ${author}`,
    caption && `Caption / description:\n${caption}`,
    transcript && `Spoken transcript:\n${transcript}`,
  ].filter(Boolean);

  const usableFrame = (worker.frames || []).find(
    (f) => f && typeof f.image_base64 === 'string' && f.image_base64.trim().length > 0
  );
  const transcriptIsThin = !transcript || transcript.trim().length < 80;

  if (parts.length === 0 && !usableFrame) return null;

  const baseRules = `Return ONLY a JSON object with no other text, in exactly this shape:
${RECIPE_JSON_SHAPE}

Rules:
- Use only ingredients the creator mentions or shows; never add ones they didn't
- If the creator gives an ingredient without an amount, keep it with quantity null
- Write the steps as short, clear instructions based on what the creator says or shows; skip intros, sponsor reads, and calls to like or follow
- Give the recipe a plain, descriptive name (not clickbait or emoji)
${RECIPE_JSON_RULES}
- If there's no real recipe here, return exactly: null`;

  let reply: string;
  if (usableFrame && transcriptIsThin) {
    const contextBlock = parts.length > 0 ? `\n\n<video_text>\n${parts.join('\n\n')}\n</video_text>` : '';
    reply = await visionText({
      tier: 'smart',
      maxTokens: 8000,
      imageBase64: usableFrame.image_base64.trim(),
      mediaType: usableFrame.media_type || 'image/jpeg',
      prompt: `Below is a keyframe and any available text from a ${platform} cooking video. Read any on-screen ingredients or instructions along with the text and turn them into a recipe as JSON.
${baseRules}${contextBlock}`,
    });
  } else {
    reply = await completeText({
      tier: 'smart',
      maxTokens: 8000,
      prompt: `Below is the text and spoken transcript from a ${platform} cooking video. Turn it into a recipe as JSON.
${baseRules}

<video_text>
${parts.join('\n\n')}
</video_text>`,
    });
  }

  const recipe = parseRecipeResponse(reply);
  return recipe && recipe.ingredients.length > 0 ? recipe : null;
}

function saveBase64Image(rawBase64?: string | null): string | undefined {
  if (!rawBase64 || typeof rawBase64 !== 'string') return undefined;
  try {
    const stripped = rawBase64.trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
    const bytes = Buffer.from(stripped, 'base64');
    if (bytes.length === 0 || bytes.length > 10 * 1024 * 1024) return undefined;
    const kind = detectImageType(bytes);
    if (!kind) return undefined;
    const filename = `recipe-${Date.now()}-${crypto.randomBytes(16).toString('hex')}.${kind.ext}`;
    ensureUploadsDir();
    fs.writeFileSync(path.join(UPLOADS_DIR, filename), bytes);
    return `/uploads/${filename}`;
  } catch {
    return undefined;
  }
}

/**
 * Download a remote image into the uploads folder. Social thumbnails are
 * signed URLs that expire within days, so linking to them directly would
 * leave the cookbook full of broken images.
 */
export async function saveRemoteImage(url?: string): Promise<string | undefined> {
  if (!url) return undefined;
  try {
    const res = await http.get<ArrayBuffer>(url, { responseType: 'arraybuffer' });
    // Trust the bytes, not the Content-Type: only real images reach /uploads.
    const bytes = Buffer.from(res.data);
    const kind = detectImageType(bytes);
    if (!kind) return undefined;
    const filename = `recipe-${Date.now()}-${crypto.randomBytes(16).toString('hex')}.${kind.ext}`;
    ensureUploadsDir();
    fs.writeFileSync(path.join(UPLOADS_DIR, filename), bytes);
    return `/uploads/${filename}`;
  } catch {
    return undefined;
  }
}

/** Figure out what a shared link is and normalize it, without fetching the recipe. */
export async function normalizeSharedLink(rawUrl: string): Promise<{ url: string; platform: Platform }> {
  let url = rawUrl.trim();
  if (!/^https?:\/\//i.test(url)) {
    const found = extractUrl(url);
    if (!found) throw new ImportError("Couldn't find a link in what was shared.", 400);
    url = found;
  }
  try {
    new URL(url);
  } catch {
    throw new ImportError("That link doesn't look right.", 400);
  }
  const platform = detectPlatform(url);
  if (platform !== 'web') url = await resolveRedirects(url);
  return { url: canonicalUrl(url, platform), platform };
}

/** Fetch and extract the recipe for an already-normalized video link. */
export async function importVideoRecipe(url: string, platform: Platform, householdId: number): Promise<ImportedRecipe> {
  const hasMediaWorker = Boolean((process.env.MEDIA_WORKER_URL || '').trim());
  let video: VideoText;
  let workerResult: MediaWorkerResult | null = null;

  try {
    video =
      platform === 'tiktok' ? await fetchTikTok(url)
      : platform === 'youtube' ? await fetchYouTube(url)
      : await fetchInstagram(url);
  } catch (error) {
    if (error instanceof ImportError) throw error;
    console.error(`Fetching ${platform} video failed:`, (error as Error).message);

    // Fallback (a): metadata fetch failed, try optional media worker if configured.
    if (hasMediaWorker) {
      workerResult = await fetchFromMediaWorker(url);
    }
    if (workerResult) {
      video = {
        title: workerResult.title || undefined,
        author: workerResult.author || undefined,
        caption: workerResult.description || undefined,
        transcript: workerResult.transcript || undefined,
      };
    } else {
      throw new ImportError(
        platform === 'instagram'
          ? "Instagram didn't let us read that post. Try pasting the caption into a manual recipe instead."
          : `Couldn't reach that ${platform === 'tiktok' ? 'TikTok' : 'YouTube'} video. Check that it's public.`,
        502
      );
    }
  }

  const resolveThumbnail = async (fallbackUrl?: string): Promise<string | undefined> => {
    const remote = await saveRemoteImage(video.thumbnail);
    if (remote) return remote;
    if (workerResult) {
      const fromWorker =
        saveBase64Image(workerResult.thumbnail_base64) ||
        saveBase64Image(workerResult.frames?.[0]?.image_base64);
      if (fromWorker) return fromWorker;
    }
    return fallbackUrl;
  };

  // 1. A linked recipe page has exact amounts, so prefer it.
  for (const link of recipeLinksIn(`${video.caption || ''}`)) {
    try {
      const scraped = await scrapeRecipe(link);
      if (scraped.name && (scraped.ingredients?.length ?? 0) >= 2) {
        return {
          sourceUrl: url,
          platform,
          author: video.author,
          ...scraped,
          ingredients: await normalizeIngredients(scraped.ingredients || []),
          imageUrl: await resolveThumbnail(scraped.image_url),
        };
      }
    } catch {
      // Not a recipe page; fall through to the caption.
    }
  }

  // 2. Caption plus transcript, structured by the AI model.
  await reserveAiCall(householdId, 'video');
  let recipe = workerResult
    ? await recipeFromMediaWorker(workerResult, video, platform)
    : await recipeFromVideoText(video, platform);

  // Fallback (b): caption/transcript had no recipe (e.g. spoken-only Reel/TikTok),
  // ask the optional media worker for audio transcription + keyframes.
  if (!recipe && !workerResult && hasMediaWorker) {
    workerResult = await fetchFromMediaWorker(url);
    if (workerResult) {
      video.author = video.author || workerResult.author || undefined;
      recipe = await recipeFromMediaWorker(workerResult, video, platform);
    }
  }

  if (!recipe) {
    throw new ImportError(
      "We couldn't find a recipe in that video's caption. Some creators only say it out loud or put it behind a link in their bio."
    );
  }

  return {
    sourceUrl: url,
    platform,
    author: video.author || workerResult?.author || undefined,
    ...recipe,
    imageUrl: await resolveThumbnail(),
  };
}
