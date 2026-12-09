import express, { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import pool, { releaseClient } from '../config/database';
import { belongsToHousehold } from '../utils/ownership';
import { UPLOADS_DIR, ensureUploadsDir } from '../config/uploads';
import { importFromLink, ImportError, insertRecipe } from '../services/linkImport';
import { getPantryCoverage } from '../services/savedRecipeRecommender';
import { categorizeIngredient } from '../services/ingredientCategorizer';
import { getRecipeDetails } from '../services/spoonacularService';
import { parseRecipePhoto, AllowedImageType } from '../services/recipePhotoParser';
import { reserveAiCall } from '../services/aiQuota';
import { cleanText } from '../utils/cleanText';
import { BUDGET_STAPLES, STAPLES_DESCRIPTION } from '../data/budgetStaples';
import { triggerPricePrefetch } from '../services/pricePrefetch';
import { detectImageType } from '../utils/imageMagic';
import {
  MAX_ARCHIVE_BYTES,
  RequestedArchiveFormat,
  parseRecipeArchive,
} from '../services/migrationImporters';

const router = express.Router();

const ALLOWED_IMAGE_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

// Uploaded photos live on disk, not in the database, so a recipe that's
// deleted or given a new photo would leave its old file behind forever.
// Another recipe can share the same file (a shared link imported into a
// second household), so only delete it once nothing points at it.
async function deleteUploadIfUnused(imageUrl: string | null | undefined): Promise<void> {
  if (!imageUrl || !imageUrl.startsWith('/uploads/')) return;
  try {
    const inUse = await pool.query('SELECT 1 FROM recipes WHERE image_url = $1 LIMIT 1', [imageUrl]);
    if (inUse.rows.length > 0) return;
    // basename() keeps a stored path from pointing outside the uploads folder.
    await fs.promises.unlink(path.join(UPLOADS_DIR, path.basename(imageUrl))).catch(() => {});
  } catch (error) {
    console.error('Error cleaning up unused upload:', error);
  }
}

// Upload a recipe photo (base64 JSON body). Saves to the uploads dir and
// returns a root-relative path to store in recipes.image_url.
//
// Relative, not absolute: an absolute URL bakes in whichever host the uploader
// happened to use, so a photo added from the machine running the server would
// be saved as http://localhost:5001/... and then fail to load for every phone
// and laptop in the house. The client resolves the path against its own API
// origin instead.
router.post('/upload-image', async (req: Request, res: Response) => {
  try {
    const { image, mediaType } = req.body;
    if (!image || typeof image !== 'string') {
      return res.status(400).json({ error: 'Image data is required' });
    }
    if (typeof mediaType !== 'string' || !Object.prototype.hasOwnProperty.call(ALLOWED_IMAGE_TYPES, mediaType)) {
      return res.status(400).json({ error: 'Unsupported image type' });
    }

    const buffer = Buffer.from(image, 'base64');
    if (buffer.length === 0) return res.status(400).json({ error: 'Invalid image data' });
    if (buffer.length > 10 * 1024 * 1024) {
      return res.status(400).json({ error: 'Image too large (max 10MB)' });
    }
    // The declared type is only a claim; an SVG or HTML page sent as
    // image/jpeg must not end up served from /uploads.
    const kind = detectImageType(buffer);
    if (!kind || kind.mediaType !== mediaType) {
      return res.status(400).json({ error: 'Invalid or unsupported image file' });
    }

    const filename = `recipe-${Date.now()}-${crypto.randomBytes(16).toString('hex')}.${kind.ext}`;
    ensureUploadsDir();
    fs.writeFileSync(path.join(UPLOADS_DIR, filename), buffer);

    res.status(201).json({ url: `/uploads/${filename}` });
  } catch (error) {
    console.error('Error uploading recipe image:', error);
    res.status(500).json({ error: 'Failed to upload image' });
  }
});

// Extract a structured recipe from a photo (cookbook page, handwritten card)
router.post('/parse-photo', async (req: Request, res: Response) => {
  try {
    const { image, mediaType } = req.body;
    if (!image || typeof image !== 'string') {
      return res.status(400).json({ error: 'Image data is required' });
    }
    const safeMediaType = (
      typeof mediaType === 'string' && Object.prototype.hasOwnProperty.call(ALLOWED_IMAGE_TYPES, mediaType) ? mediaType : 'image/jpeg'
    ) as AllowedImageType;

    await reserveAiCall(req.householdId!, 'photo');
    console.log('📷 Parsing recipe photo with AI vision');
    const recipe = await parseRecipePhoto(image, safeMediaType);
    if (!recipe) {
      return res.status(422).json({ error: 'No readable recipe found in this photo' });
    }

    console.log(`✅ Extracted recipe "${recipe.name}" (${recipe.ingredients.length} ingredients)`);
    res.json(recipe);
  } catch (error) {
    if (error instanceof ImportError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error('Error parsing recipe photo:', error);
    res.status(500).json({ error: 'Failed to parse recipe photo' });
  }
});

const RECIPE_SELECT = `
  SELECT r.*,
    -- COALESCE: a recipe with no ingredients gets [] rather than null, so
    -- clients can always .map() it.
    COALESCE(json_agg(
      json_build_object(
        'ingredient_id', ri.ingredient_id,
        'name', i.name,
        'quantity', ri.quantity,
        'unit', ri.unit,
        'notes', ri.notes
      )
    ) FILTER (WHERE i.id IS NOT NULL), '[]'::json) as ingredients
  FROM recipes r
  LEFT JOIN recipe_ingredients ri ON r.id = ri.recipe_id
  LEFT JOIN ingredients i ON ri.ingredient_id = i.id
`;

// Get all recipes
router.get('/', async (req: Request, res: Response) => {
  try {
    const result = await pool.query(
      RECIPE_SELECT + ' WHERE r.household_id = $1 GROUP BY r.id ORDER BY r.created_at DESC',
      [req.householdId]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching recipes:', error);
    res.status(500).json({ error: 'Failed to fetch recipes' });
  }
});

// Filter recipes by nutritional goals (must be before /:id)
router.get('/filter/nutritional', async (req: Request, res: Response) => {
  try {
    const { maxCarbs, minProtein, dietaryTag } = req.query;

    let query = RECIPE_SELECT + ' WHERE r.household_id = $1';
    const params: any[] = [req.householdId];
    let p = 2;

    if (maxCarbs) {
      query += ` AND r.carbs <= $${p++}`;
      params.push(parseFloat(maxCarbs as string));
    }
    if (minProtein) {
      query += ` AND r.protein >= $${p++}`;
      params.push(parseFloat(minProtein as string));
    }
    if (dietaryTag) {
      query += ` AND $${p++} = ANY(r.dietary_tags)`;
      params.push(dietaryTag as string);
    }

    query += ' GROUP BY r.id ORDER BY r.created_at DESC';

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (error) {
    console.error('Error filtering recipes:', error);
    res.status(500).json({ error: 'Failed to filter recipes' });
  }
});

// Get single recipe
// How much of each saved recipe the pantry already covers, keyed by recipe id.
router.get('/pantry-match', async (req: Request, res: Response) => {
  try {
    res.json(await getPantryCoverage(req.householdId!));
  } catch (error) {
    console.error('Error computing pantry match:', error);
    res.status(500).json({ error: 'Failed to check pantry' });
  }
});

router.get('/:id', async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id) || id <= 0) return res.status(400).json({ error: 'Invalid ID' });
    const result = await pool.query(
      RECIPE_SELECT + ' WHERE r.id = $1 AND r.household_id = $2 GROUP BY r.id',
      [id, req.householdId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Recipe not found' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error fetching recipe:', error);
    res.status(500).json({ error: 'Failed to fetch recipe' });
  }
});

// Create new recipe
router.post('/', async (req: Request, res: Response) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const householdId = req.householdId;

    const {
      name, description, source_url, category, servings, prep_time, cook_time,
      instructions, calories, protein, carbs, fat, fiber,
      image_url, dietary_tags, difficulty, personal_notes, ingredients,
    } = req.body;

    const recipeResult = await client.query(`
      INSERT INTO recipes (household_id, name, description, source_url, category, servings, prep_time, cook_time,
        instructions, calories, protein, carbs, fat, fiber, image_url, dietary_tags, difficulty, personal_notes)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
      RETURNING *
    `, [householdId, name, description, source_url, category, servings, prep_time, cook_time,
        instructions, calories, protein, carbs, fat, fiber,
        image_url ?? null, dietary_tags ?? [], difficulty ?? null, personal_notes ?? null]);

    const recipe = recipeResult.rows[0];

    if (ingredients && ingredients.length > 0) {
      for (const ing of ingredients) {
        let ingredientId = ing.ingredient_id;
        // An id from another household is ignored; the name (if any) is used instead.
        if (ingredientId && !(await belongsToHousehold(client, 'ingredients', ingredientId, householdId))) {
          ingredientId = undefined;
        }
        if (!ingredientId && !ing.name) continue;
        if (!ingredientId && ing.name) {
          const cat = ing.category || await categorizeIngredient(ing.name);
          const ingResult = await client.query(`
            INSERT INTO ingredients (household_id, name, category) VALUES ($1, $2, $3)
            ON CONFLICT (household_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id
          `, [householdId, ing.name, cat]);
          ingredientId = ingResult.rows[0].id;
        }
        await client.query(`
          INSERT INTO recipe_ingredients (recipe_id, ingredient_id, quantity, unit, notes)
          VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (recipe_id, ingredient_id) DO UPDATE
            SET quantity = COALESCE(recipe_ingredients.quantity,0) + COALESCE(EXCLUDED.quantity,0)
        `, [recipe.id, ingredientId, ing.quantity, ing.unit, ing.notes]);
      }
    }

    await client.query('COMMIT');

    const complete = await pool.query(
      RECIPE_SELECT + ' WHERE r.id = $1 GROUP BY r.id', [recipe.id]
    );
    res.status(201).json(complete.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error creating recipe:', error);
    res.status(500).json({ error: 'Failed to create recipe' });
  } finally {
    await releaseClient(client);
  }
});

