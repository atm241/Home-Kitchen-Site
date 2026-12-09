import zlib from 'zlib';
import { unzipSync, Unzipped } from 'fflate';
import { cleanText } from '../utils/cleanText';
import { detectImageType, ImageKind } from '../utils/imageMagic';
import { parseIngredientString } from './recipeScraper';
import { ImportError } from './importError';

export type ArchiveFormat = 'paprika' | 'mealie' | 'tandoor';
export type RequestedArchiveFormat = ArchiveFormat | 'auto';

export interface ParsedArchiveIngredient {
  name: string;
  quantity?: number;
  unit?: string;
  notes?: string;
}

export interface ParsedArchiveRecipe {
  name: string;
  description?: string;
  category?: string;
  servings?: number;
  prep_time?: number;
  cook_time?: number;
  instructions?: string;
  calories?: number;
  protein?: number;
  carbs?: number;
  fat?: number;
  fiber?: number;
  source_url?: string;
  personal_notes?: string;
  dietary_tags?: string[];
  photo?: { bytes: Buffer; kind: ImageKind };
  ingredients: ParsedArchiveIngredient[];
}

export interface ArchiveParseResult {
  format: ArchiveFormat;
  recipes: ParsedArchiveRecipe[];
  parseErrors: Array<{ name: string; error: string }>;
}

export const MAX_ARCHIVE_BYTES = 15 * 1024 * 1024; // 15 MB binary upload cap
export const MAX_ARCHIVE_RECIPES = 500;
const MAX_SINGLE_ENTRY_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 2500;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Low-level archive helpers (with zip-bomb / gzip-bomb guards)
// ---------------------------------------------------------------------------

function isZipBuffer(buf: Uint8Array): boolean {
  return (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07) &&
    (buf[3] === 0x04 || buf[3] === 0x06 || buf[3] === 0x08)
  );
}

function isGzipBuffer(buf: Uint8Array): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function isIgnoredEntry(entryName: string): boolean {
  const normalized = entryName.replace(/\\/g, '/');
  if (normalized.endsWith('/')) return true;
  if (normalized.startsWith('__MACOSX/') || normalized.includes('/__MACOSX/')) return true;
  const base = normalized.split('/').pop() || '';
  if (base.startsWith('._') || base === '.DS_Store') return true;
  return false;
}

function safeUnzip(buf: Uint8Array): Unzipped {
  let totalSize = 0;
  let entryCount = 0;
  try {
    return unzipSync(buf, {
      filter(file) {
        if (isIgnoredEntry(file.name)) return false;
        entryCount++;
        if (entryCount > MAX_ZIP_ENTRIES) {
          throw new ImportError('Archive contains too many files.', 400);
        }
        if (file.originalSize > MAX_SINGLE_ENTRY_BYTES) {
          throw new ImportError(`Archive entry "${file.name}" is too large.`, 400);
        }
        totalSize += file.originalSize;
        if (totalSize > MAX_TOTAL_UNCOMPRESSED_BYTES) {
          throw new ImportError('Archive uncompressed size exceeds limit.', 400);
        }
        return true;
      },
    });
  } catch (err) {
    if (err instanceof ImportError) throw err;
    throw new ImportError('Invalid or corrupted ZIP archive.', 400);
  }
}

function safeGunzip(buf: Uint8Array): Buffer {
  try {
    return zlib.gunzipSync(buf, { maxOutputLength: MAX_SINGLE_ENTRY_BYTES });
  } catch {
    throw new ImportError('Invalid or corrupted gzip data in archive.', 400);
  }
}

function decodeJson(bytes: Uint8Array, label: string): unknown {
  const raw = isGzipBuffer(bytes) ? safeGunzip(bytes) : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = raw.toString('utf8').replace(/^\uFEFF/, '').trim();
  if (!text) throw new ImportError(`Empty JSON payload in ${label}.`, 400);
  try {
    return JSON.parse(text);
  } catch {
    throw new ImportError(`Malformed JSON in ${label}.`, 400);
  }
}

// ---------------------------------------------------------------------------
// Field normalization helpers
// ---------------------------------------------------------------------------

