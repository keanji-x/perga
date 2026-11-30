import { isImeKeyEvent } from '../../ui/utils/public.ts';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { useCallback, useDeferredValue, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef } from 'react';

import type { WorkspaceFileOpenRequested } from '../../../../core/api/perga-v1.ts';
import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { listTrackWorkspaceDirectoryOperation, searchTrackWorkspaceFilesOperation } from '../../../../core/domain/fs.ts';
import { createQuickOpenFileIndex, quickOpenDirectoryEntries, quickOpenFileEntries, quickOpenQuery } from '../../../../core/domain/quick-open.ts';
import { isAbsoluteFilePath, joinFilePath, parseFileLine, parseFileOpenInput, type ReportFileLinkTarget } from '../../../../core/domain/report-file.ts';
import { normalizeWorkspaceDisplayPath } from '../../../../core/domain/report-file-layout.ts';
import { FileLayoutNav } from '../../features/files/layout-nav/public.tsx';
import { QuickOpen } from '../../features/files/quick-open/public.tsx';
import { RecentFiles } from '../../features/files/recent-files/public.tsx';
import { WorkspaceFileOverlay } from '../../features/files/viewer/public.tsx';
import { ReportDocument, type ReportDocumentProps } from '../../features/report/document/public.tsx';
import type { TrackPageProps } from '../../features/track/page/public.tsx';
import type { WorkspaceFileViewProps } from '../../systems/fs-viewers/public.tsx';
import { useState } from '../../ui/state/public.ts';
import { useFileOpenRequests } from '../providers/connection-status.tsx';
import { createTrackWorkspaceFilesPort } from '../providers/directory.ts';
import { runOperation } from '../providers/query-operation.ts';
import type { RecentFileHistory } from '../providers/recent-files.ts';
import { useRouteFileBackPath, useRouteFileLine, useRouteFilePath, useTrackFileNavigation, type TrackRouteAlias } from './navigation.ts';
import { useTrackFileView } from './track-view-state.tsx';

const lookupStaleTime = 15_000;

function waitForSearchPause(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException('File search was aborted.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 140);
    signal.addEventListener('abort', abort, { once: true });
  });
}

