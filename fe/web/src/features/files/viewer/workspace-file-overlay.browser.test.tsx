import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { language } from '@codemirror/language';
import { page as browserPage } from 'vitest/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../../styles/entry.css';

import type { WorkspaceFilePort } from '../../../../../core/domain/fs.ts';
import { WorkspaceFileOverlay } from './public.tsx';

afterEach(() => { cleanup(); document.getSelection()?.removeAllRanges(); vi.restoreAllMocks(); document.body.replaceChildren(); });

function files(path: string, text: string): WorkspaceFilePort {
  return {
    readFile: () => Promise.resolve({ path, size: text.length, text, truncated: false }),
    rawUrl: (value) => `/raw?path=${encodeURIComponent(value)}`,
  };
}

describe('WorkspaceFileOverlay', () => {
  it('centers source in the wide file overlay', async () => {
    await browserPage.viewport(1200, 800);
    const onOpened = vi.fn();
    render(
      <div
        data-testid="frame"
        style={{
          position: 'relative', inlineSize: 1000, blockSize: 600,
          ['--document-measure' as string]: '568px',
        }}
      >
        <WorkspaceFileOverlay
          path="src/main.ts"
          files={files('src/main.ts', 'export const x = 1;')}
          wide
          onClose={vi.fn()}
          onOpened={onOpened}
        />
      </div>,
    );

    await waitFor(() => { expect(onOpened).toHaveBeenCalledWith('src/main.ts'); });
    const frame = document.querySelector<HTMLElement>('[data-testid="frame"]')!;
    const layer = document.querySelector<HTMLElement>('[data-nc-workspace-file-overlay]')!;
    const source = layer.querySelector<HTMLElement>('[data-nc-workspace-file-source]')!;
    expect(Math.round(layer.getBoundingClientRect().width))
      .toBe(Math.round(frame.getBoundingClientRect().width));
    expect(source.textContent).toContain('export const x = 1;');
    expect(source.getBoundingClientRect().width).toBeGreaterThan(800);
    const frameRect = frame.getBoundingClientRect();
    const sourceRect = source.getBoundingClientRect();
    expect(Math.abs(
      (sourceRect.left - frameRect.left) - (frameRect.right - sourceRect.right),
    )).toBeLessThanOrEqual(1);
    expect(document.activeElement).toBe(layer);
  });

  it('returns to the Report on Escape', () => {
    const onClose = vi.fn();
    render(<div style={{ position: 'relative', blockSize: 400 }}>
      <WorkspaceFileOverlay
        path="README.md"
        files={files('README.md', '# README')}
        wide={false}
        onClose={onClose}
      />
    </div>);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps source within a compact viewport', async () => {
    await browserPage.viewport(500, 700);
    render(<div style={{ position: 'relative', inlineSize: 460, blockSize: 600 }}>
      <WorkspaceFileOverlay
        path="src/main.ts"
        files={files('src/main.ts', 'const compact = true;')}
        wide
        onClose={vi.fn()}
      />
    </div>);

    await waitFor(() => {
      expect(document.querySelector('[data-nc-workspace-file-source]')).not.toBeNull();
    });
    const layer = document.querySelector<HTMLElement>('[data-nc-workspace-file-overlay]')!;
    expect(layer.scrollWidth).toBeLessThanOrEqual(layer.clientWidth);
  });
});

it('shares filename highlighting and original copying in the standalone file reader', async () => {
  const original = 'fn main() {}\r\n';
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const close = vi.fn();
  render(<div style={{ position: 'relative', inlineSize: 900, blockSize: 600 }}>
    <WorkspaceFileOverlay path="src/main.rs" files={files('src/main.rs', original)} wide onClose={close} />
  </div>);
  const content = await screen.findByRole('textbox', { name: 'Code' });
  const view = EditorView.findFromDOM(content);
  if (view === null) throw new Error('Standalone code view missing');
  await waitFor(() => { expect(view.state.facet(language)?.name).toBe('rust'); });
  screen.getByRole('button', { name: 'Copy file contents' }).click();
  expect(write).toHaveBeenCalledExactlyOnceWith(original);
  content.focus();
  content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(close).toHaveBeenCalledOnce();
});

it('opens workspace HTML in the file viewer sandbox and can show its source', async () => {
  render(<WorkspaceFileOverlay path="report.html" files={files('report.html', '<p>Example page</p>')}
    wide onClose={vi.fn()} />);
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const frame = await waitFor(() => {
    const iframe = document.querySelector('iframe[title="report.html"]');
    expect(iframe).not.toBeNull();
    return iframe!;
  });
  expect(frame.getAttribute('src')).toBe('/raw?path=report.html');
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
  screen.getByRole('button', { name: 'Copy file contents' }).click();
  expect(write).toHaveBeenCalledExactlyOnceWith('<p>Example page</p>');
  screen.getByRole('button', { name: /^Source$/ }).click();
  expect(await screen.findByRole('textbox', { name: 'Code' })).toBeTruthy();
  expect(document.querySelector('iframe[title="report.html"]')).toBeNull();
});