function cleanMultiline(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const lines = raw
    .split(/\r?\n/)
    .map((line) => cleanText(line))
    .filter(Boolean);
  return lines.length > 0 ? lines.join('\n') : undefined;
}

function cleanOptionalString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = cleanText(raw);
  return cleaned || undefined;
}

function cleanUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed;
    }
  } catch {
    // Ignore non-URL strings (e.g. "Grandma's recipe card")
  }
  return undefined;
}

export function parseDurationMinutes(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  if (!s) return undefined;

  // ISO 8601 duration: PT30M, PT1H20M, P1DT2H, PT90S
  const iso = s.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (iso && (iso[1] || iso[2] || iso[3] || iso[4])) {
    const days = iso[1] ? parseInt(iso[1], 10) : 0;
    const hours = iso[2] ? parseInt(iso[2], 10) : 0;
    const mins = iso[3] ? parseInt(iso[3], 10) : 0;
    const secs = iso[4] ? parseInt(iso[4], 10) : 0;
    const total = days * 1440 + hours * 60 + mins + Math.round(secs / 60);
    return total > 0 ? total : undefined;
  }

  // Human-readable: "1 hr 20 min", "1 hour 30 mins", "2h 15m", "45 minutes", "1.5 hours"
  let total = 0;
  let matched = false;
  const dayMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:days?|d)\b/i);
  if (dayMatch) {
    total += parseFloat(dayMatch[1]) * 1440;
    matched = true;
  }
  const hrMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\b/i);
  if (hrMatch) {
    total += parseFloat(hrMatch[1]) * 60;
    matched = true;
  }
  const minMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|m)\b/i);
  if (minMatch) {
    total += parseFloat(minMatch[1]);
    matched = true;
  }
  if (matched) {
    const rounded = Math.round(total);
    return rounded > 0 ? rounded : undefined;
  }

  // Plain numeric string treated as minutes
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Math.round(parseFloat(s));
    return n > 0 ? n : undefined;
  }

  return undefined;
}

export function parseServings(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.max(1, Math.round(raw));
  }
  if (Array.isArray(raw) && raw.length > 0) {
    return parseServings(raw[0]);
  }
  if (typeof raw === 'string') {
    const match = raw.match(/\d+/);
    if (match) {
      const n = parseInt(match[0], 10);
      if (n > 0) return n;
    }
  }
  return undefined;
}

function parsePositiveFloat(raw: unknown, max: number): number | undefined {
  let num: number | undefined;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    num = raw;
  } else if (typeof raw === 'string') {
    const match = raw.trim().match(/\d+(?:\.\d+)?/);
    if (match) num = parseFloat(match[0]);
  }
  if (num === undefined || !Number.isFinite(num) || num <= 0 || num > max) return undefined;
  return Math.round(num * 10) / 10;
}

function parsePositiveInt(raw: unknown, max: number): number | undefined {
  const f = parsePositiveFloat(raw, max);
  return f !== undefined ? Math.round(f) : undefined;
}

function parseIngredientLine(rawLine: string): ParsedArchiveIngredient | null {
  const cleaned = cleanText(rawLine).replace(/^[-*•·]+\s*/, '').trim();
  if (!cleaned) return null;
  // Skip pure divider lines (e.g. "---")
  if (/^[-_=*]+$/.test(cleaned)) return null;

  const parsed = parseIngredientString(cleaned);
  let name = parsed.name.trim();
  let notes = parsed.notes?.trim() || undefined;

  // Split trailing comma prep notes ("yellow onion, finely diced") when present
  const commaIdx = name.indexOf(',');
  if (commaIdx > 0) {
    const base = name.slice(0, commaIdx).trim();
    const tail = name.slice(commaIdx + 1).trim();
    if (base) {
      name = base;
      notes = notes ? `${notes}, ${tail}` : tail || undefined;
    }
  }

  if (!name) return null;
  return {
    name: name.slice(0, 250),
    quantity: parsed.quantity && parsed.quantity > 0 ? parsed.quantity : undefined,
    unit: parsed.unit ? parsed.unit.slice(0, 48) : undefined,
    notes,
  };
}

