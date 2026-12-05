// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../../../core/domain/failure-class.ts';
import type { WorkspaceFilePort } from '../../../../core/domain/fs.ts';
import { useFileResource } from './public.tsx';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Probe({ path, files, onOpened, live = false, resolveImagePath = false }: {
  path: string;
  files: WorkspaceFilePort;
  onOpened?: (path: string) => void;
  live?: boolean;
  resolveImagePath?: boolean;
}) {
  const resource = useFileResource(path, files, { onOpened, live, resolveImagePath, renderPage: true });
  if (resource.kind === 'image') return <img alt={path} src={resource.url} onError={resource.onError} onLoad={resource.onLoad} />;
  if (resource.kind === 'pdf') return <button data-url={resource.url} data-download={resource.downloadUrl}
    onClick={resource.onLoad}>PDF</button>;
  if (resource.kind === 'binary') return <a href={resource.downloadUrl} download>Binary</a>;
  return <div data-url={resource.kind === 'html' ? resource.url : undefined} data-kind={resource.kind} data-format={resource.kind === 'loaded' ? resource.format : ''}>
    {resource.kind === 'loaded' ? resource.text : resource.kind}
  </div>;
}

describe('useFileResource', () => {
  it('classifies and loads Markdown through the injected workspace port', async () => {
    const readFile = vi.fn(() => Promise.resolve({
      path: 'docs/guide.md', size: 7, text: '# Guide', truncated: false,
    }));
    const onOpened = vi.fn();
    render(<Probe
      path="docs/guide.md"
      files={{ readFile, rawUrl: (path) => `/raw/${path}` }}
      onOpened={onOpened}
    />);

    const loaded = await screen.findByText('# Guide');
    expect(loaded.dataset.format).toBe('markdown');
    expect(readFile).toHaveBeenCalledWith('docs/guide.md');
    expect(onOpened).toHaveBeenCalledWith('docs/guide.md');
  });

  it('subscribes only when the viewer opts in to live refresh', () => {
    const stop = vi.fn();
    const watch = vi.fn(() => stop);
    const files = { readFile: vi.fn(), rawUrl: () => '/raw', watch };
    const viewer = render(<Probe path="a.png" files={files} />);
    expect(watch).not.toHaveBeenCalled();

    viewer.rerender(<Probe path="a.png" files={files} live />);
    expect(watch).toHaveBeenCalledExactlyOnceWith('a.png', expect.any(Function));
    viewer.unmount();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('keeps loaded text through a transient error and recovers from deletion on the same watch', async () => {
    const readFile = vi.fn<WorkspaceFilePort['readFile']>()
      .mockResolvedValueOnce({ path: 'a.txt', size: 5, text: 'first', truncated: false })
      .mockRejectedValueOnce(new ApiError({ kind: 'http', status: 500, code: 'internal_error', message: 'unavailable' }))
      .mockRejectedValueOnce(new ApiError({ kind: 'http', status: 404, code: 'path_not_found', message: 'deleted' }))
      .mockResolvedValueOnce({ path: 'a.txt', size: 8, text: 'restored', truncated: false });
    let changed = () => {};
    const watch = vi.fn<NonNullable<WorkspaceFilePort['watch']>>((_, onChange) => {
      changed = onChange;
      return () => {};
    });
    render(<Probe path="a.txt" live files={{ readFile, rawUrl: () => '/raw', watch }} />);
    await screen.findByText('first');

    await act(() => Promise.resolve().then(changed));
    expect(screen.getByText('first')).toBeTruthy();
    await act(() => Promise.resolve().then(changed));
    expect(screen.getByText('error')).toBeTruthy();
    await act(() => Promise.resolve().then(changed));
    expect(screen.getByText('restored')).toBeTruthy();
    expect(watch).toHaveBeenCalledOnce();
  });

  it('keeps the current text visible and coalesces invalidations into one follow-up read', async () => {
    const readFile = vi.fn<WorkspaceFilePort['readFile']>()
      .mockResolvedValueOnce({ path: 'a.txt', size: 1, text: 'first', truncated: false });
    let changed = () => {};
    let complete!: (value: Awaited<ReturnType<WorkspaceFilePort['readFile']>>) => void;
    readFile.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    readFile.mockResolvedValueOnce({ path: 'a.txt', size: 1, text: 'latest', truncated: false });
    render(<Probe path="a.txt" live files={{
      readFile,
      rawUrl: () => '/raw',
      watch: (_, onChange) => { changed = onChange; return () => {}; },
    }} />);
    const content = await screen.findByText('first');

    act(() => { changed(); changed(); changed(); });
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('loading')).toBeNull();
    expect(screen.getByText('first')).toBe(content);

    await act(() => Promise.resolve().then(() => complete({ path: 'a.txt', size: 1, text: 'intermediate', truncated: false })));
    expect(readFile).toHaveBeenCalledTimes(3);
    expect(screen.getByText('latest')).toBe(content);
  });

  it('keeps displaying the old image until the new source decodes', async () => {
    const decode = vi.fn<() => Promise<void>>();
    const preloadUrls: string[] = [];
    class OffscreenImage {
      set src(url: string) { preloadUrls.push(url); }
      decode = decode;
    }
    vi.stubGlobal('Image', OffscreenImage);
    const readFile = vi.fn<WorkspaceFilePort['readFile']>();
    let changed = () => {};
    let finish!: () => void;
    decode.mockRejectedValueOnce(new Error('partial image'))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<Probe path="a.png" live files={{
      readFile,
      rawUrl: () => '/raw?path=a.png',
      watch: (_, onChange) => { changed = onChange; return () => {}; },
    }} />);
    const image = screen.getByRole('img');

    await act(() => Promise.resolve().then(() => changed()));
    expect(image.getAttribute('src')).toBe('/raw?path=a.png');
    expect(screen.getByRole('img')).toBe(image);
    act(() => changed());
    expect(preloadUrls).toEqual(['/raw?path=a.png&v=1', '/raw?path=a.png&v=2']);
    expect(image.getAttribute('src')).toBe('/raw?path=a.png');

    await act(() => Promise.resolve().then(() => finish()));
    expect(screen.getByRole('img')).toBe(image);
    expect(image.getAttribute('src')).toBe('/raw?path=a.png&v=2');
    expect(readFile).not.toHaveBeenCalled();
  });

  it('loads and refreshes a home-relative image using the resolved path', async () => {
    const path = '~/image.png';
    const resolvedPath = '/home/owner/image.png';
    const readFile = vi.fn<WorkspaceFilePort['readFile']>()
      .mockResolvedValue({ path: resolvedPath, text: '', size: 0, truncated: false });
    const rawUrl = vi.fn((path: string) => `/raw?path=${encodeURIComponent(path)}`);
    const decode = vi.fn(() => Promise.resolve());
    vi.stubGlobal('Image', class { src = ''; decode = decode; });
    let changed = () => {};
    const watch = vi.fn<NonNullable<WorkspaceFilePort['watch']>>((_, onChange) => {
      changed = onChange;
      return () => {};
    });
    render(<Probe path={path} live resolveImagePath files={{ readFile, rawUrl, watch }} />);

    const image = await screen.findByRole('img');
    const url = `/raw?path=${encodeURIComponent(resolvedPath)}`;
    expect(image.getAttribute('src')).toBe(url);
    expect(readFile).toHaveBeenCalledExactlyOnceWith(path);
    expect(watch).toHaveBeenCalledExactlyOnceWith(path, expect.any(Function));
    await act(() => Promise.resolve().then(changed));
    expect(decode).toHaveBeenCalledOnce();
    expect(screen.getByRole('img').getAttribute('src')).toBe(`${url}&v=1`);
    expect(rawUrl.mock.calls).toEqual([[resolvedPath], [resolvedPath]]);
  });

  it('updates the iframe URL only when the page text changes', async () => {
    const readFile = vi.fn<WorkspaceFilePort['readFile']>()
      .mockResolvedValue({ path: 'a.html', size: 8, text: '<p>a</p>', truncated: false });
    let changed = () => {};
    render(<Probe path="a.html" live files={{
      readFile,
      rawUrl: () => '/raw?path=a.html',
      watch: (_, onChange) => { changed = onChange; return () => {}; },
    }} />);
    const page = await screen.findByText('html');
    await act(() => Promise.resolve().then(() => changed()));
    expect(page.dataset.url).toBe('/raw?path=a.html');

    readFile.mockResolvedValue({ path: 'a.html', size: 8, text: '<p>b</p>', truncated: false });
    await act(() => Promise.resolve().then(() => changed()));
    expect(screen.getByText('html')).toBe(page);
    expect(page.dataset.url).toBe('/raw?path=a.html&v=1');
  });

  it('resolves the PDF path, opens it on successful load, and refreshes only its URL', async () => {
    const path = '~/guide.PDF';
    const resolvedPath = '/home/owner/guide.PDF';
    const onOpened = vi.fn();
    const readFile = vi.fn<WorkspaceFilePort['readFile']>().mockResolvedValue({
      path: resolvedPath, size: 8, text: '%PDF-1.7', truncated: false,
    });
    const rawUrl = (path: string) => `/raw?path=${encodeURIComponent(path)}`;
    let changed = () => {};
    render(<Probe path={path} live onOpened={onOpened} files={{
      readFile, rawUrl, downloadUrl: path => `${rawUrl(path)}&download=true`,
      watch: (_, onChange) => { changed = onChange; return () => {}; },
    }} />);

    const pdf = await screen.findByRole('button', { name: 'PDF' });
    expect(pdf.dataset.url).toBe(rawUrl(resolvedPath));
    expect(pdf.dataset.download).toBe(`${rawUrl(resolvedPath)}&download=true`);
    expect(onOpened).not.toHaveBeenCalled();
    act(() => pdf.click());
    await act(() => Promise.resolve().then(changed));
    expect(screen.getByRole('button', { name: 'PDF' })).toBe(pdf);
    expect(pdf.dataset.url).toBe(`${rawUrl(resolvedPath)}&v=1`);
    await act(() => Promise.resolve().then(changed));
    expect(pdf.dataset.url).toBe(`${rawUrl(resolvedPath)}&v=2`);
    act(() => pdf.click());
    expect(readFile).toHaveBeenCalledExactlyOnceWith(path);
    expect(onOpened).toHaveBeenCalledExactlyOnceWith(resolvedPath);
  });

  it('classifies a binary result before trying to show it as source or an HTML page', async () => {
    render(<Probe path="package.html" files={{
      readFile: () => Promise.resolve({ path: 'docs/package.html', size: 0, text: '', truncated: false, isBinary: true }),
      rawUrl: path => `/raw/${path}`,
    }} />);
    const binary = await screen.findByRole('link', { name: 'Binary' });
    expect(binary.getAttribute('href')).toBe('/raw/docs/package.html');
  });

  it('does not let a stale read replace the new path', async () => {
    let resolveFirst!: (value: { path: string; size: number; text: string; truncated: boolean }) => void;
    const readFile = vi.fn((path: string) => path === 'a.txt'
      ? new Promise<ReturnType<WorkspaceFilePort['readFile']> extends Promise<infer Value> ? Value : never>(
          (resolve) => { resolveFirst = resolve; },
        )
      : Promise.resolve({ path, size: 1, text: 'second', truncated: false }));
    const files = { readFile, rawUrl: (path: string) => `/raw/${path}` };
    const view = render(<Probe path="a.txt" files={files} />);
    view.rerender(<Probe path="b.txt" files={files} />);
    expect(await screen.findByText('second')).toBeTruthy();

    resolveFirst({ path: 'a.txt', size: 1, text: 'first', truncated: false });
    await waitFor(() => { expect(screen.queryByText('first')).toBeNull(); });
  });

  it('reads a page first and hands it to a frame only once the read succeeds', async () => {
    const readFile = vi.fn(() => Promise.resolve({ path: 'docs/a.html', size: 6, text: '<p>a</p>', truncated: false }));
    const rawUrl = vi.fn((path: string) => `/raw/${path}`);
    const onOpened = vi.fn();
    render(<Probe path="docs/A.HTM" files={{ readFile, rawUrl }} onOpened={onOpened} />);
    expect((await screen.findByText('html')).dataset.kind).toBe('html');
    expect(readFile).toHaveBeenCalledWith('docs/A.HTM');
    expect(rawUrl).toHaveBeenCalledExactlyOnceWith('docs/a.html');
    expect(onOpened).toHaveBeenCalledWith('docs/a.html');
  });

  it('keeps a page over the read cap as truncated source, never a frame', async () => {
    const readFile = vi.fn(() => Promise.resolve({ path: 'big.html', size: 3e6, text: '<p>', truncated: true }));
    render(<Probe path="big.html" files={{ readFile, rawUrl: (path) => `/raw/${path}` }} />);
    const loaded = await screen.findByText('<p>');
    expect(loaded.dataset.kind).toBe('loaded');
    expect(loaded.dataset.format).toBe('source');
  });
});
