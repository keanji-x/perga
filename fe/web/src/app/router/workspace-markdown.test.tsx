import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as markdown from '../../../../core/markdown/public.ts';
import type { WorkspaceFilePort } from '../../../../core/domain/fs.ts';
import { WorkspaceMarkdownDocument } from './use-track-file-viewer.tsx';
import { WorkspaceFileOverlay } from '../../features/files/viewer/public.tsx';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const FILE_TEXT = '# File contents\n\n[Repository](https://github.com/example/project/issues/1), issue #2, [sibling](./other.md) and [private](/repo/private.md).';
function filePort(text = FILE_TEXT): WorkspaceFilePort {
  return { readFile: vi.fn<WorkspaceFilePort['readFile']>(path => Promise.resolve({ path, text, size: text.length, truncated: false })),
    rawUrl: path => `/files/${path}` };
}
it('prepares a loaded Markdown file once across parent updates while keeping current actions', async () => {
  const parse = vi.spyOn(markdown, 'parse');
  const files = filePort(); const previous = vi.fn(); const current = vi.fn();
  const view = render(<WorkspaceFileOverlay path="docs/notes.md" files={files} wide
    onClose={() => {}} renderMarkdown={args => <WorkspaceMarkdownDocument {...args} fileRoot="/repo" onOpenFileLink={previous} />} />);
  await screen.findByRole('heading', { name: 'File contents' });
  expect(parse.mock.calls.filter(([source]) => source === FILE_TEXT)).toHaveLength(1);
  const paragraph = screen.getByRole('button', { name: 'sibling' }).closest('p');
  expect(screen.getByRole('button', { name: 'private' })).toBeTruthy();
  parse.mockClear();
  view.rerender(<WorkspaceFileOverlay path="docs/notes.md" files={files} wide={false}
    onClose={() => {}} renderMarkdown={args => <WorkspaceMarkdownDocument {...args} fileRoot="/other" onOpenFileLink={current} />} />);
  expect(parse).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'private' }).getAttribute('title')).toBe('/repo/private.md');
  expect(screen.getByRole('button', { name: 'sibling' }).closest('p')).toBe(paragraph);
  fireEvent.click(screen.getByRole('button', { name: 'sibling' }));
  expect(previous).not.toHaveBeenCalled();
  expect(current).toHaveBeenCalledWith({ path: 'docs/other.md' });
  expect(files.readFile).toHaveBeenCalledTimes(1);

  const nextText = '# Updated file\n\nNew content.';
  const replacement = filePort(nextText);
  view.rerender(<WorkspaceFileOverlay path="docs/notes.md" files={replacement} wide onClose={() => {}}
    renderMarkdown={args => <WorkspaceMarkdownDocument {...args} fileRoot="/repo" />} />);
  await screen.findByRole('heading', { name: 'Updated file' });
  expect(screen.queryByRole('heading', { name: 'File contents' })).toBeNull();
  expect(parse.mock.calls.filter(([source]) => source === nextText)).toHaveLength(1);
});

it('renders Markdown images relative to its file directory through the Track port', async () => {
  const report = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: null };
  const readFile = vi.fn().mockResolvedValue({ path: 'docs/note.md', size: 30, text: '![Figure](../images/figure.svg)', truncated: false });
  const rawUrl = vi.fn((path: string) => `/track-raw/${path}`);
  const stopWatching = vi.fn();
  const watch = vi.fn(() => stopWatching);
  const files = { readFile, rawUrl, watch };
  const openFile = vi.fn();
  const viewer = render(<WorkspaceFileOverlay path="docs/note.md" files={files} wide onClose={() => {}}
    renderMarkdown={args => <WorkspaceMarkdownDocument {...args} fileRoot="/repo"
      onOpenFileLink={openFile} linkPreview={{ trackId: 'track', report, files }} />} />);
  const image = await screen.findByRole('img', { name: 'Figure' });
  expect(image.getAttribute('src')).toBe('/track-raw/docs/../images/figure.svg');
  fireEvent.click(image);
  expect(openFile).toHaveBeenCalledWith({ path: 'docs/../images/figure.svg' });
  expect(readFile.mock.calls).toEqual([['docs/note.md']]);
  expect(watch).toHaveBeenCalledExactlyOnceWith('docs/note.md', expect.any(Function));
  viewer.unmount();
  expect(stopWatching).toHaveBeenCalledOnce();
});
