// 1-click cookbook migration importers (Paprika, Mealie, Tandoor) + optional
// media worker fallback in videoRecipeImporter.
import fs from 'fs';
import path from 'path';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import { gzipSync, zipSync, strToU8 } from 'fflate';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { UPLOADS_DIR } from '../src/config/uploads';
import {
  MAX_ARCHIVE_RECIPES,
  parseDurationMinutes,
  parseRecipeArchive,
} from '../src/services/migrationImporters';
import * as safeFetchMod from '../src/utils/safeFetch';
import { fetchFromMediaWorker, importVideoRecipe } from '../src/services/videoRecipeImporter';
import { signUp } from './helpers';

// Minimal valid 1x1 PNG bytes (magic header + IHDR stub validated by detectImageType).
const SAMPLE_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const SAMPLE_PNG_B64 = SAMPLE_PNG_BYTES.toString('base64');
const SAMPLE_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]).toString('base64');

const uploadedFilesToClean = new Set<string>();
function trackUpload(url?: string | null) {
  if (url && url.startsWith('/uploads/')) {
    uploadedFilesToClean.add(path.join(UPLOADS_DIR, path.basename(url)));
  }
}

afterEach(() => {
  for (const file of uploadedFilesToClean) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  uploadedFilesToClean.clear();
  vi.restoreAllMocks();
});

function buildPaprikaArchive(recipes: Record<string, unknown>[]): Buffer {
  const files: Record<string, Uint8Array> = {};
  recipes.forEach((rec, i) => {
    const jsonBytes = strToU8(JSON.stringify(rec));
    const gzBytes = gzipSync(jsonBytes);
    files[`${(rec.name as string) || `recipe-${i}`}.paprikarecipe`] = gzBytes;
  });
  return Buffer.from(zipSync(files));
}

function buildMealieZip(mode: 'recipes-dir' | 'database-json', recipes: Record<string, unknown>[]): Buffer {
  const files: Record<string, Uint8Array> = {};
  if (mode === 'recipes-dir') {
    recipes.forEach((rec, i) => {
      files[`recipes/recipe-${i}.json`] = strToU8(JSON.stringify(rec));
    });
  } else {
    files['database.json'] = strToU8(JSON.stringify({ recipes }));
  }
  return Buffer.from(zipSync(files));
}

function buildTandoorZip(recipes: Record<string, unknown>[], nested = true): Buffer {
  const files: Record<string, Uint8Array> = {};
  recipes.forEach((rec, i) => {
    if (nested) {
      const innerZip = zipSync({ 'recipe.json': strToU8(JSON.stringify(rec)) });
      files[`recipe-${i}.zip`] = innerZip;
    } else {
      files[`recipe-${i}/recipe.json`] = strToU8(JSON.stringify(rec));
    }
  });
  return Buffer.from(zipSync(files));
}

