import { test, expect, Page } from '@playwright/test';
import { signUpViaUi } from './helpers';

// Two people in one household share a grocery list: one at home adding
// things, one in the store checking them off, sometimes with no signal.

async function addItem(page: Page, name: string) {
  await page.getByLabel('Item name').fill(name);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByText(name, { exact: true })).toBeVisible();
}

test('the list stays in step across two phones, including check-offs made with no signal', async ({ browser, browserName }) => {
  test.setTimeout(90_000);
  const homeContext = await browser.newContext();
  const home = await homeContext.newPage();
  await signUpViaUi(home, { name: 'Home' });
  await home.getByRole('button', { name: 'Account' }).click();
  const inviteCode = (await home.locator('code').first().textContent())?.trim();

  const storeContext = await browser.newContext();
  const store = await storeContext.newPage();
  await signUpViaUi(store, { name: 'Store', inviteCode: inviteCode! });

  await home.goto('/grocery');
  await addItem(home, 'E2E Lemons');

  await store.goto('/grocery');
  await expect(store.getByText('E2E Lemons', { exact: true })).toBeVisible();

  // Added at home while the list is open in the store: shows up without a reload.
  await addItem(home, 'E2E Milk');
  await expect(store.getByText('E2E Milk', { exact: true })).toBeVisible({ timeout: 20_000 });

  // The store loses signal and checks Lemons off anyway.
  if (browserName === 'chromium') {
    // Service workers only run in Chromium under Playwright. Wait for it to
    // take over so the list can be reopened offline below.
    await store.waitForFunction(() => navigator.serviceWorker?.controller !== null, null, { timeout: 15_000 });
  }
  await storeContext.setOffline(true);
  await store.getByRole('button', { name: 'Check off E2E Lemons' }).click();
  await expect(store.getByRole('button', { name: 'Uncheck E2E Lemons' })).toBeVisible();
  await expect(store.getByText(/1 check-off saved on this phone/)).toBeVisible();

  if (browserName === 'chromium') {
    // Closing and reopening the app in the store keeps both the list and the tap.
    await store.reload();
    await expect(store.getByRole('button', { name: 'Uncheck E2E Lemons' })).toBeVisible();
    await expect(store.getByText(/1 check-off saved on this phone/)).toBeVisible();
  }

  // Nothing has reached the server yet.
  await home.reload();
  await expect(home.getByRole('button', { name: 'Check off E2E Lemons' })).toBeVisible();

  // Signal returns: the check-off goes, and home sees it.
  await storeContext.setOffline(false);
  await expect(store.getByText(/saved on this phone/)).toHaveCount(0, { timeout: 20_000 });
  await expect(home.getByRole('button', { name: 'Uncheck E2E Lemons' })).toBeVisible({ timeout: 20_000 });
  await expect(home.getByRole('button', { name: 'Check off E2E Milk' })).toBeVisible();
});
