import { describe, it, expect, vi } from 'vitest';
import { signUp } from './helpers';

vi.mock('../src/services/spoonacularService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/spoonacularService')>();
  return {
    ...actual,
    getRecipeDetails: vi.fn(async (id: number) => ({
      id,
      title: 'Salted Salt Soup',
      summary: 'Very <b>salty</b>.',
      sourceUrl: 'https://example.com/soup',
      servings: 2,
      readyInMinutes: 10,
      instructions: 'Boil.',
      image: null,
      nutrition: { nutrients: [] },
      // Spoonacular often lists the same ingredient twice.
      extendedIngredients: [
        { name: 'salt', amount: 1, unit: 'tsp' },
        { name: 'water', amount: 2, unit: 'cup' },
        { name: 'Salt', amount: 1, unit: 'tsp' },
      ],
    })),
  };
});

describe('Spoonacular import', () => {
  it('imports a recipe that lists an ingredient twice', async () => {
    const user = await signUp();
    const res = await user.api.post('/api/recipes/import-spoonacular/123');
    expect(res.status).toBe(201);
    const details = await user.api.get(`/api/recipes/${res.body.id}`);
    const salt = details.body.ingredients.filter((i: { name: string }) => i.name.toLowerCase() === 'salt');
    expect(salt).toHaveLength(1);
    expect(salt[0].quantity).toBe(2);
  });

  it('rejects a non-numeric id', async () => {
    const user = await signUp();
    expect((await user.api.post('/api/recipes/import-spoonacular/abc')).status).toBe(400);
  });
});