// Import a recipe from any shared link: a TikTok / YouTube / Instagram video
// or a regular recipe website. Re-sharing a saved link returns the existing
// recipe with duplicate: true instead of saving it twice.
router.post('/import', async (req: Request, res: Response) => {
  try {
    const { url } = req.body;
    if (!url || typeof url !== 'string') return res.status(400).json({ error: 'URL is required' });

    const result = await importFromLink(req.householdId!, url);
    const complete = await pool.query(
      RECIPE_SELECT + ' WHERE r.id = $1 GROUP BY r.id', [result.recipeId]
    );
    res.status(result.duplicate ? 200 : 201).json({ ...complete.rows[0], duplicate: result.duplicate });
  } catch (error) {
    if (error instanceof ImportError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error('Error importing recipe:', error);
    res.status(500).json({ error: 'Failed to import that recipe. Please try again.' });
  }
});

// Bulk import from a list of links. Each one is imported independently, so one
// bad link never fails the whole batch. Returns a per-link report.
router.post('/import-bulk', async (req: Request, res: Response) => {
  const { urls } = req.body;
  if (!Array.isArray(urls) || urls.length === 0) {
    return res.status(400).json({ error: 'urls must be a non-empty array' });
  }

  const householdId = req.householdId!;
  const results: Array<{ url: string; status: 'imported' | 'skipped' | 'failed'; recipeId?: number; error?: string }> = [];
  let imported = 0, skipped = 0, failed = 0;
  const seen = new Set<string>();

  for (const rawUrl of urls) {
    const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!url || seen.has(url)) continue;
    seen.add(url);

    try {
      const result = await importFromLink(householdId, url);
      if (result.duplicate) skipped++; else imported++;
      results.push({ url, status: result.duplicate ? 'skipped' : 'imported', recipeId: result.recipeId });
    } catch (error: any) {
      failed++;
      console.error(`Bulk import failed for ${url}:`, error.message);
      results.push({ url, status: 'failed', error: error instanceof ImportError ? error.message : 'Import failed' });
    }
  }

  console.log(`📥 Bulk import: ${imported} imported, ${skipped} skipped, ${failed} failed`);
  res.status(201).json({ imported, skipped, failed, results });
});

