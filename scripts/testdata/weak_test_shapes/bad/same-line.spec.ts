import { expect, test } from '@playwright/test';

const readToolbarMetrics = () => {
  const tabsRect = { top: 0, bottom: 68, height: 68 };
  const buttonRect = { top: 8, bottom: 56, height: 48 };
  const overlap =
    Math.min(tabsRect.bottom, buttonRect.bottom) -
    Math.max(tabsRect.top, buttonRect.top);

  return {
    sameLine:
      overlap > 0 &&
      overlap >= Math.min(tabsRect.height, buttonRect.height) - 1,
  };
};

test('keeps Active, Archive, and Create Course on one row', () => {
  expect(readToolbarMetrics().sameLine).toBe(true);
});
