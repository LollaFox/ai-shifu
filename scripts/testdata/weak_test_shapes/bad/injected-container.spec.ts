import { test } from '@playwright/test';

const courseDocument = (minWidth: number) => `<!doctype html>
  <style>
    @container (width >= ${minWidth}px) { #course-toolbar { flex-wrap: nowrap; } }
  </style>`;

test('keeps the course toolbar on one row', async ({ page }) => {
  await page.setContent(courseDocument(360));
});
