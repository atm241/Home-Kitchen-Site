import { test, expect } from '@playwright/test';
import { signUpViaUi } from './helpers';

test('two eggs come out of the pantry without a recipe, repeat in one tap, and undo puts them back', async ({ page }) => {
  await signUpViaUi(page);
  const token = await page.evaluate(() => localStorage.getItem('home_kitchen_token'));
  const headers = { Authorization: `Bearer ${token}` };
  // The pantry stocks ingredients by id, so the ingredient comes first.
  const created = await page.request.post('/api/ingredients', { headers, data: { name: 'eggs', category: 'Proteins' } });
  expect(created.status()).toBe(201);
  const added = await page.request.post('/api/pantry', {
    headers, data: { ingredient_id: (await created.json()).id, quantity: 12, unit: 'count', storage_location: 'fridge' },
  });
  expect(added.status()).toBe(201);
  const eggsLeft = async () => {
    const items = await (await page.request.get('/api/pantry', { headers })).json();
    return Number(items.find((i: { ingredient_name: string }) => /^eggs?$/i.test(i.ingredient_name))?.quantity);
  };

  await page.goto('/');
  await page.getByRole('link', { name: /Log what you ate/ }).click();
  await page.getByRole('button', { name: /^eggs?$/i }).click();
  await page.getByRole('button', { name: /^More eggs?$/i }).click();
  await page.getByLabel('Find or add a food').fill('toast');
  await page.getByRole('button', { name: 'Add “toast”' }).click();
  await page.getByRole('button', { name: 'Log it' }).click();
  await expect(page.getByText(/Logged Eggs? and toast/i)).toBeVisible();
  expect(await eggsLeft()).toBe(10);

  await page.getByRole('region', { name: 'Have it again' }).getByRole('button', { name: /and toast/ }).click();
  await expect.poll(eggsLeft).toBe(8);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText(/Undone/)).toBeVisible();
  expect(await eggsLeft()).toBe(10);
});
