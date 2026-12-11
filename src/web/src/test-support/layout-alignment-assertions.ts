// Compare each control's vertical position to verify that they share a row.

export type VerticalPosition = {
  top: number;
  height: number;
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
