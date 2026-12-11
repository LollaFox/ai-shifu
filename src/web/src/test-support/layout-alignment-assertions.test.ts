import { expectSameHorizontalLine } from './layout-alignment-assertions';

describe('same-row assertions', () => {
  test('rejects stacked controls that a group-overlap check still accepts', () => {
    const active = { top: 0, height: 32 };
    const archive = { top: 36, height: 32 };
    const create = { top: 8, height: 48 };
    const group = { top: 0, bottom: 68, height: 68 };
    const button = {
      top: create.top,
      bottom: create.top + create.height,
      height: create.height,
    };
    const overlap =
      Math.min(group.bottom, button.bottom) - Math.max(group.top, button.top);
    const groupOverlapPasses =
      overlap > 0 && overlap >= Math.min(group.height, button.height) - 1;

    expect(groupOverlapPasses).toBe(true);
    expect(() => expectSameHorizontalLine([active, archive, create])).toThrow(
      /vertical position/,
    );
  });

  test('accepts controls that share a vertical center', () => {
    expectSameHorizontalLine([
      { top: 10, height: 32 },
      { top: 10, height: 32 },
      { top: 12, height: 28 },
    ]);
  });

  test('needs at least two controls', () => {
    expect(() => expectSameHorizontalLine([{ top: 0, height: 10 }])).toThrow(
      /each control/,
    );
  });
});
