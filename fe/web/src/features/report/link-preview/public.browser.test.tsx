import '../../../styles/entry.css';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { WorkspaceFilePort } from '../../../../../core/domain/fs.ts';
import { trackReportLinkUrl, type TrackReport } from '../../../../../core/domain/report.ts';
import { pdfFixture } from '../../../../../tools/vitest/pdf-fixture.ts';
import { ReportDocument } from '../document/public.tsx';

afterEach(() => { cleanup(); vi.useRealTimers(); });
const files: WorkspaceFilePort = {
  readFile: vi.fn((path: string) => Promise.resolve({ path, text: '# File contents\n\nRead [sibling](./other.txt).', size: 60, truncated: false })),
  rawUrl: vi.fn((path) => `/workspace/${path}`),
};
function mount(body: string) {
  const report: TrackReport = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body, blocks: null };
  return render(<ReportDocument report={report} empty={null} fileRoot="/repo"
    linkPreview={{ files, trackId: 't1', report }} onOpenFileLink={vi.fn()} />);
}
async function hover(name: string) {
  fireEvent.pointerEnter((await screen.findByRole('button', { name })).parentElement!);
  await screen.findByRole('dialog', { name: `Preview: ${name}` });
}

describe('report preview admission and rendering', () => {
  it('makes a captured source keyboard-accessible when the host supplies a preview without navigation', async () => {
    const report: TrackReport = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '[Evidence](perga://source/src_0971fbde)', blocks: null };
    render(<ReportDocument report={report} empty={null} linkPreview={{ files, trackId: 't1', report,
      renderSource: () => <p>Captured evidence contents.</p>,
    }} />);
    const trigger = screen.getByRole('button', { name: 'Evidence' });
    expect(screen.queryByText('Captured evidence contents.')).toBeNull();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(within(await screen.findByRole('dialog', { name: 'Preview: Evidence' })).getByText('Captured evidence contents.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open in workspace' })).toBeNull();
  });

  it('renders workspace Markdown only after hover, and resolves nested files from its directory', async () => {
    vi.mocked(files.readFile).mockClear();
    mount('[notes](./docs/notes.md)');
    expect(files.readFile).not.toHaveBeenCalled();
    await hover('notes');
    expect(files.readFile).toHaveBeenCalledExactlyOnceWith('docs/notes.md');
    expect(await screen.findByRole('heading', { name: 'File contents' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'sibling' }).title).toBe('docs/other.txt');
  });

  it('shows only the first PDF page in a Report hover preview', async () => {
    const url = URL.createObjectURL(new Blob([pdfFixture(['First page', 'Second page'])], { type: 'application/pdf' }));
    const onOpen = vi.fn();
    const path = 'docs/guide.pdf';
    const report: TrackReport = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '[Guide](./docs/guide.pdf)', blocks: null };
    const view = render(<ReportDocument report={report} empty={null} fileRoot="/repo"
      linkPreview={{ files: { readFile: () => Promise.resolve({ path, text: '', size: 0, truncated: false }),
        rawUrl: () => url }, trackId: 't1', report }} onOpenFileLink={onOpen} />);
    try {
      await hover('Guide');
      const preview = within(screen.getByRole('dialog', { name: 'Preview: Guide' }));
      expect(await preview.findByRole('img', { name: 'PDF page 1' }, { timeout: 5000 })).toBeTruthy();
      expect(preview.getByText('2 pages')).toBeTruthy();
      expect(preview.queryByRole('img', { name: 'PDF page 2' })).toBeNull();
      expect(preview.queryByRole('group', { name: 'PDF controls' })).toBeNull();
      expect(preview.queryByText('First page')).toBeNull();
      fireEvent.click(preview.getByRole('button', { name: 'Open in workspace' }));
      expect(onOpen).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
      URL.revokeObjectURL(url);
    }
  });
  it('never loads an external resource on hover or continued hovering', async () => {
    mount('![diagram](https://example.com/diagram.png)');
    await hover('diagram');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    act(() => { vi.advanceTimersByTime(2000); });
    vi.useRealTimers();
    expect(document.querySelectorAll('img, iframe')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Load image' }));
    const image = screen.getByRole('img', { name: 'diagram' });
    expect(image.getAttribute('src')).toBe('https://example.com/diagram.png');
    expect(image.getAttribute('referrerpolicy')).toBe('no-referrer');
  });
  it('loads webpages only on explicit activation in a sandbox without app origin privileges', async () => {
    mount('[site](https://example.com)');
    await hover('site');
    expect(document.querySelector('iframe')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Load webpage' }));
    const frame = document.querySelector('iframe')!;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(screen.getByRole('link', { name: /Open in new tab/ }).getAttribute('rel')).toBe('noopener noreferrer');
  });
  it('previews arbitrary file links and images through the Track file port', async () => {
    vi.mocked(files.readFile).mockClear();
    mount('[script](javascript:alert) [data](data:text/html,evil) [credentials](https://user:password@example.com) [outside](../outside.txt) ![outside image](/tmp/outside.png)');
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['outside', '']);
    expect(screen.getByRole('img', { name: 'outside image' }).getAttribute('src')).toBe('/workspace//tmp/outside.png');
    expect(files.readFile).not.toHaveBeenCalled();
    await hover('outside');
    expect(files.readFile).toHaveBeenCalledExactlyOnceWith('../outside.txt');
  });
  it('previews an internal prose reference through the existing Markdown renderer', async () => {
    const report: TrackReport = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: [
      { id: 'b_1', kind: 'prose', payload: { markdown: `[details](${trackReportLinkUrl('t1')}#b_2)` } },
      { id: 'b_2', kind: 'prose', payload: { markdown: '## Detail\n\nThe actual content.' } },
    ] };
    render(<ReportDocument report={report} empty={null} linkPreview={{ files, trackId: 't1', report }} onOpenLink={vi.fn()} />);
    await hover('details');
    expect(within(screen.getByRole('dialog')).getByText('The actual content.')).toBeTruthy();
  });
  it('resets the source directory across file to report to file previews', async () => {
    const report: TrackReport = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: [
      { id: 'b_1', kind: 'prose', payload: { markdown: '[notes](./docs/notes.md)' } },
      { id: 'b_2', kind: 'prose', payload: { markdown: '[root asset](./assets/chart.png)' } },
    ] };
    vi.mocked(files.readFile).mockResolvedValueOnce({ path: 'docs/notes.md', size: 40, truncated: false,
      text: `[reference](${trackReportLinkUrl('t1')}#b_2)` });
    render(<ReportDocument report={report} empty={null} fileRoot="/repo" linkPreview={{ files, trackId: 't1', report }}
      onOpenFileLink={vi.fn()} onOpenLink={vi.fn()} />);
    await hover('notes');
    const nested = await screen.findByRole('button', { name: 'reference' });
    fireEvent.keyDown(nested, { key: 'ArrowDown' });
    const preview = await screen.findByRole('dialog', { name: 'Preview: reference' });
    expect(within(preview).getByRole('button', { name: 'root asset' }).title).toBe('assets/chart.png');
  });
  it('allows report reference previews when the host has no navigation callback', async () => {
    const report: TrackReport = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: [
      { id: 'b_1', kind: 'prose', payload: { markdown: `[reference](${trackReportLinkUrl('t1')}#b_2)` } },
      { id: 'b_2', kind: 'prose', payload: { markdown: 'Report-owned content.' } },
    ] };
    render(<ReportDocument report={report} empty={null} linkPreview={{ files, trackId: 't1', report }} />);
    await hover('reference');
    expect(within(screen.getByRole('dialog')).getByText('Report-owned content.')).toBeTruthy();
  });
  it('keeps an image inside a link as a single accessible preview trigger', async () => {
    mount('[![linked image](./assets/chart.png)](https://example.com)');
    expect(document.querySelector('button button')).toBeNull();
    await hover('linked image');
    expect(screen.getByRole('dialog', { name: 'Preview: linked image' })).toBeTruthy();
  });

});