function TrackQuickOpen({ trackId, transport, unauthorized, recent, initialQuery, onOpen, onClose }: Readonly<{
  trackId: string;
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  recent: readonly string[];
  initialQuery: string;
  onOpen: (target: ReportFileLinkTarget) => void;
  onClose: () => void;
}>) {
  const [input, setInput] = useState(initialQuery);
  const mode = quickOpenQuery(input);
  const directory = mode.kind === 'directory' ? mode.directory : null;
  const term = mode.kind === 'search' ? mode.query : '';
  const deferredTerm = useDeferredValue(term);
  const index = useQuery({
    queryKey: ['track-file-index', trackId],
    queryFn: async ({ signal }) => {
      const { paths, truncated } = await runOperation(transport,
        searchTrackWorkspaceFilesOperation(trackId, '', signal, 20_000), unauthorized);
      return { files: createQuickOpenFileIndex(paths), truncated };
    },
    staleTime: lookupStaleTime,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const needsSupplement = index.data?.truncated === true && deferredTerm !== '';
  const supplement = useQuery({
    queryKey: ['track-file-search', trackId, needsSupplement ? deferredTerm : ''],
    queryFn: async ({ signal }) => {
      await waitForSearchPause(signal);
      return runOperation(transport, searchTrackWorkspaceFilesOperation(trackId, deferredTerm, signal, 200), unauthorized);
    },
    enabled: needsSupplement,
    placeholderData: keepPreviousData,
    staleTime: lookupStaleTime,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const listing = useQuery({
    queryKey: ['track-file-directory', trackId, directory],
    queryFn: async ({ signal }) => ({
      directory: directory!,
      entries: (await runOperation(transport,
        { ...listTrackWorkspaceDirectoryOperation(trackId, directory!), signal }, unauthorized)).entries,
    }),
    enabled: directory !== null,
    placeholderData: keepPreviousData,
    staleTime: lookupStaleTime,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const emptyIndex = useMemo(() => createQuickOpenFileIndex([]), []);
  const workspaceIndex = index.data?.files ?? emptyIndex;
  const recentIndex = useMemo(() => createQuickOpenFileIndex(recent), [recent]);
  const supplementIndex = useMemo(() => supplement.data === undefined ? undefined
    : createQuickOpenFileIndex(supplement.data.paths), [supplement.data]);
  const listingDirectory = listing.data?.directory;
  const directoryEntries = listing.data?.entries;
  const staleDirectory = directory !== null && listingDirectory !== undefined && listingDirectory !== directory;
  const prefix = mode.kind === 'directory' && !staleDirectory ? mode.prefix : '';
  const entries = useMemo(() => {
    if (directory !== null) {
      return listingDirectory === undefined || directoryEntries === undefined ? []
        : quickOpenDirectoryEntries(listingDirectory, prefix, directoryEntries);
    }
    return quickOpenFileEntries(deferredTerm, recentIndex, workspaceIndex, needsSupplement ? supplementIndex : undefined);
  }, [deferredTerm, directory, directoryEntries, listingDirectory, needsSupplement, prefix, recentIndex, supplementIndex, workspaceIndex]);
  const lookup = directory === null ? index : listing;
  const busy = lookup.data === undefined && lookup.isFetching;
  const emptyMessage = (lookup.isError || lookup.isPaused) && lookup.data === undefined
    ? directory === null ? 'Could not search files.' : 'Could not list this folder.'
    : directory === null && term === '' ? 'No workspace files' : 'No matching files';
  return <QuickOpen input={input} onInputChange={setInput} mode={mode} entries={entries} busy={busy}
    staleDirectory={staleDirectory} searchPending={mode.kind === 'search' && term !== deferredTerm}
    emptyMessage={emptyMessage} onOpen={onOpen} onClose={onClose} />;
}

function modalIsOpen() {
  return Array.from(document.querySelectorAll<HTMLElement>(':is([role="dialog"][aria-modal="true"], dialog:modal)'))
    .some(dialog => dialog.getClientRects().length > 0 && dialog.closest('[hidden], [inert], [aria-hidden="true"]') === null);
}

type MarkdownOptions = Pick<ReportDocumentProps, 'linkPreview' | 'onOpenSourceLink' | 'sourceInsertion'>;
type MarkdownContent = Parameters<NonNullable<WorkspaceFileViewProps['renderMarkdown']>>[0];

export function WorkspaceMarkdownDocument({ text, basePath, highlightLines, ...props }: MarkdownContent & MarkdownOptions & Pick<ReportDocumentProps, 'fileRoot' | 'onOpenFileLink'>) {
  const report = useMemo(() => ({ summary: '', body: text, blocks: null }), [text]);
  return <ReportDocument {...props} report={report} empty={null} fileBasePath={basePath} highlightLines={highlightLines} />;
}

export function useTrackFileViewer({ trackId, fileRoot, alias, transport, unauthorized, recentFiles }: Readonly<{
  trackId: string;
  fileRoot: string;
  alias?: TrackRouteAlias;
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  recentFiles: RecentFileHistory;
}>) {
  const client = useQueryClient();
  const files = useMemo(() => createTrackWorkspaceFilesPort(transport, unauthorized, trackId, client),
    [transport, unauthorized, trackId, client]);
  const { openFile, closeFile } = useTrackFileNavigation(alias);
  const path = useRouteFilePath();
  const line = useRouteFileLine();
  const backPath = useRouteFileBackPath(trackId, alias);
  const entryKey = useRouterState({ select: ({ location }) => location.state.__TSR_key
    ?? (location.state.__TSR_index === undefined ? undefined : `index:${location.state.__TSR_index}`) });
  const view = useTrackFileView(trackId, entryKey, path);
  const silent = useRouterState({ select: ({ location }) => location.state.ncFileSilent === true });
  const openRequest = useRouterState({ select: ({ location }) => location.state.ncFileOpenRequest });
  const [resolved, setResolved] = useState<Readonly<{ requested: string; canonical: string }> | null>(null);
  useEffect(() => () => { setResolved(null); }, [path, setResolved]);
  const [recent, setRecent] = useState(() => recentFiles.read(trackId));
  const remember = (file: string) => { setRecent(recentFiles.record(trackId, file)); };
  const canonicalPath = resolved?.requested === path ? resolved.canonical : undefined;
  const returnFocus = useRef<HTMLElement | null>(null);
  const open = useCallback((target: ReportFileLinkTarget, focus = true, opener: Element | null = document.activeElement) => {
    const opened = openFile(trackId, target.path, { ...target, focus, fromPath: canonicalPath ?? path ?? undefined });
    if (opened && focus && path === null && opener instanceof HTMLElement) returnFocus.current = opener;
    return opened;
  }, [canonicalPath, openFile, path, trackId]);
  const openForTrack = (owner: string, file: ReportFileLinkTarget) => {
    if (owner === trackId) open(file);
    else openFile(owner, file.path, file);
  };

  const previousPath = useRef(path);
  useLayoutEffect(() => {
    const previous = previousPath.current;
    previousPath.current = path;
    if (previous === null || path !== null) return;
    const opener = returnFocus.current;
    returnFocus.current = null;
    if (document.activeElement !== document.body) return;
    // The Report region is available even while its document is being prepared.
    const target = opener?.isConnected === true
      ? opener
      : document.querySelector<HTMLElement>('section[aria-label="Track report"]');
    target?.focus({ preventScroll: true });
  }, [path]);

  const [dialog, setDialog] = useState<Readonly<{ query: string; opener: Element | null }> | null>(null);
  const showQuickOpen = useCallback((query: string) => {
    setDialog({ query, opener: document.activeElement });
  }, [setDialog]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'p'
        || isImeKeyEvent(event)) return;
      if (event.ctrlKey && !event.metaKey && document.activeElement?.closest('[data-nc-xterm]')) return;
      event.preventDefault();
      if (!modalIsOpen()) showQuickOpen('');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [showQuickOpen]);
  const requests = useFileOpenRequests();
  const receiveFileOpen = useEffectEvent((request: WorkspaceFileOpenRequested) => {
    if (modalIsOpen()) return;
    if (open({ path: request.path, line: request.line ?? undefined, endLine: request.endLine ?? undefined }, false)) {
      remember(request.path);
    }
  });
  useEffect(() => requests?.subscribe(request => {
    if (request.trackId === trackId) receiveFileOpen(request);
  }), [requests, trackId]);
  const command = useCallback((argument: string) => {
    const target = parseFileOpenInput(argument);
    if (target !== null && (target.line !== undefined || /[/.\\]/.test(argument))) open(target);
    else showQuickOpen(argument);
  }, [open, showQuickOpen]);
  function overlay(markdown: MarkdownOptions): TrackPageProps['fileViewer'] {
    if (path === null) return undefined;
    const displayPath = canonicalPath ?? path;
    const lineSuffix = line === undefined ? undefined : `:${line}`;
    const fullPath = isAbsoluteFilePath(fileRoot) && !isAbsoluteFilePath(displayPath) && !/^~(?:\/|$)/.test(displayPath)
      ? joinFilePath(fileRoot, displayPath) : displayPath;
    const close = () => { closeFile(trackId); };
    return {
      label: displayPath + (lineSuffix ?? ''),
      backLabel: backPath === null ? undefined : normalizeWorkspaceDisplayPath(backPath, fileRoot),
      fullPath,
      title: <FileLayoutNav path={displayPath} fullPath={fullPath} lineSuffix={lineSuffix} fileRoot={fileRoot}
        onOpenQuickOpen={showQuickOpen} />,
      onClose: close,
      render: hasBackFocus => <WorkspaceFileOverlay key={path} {...view} path={path} {...parseFileLine(line)}
        silent={silent} openRequest={openRequest} files={files} wide onClose={close} hasBackFocus={hasBackFocus}
        onOpened={canonical => { setResolved({ requested: path, canonical }); remember(canonical); }}
        renderMarkdown={args => <WorkspaceMarkdownDocument {...args} {...markdown} fileRoot={fileRoot} onOpenFileLink={open} />} />,
    };
  }

  return {
    path,
    files,
    open,
    openForTrack,
    command,
    overlay,
    recent: recent.length === 0 ? undefined : <RecentFiles inline paths={recent} onOpen={path => open({ path })} />,
    dialog: dialog === null ? null : <TrackQuickOpen key={trackId} trackId={trackId} transport={transport}
      unauthorized={unauthorized} initialQuery={dialog.query} recent={recent}
      onClose={() => setDialog(null)} onOpen={target => open(target, true, dialog.opener)} />,
  };
}