describe('migrationImporters parser', () => {
  it('parses human and ISO 8601 durations into minutes', () => {
    expect(parseDurationMinutes('15 min')).toBe(15);
    expect(parseDurationMinutes('1 hr 20 min')).toBe(80);
    expect(parseDurationMinutes('PT45M')).toBe(45);
    expect(parseDurationMinutes('PT1H30M')).toBe(90);
    expect(parseDurationMinutes(25)).toBe(25);
    expect(parseDurationMinutes('')).toBeUndefined();
  });

  it('parses a real zipped gzipped Paprika .paprikarecipes archive with PNG photo_data', () => {
    const archive = buildPaprikaArchive([
      {
        uid: 'paprika-uid-1',
        name: 'Weeknight Chili',
        description: 'Hearty bean & beef chili.',
        directions: 'Brown beef in pot.\nSimmer with beans for 30 minutes.',
        ingredients: '1 lb ground beef\n2 cups black beans, rinsed\n1 tbsp chili powder',
        servings: '6 servings',
        prep_time: '15 min',
        cook_time: '1 hr 20 min',
        source_url: 'https://example.com/weeknight-chili',
        notes: 'Great with cornbread!',
        categories: ['Soups & Stews'],
        photo_data: SAMPLE_PNG_B64,
      },
      {
        uid: 'paprika-uid-2',
        name: 'SVG Photo Recipe',
        directions: 'Mix and serve.',
        ingredients: '1 cup oats',
        // Non-image payload in photo_data must be ignored safely
        photo_data: Buffer.from('<svg onload="alert(1)"/>').toString('base64'),
      },
    ]);

    const parsed = parseRecipeArchive(archive, 'auto', 'MyRecipes.paprikarecipes');
    expect(parsed.format).toBe('paprika');
    expect(parsed.parseErrors).toEqual([]);
    expect(parsed.recipes).toHaveLength(2);

    const chili = parsed.recipes[0];
    expect(chili.name).toBe('Weeknight Chili');
    expect(chili.description).toBe('Hearty bean & beef chili.');
    expect(chili.servings).toBe(6);
    expect(chili.prep_time).toBe(15);
    expect(chili.cook_time).toBe(80);
    expect(chili.source_url).toBe('https://example.com/weeknight-chili');
    expect(chili.personal_notes).toBe('Great with cornbread!');
    expect(chili.category).toBe('Soups & Stews');
    expect(chili.instructions).toBe('Brown beef in pot.\nSimmer with beans for 30 minutes.');
    expect(chili.ingredients).toHaveLength(3);
    expect(chili.ingredients[0]).toMatchObject({ name: 'ground beef', quantity: 1, unit: 'lb' });
    expect(chili.ingredients[1]).toMatchObject({ name: 'black beans', quantity: 2, unit: 'cups', notes: 'rinsed' });
    expect(chili.photo?.kind.ext).toBe('png');

    // Malicious SVG photo was stripped without failing the recipe
    expect(parsed.recipes[1].photo).toBeUndefined();
  });

  it('parses Mealie JSON and Mealie backup ZIP (recipes/*.json and database.json)', () => {
    const mealieRecipe = {
      name: 'Lemon Herb Salmon',
      description: 'Quick baked salmon.',
      recipeYield: '4 portions',
      prepTime: 'PT10M',
      performTime: 'PT20M',
      orgURL: 'https://example.com/lemon-salmon',
      recipeCategory: [{ name: 'Dinner' }],
      recipeIngredient: [
        { quantity: 4, unit: { name: 'fillets' }, food: { name: 'salmon' }, note: 'skin-on' },
        '2 tbsp olive oil',
      ],
      recipeInstructions: [{ text: 'Preheat oven to 400F.' }, { text: 'Bake salmon for 18 minutes.' }],
      nutrition: {
        calories: '420 kcal',
        proteinContent: '38 g',
        carbohydrateContent: '4 g',
        fatContent: '26 g',
        fiberContent: '1.5 g',
      },
    };

    // Plain JSON auto-detect
    const fromJson = parseRecipeArchive(Buffer.from(JSON.stringify(mealieRecipe)), 'auto');
    expect(fromJson.format).toBe('mealie');
    expect(fromJson.recipes).toHaveLength(1);
    expect(fromJson.recipes[0]).toMatchObject({
      name: 'Lemon Herb Salmon',
      servings: 4,
      prep_time: 10,
      cook_time: 20,
      source_url: 'https://example.com/lemon-salmon',
      category: 'Dinner',
      calories: 420,
      protein: 38,
      carbs: 4,
      fat: 26,
      fiber: 1.5,
    });
    expect(fromJson.recipes[0].ingredients).toEqual([
      { name: 'salmon', quantity: 4, unit: 'fillets', notes: 'skin-on' },
      { name: 'olive oil', quantity: 2, unit: 'tbsp', notes: undefined },
    ]);

    // ZIP with recipes/*.json
    const fromDirZip = parseRecipeArchive(buildMealieZip('recipes-dir', [mealieRecipe]), 'auto');
    expect(fromDirZip.format).toBe('mealie');
    expect(fromDirZip.recipes).toHaveLength(1);

    // ZIP with database.json
    const fromDbZip = parseRecipeArchive(buildMealieZip('database-json', [mealieRecipe]), 'auto');
    expect(fromDbZip.format).toBe('mealie');
    expect(fromDbZip.recipes).toHaveLength(1);
  });

  it('parses Tandoor ZIP (nested recipe zips and direct recipe.json)', () => {
    const tandoorRecipe = {
      name: 'Garlic Fried Rice',
      description: 'Crispy day-old rice with lots of garlic.',
      servings: 3,
      working_time: 10,
      waiting_time: 15,
      source_url: 'https://example.com/garlic-rice',
      keywords: [{ name: 'Dinner' }, { name: 'Quick' }],
      steps: [
        {
          instruction: 'Saute garlic in oil until fragrant.',
          ingredients: [
            { amount: 6, unit: { name: 'clove' }, food: { name: 'garlic' }, note: 'minced' },
            { amount: 2, unit: { name: 'tbsp' }, food: { name: 'vegetable oil' }, note: '' },
          ],
        },
        {
          instruction: 'Toss in rice and soy sauce on high heat.',
          ingredients: [
            { amount: 3, unit: { name: 'cup' }, food: { name: 'cooked rice' }, note: 'cold' },
            { amount: 2, unit: { name: 'tbsp' }, food: { name: 'soy sauce' }, note: '' },
          ],
        },
      ],
    };

    const fromNested = parseRecipeArchive(buildTandoorZip([tandoorRecipe], true), 'auto');
    expect(fromNested.format).toBe('tandoor');
    expect(fromNested.recipes).toHaveLength(1);
    expect(fromNested.recipes[0]).toMatchObject({
      name: 'Garlic Fried Rice',
      servings: 3,
      prep_time: 10,
      cook_time: 15,
      source_url: 'https://example.com/garlic-rice',
      category: 'Dinner',
      dietary_tags: ['Dinner', 'Quick'],
    });
    expect(fromNested.recipes[0].instructions).toBe(
      'Saute garlic in oil until fragrant.\nToss in rice and soy sauce on high heat.'
    );
    expect(fromNested.recipes[0].ingredients).toHaveLength(4);
    expect(fromNested.recipes[0].ingredients[0]).toEqual({
      name: 'garlic',
      quantity: 6,
      unit: 'clove',
      notes: 'minced',
    });

    const fromDirect = parseRecipeArchive(buildTandoorZip([tandoorRecipe], false), 'auto');
    expect(fromDirect.format).toBe('tandoor');
    expect(fromDirect.recipes).toHaveLength(1);
  });

  it('caps parsed archives at 500 recipes to prevent DoS', () => {
    const many = Array.from({ length: 515 }, (_, i) => ({
      name: `Bulk Recipe ${i + 1}`,
      recipeIngredient: ['1 cup water'],
      recipeInstructions: [{ text: 'Boil.' }],
    }));
    const parsed = parseRecipeArchive(Buffer.from(JSON.stringify(many)), 'mealie');
    expect(parsed.recipes).toHaveLength(MAX_ARCHIVE_RECIPES);
  });
});