function decodeValidatedPhoto(base64Raw: unknown): { bytes: Buffer; kind: ImageKind } | undefined {
  if (typeof base64Raw !== 'string') return undefined;
  const trimmed = base64Raw.trim();
  if (!trimmed) return undefined;
  const stripped = trimmed.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
  const bytes = Buffer.from(stripped, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_PHOTO_BYTES) return undefined;
  const kind = detectImageType(bytes);
  if (!kind) return undefined;
  return { bytes, kind };
}

function validatePhotoBytes(rawBytes: Uint8Array | undefined): { bytes: Buffer; kind: ImageKind } | undefined {
  if (!rawBytes || rawBytes.length === 0 || rawBytes.length > MAX_PHOTO_BYTES) return undefined;
  const bytes = Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  const kind = detectImageType(bytes);
  if (!kind) return undefined;
  return { bytes, kind };
}

// ---------------------------------------------------------------------------
// Format parsers
// ---------------------------------------------------------------------------

function parsePaprikaObject(raw: any): ParsedArchiveRecipe {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Recipe entry is not an object');
  }
  const name = cleanOptionalString(raw.name);
  if (!name) {
    throw new Error('Recipe is missing a name');
  }

  const ingredients: ParsedArchiveIngredient[] = [];
  if (typeof raw.ingredients === 'string') {
    for (const line of raw.ingredients.split(/\r?\n/)) {
      const parsed = parseIngredientLine(line);
      if (parsed) ingredients.push(parsed);
    }
  } else if (Array.isArray(raw.ingredients)) {
    for (const item of raw.ingredients) {
      if (typeof item === 'string') {
        const parsed = parseIngredientLine(item);
        if (parsed) ingredients.push(parsed);
      }
    }
  }

  const category = Array.isArray(raw.categories) && typeof raw.categories[0] === 'string'
    ? cleanOptionalString(raw.categories[0])
    : undefined;

  return {
    name: name.slice(0, 250),
    description: cleanMultiline(raw.description),
    category,
    servings: parseServings(raw.servings),
    prep_time: parseDurationMinutes(raw.prep_time),
    cook_time: parseDurationMinutes(raw.cook_time),
    instructions: cleanMultiline(raw.directions),
    source_url: cleanUrl(raw.source_url),
    personal_notes: cleanMultiline(raw.notes),
    photo: decodeValidatedPhoto(raw.photo_data),
    ingredients,
  };
}

function parseMealieIngredient(item: any): ParsedArchiveIngredient | null {
  if (typeof item === 'string') {
    return parseIngredientLine(item);
  }
  if (!item || typeof item !== 'object') return null;

  const foodName =
    typeof item.food === 'string'
      ? cleanOptionalString(item.food)
      : cleanOptionalString(item.food?.name);

  if (foodName) {
    const qty =
      typeof item.quantity === 'number' && Number.isFinite(item.quantity) && item.quantity > 0
        ? item.quantity
        : undefined;
    const unitName =
      typeof item.unit === 'string'
        ? cleanOptionalString(item.unit)
        : cleanOptionalString(item.unit?.name);
    const note = cleanOptionalString(item.note);
    return {
      name: foodName.slice(0, 250),
      quantity: qty,
      unit: unitName ? unitName.slice(0, 48) : undefined,
      notes: note,
    };
  }

  const fallbackText =
    cleanOptionalString(item.display) ||
    cleanOptionalString(item.originalText) ||
    cleanOptionalString(item.note);
  return fallbackText ? parseIngredientLine(fallbackText) : null;
}