const ALLOWED_ARCHIVE_FORMATS = new Set<RequestedArchiveFormat>(['auto', 'paprika', 'mealie', 'tandoor']);

// 1-click cookbook migration: import recipes from a Paprika (.paprikarecipes /
// .paprikarecipe), Mealie (JSON or backup ZIP), or Tandoor (export ZIP or JSON).
router.post('/import-archive', async (req: Request, res: Response) => {
  try {
    const { format = 'auto', filename, data_base64 } = req.body ?? {};
    if (typeof data_base64 !== 'string' || !data_base64.trim()) {
      return res.status(400).json({ error: 'Archive data (data_base64) is required' });
    }
    if (typeof format !== 'string' || !ALLOWED_ARCHIVE_FORMATS.has(format as RequestedArchiveFormat)) {
      return res.status(400).json({ error: 'Unsupported archive format. Use auto, paprika, mealie, or tandoor.' });
    }

    const stripped = data_base64.trim().replace(/^data:[^;]+;base64,/i, '');
    const buffer = Buffer.from(stripped, 'base64');
    if (buffer.length === 0) {
      return res.status(400).json({ error: 'Archive data is empty or invalid base64' });
    }
    if (buffer.length > MAX_ARCHIVE_BYTES) {
      return res.status(400).json({ error: 'Archive too large (max 15MB)' });
    }

    const parsed = parseRecipeArchive(
      buffer,
      format as RequestedArchiveFormat,
      typeof filename === 'string' ? filename : undefined
    );

    if (parsed.recipes.length === 0) {
      const detail = parsed.parseErrors[0]?.error;
      return res.status(400).json({
        error: detail ? `Could not parse archive: ${detail}` : 'No recipes found in archive',
      });
    }

    const householdId = req.householdId!;
    const existingResult = await pool.query(
      'SELECT LOWER(name) AS name_lower, source_url FROM recipes WHERE household_id = $1',
      [householdId]
    );
    const seenNames = new Set<string>();
    const seenUrls = new Set<string>();
    for (const row of existingResult.rows) {
      if (row.name_lower) seenNames.add(String(row.name_lower).trim());
      if (row.source_url) seenUrls.add(String(row.source_url).trim());
    }

    const report: Array<{ id?: number; name: string; status: 'imported' | 'skipped' | 'failed'; error?: string }> = [];
    let imported = 0;
    let skipped = 0;
    let failed = 0;

    for (const err of parsed.parseErrors) {
      failed++;
      report.push({ name: err.name, status: 'failed', error: err.error });
    }

    for (const recipe of parsed.recipes) {
      const nameKey = recipe.name.trim().toLowerCase();
      const urlKey = recipe.source_url?.trim();
      if ((urlKey && seenUrls.has(urlKey)) || seenNames.has(nameKey)) {
        skipped++;
        report.push({ name: recipe.name, status: 'skipped' });
        continue;
      }

      let savedPhotoPath: string | undefined;
      let imageUrl: string | undefined;
      try {
        if (recipe.photo) {
          const verified = detectImageType(recipe.photo.bytes);
          if (verified) {
            const photoFilename = `recipe-${Date.now()}-${crypto.randomBytes(16).toString('hex')}.${verified.ext}`;
            ensureUploadsDir();
            savedPhotoPath = path.join(UPLOADS_DIR, photoFilename);
            fs.writeFileSync(savedPhotoPath, recipe.photo.bytes);
            imageUrl = `/uploads/${photoFilename}`;
          }
        }

        const recipeId = await insertRecipe(householdId, {
          name: recipe.name,
          description: recipe.description,
          category: recipe.category,
          trustedCategory: false,
          servings: recipe.servings,
          prep_time: recipe.prep_time,
          cook_time: recipe.cook_time,
          instructions: recipe.instructions,
          calories: recipe.calories,
          protein: recipe.protein,
          carbs: recipe.carbs,
          fat: recipe.fat,
          fiber: recipe.fiber,
          image_url: imageUrl,
          source_url: recipe.source_url,
          source_platform: 'web',
          personal_notes: recipe.personal_notes,
          dietary_tags: recipe.dietary_tags,
          ingredients: recipe.ingredients,
        });

        seenNames.add(nameKey);
        if (urlKey) seenUrls.add(urlKey);
        imported++;
        report.push({ id: recipeId, name: recipe.name, status: 'imported' });
      } catch (err) {
        if (savedPhotoPath) {
          await fs.promises.unlink(savedPhotoPath).catch(() => {});
        }
        failed++;
        console.error(`Archive import failed for "${recipe.name}":`, (err as Error).message);
        report.push({ name: recipe.name, status: 'failed', error: 'Failed to save recipe' });
      }
    }

    if (imported > 0) triggerPricePrefetch();
    console.log(`📚 Archive import (${parsed.format}): ${imported} imported, ${skipped} skipped, ${failed} failed`);
    res.status(200).json({
      format: parsed.format,
      imported,
      skipped,
      failed,
      recipes: report,
    });
  } catch (error) {
    if (error instanceof ImportError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error('Error importing recipe archive:', error);
    res.status(500).json({ error: 'Failed to import recipe archive' });
  }
});

// Update recipe
router.put('/:id', async (req: Request, res: Response) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const id = parseInt(req.params.id, 10);
    if (isNaN(id) || id <= 0) return res.status(400).json({ error: 'Invalid ID' });

    const existingResult = await client.query(
      'SELECT * FROM recipes WHERE id = $1 AND household_id = $2', [id, req.householdId]
    );
    if (existingResult.rows.length === 0) return res.status(404).json({ error: 'Recipe not found' });

    const e = existingResult.rows[0];
    const {
      name = e.name, description = e.description, source_url = e.source_url,
      category = e.category, servings = e.servings, prep_time = e.prep_time,
      cook_time = e.cook_time, instructions = e.instructions, calories = e.calories,
      protein = e.protein, carbs = e.carbs, fat = e.fat, fiber = e.fiber,
      image_url = e.image_url, dietary_tags = e.dietary_tags, difficulty = e.difficulty,
      personal_notes = e.personal_notes, ingredients,
    } = req.body;

    await client.query(`
      UPDATE recipes
      SET name=$1, description=$2, source_url=$3, category=$4, servings=$5,
          prep_time=$6, cook_time=$7, instructions=$8, calories=$9,
          protein=$10, carbs=$11, fat=$12, fiber=$13, image_url=$14,
          dietary_tags=$15, difficulty=$16, personal_notes=$17, updated_at=CURRENT_TIMESTAMP
      WHERE id=$18 AND household_id=$19
    `, [name, description, source_url, category, servings, prep_time, cook_time,
        instructions, calories, protein, carbs, fat, fiber, image_url,
        dietary_tags, difficulty, personal_notes, id, req.householdId]);

    if (ingredients !== undefined) {
      await client.query('DELETE FROM recipe_ingredients WHERE recipe_id = $1', [id]);
      if (ingredients.length > 0) {
        for (const ing of ingredients) {
          let ingredientId = ing.ingredient_id;
          // An id from another household is ignored; the name (if any) is used instead.
          if (ingredientId && !(await belongsToHousehold(client, 'ingredients', ingredientId, req.householdId))) {
            ingredientId = undefined;
          }
          if (!ingredientId && !ing.name) continue;
          if (!ingredientId && ing.name) {
            const cat = ing.category || await categorizeIngredient(ing.name);
            const ingResult = await client.query(`
              INSERT INTO ingredients (household_id, name, category) VALUES ($1,$2,$3)
              ON CONFLICT (household_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id
            `, [req.householdId, ing.name, cat]);
            ingredientId = ingResult.rows[0].id;
          }
          await client.query(`
            INSERT INTO recipe_ingredients (recipe_id, ingredient_id, quantity, unit, notes)
            VALUES ($1,$2,$3,$4,$5)
            ON CONFLICT (recipe_id, ingredient_id) DO UPDATE
              SET quantity = COALESCE(recipe_ingredients.quantity,0) + COALESCE(EXCLUDED.quantity,0)
          `, [id, ingredientId, ing.quantity, ing.unit, ing.notes]);
        }
      }
    }

    await client.query('COMMIT');
    if (image_url !== e.image_url) await deleteUploadIfUnused(e.image_url);

    const result = await pool.query(
      RECIPE_SELECT + ' WHERE r.id = $1 GROUP BY r.id', [id]
    );
    res.json(result.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error updating recipe:', error);
    res.status(500).json({ error: 'Failed to update recipe' });
  } finally {
    await releaseClient(client);
  }
});

