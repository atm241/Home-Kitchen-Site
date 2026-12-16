import { visionText } from './aiProvider';
import { ParsedRecipe, RECIPE_JSON_SHAPE, RECIPE_JSON_RULES, parseRecipeResponse } from './recipeJson';

export type AllowedImageType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
export type { ParsedRecipe };

/**
 * Extract a structured recipe from a photo (cookbook page, handwritten card,
 * printout, or screenshot) with the AI provider's vision model. Returns null
 * when the image doesn't contain a readable recipe.
 */
export async function parseRecipePhoto(
  image: string,
  mediaType: AllowedImageType
): Promise<ParsedRecipe | null> {
  // The fast tier handles photo transcription well at a fraction of the
  // cost; set AI_FAST_MODEL higher if handwritten cards come back garbled.
  const reply = await visionText({
    tier: 'fast',
    maxTokens: 4096,
    imageBase64: image,
    mediaType,
    prompt: `Transcribe the recipe in this photo (cookbook page, handwritten card, printout, or screenshot) into JSON.
Return ONLY a JSON object with no other text, in exactly this shape:
${RECIPE_JSON_SHAPE}

Rules:
- Transcribe faithfully; don't invent ingredients or steps that aren't in the photo
${RECIPE_JSON_RULES}
- If the photo does not contain a readable recipe, return exactly: null`,
  });

  return parseRecipeResponse(reply);
}
