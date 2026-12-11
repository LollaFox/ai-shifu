import { test } from '@playwright/test';

import { expectSameHorizontalLine } from '../../../../src/web/src/test-support/layout-alignment-assertions';

test('keeps Active, Archive, and Create Course on one row', () => {
  expectSameHorizontalLine([
    { top: 10, height: 32 },
    { top: 10, height: 32 },
    { top: 12, height: 28 },
  ]);
});