function parseMealieObject(raw: any): ParsedArchiveRecipe {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Recipe entry is not an object');
  }
  const name = cleanOptionalString(raw.name);
  if (!name) {
    throw new Error('Recipe is missing a name');
  }

  const ingredients: ParsedArchiveIngredient[] = [];
  if (Array.isArray(raw.recipeIngredient)) {
    for (const item of raw.recipeIngredient) {
      const parsed = parseMealieIngredient(item);
      if (parsed) ingredients.push(parsed);
    }
  }

  let instructions: string | undefined;
  if (Array.isArray(raw.recipeInstructions)) {
    const steps = raw.recipeInstructions
      .map((step: any) => {
        if (typeof step === 'string') return cleanText(step);
        if (step && typeof step === 'object') return cleanText(step.text || step.title || '');
        return '';
      })
      .filter(Boolean);
    instructions = steps.length > 0 ? steps.join('\n') : undefined;
  } else if (typeof raw.recipeInstructions === 'string') {
    instructions = cleanMultiline(raw.recipeInstructions);
  }

  let category: string | undefined;
  if (Array.isArray(raw.recipeCategory) && raw.recipeCategory.length > 0) {
    const first = raw.recipeCategory[0];
    category = typeof first === 'string' ? cleanOptionalString(first) : cleanOptionalString(first?.name);
  } else if (typeof raw.recipeCategory === 'string') {
    category = cleanOptionalString(raw.recipeCategory);
  }

  let personalNotes: string | undefined;
  if (Array.isArray(raw.notes)) {
    const lines = raw.notes
      .map((n: any) => {
        if (typeof n === 'string') return cleanText(n);
        if (n && typeof n === 'object') {
          const title = cleanOptionalString(n.title);
          const text = cleanOptionalString(n.text);
          if (title && text) return `${title}: ${text}`;
          return text || title || '';
        }
        return '';
      })
      .filter(Boolean);
    if (lines.length > 0) personalNotes = lines.join('\n');
  } else if (typeof raw.notes === 'string') {
    personalNotes = cleanMultiline(raw.notes);
  }

  const nutrition = raw.nutrition && typeof raw.nutrition === 'object' ? raw.nutrition : undefined;

  return {
    name: name.slice(0, 250),
    description: cleanMultiline(raw.description),
    category,
    servings: parseServings(raw.recipeYield ?? raw.recipeServings),
    prep_time: parseDurationMinutes(raw.prepTime),
    cook_time: parseDurationMinutes(raw.cookTime ?? raw.performTime),
    instructions,
    calories: parsePositiveInt(nutrition?.calories, 5000),
    protein: parsePositiveFloat(nutrition?.proteinContent, 300),
    carbs: parsePositiveFloat(nutrition?.carbohydrateContent, 600),
    fat: parsePositiveFloat(nutrition?.fatContent, 300),
    fiber: parsePositiveFloat(nutrition?.fiberContent, 150),
    source_url: cleanUrl(raw.orgURL ?? raw.orgUrl ?? raw.source_url),
    personal_notes: personalNotes,
    ingredients,
  };
}

function parseTandoorObject(raw: any, photoBytes?: Uint8Array): ParsedArchiveRecipe {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Recipe entry is not an object');
  }
  const name = cleanOptionalString(raw.name);
  if (!name) {
    throw new Error('Recipe is missing a name');
  }

  const instructionParts: string[] = [];
  const ingredients: ParsedArchiveIngredient[] = [];

  if (Array.isArray(raw.steps)) {
    for (const step of raw.steps) {
      if (!step || typeof step !== 'object') continue;
      const text = cleanMultiline(step.instruction);
      if (text) instructionParts.push(text);

      if (Array.isArray(step.ingredients)) {
        for (const ing of step.ingredients) {
          if (!ing || typeof ing !== 'object') continue;
          const foodName =
            typeof ing.food === 'string'
              ? cleanOptionalString(ing.food)
              : cleanOptionalString(ing.food?.name);
          if (!foodName) continue;
          const amount =
            typeof ing.amount === 'number' && Number.isFinite(ing.amount) && ing.amount > 0
              ? ing.amount
              : undefined;
          const unitName =
            typeof ing.unit === 'string'
              ? cleanOptionalString(ing.unit)
              : cleanOptionalString(ing.unit?.name);
          const note = cleanOptionalString(ing.note);
          ingredients.push({
            name: foodName.slice(0, 250),
            quantity: amount,
            unit: unitName ? unitName.slice(0, 48) : undefined,
            notes: note,
          });
        }
      }
    }
  }

  const keywords: string[] = Array.isArray(raw.keywords)
    ? raw.keywords
        .map((k: any) => (typeof k === 'string' ? cleanOptionalString(k) : cleanOptionalString(k?.name)))
        .filter((k: string | undefined): k is string => Boolean(k))
    : [];

  const nutrition = raw.nutrition && typeof raw.nutrition === 'object' ? raw.nutrition : undefined;

  return {
    name: name.slice(0, 250),
    description: cleanMultiline(raw.description),
    category: keywords[0],
    servings: parseServings(raw.servings),
    prep_time: parseDurationMinutes(raw.working_time),
    cook_time: parseDurationMinutes(raw.waiting_time),
    instructions: instructionParts.length > 0 ? instructionParts.join('\n') : undefined,
    calories: parsePositiveInt(nutrition?.calories, 5000),
    protein: parsePositiveFloat(nutrition?.proteins, 300),
    carbs: parsePositiveFloat(nutrition?.carbohydrates, 600),
    fat: parsePositiveFloat(nutrition?.fats, 300),
    source_url: cleanUrl(raw.source_url),
    dietary_tags: keywords.length > 0 ? keywords.slice(0, 10) : undefined,
    photo: validatePhotoBytes(photoBytes),
    ingredients,
  };
}

