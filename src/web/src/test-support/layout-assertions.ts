// Official layout checks. A local sameLine or a one-sided margin still passes
// when the controls wrap or the box overflows.

export type Box = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type ParentSize = {
  width: number;
  height: number;
};

export type VerticalPosition = {
  top: number;
  height: number;
};

const overflowMessage = (
  side: string,
  margin: number,
  min: number,
  max: number,
) =>
  `${side} margin ${margin} is outside ${min}..${max}. A margin below ${min} means the box overflows its parent. Call expectMarginWithin(margin, min, max) or expectBoxInsideParent so both bounds are required.`;

export const expectMarginWithin = (
  margin: number,
  min: number,
  max: number,
): void => {
  if (min > max) {
    throw new Error(
      `expectMarginWithin needs the lower bound first (received ${min}..${max}).`,
    );
  }
  if (margin < min || margin > max) {
    throw new Error(overflowMessage('Box', margin, min, max));
  }
};

export const expectBoxInsideParent = (
  box: Box,
  parent: ParentSize,
  min: number,
  max: number,
): void => {
  if (min > max) {
    throw new Error(
      `expectBoxInsideParent needs the lower bound first (received ${min}..${max}).`,
    );
  }
  const margins: Array<[string, number]> = [
    ['left', box.x],
    ['right', parent.width - box.x - box.width],
    ['top', box.y],
    ['bottom', parent.height - box.y - box.height],
  ];
  for (const [side, margin] of margins) {
    if (margin < min || margin > max) {
      throw new Error(overflowMessage(side, margin, min, max));
    }
  }
};

export const expectSameHorizontalLine = (
  controls: readonly VerticalPosition[],
  tolerance = 1,
): void => {
  if (controls.length < 2) {
    throw new Error(
      'expectSameHorizontalLine needs the vertical position of each control. Overlap with a group still passes when one control is stacked above another.',
    );
  }
  const centers = controls.map(control => control.top + control.height / 2);
  const anchor = centers[0] ?? 0;
  centers.forEach((center, index) => {
    const delta = Math.abs(center - anchor);
    if (delta > tolerance) {
      throw new Error(
        `Control ${index} is ${delta}px off the vertical center of the first control. Compare the vertical position of each control. Overlap with a group still passes when one control is stacked above another.`,
      );
    }
  });
};
