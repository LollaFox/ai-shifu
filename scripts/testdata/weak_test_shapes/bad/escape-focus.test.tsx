test('Escape closes the hover list', () => {
  const before = document.createElement('button');
  const after = document.createElement('button');
  before.focus();
  expect(before).toHaveFocus();
  expect(screen.getByRole('listbox')).toBeVisible();
  act(() => {
    after.focus();
  });
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
});
