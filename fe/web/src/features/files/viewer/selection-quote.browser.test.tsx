import { EditorView } from '@codemirror/view';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import '../../../styles/entry.css';
import type { FilePergaRef } from '../../../../../core/domain/perga-ref.ts';
import { WorkspaceFileOverlay } from './public.tsx';

afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
});

const REPEATED_LINES_SOURCE = [
  'function first() {',
  '  return null;',
  '}',
  '',
  'function second() {',
  '  return null;',
  '}',
].join('\n');

it('quotes exact repeated CodeMirror line numbers, ignores toolbar text, and Escape dismisses only the pill', async () => {
  await page.viewport(1280, 800);
  const onQuoteSelection = vi.fn<(ref: FilePergaRef) => void>();
  const onClose = vi.fn();

  render(
    <WorkspaceFileOverlay
      path="src/demo.ts"
      files={{
        readFile: () => Promise.resolve({
          path: 'src/demo.ts',
          text: REPEATED_LINES_SOURCE,
          size: REPEATED_LINES_SOURCE.length,
          truncated: false,
        }),
        rawUrl: (value) => value,
      }}
      wide
      onClose={onClose}
      onQuoteSelection={onQuoteSelection}
    />,
  );

  // Wait for CodeMirror ReadOnlyPane to finish loading.
  const editor = await screen.findByLabelText('Code');
  const lineElements = [...editor.children];
  const repeatedLines = lineElements.filter((el) => el.textContent?.includes('return null;'));
  expect(repeatedLines.length).toBe(2);

  // Selecting toolbar label must NOT open a Comment pill.
  const toolbarLabel = screen.getByText(/TypeScript|Plain text/);
  const toolbarRange = document.createRange();
  toolbarRange.selectNodeContents(toolbarLabel);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(toolbarRange);
  fireEvent.mouseUp(toolbarLabel);
  expect(screen.queryByRole('button', { name: /Comment/ })).toBeNull();

  // Select the SECOND occurrence of `return null;` (line 6, not line 2).
  const line6El = repeatedLines[1];
  const selectLine6 = async () => {
    const range = document.createRange();
    range.selectNodeContents(line6El);
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    await waitFor(() => {
      expect(EditorView.findFromDOM(editor)?.state.selection.main.empty).toBe(false);
    });
    fireEvent.mouseUp(line6El);
  };

  await selectLine6();

  const commentBtn = await screen.findByRole('button', { name: /Comment/ });
  expect(commentBtn.textContent).toContain('L6');

  // Escape must dismiss only the Comment pill, NOT close WorkspaceFileOverlay.
  await userEvent.keyboard('{Escape}');
  expect(screen.queryByRole('button', { name: /Comment/ })).toBeNull();
  expect(onClose).not.toHaveBeenCalled();

  // Re-select line 6 and click Comment to emit the exact FilePergaRef.
  await selectLine6();
  await userEvent.click(await screen.findByRole('button', { name: /Comment/ }));
  expect(onQuoteSelection).toHaveBeenCalledWith({
    kind: 'file',
    path: 'src/demo.ts',
    line: 6,
    endLine: 6,
    quote: 'return null;',
  });
});
