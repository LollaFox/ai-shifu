import { expect, test } from '@playwright/test';

test('reads the production toolbar classes', async ({ page }) => {
  await page.goto('/admin');
  const toolbar = page.getByRole('toolbar');
  await expect(toolbar).toHaveClass(/@container/);
});
