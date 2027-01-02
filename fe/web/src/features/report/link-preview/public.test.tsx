import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReportDocument } from '../document/public.tsx';
import { externalPreviewUrl } from './public.tsx';

afterEach(cleanup);

it('uses the scoped image port for workspace image previews', async () => {
  const files = { readFile: vi.fn(), rawUrl: vi.fn((path: string) => `/workspace/${path}`) };
  const report = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '![local image](./assets/chart.png)', blocks: null };
  render(<ReportDocument report={report} empty={null} fileRoot="/repo"
    linkPreview={{ files, trackId: 't1', report }} onOpenFileLink={vi.fn()} />);
  const image = await screen.findByRole('img');
  fireEvent.pointerEnter(image.closest('button')!.parentElement!);
  expect(image.getAttribute('src')).toBe('/workspace/assets/chart.png');
  expect(files.rawUrl).toHaveBeenCalledWith('assets/chart.png');
});

it('keeps previewable Markdown fences in Source inside report link previews', async () => {
  const html = '```html preview\n<button>Interactive chart</button>\n```';
  const text = html + '\n\n```mermaid\nflowchart LR\nA --> B\n```';
  const files = {
    readFile: (path: string) => Promise.resolve({ path, text, size: text.length, truncated: false }),
    rawUrl: (path: string) => path,
  };
  const report = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '[notes](./notes.md)\n\n' + html, blocks: null };
  render(<ReportDocument report={report} empty={null} fileRoot="/repo" linkPreview={{ files, trackId: 'track', report }} />);
  expect(screen.getByTitle('HTML preview')).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('button', { name: 'notes' }), { key: 'ArrowDown' });
  const preview = within(await screen.findByRole('dialog', { hidden: true }));
  expect((await preview.findAllByLabelText('Code')).map(code => code.textContent))
    .toEqual(['<button>Interactive chart</button>', 'flowchart LR\nA --> B']);
  expect(preview.queryByTitle('HTML preview')).toBeNull();
  expect(preview.queryByRole('button', { name: 'Preview' })).toBeNull();
});

describe('external URL contract', () => {
  it.each(['javascript:alert(1)', 'data:text/html,x', '//example.com', '/api/logout', 'https://u:p@example.com', 'https://example.com\\evil', 'https://example.com\n', 'file:///etc/passwd'])('refuses %s', (url) => {
    expect(externalPreviewUrl(url)).toBeNull();
  });
  it('admits an explicit HTTP(S) destination', () => { expect(externalPreviewUrl('https://example.com/path')).toBe('https://example.com/path'); });
});
