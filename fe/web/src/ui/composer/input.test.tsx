import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useState } from '../state/public.ts';
import { dropRange } from './editor.ts';
import { ComposerInput } from './input.tsx';
import type { ComposerOption, ComposerTrigger } from './trigger.ts';

afterEach(cleanup);

it('falls back to the end of the field for a missing or outside drag caret', () => {
  const doc = document.implementation.createHTMLDocument();
  const editor = doc.createElement('div');
  editor.textContent = 'Draft';
  for (const offsetNode of [null, doc.body]) {
    Object.defineProperty(doc, 'caretPositionFromPoint', { configurable: true, value: () => ({ offsetNode, offset: 0 }) });
    const range = dropRange(editor, 1, 1);
    expect(range.startContainer).toBe(editor);
    expect(range.startOffset).toBe(1);
    expect(range.collapsed).toBe(true);
  }
});

function typeQuery(input: HTMLElement, text: string) {
  input.textContent = text;
  const range = document.createRange();
  range.setStart(input.firstChild!, text.length);
  range.collapse(true);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent.input(input);
}

function pendingSearch() {
  let reject!: (error: Error) => void;
  const promise = new Promise<readonly ComposerOption[]>((_, rejectPromise) => { reject = rejectPromise; });
  return { promise, reject };
}

it('settles a rejected search and preserves results when a superseded search rejects', async () => {
  const failed = pendingSearch();
  const superseded = pendingSearch();
  const search = vi.fn<ComposerTrigger['search']>()
    .mockReturnValueOnce(failed.promise)
    .mockReturnValueOnce(superseded.promise)
    .mockReturnValue([{ id: 'current', label: 'Current result', replacement: { text: '@current' } }]);
  const cancel = vi.fn();
  const triggers = [{ character: '@', menuLabel: 'Mentions', search, cancel }];
  function Fixture() {
    const [value, setValue] = useState('');
    return <ComposerInput label="Message" placeholder="Message" value={value} onChange={setValue} onSubmit={() => {}} triggers={triggers} />;
  }

  render(<Fixture />);
  const input = screen.getByRole('combobox', { name: 'Message' });

  typeQuery(input, '@failed');
  expect(screen.getByText('Searching…')).toBeTruthy();
  await act(async () => { failed.reject(new Error('Search failed')); await Promise.resolve(); });
  expect(screen.getByText('No results')).toBeTruthy();
  expect(screen.queryByText('Searching…')).toBeNull();

  typeQuery(input, '@superseded');
  expect(screen.getByText('Searching…')).toBeTruthy();
  typeQuery(input, '@current');
  expect(screen.getByRole('option', { name: 'Current result' })).toBeTruthy();
  expect(search.mock.calls).toEqual([['failed'], ['superseded'], ['current']]);
  expect(cancel).toHaveBeenCalledTimes(2);

  await act(async () => { superseded.reject(new Error('Superseded search failed')); await Promise.resolve(); });
  expect(screen.getByRole('option', { name: 'Current result' })).toBeTruthy();
  expect(screen.queryByText('Searching…')).toBeNull();
  expect(screen.queryByText('No results')).toBeNull();
});
