import { useEffect, useRef } from 'react';

import type { ApiFailure } from '../../../../core/api/types.ts';
import type { WorkspaceFilePort } from '../../../../core/domain/fs.ts';
import { readFailureOf } from '../../../../core/domain/read-failure.ts';
import { useState } from '../../ui/state/public.ts';
import { isHtmlPath, isImagePath, isMarkdownPath, isPdfPath } from './file-kind.ts';
import type { FileReadResource } from './read-error.tsx';
import { createRevalidation } from './revalidate.ts';

type FileLocation = Readonly<{ requestPath: string; path: string }>;

type ResourceState =
  | Readonly<{ kind: 'loading' }>
  | (FileLocation & Readonly<{ kind: 'loaded'; text: string; truncated: boolean; format: 'markdown' | 'source' }>)
  | (FileLocation & Readonly<{ kind: 'image'; url: string }>)
  | (FileLocation & Readonly<{
    kind: 'pdf'; url: string; downloadUrl: string; ready: boolean; onLoad: () => void;
    onError: (reason: 'password' | 'failed') => void;
  }>)
  | (FileLocation & Readonly<{ kind: 'binary'; downloadUrl: string }>)
  /* A page read whole as text (the source view) and served to a frame from `url`. A page over the
     read cap is `loaded` source instead: the raw route refuses it. */
  | (FileLocation & Readonly<{ kind: 'html'; url: string; text: string }>)
  | (FileLocation & Readonly<{ kind: 'error'; failure: ApiFailure | null; resource: FileReadResource }>);

export type FileResource =
  | Exclude<ResourceState, { kind: 'image' | 'error' }>
  | (Extract<ResourceState, { kind: 'error' }> & Readonly<{ retry: () => void }>)
  | (Extract<ResourceState, { kind: 'image' }> & Readonly<{ onLoad: () => void; onError: () => void }>);

function versionedUrl(url: string, revision: number): string {
  return `${url}${url.includes('?') ? '&' : '?'}v=${revision}`;
}

function preloadImage(url: string): Promise<void> {
  const image = new Image();
  if (typeof image.decode === 'function') {
    image.src = url;
    return image.decode();
  }
  return new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = reject;
    image.src = url;
  });
}

export function useFileResource(
  path: string,
  files: WorkspaceFilePort,
  { renderPage = false, live = false, onOpened, resolveImagePath = false }: Readonly<{
    renderPage?: boolean;
    live?: boolean;
    onOpened?: (path: string) => void;
    resolveImagePath?: boolean;
  }> = {},
): FileResource {
  const onOpenedRef = useRef(onOpened);
  onOpenedRef.current = onOpened;
  const [retryKey, setRetryKey] = useState(0);
  const [state, setState] = useState<ResourceState>({ kind: 'loading' });

  useEffect(() => {
    const isImage = isImagePath(path);
    const isPdf = isPdfPath(path);
    const isPage = renderPage && isHtmlPath(path);
    let revision = 0;
    let current: ResourceState = isImage && !resolveImagePath
      ? { kind: 'image', requestPath: path, path, url: files.rawUrl(path) }
      : { kind: 'loading' };
    const publish = (next: ResourceState) => { current = next; setState(next); };
    setState(current);

    const read = createRevalidation(async isCurrent => {
      if (current.kind === 'pdf') {
        publish({ ...current, url: versionedUrl(files.rawUrl(current.path), ++revision) });
        return;
      }
      if (current.kind === 'image') {
        const image = current;
        const url = versionedUrl(files.rawUrl(image.path), ++revision);
        try {
          await preloadImage(url);
          if (isCurrent()) publish({ ...image, url });
        } catch {
          // A file can still be mid-write. The displayed image remains usable.
        }
        return;
      }

      try {
        const { path: resolvedPath, text, truncated, isBinary } = await files.readFile(path);
        if (!isCurrent()) return;
        const location = { requestPath: path, path: resolvedPath };
        const opened = current.kind === 'loading' || current.kind === 'error';
        if (isImage) {
          publish({ ...location, kind: 'image', url: files.rawUrl(resolvedPath) });
          return;
        }
        if (isPdf) {
          let didOpen = false;
          publish({ ...location, kind: 'pdf', url: files.rawUrl(resolvedPath),
            downloadUrl: files.downloadUrl?.(resolvedPath) ?? files.rawUrl(resolvedPath),
            ready: false,
            onLoad: () => {
              if (didOpen || !isCurrent() || current.kind !== 'pdf') return;
              didOpen = true;
              publish({ ...current, ready: true });
              onOpenedRef.current?.(resolvedPath);
            },
            onError: reason => {
              if (reason === 'failed' && !didOpen && isCurrent()) {
                publish({ ...location, kind: 'error', failure: null, resource: 'pdf' });
              }
            },
          });
          return;
        }
        if (isBinary) {
          publish({ ...location, kind: 'binary', downloadUrl: files.downloadUrl?.(resolvedPath) ?? files.rawUrl(resolvedPath) });
        } else if (isPage && !truncated) {
          if (current.kind === 'html' && current.path === resolvedPath && current.text === text) return;
          const rawUrl = files.rawUrl(resolvedPath);
          const url = opened ? rawUrl : versionedUrl(rawUrl, ++revision);
          publish({ ...location, kind: 'html', url, text });
        } else {
          if (current.kind === 'loaded' && current.path === resolvedPath && current.text === text && current.truncated === truncated) return;
          publish({ ...location, kind: 'loaded', text, truncated, format: isMarkdownPath(path) ? 'markdown' : 'source' });
        }
        if (opened) onOpenedRef.current?.(resolvedPath);
      } catch (error: unknown) {
        if (!isCurrent()) return;
        const failure = readFailureOf(error);
        if (current.kind === 'loading' || current.kind === 'error' || (failure?.kind === 'http' && failure.status === 404)) {
          publish({ kind: 'error', requestPath: path, path, failure, resource: isImage ? 'image' : isPdf ? 'pdf' : 'file' });
        }
      }
    });

    if (current.kind === 'loading') read.refresh();
    const unsubscribe = live ? files.watch?.(path, read.refresh) : undefined;
    return () => { read.dispose(); unsubscribe?.(); };
  }, [files, live, path, renderPage, resolveImagePath, retryKey]);

  if (state.kind === 'loading') return state;
  if (state.requestPath !== path) return { kind: 'loading' };
  if (state.kind === 'error') return { ...state, retry: () => setRetryKey(value => value + 1) };
  if (state.kind !== 'image') return state;
  return {
    ...state,
    onLoad: () => { onOpenedRef.current?.(state.path); },
    onError: () => {
      setState(current => current === state ? { kind: 'error', requestPath: state.requestPath, path: state.path, failure: null, resource: 'image' } : current);
    },
  };
}