describe('POST /api/recipes/import-archive', () => {
  it('imports a Paprika archive with photo, skips duplicates on re-import, and isolates households', async () => {
    const householdA = await signUp({ name: 'Alice' });
    const householdB = await signUp({ name: 'Bob' });

    const archive = buildPaprikaArchive([
      {
        uid: 'p-1',
        name: 'Smoky Black Bean Chili',
        directions: 'Cook onions.\nAdd beans and spices.',
        ingredients: '2 cans black beans\n1 tsp smoked paprika',
        servings: '4',
        prep_time: '10 min',
        cook_time: '35 min',
        source_url: 'https://example.com/smoky-chili',
        notes: 'Family favorite',
        categories: ['Soups & Stews'],
        photo_data: SAMPLE_PNG_B64,
      },
      {
        uid: 'p-2',
        name: 'Simple Pesto Pasta',
        directions: 'Boil pasta and toss with pesto.',
        ingredients: '1 lb pasta\n1/2 cup basil pesto',
        servings: '4',
      },
    ]);

    const first = await householdA.api.post('/api/recipes/import-archive').send({
      format: 'auto',
      filename: 'export.paprikarecipes',
      data_base64: archive.toString('base64'),
    });
    expect(first.status).toBe(200);
    expect(first.body.format).toBe('paprika');
    expect(first.body.imported).toBe(2);
    expect(first.body.skipped).toBe(0);
    expect(first.body.failed).toBe(0);
    expect(first.body.recipes).toHaveLength(2);
    expect(first.body.recipes[0]).toMatchObject({ name: 'Smoky Black Bean Chili', status: 'imported' });
    expect(typeof first.body.recipes[0].id).toBe('number');

    // Verify stored recipe fields + saved PNG image on disk
    const chiliRes = await householdA.api.get(`/api/recipes/${first.body.recipes[0].id}`);
    expect(chiliRes.status).toBe(200);
    expect(chiliRes.body.source_platform).toBe('web');
    expect(chiliRes.body.personal_notes).toBe('Family favorite');
    expect(chiliRes.body.image_url).toMatch(/^\/uploads\/recipe-\d+-[0-9a-f]{32}\.png$/);
    trackUpload(chiliRes.body.image_url);
    expect(fs.existsSync(path.join(UPLOADS_DIR, path.basename(chiliRes.body.image_url)))).toBe(true);

    // Re-importing the exact same archive in household A skips both recipes
    const second = await householdA.api.post('/api/recipes/import-archive').send({
      format: 'auto',
      filename: 'export.paprikarecipes',
      data_base64: archive.toString('base64'),
    });
    expect(second.status).toBe(200);
    expect(second.body.imported).toBe(0);
    expect(second.body.skipped).toBe(2);
    expect(second.body.recipes.every((r: any) => r.status === 'skipped')).toBe(true);

    // A different name with the same source_url is also deduplicated
    const dupUrlArchive = Buffer.from(
      JSON.stringify([
        {
          name: 'Renamed Chili Copy',
          orgURL: 'https://example.com/smoky-chili',
          recipeIngredient: ['1 can beans'],
          recipeInstructions: [{ text: 'Heat.' }],
        },
      ])
    );
    const dupUrlRes = await householdA.api.post('/api/recipes/import-archive').send({
      format: 'mealie',
      data_base64: dupUrlArchive.toString('base64'),
    });
    expect(dupUrlRes.status).toBe(200);
    expect(dupUrlRes.body.imported).toBe(0);
    expect(dupUrlRes.body.skipped).toBe(1);

    // Household isolation: Household B cannot see Household A's recipes and can import the same archive fresh
    const bListBefore = await householdB.api.get('/api/recipes');
    expect(bListBefore.body).toHaveLength(0);

    const bImport = await householdB.api.post('/api/recipes/import-archive').send({
      format: 'auto',
      filename: 'export.paprikarecipes',
      data_base64: archive.toString('base64'),
    });
    expect(bImport.status).toBe(200);
    expect(bImport.body.imported).toBe(2);
    expect(bImport.body.skipped).toBe(0);

    const bChili = await householdB.api.get(`/api/recipes/${bImport.body.recipes[0].id}`);
    trackUpload(bChili.body.image_url);
    expect(bChili.body.household_id).toBe(householdB.householdId);
  });

  it('returns 400 on corrupt or unrecognized archive payloads', async () => {
    const user = await signUp();

    const corrupt = await user.api.post('/api/recipes/import-archive').send({
      format: 'auto',
      filename: 'broken.zip',
      data_base64: Buffer.from('not a real zip or json').toString('base64'),
    });
    expect(corrupt.status).toBe(400);
    expect(corrupt.body.error).toBeTruthy();

    const badZip = await user.api.post('/api/recipes/import-archive').send({
      format: 'paprika',
      data_base64: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xde, 0xad, 0xbe, 0xef]).toString('base64'),
    });
    expect(badZip.status).toBe(400);

    const missingData = await user.api.post('/api/recipes/import-archive').send({ format: 'auto' });
    expect(missingData.status).toBe(400);
  });
});

