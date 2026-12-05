import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { WorkspaceFileView } from './public.tsx';

afterEach(cleanup);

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
  expect(screen.getByText('Showing the first 2 MiB of this file.')).toBeTruthy();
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
});
