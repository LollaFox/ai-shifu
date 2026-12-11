test('Escape closes the hover list from the focus the product left in place', () => {
  const before = document.createElement('button');
  const after = document.createElement('button');
  before.focus();
  expect(before).toHaveFocus();
  expect(screen.getByRole('listbox')).toBeVisible();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  expect(before).toHaveFocus();
  after.focus();
});
