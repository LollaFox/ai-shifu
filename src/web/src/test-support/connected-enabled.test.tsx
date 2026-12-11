import { render, screen } from '@testing-library/react';

const createLabel = 'Create';
const archiveLabel = 'Archive';
const removedLabel = 'gone';

describe('toBeEnabled on a stored node', () => {
  test('fails when the stored control is no longer in the document', () => {
    const { rerender } = render(<button type='button'>{createLabel}</button>);
    const stored = screen.getByRole('button', { name: createLabel });

    rerender(<span>{removedLabel}</span>);

    expect(stored.isConnected).toBe(false);
    expect(() => expect(stored).toBeEnabled()).toThrow(/not in the document/);
    expect(() => expect(stored).not.toBeEnabled()).toThrow(
      /not in the document/,
    );
  });

  test('still distinguishes an enabled control from a disabled one', () => {
    render(
      <>
        <button type='button'>{createLabel}</button>
        <button
          type='button'
          disabled
        >
          {archiveLabel}
        </button>
      </>,
    );

    expect(screen.getByRole('button', { name: createLabel })).toBeEnabled();
    expect(
      screen.getByRole('button', { name: archiveLabel }),
    ).not.toBeEnabled();
  });
});
