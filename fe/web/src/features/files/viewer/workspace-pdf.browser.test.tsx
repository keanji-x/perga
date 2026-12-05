import '../../../styles/entry.css';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { page as browserPage } from 'vitest/browser';
import { afterEach, expect, it, vi } from 'vitest';

import type { WorkspaceFilePort } from '../../../../../core/domain/fs.ts';
import { pdfFixture } from '../../../../../tools/vitest/pdf-fixture.ts';
import { WorkspaceFileOverlay } from './public.tsx';

afterEach(() => { cleanup(); window.getSelection()?.removeAllRanges(); vi.restoreAllMocks(); });

const path = 'docs/guide.PDF';

function filePort(url: string): WorkspaceFilePort {
  return {
    readFile: () => Promise.resolve({ path, text: '', size: 0, truncated: false, isBinary: true }),
    rawUrl: () => url,
    downloadUrl: () => '/files/raw?path=guide.PDF&download=true',
  };
}

function selectText(element: HTMLElement) {
  const range = document.createRange();
  range.selectNodeContents(element);
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
  expect(range.getBoundingClientRect().width).toBeGreaterThan(0);
  fireEvent.mouseUp(element);
}

it('renders and quotes selectable PDF text with page metadata and layer-aware Escape', async () => {
  await browserPage.viewport(1100, 800);
  const url = URL.createObjectURL(new Blob([pdfFixture(['This text is quotable.'])], { type: 'application/pdf' }));
  const onQuoteSelection = vi.fn();
  const onOpened = vi.fn();
  const onClose = vi.fn();
  const view = render(<div style={{ position: 'relative', inlineSize: 'min(100%, 900px)', blockSize: 650 }}>
    <WorkspaceFileOverlay wide path="guide.PDF" files={filePort(url)}
      onClose={onClose} onOpened={onOpened} onQuoteSelection={onQuoteSelection} />
  </div>);
  try {
    const text = await screen.findByText('This text is quotable.', {}, { timeout: 5000 });
    const canvas = screen.getByRole('img', { name: 'PDF page 1' });
    expect(canvas).toBeInstanceOf(HTMLCanvasElement);
    expect(await screen.findByRole('textbox', { name: 'Page number' })).toHaveProperty('value', '1');
    expect(screen.getByRole('link', { name: 'Open PDF in new tab' }).getAttribute('href')).toBe(url);
    expect(screen.getByRole('link', { name: 'Download PDF' }).getAttribute('href')).toContain('&download=true');
    expect(onOpened).toHaveBeenCalledExactlyOnceWith(path);

    selectText(text);
    expect(await screen.findByRole('button', { name: 'Comment p.1' })).toBeTruthy();
    const region = screen.getByRole('region', { name: path });
    fireEvent.keyDown(region, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: /^Comment/ })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    selectText(text);
    fireEvent.click(await screen.findByRole('button', { name: 'Comment p.1' }));
    expect(onQuoteSelection).toHaveBeenCalledExactlyOnceWith({ kind: 'file', path, quote: 'This text is quotable.' });
    expect(screen.queryByRole('button', { name: /^Comment/ })).toBeNull();

    const input = screen.getByRole('textbox', { name: 'Page number' });
    input.focus();
    fireEvent.change(input, { target: { value: '12' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveProperty('value', '1');
    expect(onClose).not.toHaveBeenCalled();
    region.focus();
    fireEvent.keyDown(region, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    view.unmount();
    URL.revokeObjectURL(url);
  }
});

it('keeps zoom and the current page through a failed watch refresh and a successful replacement', async () => {
  await browserPage.viewport(1100, 800);
  const endpoint = '/fixtures/workspace-guide.pdf';
  const original = pdfFixture(Array.from({ length: 8 }, (_, index) => `Original page ${index + 1}`));
  const updated = pdfFixture(Array.from({ length: 3 }, (_, index) => `Updated page ${index + 1}`));
  const fetch = window.fetch.bind(window);
  const releaseFailedRequest = vi.fn();
  vi.spyOn(window, 'fetch').mockImplementation((request, options) => {
    const address = typeof request === 'string' ? request : request instanceof URL ? request.href : request.url;
    const url = new URL(address, window.location.href);
    if (url.pathname !== endpoint) return fetch(request, options);
    const revision = url.searchParams.get('v');
    if (revision === '1') {
      options?.signal?.addEventListener('abort', releaseFailedRequest, { once: true });
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    return Promise.resolve(new Response(
      revision === '2' ? updated : original, { headers: { 'Content-Type': 'application/pdf' } },
    ));
  });
  let changed = () => {};
  const files = { ...filePort(endpoint), watch: (_: string, callback: () => void) => { changed = callback; return () => {}; } };
  render(<div style={{ position: 'relative', inlineSize: 'min(100%, 900px)', blockSize: 650 }}>
    <WorkspaceFileOverlay wide path={path} files={files} onClose={vi.fn()} />
  </div>);

  const page1 = await screen.findByRole<HTMLCanvasElement>('img', { name: 'PDF page 1' });
  const initialWidth = page1.width;
  expect(screen.queryByRole('img', { name: 'PDF page 8' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
  await waitFor(() => {
    expect(screen.getByRole<HTMLCanvasElement>('img', { name: 'PDF page 1' }).width).toBeGreaterThan(initialWidth);
  });
  const input = screen.getByRole('textbox', { name: 'Page number' });
  fireEvent.change(input, { target: { value: '5' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await screen.findByText('Original page 5');
  expect(input).toHaveProperty('value', '5');
  await waitFor(() => { expect(screen.queryByRole('img', { name: 'PDF page 1' })).toBeNull(); });

  act(() => changed());
  await waitFor(() => { expect(releaseFailedRequest).toHaveBeenCalledOnce(); });
  expect(screen.getByText('Original page 5')).toBeTruthy();
  expect(input).toHaveProperty('value', '5');

  act(() => changed());
  await screen.findByText('Updated page 3');
  expect(input).toHaveProperty('value', '3');
  expect(screen.getByRole('button', { name: 'Fit width' }).textContent).toBe('125%');
  expect(screen.queryByText('Original page 5')).toBeNull();
});

it('keeps a penultimate-page jump when the viewport clamps the scroll position at 50% zoom', async () => {
  await browserPage.viewport(1100, 800);
  const url = URL.createObjectURL(new Blob([pdfFixture(['First page', 'Second page', 'Last page'])], { type: 'application/pdf' }));
  const view = render(<div style={{ position: 'relative', inlineSize: 420, blockSize: 650 }}>
    <WorkspaceFileOverlay wide path={path} files={filePort(url)} onClose={vi.fn()} />
  </div>);
  try {
    await screen.findByRole('img', { name: 'PDF page 1' }, { timeout: 5000 });
    const zoomOut = screen.getByRole('button', { name: 'Zoom out' });
    fireEvent.click(zoomOut);
    fireEvent.click(zoomOut);
    expect(screen.getByRole('button', { name: 'Fit width' }).textContent).toBe('50%');

    const input = screen.getByRole('textbox', { name: 'Page number' });
    const region = screen.getByRole('region', { name: path });
    const bottom = region.scrollHeight - region.clientHeight;
    const secondPage = region.querySelector<HTMLElement>('[data-nc-pdf-sheet="2"]')!;
    expect(bottom).toBeGreaterThan(region.scrollTop);
    expect(bottom).toBeLessThan(secondPage.offsetTop);

    fireEvent.change(input, { target: { value: '2' } });
    await act(async () => {
      const scrolled = new Promise<void>(resolve => region.addEventListener('scroll', () => resolve(), { once: true }));
      fireEvent.keyDown(input, { key: 'Enter' });
      await scrolled;
    });
    expect(region.scrollTop).toBe(bottom);
    expect(input).toHaveProperty('value', '2');

    fireEvent.scroll(region, { target: { scrollTop: 0 } });
    fireEvent.scroll(region, { target: { scrollTop: bottom } });
    expect(input).toHaveProperty('value', '3');
  } finally {
    view.unmount();
    URL.revokeObjectURL(url);
  }
});
