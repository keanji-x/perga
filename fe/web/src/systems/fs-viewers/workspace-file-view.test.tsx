import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { WorkspaceFileView } from './public.tsx';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const copyButton = { name: 'Copy file contents' };

function stubClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  return writeText;
}

it('shows HTML previews as source without requesting the raw page', async () => {
  const path = 'docs/page.html';
  const text = '<p>Preview me</p>';
  const files = {
    rawUrl: vi.fn(),
    readFile: () => Promise.resolve({ path, text, size: text.length, truncated: false }),
  };
  const { container } = render(<WorkspaceFileView mode="preview" path={path} files={files} />);
  expect(await screen.findByText(text)).toBeTruthy();
  expect(container.querySelector('iframe')).toBeNull();
  expect(screen.queryByRole('group', { name: 'Page view' })).toBeNull();
  expect(files.rawUrl).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', copyButton)).toBeNull();
});

it('shows Markdown source when the host has no Markdown renderer', async () => {
  const path = 'docs/notes.md';
  const text = '# Workspace notes';
  const files = {
    rawUrl: vi.fn(),
    readFile: () => Promise.resolve({ path, text, size: text.length, truncated: true }),
  };
  render(<WorkspaceFileView path={path} files={files} line={1} />);
  expect(await screen.findByText(text)).toBeTruthy();
  expect(screen.getByText('Showing part of this file.')).toBeTruthy();
  expect(screen.queryByRole('group', { name: 'Markdown view' })).toBeNull();
});

it('shows a download link for a binary file', async () => {
  const path = 'docs/archive.zip';
  const files = {
    rawUrl: () => '/raw',
    downloadUrl: () => '/raw?download=true',
    readFile: () => Promise.resolve({ path, text: '', size: 0, truncated: false, isBinary: true }),
  };
  render(<WorkspaceFileView path={path} files={files} />);
  expect(await screen.findByText('Binary file cannot be previewed.')).toBeTruthy();
  expect(screen.getByText(path)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Download' }).getAttribute('href')).toBe('/raw?download=true');
  expect(screen.queryByRole('textbox', { name: 'Code' })).toBeNull();
  expect(screen.queryByRole('button', copyButton)).toBeNull();
});

it('copies original Markdown from the rendered view and reports a refused clipboard write', async () => {
  const write = stubClipboard().mockRejectedValueOnce(new Error('denied'));
  const text = '# Title\r\n\r\n**原文**  \r\n';
  const path = 'notes.md';
  const readFile = vi.fn().mockResolvedValue({ path, text, truncated: false, size: text.length });
  render(<WorkspaceFileView path={path} files={{ readFile, rawUrl: vi.fn() }}
    renderMarkdown={() => <p>Rendered text only</p>} />);
  const copy = await screen.findByRole('button', copyButton);
  fireEvent.click(copy);
  expect(await screen.findByText('Copy failed')).toBeTruthy();
  fireEvent.click(copy);
  expect(await screen.findByText('Copied')).toBeTruthy();
  expect(write).toHaveBeenLastCalledWith(text);
  expect(readFile).toHaveBeenCalledOnce();
});

it.each([
  { truncated: true, isBinary: false },
  { truncated: false, isBinary: true },
])('does not replace the clipboard when a complete text read is unavailable (%o)', async result => {
  const write = stubClipboard();
  const path = 'log.md';
  const preview = { path, text: 'prefix', size: 6, truncated: true };
  const readFile = vi.fn().mockResolvedValueOnce(preview).mockResolvedValueOnce({ ...preview, ...result });
  render(<WorkspaceFileView path={path} files={{ readFile, rawUrl: vi.fn() }} renderMarkdown={() => null} />);
  fireEvent.click(await screen.findByRole('button', copyButton));
  expect(await screen.findByText(result.truncated ? 'File exceeds 16 MiB' : 'Copy failed')).toBeTruthy();
  expect(write).not.toHaveBeenCalled();
});

it('drops a deferred copy when the file closes', async () => {
  const write = stubClipboard();
  const path = 'log.md';
  let finish!: (value: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const readFile = vi.fn().mockResolvedValueOnce({ path, text: 'prefix', size: 6, truncated: true })
    .mockReturnValueOnce(pending);
  const view = render(<WorkspaceFileView path={path} files={{ readFile, rawUrl: vi.fn() }} renderMarkdown={() => null} />);
  fireEvent.click(await screen.findByRole('button', copyButton));
  expect(readFile).toHaveBeenCalledTimes(2);
  view.unmount();
  await act(async () => { finish({ path, text: 'prefix and tail', truncated: false, size: 15 }); await pending; });
  expect(write).not.toHaveBeenCalled();
});