// Toggle favorite
router.patch('/:id/favorite', async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id) || id <= 0) return res.status(400).json({ error: 'Invalid ID' });
    const result = await pool.query(
      'UPDATE recipes SET is_favorite = NOT is_favorite WHERE id = $1 AND household_id = $2 RETURNING is_favorite',
      [id, req.householdId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Recipe not found' });
    res.json({ is_favorite: result.rows[0].is_favorite });
  } catch (error) {
    console.error('Error toggling favorite:', error);
    res.status(500).json({ error: 'Failed to toggle favorite' });
  }
});

// Delete recipe
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id) || id <= 0) return res.status(400).json({ error: 'Invalid ID' });
    const deleted = await pool.query(
      'DELETE FROM recipes WHERE id = $1 AND household_id = $2 RETURNING image_url', [id, req.householdId]
    );
    if (deleted.rows.length > 0) await deleteUploadIfUnused(deleted.rows[0].image_url);
    res.json({ message: 'Recipe deleted successfully' });
  } catch (error) {
    console.error('Error deleting recipe:', error);
    res.status(500).json({ error: 'Failed to delete recipe' });
  }
});

// Add the built-in budget staples (see data/budgetStaples.ts) to this
// household's cookbook. Safe to call again: recipes it already has, matched
// by name, are skipped. They are ordinary recipes afterwards, free to edit or
// delete.
router.post('/staples-pack', async (req: Request, res: Response) => {
  try {
    const householdId = req.householdId!;
    const existing = await pool.query(
      "SELECT LOWER(name) AS name FROM recipes WHERE household_id = $1 AND source_platform = 'simmer'",
      [householdId]
    );
    const have = new Set(existing.rows.map((r) => r.name));
    const ids: number[] = [];
    for (const staple of BUDGET_STAPLES) {
      if (have.has(staple.name.toLowerCase())) continue;
      ids.push(await insertRecipe(householdId, {
        name: staple.name,
        description: STAPLES_DESCRIPTION,
        category: staple.category,
        trustedCategory: true,
        servings: staple.servings,
        prep_time: staple.prep_time,
        cook_time: staple.cook_time,
        instructions: staple.steps.join('\n'),
        calories: staple.calories,
        protein: staple.protein,
        carbs: staple.carbs,
        fat: staple.fat,
        fiber: staple.fiber,
        source_platform: 'simmer',
        source_author: 'Simmer',
        ingredients: staple.ingredients,
      }));
    }
    if (ids.length) triggerPricePrefetch();
    res.status(ids.length ? 201 : 200).json({
      added: ids.length,
      skipped: BUDGET_STAPLES.length - ids.length,
      recipe_ids: ids,
    });
  } catch (error) {
    console.error('Error adding budget staples:', error);
    res.status(500).json({ error: 'Failed to add the budget staples' });
  }
});

