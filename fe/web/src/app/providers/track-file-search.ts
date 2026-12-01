import { queryOptions } from '@tanstack/react-query';

import type { WorkspaceFileSearchResultDto } from '../../../../core/api/generated/wire.ts';
import type { ApiAbortSignal, ApiOperation, ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { searchDraftWorkspaceFilesOperation, searchTrackWorkspaceFilesOperation } from '../../../../core/domain/fs.ts';
import { createQuickOpenFileIndex } from '../../../../core/domain/quick-open.ts';
import { runOperation } from './query-operation.ts';

export const trackFileLookupStaleTime = 15_000;

type WorkspaceFileSearch = Readonly<{
  key: readonly string[];
  sharedWithQuickOpen: boolean;
  operation: (term: string, signal: ApiAbortSignal, limit: number) => ApiOperation<WorkspaceFileSearchResultDto>;
}>;

type DraftWorkspaceSelection = Parameters<typeof searchDraftWorkspaceFilesOperation>[0];

export function trackWorkspaceFileSearch(trackId: string): WorkspaceFileSearch {
  return { key: ['track', trackId], sharedWithQuickOpen: true, operation: (term, signal, limit) =>
    searchTrackWorkspaceFilesOperation(trackId, term, signal, limit) };
}

export function draftWorkspaceFileSearch(selection: DraftWorkspaceSelection): WorkspaceFileSearch {
  const { areaId, targetId, cwd, workspaceOptionId } = selection;
  return { key: ['draft', areaId, targetId, cwd, workspaceOptionId], sharedWithQuickOpen: false, operation: (term, signal, limit) =>
    searchDraftWorkspaceFilesOperation(selection, term, signal, limit) };
}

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

export function workspaceFileIndexQueryOptions(
  transport: ApiTransportPort, unauthorized: UnauthorizedChannel, search: WorkspaceFileSearch,
) {
  return queryOptions({
    queryKey: ['workspace-file-index', ...search.key],
    queryFn: async ({ signal }) => {
      const { paths, truncated } = await runOperation(transport,
        search.operation('', signal, 20_000), unauthorized);
      return { files: createQuickOpenFileIndex(paths), truncated };
    },
    // Try the transport while offline so mentions settle, then refetch Quick Open on reconnect.
    networkMode: 'offlineFirst',
    staleTime: trackFileLookupStaleTime,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function workspaceFileSupplementQueryOptions(
  transport: ApiTransportPort, unauthorized: UnauthorizedChannel, search: WorkspaceFileSearch, term: string, debounce = true,
) {
  return queryOptions({
    queryKey: ['workspace-file-search', ...search.key, term],
    queryFn: async ({ signal }) => {
      if (debounce) await waitForFileSearchPause(signal);
      const { paths } = await runOperation(transport,
        search.operation(term, signal, 200), unauthorized);
      return createQuickOpenFileIndex(paths);
    },
    networkMode: 'offlineFirst',
    staleTime: trackFileLookupStaleTime,
    refetchOnWindowFocus: false,
    retry: false,
  });
}
