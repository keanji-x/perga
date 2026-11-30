import { queryOptions } from '@tanstack/react-query';

import type { ApiAbortSignal, ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { searchTrackWorkspaceFilesOperation } from '../../../../core/domain/fs.ts';
import { createQuickOpenFileIndex } from '../../../../core/domain/quick-open.ts';
import { runOperation } from './query-operation.ts';

export const trackFileLookupStaleTime = 15_000;

export function waitForFileSearchPause(signal: ApiAbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException('File search was aborted.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 140);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

export function trackFileIndexQueryOptions(transport: ApiTransportPort, unauthorized: UnauthorizedChannel, trackId: string) {
  return queryOptions({
    queryKey: ['track-file-index', trackId],
    queryFn: async ({ signal }) => {
      const { paths, truncated } = await runOperation(transport,
        searchTrackWorkspaceFilesOperation(trackId, '', signal, 20_000), unauthorized);
      return { files: createQuickOpenFileIndex(paths), truncated };
    },
    // Try the transport while offline so mentions settle, then refetch Quick Open on reconnect.
    networkMode: 'offlineFirst',
    staleTime: trackFileLookupStaleTime,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function trackFileSupplementQueryOptions(
  transport: ApiTransportPort, unauthorized: UnauthorizedChannel, trackId: string, term: string, debounce = true,
) {
  return queryOptions({
    queryKey: ['track-file-search', trackId, term],
    queryFn: async ({ signal }) => {
      if (debounce) await waitForFileSearchPause(signal);
      const { paths } = await runOperation(transport,
        searchTrackWorkspaceFilesOperation(trackId, term, signal, 200), unauthorized);
      return createQuickOpenFileIndex(paths);
    },
    networkMode: 'offlineFirst',
    staleTime: trackFileLookupStaleTime,
    refetchOnWindowFocus: false,
    retry: false,
  });
}
