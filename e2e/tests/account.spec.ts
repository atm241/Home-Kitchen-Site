import { test, expect, Page } from '@playwright/test';
import { signUpViaUi, PASSWORD } from './helpers';

async function logInViaUi(page: Page, email: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Log In', exact: true }).last().click();
}

test('signing out other devices, then deleting the account', async ({ page, browser }) => {
  const email = await signUpViaUi(page);

  // A second device, signed in to the same account.
  const otherDevice = await browser.newContext();
  const phone = await otherDevice.newPage();
  await logInViaUi(phone, email);
  await expect(phone.getByRole('heading', { name: 'What are we cooking?' })).toBeVisible();

  await page.getByRole('button', { name: 'Account' }).click();
  await page.getByRole('button', { name: 'Your data & devices' }).click();
  await page.getByRole('button', { name: 'Sign out other devices' }).click();
  await expect(page.getByText('Signed out everywhere else')).toBeVisible();

  // The other device is sent back to the login page on its next visit...
  await phone.goto('/grocery');
  await expect(phone).toHaveURL(/\/login/);
  await otherDevice.close();

  // ...while this one still works, and can delete the account.
  await page.getByRole('button', { name: 'Delete my account…' }).click();
  await expect(page.getByText("You're the only one in your household")).toBeVisible();
  await page.getByPlaceholder('Your password, to confirm').fill(PASSWORD);
  await page.getByRole('button', { name: 'Delete forever' }).click();
  await expect(page).toHaveURL(/\/login/);

  await logInViaUi(page, email);
  await expect(page.getByText('Invalid email or password')).toBeVisible();
});
