// The `ListDirectory` port the directory browser takes as a prop, bound to the real transport; the
// composition layer is the one place that may hold both the operation and the browser's path-joining rule.

import type { QueryClient } from '@tanstack/react-query';

import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import {
  listDirectoryOperation, readTrackWorkspaceFileOperation, toDirectoryListing,
  trackWorkspaceRawFileUrl, trackWorkspaceFileWatchUrl, type WorkspaceFilePort,
} from '../../../../core/domain/fs.ts';
import { readErrorText } from '../../../../core/domain/read-failure.ts';
import { DIRECTORY_LIST_FAILED,joinDirectoryPath,type ListDirectory } from '../../ui/directory-browser/public.tsx';
import { watchTrackFiles } from './file-watch.ts';
import { runOperation } from './query-operation.ts';

/**
 * `joinDirectoryPath` is passed in: the directory browser owns how a listing's rows are addressed, and the decoder must
 * agree. A failed listing rejects with the sentence the shared read rule gives it, which is what the browser shows.
 */
export function createDirectoryLister(
  transport: ApiTransportPort,
  unauthorized: UnauthorizedChannel,
  targetId?: string,
): ListDirectory {
  return async (path) => toDirectoryListing(
    await runOperation(transport, listDirectoryOperation(path, { targetId }), unauthorized).catch((error: unknown) => {
      throw new Error(readErrorText(error, DIRECTORY_LIST_FAILED), { cause: error });
    }),
    joinDirectoryPath,
  );
}

/** Bind reads to the Track execution environment. */
export function createTrackWorkspaceFilesPort(
  transport: ApiTransportPort,
  unauthorized: UnauthorizedChannel,
  trackId: string,
  client: QueryClient,
): WorkspaceFilePort {
  return Object.freeze({
    readFile: (path, options) => runOperation(
      transport,
      readTrackWorkspaceFileOperation(trackId, path, options),
      unauthorized,
    ),
    rawUrl: (path) => trackWorkspaceRawFileUrl(trackId, path),
    downloadUrl: (path) => trackWorkspaceRawFileUrl(trackId, path, { download: true }),
    watch: (path, onChange) => watchTrackFiles(client, trackId, onChange, trackWorkspaceFileWatchUrl(trackId, path)),
  });
}