// ---------------------------------------------------------------------------
// Format auto-detection
// ---------------------------------------------------------------------------

function detectFromJsonSample(sample: any): ArchiveFormat | null {
  if (!sample || typeof sample !== 'object') return null;

  if (Array.isArray(sample)) {
    for (const item of sample) {
      const detected = detectFromJsonSample(item);
      if (detected) return detected;
    }
    return null;
  }

  // Mealie database.json or wrapper `{ recipes: [...] }`
  if (Array.isArray(sample.recipes)) {
    const inner = detectFromJsonSample(sample.recipes);
    return inner || 'mealie';
  }

  // Paprika signature: `directions` + `uid` (or `photo_data` / `nutritional_info` / `prep_time`)
  if (
    typeof sample.directions === 'string' &&
    ('uid' in sample || 'photo_data' in sample || 'nutritional_info' in sample || 'prep_time' in sample)
  ) {
    return 'paprika';
  }

  // Mealie signature: `recipeIngredient` / `recipeInstructions` / `orgURL` / `performTime`
  if (
    'recipeIngredient' in sample ||
    'recipeInstructions' in sample ||
    'orgURL' in sample ||
    'performTime' in sample ||
    'recipeCategory' in sample
  ) {
    return 'mealie';
  }

  // Tandoor signature: `steps` + `working_time` / `waiting_time` / `keywords`
  if (
    Array.isArray(sample.steps) &&
    ('working_time' in sample ||
      'waiting_time' in sample ||
      'keywords' in sample ||
      sample.steps.some((s: any) => s && typeof s === 'object' && 'instruction' in s))
  ) {
    return 'tandoor';
  }

  return null;
}

function detectFormat(buffer: Buffer, filename?: string): { format: ArchiveFormat; unzipped?: Unzipped } {
  const lowerName = (filename || '').toLowerCase();
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);

  if (lowerName.endsWith('.paprikarecipes') || lowerName.endsWith('.paprikarecipe')) {
    return { format: 'paprika', unzipped: isZipBuffer(bytes) ? safeUnzip(bytes) : undefined };
  }

  if (isZipBuffer(bytes)) {
    const entries = safeUnzip(bytes);
    const names = Object.keys(entries);

    if (names.some((n) => n.toLowerCase().endsWith('.paprikarecipe'))) {
      return { format: 'paprika', unzipped: entries };
    }
    if (
      names.some((n) => {
        const norm = n.replace(/\\/g, '/').toLowerCase();
        return norm === 'database.json' || norm.endsWith('/database.json') || /(^|\/)recipes\/.+\.json$/.test(norm);
      })
    ) {
      return { format: 'mealie', unzipped: entries };
    }
    if (
      names.some((n) => {
        const norm = n.replace(/\\/g, '/').toLowerCase();
        return norm.endsWith('.zip') || norm === 'recipe.json' || norm.endsWith('/recipe.json');
      })
    ) {
      return { format: 'tandoor', unzipped: entries };
    }

    // Fallback: inspect JSON entries inside ZIP
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.json')) continue;
      try {
        const parsed = decodeJson(entries[name], name);
        const detected = detectFromJsonSample(parsed);
        if (detected) return { format: detected, unzipped: entries };
      } catch {
        // Keep checking other entries
      }
    }

    throw new ImportError('Could not detect archive format. Please select Paprika, Mealie, or Tandoor.', 400);
  }

  // Gzip or plain JSON
  const parsed = decodeJson(bytes, filename || 'archive');
  const detected = detectFromJsonSample(parsed);
  if (!detected) {
    throw new ImportError('Could not recognize recipe format in file. Supported formats: Paprika, Mealie, Tandoor.', 400);
  }
  return { format: detected };
}