describe('videoRecipeImporter media worker fallback', () => {
  let fakeServer: Server;
  let fakeOrigin = '';
  const workerRequests: Array<{ path: string; auth?: string; body: any }> = [];
  const aiRequests: Array<{ body: any }> = [];
  let workerReply: () => { status: number; body: any } = () => ({ status: 200, body: {} });
  let aiReply: (callIndex: number, body: any) => string = () => 'null';

  const ENV_KEYS = [
    'MEDIA_WORKER_URL',
    'MEDIA_WORKER_SECRET',
    'AI_PROVIDER',
    'AI_API_KEY',
    'AI_BASE_URL',
    'AI_MODEL',
  ];
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    const fake = express();
    fake.use(express.json({ limit: '5mb' }));
    fake.post('/extract', (req, res) => {
      workerRequests.push({
        path: req.path,
        auth: req.headers.authorization,
        body: req.body,
      });
      const out = workerReply();
      res.status(out.status).json(out.body);
    });
    fake.post('/v1/chat/completions', (req, res) => {
      const idx = aiRequests.length;
      aiRequests.push({ body: req.body });
      const content = aiReply(idx, req.body);
      res.json({ choices: [{ message: { content } }] });
    });
    fakeServer = await new Promise<Server>((resolve) => {
      const s = fake.listen(0, '127.0.0.1', () => resolve(s));
    });
    fakeOrigin = `http://127.0.0.1:${(fakeServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => fakeServer.close(resolve));
  });

  afterEach(() => {
    workerRequests.length = 0;
    aiRequests.length = 0;
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it('sends bearer secret to MEDIA_WORKER_URL/extract in fetchFromMediaWorker', async () => {
    process.env.MEDIA_WORKER_URL = fakeOrigin;
    process.env.MEDIA_WORKER_SECRET = 'top-secret-token';
    workerReply = () => ({
      status: 200,
      body: { title: 'Test', transcript: 'Add salt', frames: [], thumbnail_base64: null },
    });

    const data = await fetchFromMediaWorker('https://www.tiktok.com/@chef/video/123');
    expect(data?.transcript).toBe('Add salt');
    expect(workerRequests).toHaveLength(1);
    expect(workerRequests[0].auth).toBe('Bearer top-secret-token');
    expect(workerRequests[0].body).toEqual({ url: 'https://www.tiktok.com/@chef/video/123' });
  });

  it('falls back to MEDIA_WORKER_URL when caption has no recipe ("recipe in bio") and saves worker thumbnail', async () => {
    const user = await signUp();
    process.env.MEDIA_WORKER_URL = fakeOrigin;
    process.env.MEDIA_WORKER_SECRET = 'worker-secret';
    process.env.AI_PROVIDER = 'openai';
    process.env.AI_API_KEY = 'test-key';
    process.env.AI_BASE_URL = `${fakeOrigin}/v1`;
    process.env.AI_MODEL = 'gpt-4o';

    // TikTok oEmbed returns a useless "recipe in bio" caption and no thumbnail
    vi.spyOn(safeFetchMod, 'safeFetch').mockResolvedValueOnce({
      data: {
        title: 'Best pasta ever! Recipe in bio #cooking',
        author_name: 'ChefMarco',
      },
      finalUrl: 'https://www.tiktok.com/oembed',
      status: 200,
      headers: {},
    });

    workerReply = () => ({
      status: 200,
      body: {
        title: 'Creamy Garlic Pasta',
        author: 'ChefMarco',
        description: 'Best pasta ever! Recipe in bio',
        transcript:
          'Start with 1 pound of rigatoni boiled in salted water. In a pan melt 3 tablespoons of butter, saute 4 cloves minced garlic, pour in 1 cup heavy cream and 1 cup parmesan cheese, then toss the pasta in the sauce until glossy.',
        frames: [{ timestamp_sec: 5.0, image_base64: SAMPLE_JPEG_B64, media_type: 'image/jpeg' }],
        thumbnail_base64: SAMPLE_PNG_B64,
      },
    });

    // First AI call (caption only) returns null; second AI call (with media worker transcript) returns recipe JSON.
    aiReply = (idx) => {
      if (idx === 0) return 'null';
      return JSON.stringify({
        name: 'Creamy Garlic Rigatoni',
        description: 'Rich garlic parmesan pasta.',
        category: 'Dinner',
        servings: 4,
        prep_time: 5,
        cook_time: 15,
        instructions: 'Boil rigatoni.\nMake garlic butter parmesan cream sauce.\nToss pasta to coat.',
        ingredients: [
          { name: 'rigatoni', quantity: 1, unit: 'lb' },
          { name: 'butter', quantity: 3, unit: 'tbsp' },
          { name: 'garlic', quantity: 4, unit: 'clove', notes: 'minced' },
          { name: 'heavy cream', quantity: 1, unit: 'cup' },
          { name: 'parmesan cheese', quantity: 1, unit: 'cup' },
        ],
      });
    };

    const result = await importVideoRecipe('https://www.tiktok.com/@chef/video/999', 'tiktok', user.householdId);
    trackUpload(result.imageUrl);

    expect(result.name).toBe('Creamy Garlic Rigatoni');
    expect(result.ingredients).toHaveLength(5);
    expect(result.author).toBe('ChefMarco');
    expect(workerRequests).toHaveLength(1);
    expect(workerRequests[0].auth).toBe('Bearer worker-secret');
    expect(aiRequests).toHaveLength(2);
    expect(result.imageUrl).toMatch(/^\/uploads\/recipe-\d+-[0-9a-f]{32}\.png$/);
    expect(fs.existsSync(path.join(UPLOADS_DIR, path.basename(result.imageUrl!)))).toBe(true);
  });

  it('uses visionText with keyframe when platform metadata fails and transcript is thin', async () => {
    const user = await signUp();
    process.env.MEDIA_WORKER_URL = fakeOrigin;
    process.env.AI_PROVIDER = 'openai';
    process.env.AI_API_KEY = 'test-key';
    process.env.AI_BASE_URL = `${fakeOrigin}/v1`;
    process.env.AI_MODEL = 'gpt-4o';

    // Instagram page fetch fails
    vi.spyOn(safeFetchMod, 'safeFetch').mockRejectedValueOnce(new Error('403 Forbidden'));

    workerReply = () => ({
      status: 200,
      body: {
        title: 'Crispy Tofu',
        author: 'PlantKitchen',
        description: 'So crispy!',
        transcript: 'Look at that crunch',
        frames: [{ timestamp_sec: 4.0, image_base64: SAMPLE_JPEG_B64, media_type: 'image/jpeg' }],
        thumbnail_base64: null,
      },
    });

    aiReply = () =>
      JSON.stringify({
        name: 'Crispy Cornstarch Tofu',
        servings: 2,
        instructions: 'Toss tofu in cornstarch.\nAir fry until golden.',
        ingredients: [
          { name: 'firm tofu', quantity: 14, unit: 'oz' },
          { name: 'cornstarch', quantity: 2, unit: 'tbsp' },
        ],
      });

    const result = await importVideoRecipe('https://www.instagram.com/reel/ABC123', 'instagram', user.householdId);
    trackUpload(result.imageUrl);

    expect(result.name).toBe('Crispy Cornstarch Tofu');
    expect(workerRequests).toHaveLength(1);
    expect(aiRequests).toHaveLength(1);
    // Confirmed vision payload with image_url sent to OpenAI-compatible endpoint
    const userContent = aiRequests[0].body.messages[0].content;
    expect(Array.isArray(userContent)).toBe(true);
    expect(userContent.some((part: any) => part.type === 'image_url')).toBe(true);
    // Fell back to first keyframe as thumbnail (JPEG)
    expect(result.imageUrl).toMatch(/^\/uploads\/recipe-\d+-[0-9a-f]{32}\.jpg$/);
    expect(fs.existsSync(path.join(UPLOADS_DIR, path.basename(result.imageUrl!)))).toBe(true);
  });
});
