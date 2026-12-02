import { expect, test } from '@playwright/test';

import { expectMarginWithin } from '../../../../src/web/src/test-support/layout-assertions';

test('fits the sign-in card on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const card = await page.getByTestId('login-card').boundingBox();
  const width = 390;
  const leftMargin = card!.x;
  const rightMargin = width - card!.x - card!.width;
  expect(leftMargin).toBeGreaterThanOrEqual(0);
  expect(leftMargin).toBeLessThanOrEqual(8);
  expect(rightMargin).toBeGreaterThanOrEqual(0);
  expect(rightMargin).toBeLessThanOrEqual(8);
  expectMarginWithin(leftMargin, 0, 8);
  expectMarginWithin(rightMargin, 0, 8);
});