// ---------------------------------------------------------------------------
// Container readers per format
// ---------------------------------------------------------------------------

function extractPaprika(
  bytes: Uint8Array,
  unzipped?: Unzipped
): { recipes: ParsedArchiveRecipe[]; parseErrors: Array<{ name: string; error: string }> } {
  const recipes: ParsedArchiveRecipe[] = [];
  const parseErrors: Array<{ name: string; error: string }> = [];

  if (unzipped || isZipBuffer(bytes)) {
    const entries = unzipped ?? safeUnzip(bytes);
    const entryNames = Object.keys(entries).filter(
      (n) => n.toLowerCase().endsWith('.paprikarecipe') || n.toLowerCase().endsWith('.json')
    );
    if (entryNames.length === 0) {
      throw new ImportError('No .paprikarecipe entries found in Paprika archive.', 400);
    }

    for (const entryName of entryNames) {
      if (recipes.length >= MAX_ARCHIVE_RECIPES) break;
      try {
        const raw = decodeJson(entries[entryName], entryName);
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (recipes.length >= MAX_ARCHIVE_RECIPES) break;
            try {
              recipes.push(parsePaprikaObject(item));
            } catch (err) {
              parseErrors.push({ name: item?.name || entryName, error: (err as Error).message });
            }
          }
        } else {
          recipes.push(parsePaprikaObject(raw));
        }
      } catch (err) {
        parseErrors.push({ name: entryName, error: (err as Error).message });
      }
    }
    return { recipes, parseErrors };
  }

  // Single .paprikarecipe (gzip or raw JSON)
  const raw = decodeJson(bytes, 'paprika file');
  const items = Array.isArray(raw) ? raw : [raw];
  for (const item of items) {
    if (recipes.length >= MAX_ARCHIVE_RECIPES) break;
    try {
      recipes.push(parsePaprikaObject(item));
    } catch (err) {
      parseErrors.push({ name: item?.name || 'Unknown recipe', error: (err as Error).message });
    }
  }
  return { recipes, parseErrors };
}