// Import recipe from Spoonacular by ID
router.post('/import-spoonacular/:id', async (req: Request, res: Response) => {
  const spoonacularId = Number(req.params.id);
  if (!Number.isInteger(spoonacularId) || spoonacularId <= 0) {
    return res.status(400).json({ error: 'Invalid Spoonacular recipe ID' });
  }
  const client = await pool.connect();
  try {
    const householdId = req.householdId;
    console.log(`📥 Importing recipe from Spoonacular ID: ${spoonacularId}`);

    const spoonacularRecipe = await getRecipeDetails(spoonacularId);

    await client.query('BEGIN');

    const recipeResult = await client.query(`
      INSERT INTO recipes (household_id, name, description, source_url, servings, prep_time, cook_time,
        instructions, calories, protein, carbs, fat, fiber, image_url)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      RETURNING *
    `, [
      householdId,
      spoonacularRecipe.title,
      cleanText(spoonacularRecipe.summary).substring(0, 500),
      spoonacularRecipe.sourceUrl,
      spoonacularRecipe.servings,
      spoonacularRecipe.readyInMinutes,
      spoonacularRecipe.readyInMinutes,
      spoonacularRecipe.instructions || '',
      spoonacularRecipe.nutrition?.nutrients.find((n: any) => n.name === 'Calories')?.amount || null,
      spoonacularRecipe.nutrition?.nutrients.find((n: any) => n.name === 'Protein')?.amount || null,
      spoonacularRecipe.nutrition?.nutrients.find((n: any) => n.name === 'Carbohydrates')?.amount || null,
      spoonacularRecipe.nutrition?.nutrients.find((n: any) => n.name === 'Fat')?.amount || null,
      spoonacularRecipe.nutrition?.nutrients.find((n: any) => n.name === 'Fiber')?.amount || null,
      spoonacularRecipe.image || null,
    ]);

    const recipe = recipeResult.rows[0];
    console.log(`✅ Recipe created with ID: ${recipe.id}`);

    for (const ingredient of spoonacularRecipe.extendedIngredients) {
      let ingredientResult = await client.query(
        'SELECT id FROM ingredients WHERE LOWER(name) = LOWER($1) AND household_id = $2',
        [ingredient.name, householdId]
      );
      let ingredientId: number;
      if (ingredientResult.rows.length > 0) {
        ingredientId = ingredientResult.rows[0].id;
      } else {
        const cat = await categorizeIngredient(ingredient.name);
        const newIngredient = await client.query(
          `INSERT INTO ingredients (household_id, name, category) VALUES ($1,$2,$3)
           ON CONFLICT (household_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
          [householdId, ingredient.name, cat]
        );
        ingredientId = newIngredient.rows[0].id;
      }
      await client.query(`
        INSERT INTO recipe_ingredients (recipe_id, ingredient_id, quantity, unit, notes)
        VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (recipe_id, ingredient_id) DO UPDATE
          SET quantity = COALESCE(recipe_ingredients.quantity,0) + COALESCE(EXCLUDED.quantity,0)
      `, [recipe.id, ingredientId, ingredient.amount || null, ingredient.unit || null, null]);
    }

    await client.query('COMMIT');
    console.log(`✅ Successfully imported recipe: ${recipe.name}`);
    res.status(201).json(recipe);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('❌ Error importing recipe from Spoonacular:', error);
    res.status(500).json({ error: 'Failed to import recipe from Spoonacular' });
  } finally {
    await releaseClient(client);
  }
});

export default router;
