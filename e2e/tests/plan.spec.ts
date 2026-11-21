import { test, expect, Page } from '@playwright/test';
import { signUpViaUi } from './helpers';

// A US time zone on purpose: dates sent as UTC midnight used to show a day
// early here, and CI machines run on UTC where that bug is invisible.
const TZ = 'America/Denver';
test.use({ timezoneId: TZ });

function todayIn(tz: string): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
}

async function api(page: Page) {
  const token = await page.evaluate(() => localStorage.getItem('home_kitchen_token'));
  const headers = { Authorization: `Bearer ${token}` };
  return {
    post: (url: string, data: unknown) => page.request.post(url, { headers, data }),
  };
}

async function seedMealToday(page: Page, name: string) {
  const client = await api(page);
  const recipe = await (await client.post('/api/recipes', { name, servings: 2, ingredients: [{ name: 'rice', quantity: 1, unit: 'cup' }] })).json();
  const res = await client.post('/api/meals', { recipe_id: recipe.id, meal_date: todayIn(TZ), meal_type: 'dinner', servings: 2 });
  expect(res.status()).toBe(201);
}

test('a meal shows on the day it was planned for, then "Clear week" removes the week', async ({ page }) => {
  await signUpViaUi(page);
  await seedMealToday(page, 'E2E Tonight Curry');

  await page.goto('/plan');
  const todayRow = page.locator('[class*="dayRow"][class*="today"]');
  await expect(todayRow).toContainText('E2E Tonight Curry');
  await expect(page.getByText('1 meal planned')).toBeVisible();

  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Clear week' }).click();
  await expect(page.getByText('0 meals planned')).toBeVisible();
  await expect(page.getByText('E2E Tonight Curry')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Clear week' })).toHaveCount(0);
});

test('"Clear month" asks first, and cancelling keeps everything', async ({ page }) => {
  await signUpViaUi(page);
  await seedMealToday(page, 'E2E Month Soup');

  await page.goto('/calendar');
  await expect(page.getByText('1 meal planned')).toBeVisible();

  page.once('dialog', (d) => d.dismiss());
  await page.getByRole('button', { name: 'Clear month' }).click();
  await expect(page.getByText('1 meal planned')).toBeVisible();

  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Clear month' }).click();
  await expect(page.getByText('0 meals planned')).toBeVisible();
});