function extractMealie(
  bytes: Uint8Array,
  unzipped?: Unzipped
): { recipes: ParsedArchiveRecipe[]; parseErrors: Array<{ name: string; error: string }> } {
  const recipes: ParsedArchiveRecipe[] = [];
  const parseErrors: Array<{ name: string; error: string }> = [];

  const pushRawItems = (items: unknown[], sourceLabel: string) => {
    for (const item of items) {
      if (recipes.length >= MAX_ARCHIVE_RECIPES) break;
      try {
        recipes.push(parseMealieObject(item));
      } catch (err) {
        const label = (item && typeof item === 'object' && typeof (item as any).name === 'string' && (item as any).name) || sourceLabel;
        parseErrors.push({ name: label, error: (err as Error).message });
      }
    }
  };

  if (unzipped || isZipBuffer(bytes)) {
    const entries = unzipped ?? safeUnzip(bytes);
    const names = Object.keys(entries);

    // Prefer recipes/*.json entries if present
    const recipeFiles = names.filter((n) => /(^|\/)recipes\/.+\.json$/i.test(n.replace(/\\/g, '/')));
    const databaseFile = names.find((n) => {
      const norm = n.replace(/\\/g, '/').toLowerCase();
      return norm === 'database.json' || norm.endsWith('/database.json');
    });

    if (recipeFiles.length > 0) {
      for (const file of recipeFiles) {
        if (recipes.length >= MAX_ARCHIVE_RECIPES) break;
        try {
          const parsed = decodeJson(entries[file], file);
          if (Array.isArray(parsed)) {
            pushRawItems(parsed, file);
          } else {
            pushRawItems([parsed], file);
          }
        } catch (err) {
          parseErrors.push({ name: file, error: (err as Error).message });
        }
      }
      return { recipes, parseErrors };
    }

    if (databaseFile) {
      const parsed = decodeJson(entries[databaseFile], databaseFile) as any;
      const list = Array.isArray(parsed?.recipes) ? parsed.recipes : Array.isArray(parsed) ? parsed : [];
      if (list.length === 0) {
        throw new ImportError('No recipes found in Mealie database.json.', 400);
      }
      pushRawItems(list, databaseFile);
      return { recipes, parseErrors };
    }

    // Fallback: any JSON files in ZIP that look like Mealie recipes
    const jsonFiles = names.filter((n) => n.toLowerCase().endsWith('.json'));
    if (jsonFiles.length === 0) {
      throw new ImportError('No JSON recipe files found in Mealie archive.', 400);
    }
    for (const file of jsonFiles) {
      if (recipes.length >= MAX_ARCHIVE_RECIPES) break;
      try {
        const parsed = decodeJson(entries[file], file) as any;
        if (Array.isArray(parsed)) {
          pushRawItems(parsed, file);
        } else if (Array.isArray(parsed?.recipes)) {
          pushRawItems(parsed.recipes, file);
        } else if (parsed && typeof parsed === 'object' && ('name' in parsed || 'recipeIngredient' in parsed)) {
          pushRawItems([parsed], file);
        }
      } catch (err) {
        parseErrors.push({ name: file, error: (err as Error).message });
      }
    }
    return { recipes, parseErrors };
  }

  // Raw JSON object, array, or { recipes: [...] }
  const parsed = decodeJson(bytes, 'mealie json') as any;
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.recipes)
      ? parsed.recipes
      : [parsed];
  pushRawItems(list, 'mealie json');
  return { recipes, parseErrors };
}

function findTandoorImageInEntries(entries: Unzipped, prefixDir = ''): Uint8Array | undefined {
  for (const [name, data] of Object.entries(entries)) {
    const norm = name.replace(/\\/g, '/');
    if (prefixDir && !norm.startsWith(prefixDir)) continue;
    if (/\.(jpe?g|png|webp|gif)$/i.test(norm)) {
      return data;
    }
  }
  return undefined;
}

