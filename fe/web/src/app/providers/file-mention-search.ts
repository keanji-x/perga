import { QueryObserver, useQueryClient, type FetchQueryOptions, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { useMemo } from 'react';

import type { ApiAbortSignal, ApiOperation, ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { listDirectoryOperation, listTrackWorkspaceDirectoryOperation, type DirectoryListingWire } from '../../../../core/domain/fs.ts';
import type { MentionSearch, MentionSuggestion } from '../../../../core/domain/mentions.ts';
import { createQuickOpenFileIndex, quickOpenDirectoryEntries, quickOpenFileEntries, quickOpenQuery, type QuickOpenEntry } from '../../../../core/domain/quick-open.ts';
import { formatFileLine, isAbsoluteFilePath, joinFilePath, type FileLineLocation } from '../../../../core/domain/report-file.ts';
import { runOperation } from './query-operation.ts';
import {
  draftWorkspaceFileSearch, trackFileLookupStaleTime, trackWorkspaceFileSearch, waitForFileSearchPause,
  workspaceFileIndexQueryOptions, workspaceFileSupplementQueryOptions,
} from './track-file-search.ts';

type FileSearchScope = ReturnType<typeof trackWorkspaceFileSearch>;

async function fetchMentionQuery<T, TKey extends QueryKey>(
  client: QueryClient, options: FetchQueryOptions<T, Error, T, TKey>, signal: ApiAbortSignal,
): Promise<T> {
  if (signal.aborted) throw new DOMException('File search was aborted.', 'AbortError');
  // Observe the shared cache entry only for this caller's lifetime. Removing its last
  // observer cancels the transport and lets the next same-key lookup start a fresh read.
  const observer = new QueryObserver(client, { ...options, enabled: false });
  const unsubscribe = observer.subscribe(() => undefined);
  signal.addEventListener('abort', unsubscribe, { once: true });
  try {
    return await client.fetchQuery(options);
  } finally {
    signal.removeEventListener('abort', unsubscribe);
    unsubscribe();
  }
}

function fileMention({ path, name, directory, isDirectory }: QuickOpenEntry, target: FileLineLocation): MentionSuggestion {
  const candidate = { id: `file:${path}`, kind: 'file' as const, label: name, detail: directory || null, chip: name };
  const line = formatFileLine(target);
  const suffix = line === undefined ? '' : ':' + line;
  if (isDirectory) return { ...candidate, insert: `@file:${path}/${suffix}`, continueQuery: true };

  const fence = '`'.repeat(1 + Math.max(0, ...Array.from(path.matchAll(/`+/g), run => run[0].length)));
  const pad = path.startsWith('`') || path.endsWith('`')
    || (path.startsWith(' ') && path.endsWith(' ') && path.trim() !== '') ? ' ' : '';
  return { ...candidate, insert: `${fence}${pad}${path}${pad}${fence}${suffix}` };
}

function fileMentionSearch(
  client: QueryClient, transport: ApiTransportPort, unauthorized: UnauthorizedChannel, search: FileSearchScope | null,
  directoryKey: readonly string[], listDirectory: (directory: string) => ApiOperation<DirectoryListingWire> | null,
): MentionSearch {
  const recent = createQuickOpenFileIndex([]);
  return async (input, signal) => {
    const mode = quickOpenQuery(input);
    if (mode.kind === 'directory') {
      const operation = listDirectory(mode.directory);
      if (operation === null) return [];
      const listing = await fetchMentionQuery(client, {
        queryKey: ['file-mention-directory', ...directoryKey, operation.path],
        queryFn: ({ signal }) => runOperation(transport, { ...operation, signal }, unauthorized),
        networkMode: 'offlineFirst',
        staleTime: trackFileLookupStaleTime,
        retry: false,
      }, signal);
      if (signal.aborted || !isAbsoluteFilePath(listing.path)) return [];
      return quickOpenDirectoryEntries(listing.path, mode.prefix, listing.entries).map(entry => fileMention(entry, mode.target));
    }

    if (search === null) return [];
    // The Track fetch can also be serving Ctrl+P, before its dialog subscribes.
    const fetchIndex = <T, TKey extends QueryKey>(options: FetchQueryOptions<T, Error, T, TKey>) => search.sharedWithQuickOpen
      ? client.fetchQuery(options)
      : fetchMentionQuery(client, options, signal);
    const index = await fetchIndex(workspaceFileIndexQueryOptions(transport, unauthorized, search));
    if (signal.aborted) return [];
    let supplement;
    if (index.truncated && mode.query !== '') {
      await waitForFileSearchPause(signal);
      if (signal.aborted) return [];
      supplement = await fetchIndex(workspaceFileSupplementQueryOptions(transport, unauthorized, search, mode.query, false))
        .catch(() => undefined);
    }
    return signal.aborted ? [] : quickOpenFileEntries(mode.query, recent, index.files, supplement)
      .map(entry => fileMention(entry, mode.target));
  };
}

export function useTrackFileMentionSearch(
  transport: ApiTransportPort, unauthorized: UnauthorizedChannel, trackId: string,
): MentionSearch {
  const client = useQueryClient();
  return useMemo(() => {
    const search = trackWorkspaceFileSearch(trackId);
    return fileMentionSearch(client, transport, unauthorized, search, search.key,
      directory => listTrackWorkspaceDirectoryOperation(trackId, directory, true));
  }, [client, transport, unauthorized, trackId]);
}

export function useDraftFileMentionSearch(
  transport: ApiTransportPort, unauthorized: UnauthorizedChannel,
  { areaId, targetId, cwd, workspaceOptionId }: Readonly<{ areaId: string; targetId: string; cwd: string; workspaceOptionId?: string }>,
): MentionSearch {
  const client = useQueryClient();
  return useMemo(() => {
    const search = cwd === '' || workspaceOptionId === undefined ? null
      : draftWorkspaceFileSearch({ areaId, targetId, cwd, workspaceOptionId });
    return fileMentionSearch(client, transport, unauthorized, search, ['target', targetId], directory => {
      const explicit = isAbsoluteFilePath(directory) || directory === '~' || directory.startsWith('~/');
      if (!explicit && cwd === '') return null;
      // Join without normalizing: the target resolves a symlink before a following '..'.
      return listDirectoryOperation(explicit ? directory : joinFilePath(cwd, directory), { targetId, literal: true });
    });
  }, [client, transport, unauthorized, areaId, targetId, cwd, workspaceOptionId]);
}