function extractTandoor(
  bytes: Uint8Array,
  unzipped?: Unzipped
): { recipes: ParsedArchiveRecipe[]; parseErrors: Array<{ name: string; error: string }> } {
  const recipes: ParsedArchiveRecipe[] = [];
  const parseErrors: Array<{ name: string; error: string }> = [];

  if (unzipped || isZipBuffer(bytes)) {
    const entries = unzipped ?? safeUnzip(bytes);
    const names = Object.keys(entries);

    // 1. Nested recipe .zip files (standard Tandoor multi-recipe export)
    const nestedZips = names.filter((n) => n.toLowerCase().endsWith('.zip'));
    for (const zipName of nestedZips) {
      if (recipes.length >= MAX_ARCHIVE_RECIPES) break;
      try {
        const inner = safeUnzip(entries[zipName]);
        const recipeFile = Object.keys(inner).find((k) => {
          const norm = k.replace(/\\/g, '/').toLowerCase();
          return norm === 'recipe.json' || norm.endsWith('/recipe.json') || norm.endsWith('.json');
        });
        if (!recipeFile) {
          parseErrors.push({ name: zipName, error: 'Missing recipe.json inside nested archive' });
          continue;
        }
        const raw = decodeJson(inner[recipeFile], `${zipName}/${recipeFile}`);
        const photoBytes = findTandoorImageInEntries(inner);
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (recipes.length >= MAX_ARCHIVE_RECIPES) break;
            try {
              recipes.push(parseTandoorObject(item, photoBytes));
            } catch (err) {
              parseErrors.push({ name: item?.name || zipName, error: (err as Error).message });
            }
          }
        } else {
          recipes.push(parseTandoorObject(raw, photoBytes));
        }
      } catch (err) {
        parseErrors.push({ name: zipName, error: (err as Error).message });
      }
    }

    // 2. Direct recipe.json files (single Tandoor recipe zip or extracted folder zip)
    const recipeJsons = names.filter((n) => {
      const norm = n.replace(/\\/g, '/').toLowerCase();
      return norm === 'recipe.json' || norm.endsWith('/recipe.json');
    });
    for (const file of recipeJsons) {
      if (recipes.length >= MAX_ARCHIVE_RECIPES) break;
      try {
        const raw = decodeJson(entries[file], file);
        const norm = file.replace(/\\/g, '/');
        const dir = norm.includes('/') ? norm.slice(0, norm.lastIndexOf('/') + 1) : '';
        const photoBytes = findTandoorImageInEntries(entries, dir);
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (recipes.length >= MAX_ARCHIVE_RECIPES) break;
            try {
              recipes.push(parseTandoorObject(item, photoBytes));
            } catch (err) {
              parseErrors.push({ name: item?.name || file, error: (err as Error).message });
            }
          }
        } else {
          recipes.push(parseTandoorObject(raw, photoBytes));
        }
      } catch (err) {
        parseErrors.push({ name: file, error: (err as Error).message });
      }
    }

    // 3. Fallback: any .json entries when neither nested zips nor recipe.json exist
    if (nestedZips.length === 0 && recipeJsons.length === 0) {
      const jsonFiles = names.filter((n) => n.toLowerCase().endsWith('.json'));
      if (jsonFiles.length === 0) {
        throw new ImportError('No Tandoor recipe files found in archive.', 400);
      }
      for (const file of jsonFiles) {
        if (recipes.length >= MAX_ARCHIVE_RECIPES) break;
        try {
          const raw = decodeJson(entries[file], file);
          const list = Array.isArray(raw) ? raw : [raw];
          for (const item of list) {
            if (recipes.length >= MAX_ARCHIVE_RECIPES) break;
            try {
              recipes.push(parseTandoorObject(item));
            } catch (err) {
              parseErrors.push({ name: item?.name || file, error: (err as Error).message });
            }
          }
        } catch (err) {
          parseErrors.push({ name: file, error: (err as Error).message });
        }
      }
    }

    return { recipes, parseErrors };
  }

  // Raw JSON array or single Tandoor object
  const parsed = decodeJson(bytes, 'tandoor json');
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items) {
    if (recipes.length >= MAX_ARCHIVE_RECIPES) break;
    try {
      recipes.push(parseTandoorObject(item));
    } catch (err) {
      parseErrors.push({ name: (item as any)?.name || 'Unknown recipe', error: (err as Error).message });
    }
  }
  return { recipes, parseErrors };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Parse a Paprika, Mealie, or Tandoor recipe export archive into Simmer's
 * normalized recipe shape. Caps output at MAX_ARCHIVE_RECIPES (500) recipes.
 */
export function parseRecipeArchive(
  buffer: Buffer,
  requestedFormat: RequestedArchiveFormat = 'auto',
  filename?: string
): ArchiveParseResult {
  if (!buffer || buffer.length === 0) {
    throw new ImportError('Archive file is empty.', 400);
  }
  if (buffer.length > MAX_ARCHIVE_BYTES) {
    throw new ImportError('Archive too large (max 15MB).', 400);
  }

  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let format: ArchiveFormat;
  let unzipped: Unzipped | undefined;

  if (requestedFormat === 'auto') {
    const detected = detectFormat(buffer, filename);
    format = detected.format;
    unzipped = detected.unzipped;
  } else {
    format = requestedFormat;
  }

  const result =
    format === 'paprika'
      ? extractPaprika(bytes, unzipped)
      : format === 'mealie'
        ? extractMealie(bytes, unzipped)
        : extractTandoor(bytes, unzipped);

  return {
    format,
    recipes: result.recipes.slice(0, MAX_ARCHIVE_RECIPES),
    parseErrors: result.parseErrors,
  };
}
