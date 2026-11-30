import type { TrackAggregateSnapshotDto } from "../../../../core/api/perga-v1.ts";
import { priorityConversation } from '../../../../core/domain/activity.ts';
import { DELETE_FAILURES,DELETE_TEXT,writeFailureText } from '../../../../core/domain/failure-class.ts';
import { TemplateProtocolBar } from '../../features/report/template-protocol/public.tsx';
import { useTrackClosedControl } from '../../features/track/page/closed-control.ts';
import { TerminalWorkbenchView,useTerminalWorkbench } from '../../features/track/workbench/public.tsx';
import { IconButton } from '../../ui/button/public.tsx';
import { Icon } from '../../ui/icon/public.tsx';
import { PanelModule } from '../../ui/panel-card/public.tsx';
import { trackCommandBindings } from './track-composer-command.ts';
import { useTrackQuickOpen } from './track-file-open.tsx';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
useRouterState
} from '@tanstack/react-router';
import { useCallback,useEffect,useLayoutEffect,useMemo,useRef,type ReactNode } from 'react';
import type { ReportPreparationPort } from '../../features/report/document/preparation.ts';
import { TrackReportRegion,useTrackReportArrival,useTrackReportPresentation } from './track-report-presentation.tsx';
import { useTrackFileView, useTrackViews, useTrackViewState } from './track-view-state.tsx';

import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { NO_PENDING_APPROVALS } from '../../../../core/domain/approval.ts';
import { openAsksOf } from '../../../../core/domain/ask.ts';
import {
agentSessionDtoToConversation
} from '../../../../core/domain/conversation.ts';
import { isAbsoluteFilePath, joinFilePath, parseFileLine, type ReportFileLinkTarget } from '../../../../core/domain/report-file.ts';
import { normalizeWorkspaceDisplayPath } from '../../../../core/domain/report-file-layout.ts';
import type { ReportSourceLinkTarget } from '../../../../core/domain/report-source.ts';
import type { ReportLinkTarget } from '../../../../core/domain/report.ts';
import { trackTaskInventory } from '../../../../core/domain/track-task-inventory.ts';
import {
toTrack,trackActivityFromSnapshot,trackDisplayTitle
} from '../../../../core/domain/track.ts';
import { ReportEmpty } from '../../features/report/empty/public.tsx';
import { FileLayoutNav, ReportFileViewer } from '../../features/report/file-viewer/public.tsx';
import { ReportOutline } from '../../features/report/outline/public.tsx';
import { RecentFiles } from '../../features/report/recent-files/public.tsx';
import { reportSourcePosition,type ReportSourcePosition } from '../../features/report/source/placement.ts';
import { TrackPage, type TrackPageProps } from '../../features/track/page/public.tsx';
import { DELETE_TERMINAL_COPY } from '../../features/track/delete-copy.ts';
import { DeleteConfirmDialog,useDeleteConfirm } from '../../ui/operation-feedback/public.tsx';
import type { ReturnFocusKey } from '../../ui/return-focus/public.ts';
import { useState } from '../../ui/state/public.ts';
import { useCompactViewport } from '../../ui/viewport/public.ts';
import {
useConversationCommands
} from '../conversations/public.tsx';
import { createTrackWorkspaceFilesPort } from '../providers/directory.ts';
import { mintIdempotencyKey } from '../providers/idempotency-key.ts';
import { useReadReceipts } from '../providers/read-receipts.tsx';
import {
type RecentFileHistory
} from '../providers/recent-files.ts';
import { useTrackConversationMutations } from '../providers/track-conversation-mutations.ts';
import { useTrackMutations } from '../providers/track-mutations.ts';
import { trackToolsQueryOptions } from '../providers/track-queries.ts';
import { areaListQueryOptions } from '../providers/workspace-queries.ts';
import { useMobileHeaderActionsHost,useMobileHeaderTitleHost } from '../shell/public.tsx';
import { mobileBackLabel, useMobileShellBack } from './mobile-back.ts';
import { visibleAreas } from '../../../../core/domain/area.ts';
import { useHistoryReturnFocus, useHistoryTrack } from './app-history.tsx';
import { TrackSelector } from '../shell/mobile/track-selector.tsx';
import dailyStyles from './daily-planner.module.css';
import { deriveEmptyTrackCenter, type CenteredStagePresentation } from './centered-stage.tsx';
import mobileChatStyles from './mobile-chat.module.css';
import {
isSameTrackEntry,renderedMobilePanel,
useAppBack,useGo,useGoSameTrack,
usePlannerOpenIntent,
useRouteCardId,useRouteFileBackPath,useRouteFileLine,useRouteFilePath,useRouteHash,
useRoutePanel,
useTrackFileNavigation,
useTrackPanelNavigation
} from './navigation.ts';
import { ReportReferencePreview } from './report-reference.tsx';
import { ReportSourceInDocument,ReportSourcePreview } from './report-source.tsx';
import { useTrackTemplateViews } from './report-views.ts';

import { useConversationPanel } from './conversation-panel.tsx';
export function TrackRouteBody({
  transport, unauthorized, snapshot, memoryAreaId, trackPath, showWorkspaceIsolation = true, recentFiles, reportEvidence, reportHeader, reportEmpty, panelContent, mobileReportIntro, mobileReportTitleOnScroll, prepareReport, center, workspaceWaiting = false, workspaceNotice,
}: {
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  snapshot: TrackAggregateSnapshotDto;
  memoryAreaId?: string | null | false;
  trackPath?: string;
  recentFiles: RecentFileHistory;
  center?: CenteredStagePresentation;
  showWorkspaceIsolation?: boolean;
  reportEvidence?: ReactNode;
  reportHeader?: ReactNode;
  workspaceWaiting?: boolean;
  workspaceNotice?: ReactNode;
  panelContent?: ReactNode;
  mobileReportIntro?: ReactNode;
  mobileReportTitleOnScroll?: boolean;
  prepareReport: ReportPreparationPort;
  reportEmpty?: ReactNode;

}) {
  const track = useMemo(() => toTrack(snapshot.track, trackActivityFromSnapshot(snapshot)), [snapshot]);
  useHistoryTrack(track.id);
  const isMemoryTrack = track.areaId === 'sys_memory';
  const canReopenTrack = !isMemoryTrack && snapshot.track.closedAtMs != null;
  const canCloseTrack = !isMemoryTrack && !canReopenTrack;
  const mobileAreaId = isMemoryTrack ? (typeof memoryAreaId === 'string' ? memoryAreaId : null) : track.areaId;
  const areasQuery = useQuery({ ...areaListQueryOptions(transport, unauthorized), enabled: mobileAreaId !== null && memoryAreaId !== false });
  const areas = visibleAreas(areasQuery.data ?? []);
  const areaName = mobileAreaId === null ? undefined : areas.find((area) => area.id === mobileAreaId)?.name;
  const alias = useMemo(() => trackPath === undefined ? undefined : { trackId: track.id, path: trackPath }, [track.id, trackPath]);
  const toolsQuery = useQuery(trackToolsQueryOptions(transport, snapshot.track.id, unauthorized));
  const terminals = toolsQuery.data ?? [];
  const [centerHost, setCenterHost] = useState<HTMLDivElement | null>(null);
  const reportPresentation = useTrackReportPresentation(track.id, snapshot.report, prepareReport);
  const progressDisclosure = useTrackViewState(track.id, reportPresentation.presentable);
  // The same key and comparison point the rail uses: the overlay's completion
  // high-water mark, never the row's `updatedAt`.
  // A completed navigation also acknowledges a repeated selection of this already rendered Track.
  const navigationCompletedAt = useRouterState({ select: (state) => state.loadedAt });
  const trackMutations = useTrackMutations(transport, unauthorized);
  const closedControl = useTrackClosedControl({ trackId: track.id, canReopen: canReopenTrack, canClose: canCloseTrack,
    patch: closed => trackMutations.patch(track.id, track.areaId, { closed }) });
  const { pending: closedPending, setClosed } = closedControl;
  const plannerCommands = useCallback((stop: (() => void) | undefined) => trackCommandBindings({
    canReopen: canReopenTrack, canClose: canCloseTrack, closed: { pending: closedPending, setClosed }, stop,
  }), [canReopenTrack, canCloseTrack, closedPending, setClosed]);
  const conversationMutations = useTrackConversationMutations(transport, track.id, unauthorized);
  const go = useGo(alias);
  const mobileHeaderActionsHost = useMobileHeaderActionsHost();
  const mobileHeaderTitleHost = useMobileHeaderTitleHost();
  const { previousEntry } = useAppBack(alias);
  const shellBack = useMobileShellBack(areas, memoryAreaId === false);
  const surfaceBackEntry = isSameTrackEntry(previousEntry, track.id, alias) ? previousEntry : null;
  const surfaceBackLabel = mobileBackLabel(surfaceBackEntry, 'Report', areas);
  const goSameTrack = useGoSameTrack(alias);
  const fileNavigation = useTrackFileNavigation(alias);
  const { openPanel, closePanel } = useTrackPanelNavigation(alias);
  const requestedCardId = useRouteCardId();
  const requestedFilePath = useRouteFilePath();
  const requestedFileLine = useRouteFileLine();
  const backFilePath = useRouteFileBackPath(track.id, alias);
  const fileEntryKey = useRouterState({ select: (state) => state.location.state.__TSR_key
    ?? (state.location.state.__TSR_index === undefined ? undefined : `index:${state.location.state.__TSR_index}`) });
  const fileView = useTrackFileView(track.id, fileEntryKey, requestedFilePath);
  const silentFile = useRouterState({ select: (state) => state.location.state.ncFileSilent === true });
  const fileOpenRequest = useRouterState({ select: (state) => state.location.state.ncFileOpenRequest });
  const [resolvedFile, setResolvedFile] = useState<Readonly<{ requested: string; canonical: string }> | null>(null);
  useEffect(() => () => { setResolvedFile(null); }, [requestedFilePath, setResolvedFile]);
  const [recentFilePaths, setRecentFilePaths] = useState<readonly string[]>(
    () => recentFiles.read(track.id),
  );
  const fileReturnFocusRef = useRef<HTMLElement | null>(null);
  const rememberReportFile = useCallback((path: string) => {
    setRecentFilePaths(recentFiles.record(track.id, path));
  }, [recentFiles, setRecentFilePaths, track.id]);
  const displayFile = resolvedFile?.requested === requestedFilePath ? resolvedFile.canonical : requestedFilePath;
  const { openFile } = fileNavigation;
  const openReportFile = useCallback((target: ReportFileLinkTarget, focus = true, opener: Element | null = document.activeElement) => {
    const opened = openFile(track.id, target.path, { ...target, focus, fromPath: displayFile ?? undefined });
    if (opened && focus && requestedFilePath === null && opener instanceof HTMLElement) {
      fileReturnFocusRef.current = opener;
    }
    return opened;
  }, [displayFile, openFile, requestedFilePath, track.id]);
  const quickOpen = useTrackQuickOpen({
    trackId: track.id, transport, unauthorized, recent: recentFilePaths,
    open: openReportFile, remember: rememberReportFile,
  });
  const previousFilePathRef = useRef(requestedFilePath);
  useLayoutEffect(() => {
    const previous = previousFilePathRef.current;
    previousFilePathRef.current = requestedFilePath;
    if (previous === null || requestedFilePath !== null) return;
    const opener = fileReturnFocusRef.current;
    fileReturnFocusRef.current = null;
    if (document.activeElement !== document.body) return;
    // The stable region exists even when report preparation has not completed.
    const target = opener?.isConnected === true
      ? opener
      : document.querySelector<HTMLElement>('section[aria-label="Track report"]');
    target?.focus({ preventScroll: true });
  }, [requestedFilePath]);
  const routePanel = useRoutePanel();
  /* Whether `?panel=` describes anything at all on this viewport. */
  const compactViewport = useCompactViewport();
  const mobilePanel = renderedMobilePanel(routePanel, {
    compact: compactViewport,
    overlayOpen: requestedFilePath !== null,
  });
  const { rememberReturnFocus, restoreReturnFocus } = useHistoryReturnFocus(compactViewport && mobileHeaderTitleHost != null);
  const openReportArea = memoryAreaId === false ? undefined : (key: ReturnFocusKey) => {
    rememberReturnFocus(key);
    chat.close();
    go(mobileAreaId !== null && areaName !== undefined
      ? { name: 'area', areaId: mobileAreaId } : { name: 'workspace' });
  };
  const openMobileArea = openReportArea !== undefined && (areaName !== undefined || mobileReportTitleOnScroll)
    ? () => openReportArea('report-area') : undefined;
  const queryClient = useQueryClient();
  // Role and conversation metadata come directly from the aggregate sessions.
  const trackReceipts = useReadReceipts();
  const plannerCard = snapshot.sessions.find(session => session.isLead);
  const registry = useConversationCommands();
  const trackTitle = trackDisplayTitle(track.title);
  const templateViews = useTrackTemplateViews(transport, track.id, unauthorized);
  const hasFlowContent = templateViews?.status === 'ready'
    && templateViews.projection.flow != null
    && (templateViews.projection.flow.nodes.length > 0 || templateViews.projection.flow.archived.length > 0);
  const hasTrackReportContent = reportPresentation.hasBody || hasFlowContent;
  const centerLead = center === undefined && reportEmpty === undefined && !isMemoryTrack
    && plannerCard !== undefined && !hasTrackReportContent && !compactViewport;
  const effectiveCenter = center ?? (centerLead ? deriveEmptyTrackCenter(track.title) : undefined);
  const centerAvailable = effectiveCenter !== undefined && !compactViewport;
  const plannerOpenIntent = usePlannerOpenIntent(track.id);
  const plannerInitialOpen = plannerOpenIntent.armed && plannerCard !== undefined
    ? { rowId: plannerCard.id, focusComposer: true } : null;
  useEffect(() => {
    if (plannerOpenIntent.armed) plannerOpenIntent.disarm();
  }, [plannerOpenIntent]);
  const rows = useMemo(() => snapshot.sessions.map(session => ({ ...agentSessionDtoToConversation(session), trackTitle }))
    .toSorted((left, right) => Number(right.isLead) - Number(left.isLead)), [snapshot.sessions, trackTitle]);
  const pendingApprovals = snapshot.pendingApprovals ?? NO_PENDING_APPROVALS;
  const openAsks = useMemo(() => openAsksOf(track.attentionItems), [track.attentionItems]);
  const { report, outline } = reportPresentation;
  const reportBlocks = report?.blocks ?? null;
  const tasks = useMemo(() => trackTaskInventory(reportBlocks, snapshot.tasks), [reportBlocks, snapshot.tasks]);
  const existingSessionIds = useMemo(() => new Set(snapshot.sessions.map(session => session.id)), [snapshot.sessions]);
  const trackViews = useTrackViews();
  if (trackViews === null) throw new Error('Terminal workbench requires TrackViewProvider');
  const workbench = useTerminalWorkbench({ session: trackViews.terminals.forTrack(track.id), trackId: track.id, terminals,
    onHide: () => { if (requestedCardId !== null) goSameTrack(track.id, { card: undefined }, { replace: true }); },
    create: (body, key) => trackMutations.createTerminal(track.id, body, key),
    request: () => ({ key: mintIdempotencyKey(), body: {} }),
  });
  const chat = useConversationPanel(
    transport,
    unauthorized,
    {
      scopeId: track.id,
      rows,
      defaultProvider: plannerCard === undefined ? undefined : agentSessionDtoToConversation(plannerCard).provider,
      executionTargetId: snapshot.track.executionTargetId,
      /* The track's own overlay-derived verdicts (`toTrack(detail, detailActivity)`). */
      cards: track.cards,
      /* These rows are on a track the reader can be sent to, so Today may hold and
               open them; the store checks each row's `trackId` against this. */
      rememberOn: track.id,
      workspaceRoot: track.agentCwd,
      openFile: openReportFile,
      openFileCommand: quickOpen.command,
      scopeOf: (conversationId) => {
        const row = rows.find(candidate => candidate.id === conversationId);
        /* `id: row.trackId`, never `track.id`: this is the line the `rememberOn`
         * comparison rests on, and written the other way it would be a tautology. */
        return row === undefined ? null : {
          id: row.trackId,
          provider: row.provider,
          title: trackTitle, cardId: row.id, cardTitle: row.title,
          updatedAt: row.updatedAt, kind: row.kind, state: row.state, isLead: row.isLead,
        };
      },
      create: conversationMutations.create,
      pendingApprovals,
      decideApproval: (approval, optionId) => trackMutations.decideApproval(track.id, approval, optionId),
      planner: plannerCard === undefined ? null : {
        cardId: plannerCard.id, areaId: track.areaId, memoryAreaId, asks: openAsks,
        hideMemoryCommand: isMemoryTrack, trackClosed: track.closedAt != null,
        answerAsk: (askId, answers) => {
          const ask = openAsks.find(item => item.askId === askId);
          return trackMutations.answerAsk(track.id, askId, answers, ask?.questions);
        },
        commands: plannerCommands,
      },
    },
    {
      initialOpen: plannerInitialOpen,
      workspace: { waiting: workspaceWaiting, notice: workspaceNotice },
      defaultRowId: effectiveCenter === undefined ? null : plannerCard?.id ?? null,
      onPresent: effectiveCenter?.onOpenAssistant,
      presented: centerAvailable ? effectiveCenter.presented : undefined,
      embedded: effectiveCenter === undefined ? undefined : {
        active: centerAvailable, host: centerHost, footerPrefix: effectiveCenter.footerPrefix,
        emptyIntroduction: effectiveCenter.emptyIntroduction, label: effectiveCenter.title,
        defaultRowOnly: centerLead, retainDefaultOnSend: centerLead,
      },
      onArchive: conversationMutations.archive,
      terminal: { workbench, render: () => <TerminalWorkbenchView workbench={workbench}
        terminals={terminals} visible={!compactViewport && workbench.open}
        onRemove={(id) => terminalDeletion.request(id, { kind: 'surface-center' })} /> },
      showTrack: false,
      reportComposer: { ready: true, returnLabel: routePanel === 'conversations' ? 'Conversations' : 'Report' },
    },
  );
  const centerActive = chat.embeddedActive;
  // Desktop bookmarks still reveal their terminal in the companion.
  const admittedTerminalRoute = useRef<string | null>(null);
  const linkedTerminal = terminals.some(terminal => terminal.id === requestedCardId);
  useEffect(() => {
    if (requestedCardId === null) { admittedTerminalRoute.current = null; return; }
    if (compactViewport || (toolsQuery.isSuccess && !linkedTerminal)) {
      goSameTrack(track.id, { card: undefined }, { replace: true });
      return;
    }
    if (!linkedTerminal || admittedTerminalRoute.current === requestedCardId) return;
    admittedTerminalRoute.current = requestedCardId;
    workbench.reveal(requestedCardId);
  }, [compactViewport, goSameTrack, linkedTerminal, requestedCardId, toolsQuery.isSuccess, track.id, workbench]);
  useEffect(() => {
    if (compactViewport || routePanel === null) return;
    goSameTrack(track.id, { panel: undefined }, { replace: true });
  }, [compactViewport, goSameTrack, routePanel, track.id]);
  const terminalDeletion = useDeleteConfirm(
    (id, signal) => trackMutations.removeTerminal(track.id, id, signal), writeFailureText(DELETE_FAILURES, DELETE_TEXT),
  );

  const reportFiles = useMemo(
    () => createTrackWorkspaceFilesPort(transport, unauthorized, track.id, queryClient),
    [track.id, transport, unauthorized, queryClient],
  );
  /* Every report arrival follows the current committed content boundary. */
  const arrivalAnchorId = useRouteHash();
  const reportAnchorIntent = useRouterState({ select: (state) => state.location.state.ncReportAnchorIntent });
  useTrackReportArrival(arrivalAnchorId, reportAnchorIntent, reportPresentation.current);
  const openReportLink = (target: ReportLinkTarget) => {
    if (target.trackId === track.id) {
      // A report anchor opens the report itself.
      go({ name: 'track', trackId: target.trackId, blockId: target.blockId ?? undefined });
      return;
    }
    // Another track: a real navigation. Nothing carries over.
    go({ name: 'track', trackId: target.trackId, blockId: target.blockId ?? undefined });
  };

  const [sourceSelection, setSourceSelection] = useState<{
    trackId: string; target: ReportSourceLinkTarget; opener: HTMLElement | null; filePath: string | null; position: ReportSourcePosition | null;
  } | null>(null);
  if (sourceSelection !== null && sourceSelection.filePath !== requestedFilePath) setSourceSelection(null);
  const openSource = (trackId: string, target: ReportSourceLinkTarget) => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSourceSelection({ trackId, target, opener, filePath: requestedFilePath, position: reportSourcePosition(opener) });
  };
  const openReportSource = (target: ReportSourceLinkTarget) => { openSource(track.id, target); };
  const linkPreview = { files: reportFiles, trackId: track.id, report,
    renderSource: (target: ReportSourceLinkTarget) => <ReportSourcePreview transport={transport} trackId={track.id} target={target} unauthorized={unauthorized} />,
    renderReference: (target: ReportLinkTarget) => <ReportReferencePreview transport={transport} unauthorized={unauthorized} target={target}
      onOpenLink={openReportLink} onOpenSource={openSource}
      onOpenFile={(owner, file) => { if (owner === track.id) openReportFile(file); else openFile(owner, file.path, file); }} />,
  };
  const sourceInsertion = sourceSelection === null ? undefined : {
    position: sourceSelection.position,
    content: <ReportSourceInDocument key={`${sourceSelection.trackId}:${sourceSelection.target.destination}`}
      transport={transport} unauthorized={unauthorized} selection={sourceSelection} onClose={() => { setSourceSelection(null); }} />,
  };

  const closeFile = () => { fileNavigation.closeFile(track.id); };

  const openReportAnchor = (blockId: string) => {
    go({ name: 'track', trackId: track.id, blockId });
  };
  const openRelatedTrack = (trackId: string) => { go({ name: 'track', trackId }); };

  const openConversation = (destination: (typeof rows)[number] | undefined) => {
    if (destination === undefined) { chat.startConversation(); return; }
    chat.openConversation(destination);
  };
  const emptyState = workspaceWaiting ? 'workspace-waiting'
    : track.working ? 'working'
    : rows.some(row => (row.turns ?? 0) > 0 || row.lastTurnCompletedAt != null) ? 'conversing' : 'blank';

  const reportRegion = <>
    <TemplateProtocolBar track={track} />
    {centerActive && !hasTrackReportContent ? null : (
        <TrackReportRegion
        presentation={reportPresentation}
        sourceInsertion={requestedFilePath === null ? sourceInsertion : undefined}
        trackId={track.id}
        openedAt={navigationCompletedAt}
        templateViews={templateViews}
        taskRows={tasks}
        rail={<ReportOutline items={outline} />}

        onOpenLink={openReportLink}
        onOpenFileLink={openReportFile}
        onOpenTrack={openRelatedTrack}
        onOpenWorker={id => { if (existingSessionIds.has(id)) registry.requestOpen(id, { focusComposer: false }); }}
        onOpenSourceLink={openReportSource}
        fileRoot={track.agentCwd}
        linkPreview={linkPreview}
        outlineEmpty={reportEmpty}
        empty={reportEmpty === undefined ? (
          <ReportEmpty state={emptyState} compactViewport={compactViewport}
            onStartConversation={chat.isOpen ? undefined : () => openConversation(rows.find(row => row.isLead && row.archivedAt == null))} />
        ) : reportEmpty}
      >{reportEvidence}</TrackReportRegion>
    )}
  </>;
  let fileViewer: TrackPageProps['fileViewer'];
  if (requestedFilePath !== null) {
    const displayFile = resolvedFile?.requested === requestedFilePath ? resolvedFile.canonical : requestedFilePath;
    const lineSuffix = requestedFileLine === undefined ? undefined : `:${requestedFileLine}`;
    const fullPath = isAbsoluteFilePath(track.agentCwd) && !isAbsoluteFilePath(displayFile) && !/^~(?:\/|$)/.test(displayFile)
      ? joinFilePath(track.agentCwd, displayFile) : displayFile;
    fileViewer = {
      label: displayFile + (lineSuffix ?? ''),
      backLabel: backFilePath === null ? undefined : normalizeWorkspaceDisplayPath(backFilePath, track.agentCwd),
      fullPath,
      title: (
        <FileLayoutNav
          path={displayFile}
          fullPath={fullPath}
          lineSuffix={lineSuffix}
          fileRoot={track.agentCwd}
          onOpenQuickOpen={quickOpen.open}
        />
      ),
      onClose: closeFile,
      render: hasBackFocus => (
        <ReportFileViewer
          key={requestedFilePath}
          {...fileView}
          path={requestedFilePath}
          {...parseFileLine(requestedFileLine)}
          silent={silentFile}
          openRequest={fileOpenRequest}
          files={reportFiles}
          sourceInsertion={sourceInsertion}
          linkPreview={linkPreview}
          fileRoot={track.agentCwd}
          wide
          onClose={closeFile}
          hasBackFocus={hasBackFocus}
          onFileOpened={(path) => {
            setResolvedFile({ requested: requestedFilePath, canonical: path });
            rememberReportFile(path);
          }}
          onOpenFileLink={openReportFile}
          onOpenSourceLink={openReportSource}
        />
      ),
    };
  }
  return (
    <>
    <TrackPage
      isReportEmpty={report === null}
      fillReading={centerActive}
      articleMasthead={effectiveCenter === undefined}
      hideEmptyPanel={centerLead && centerActive && panelContent === undefined && rows.length <= 1 && terminals.length === 0
        && tasks.length === 0 && recentFilePaths.length === 0}
      showWorkspaceIsolation={showWorkspaceIsolation}
      shareLinks={undefined}
      progressDisclosure={progressDisclosure}
      panelHeader={panelContent !== undefined ? <div className={dailyStyles.calendarPanel}>{panelContent}</div> : undefined}
      panelContent={centerActive && hasTrackReportContent ? <div className={dailyStyles.reportPanel}><PanelModule title="Daily report" icon="file">{reportRegion}</PanelModule></div> : undefined}
      mobileReportIntro={mobileReportIntro}
      mobilePanelObscured={!centerActive && chat.isOpen}
      mobileHeaderActionsHost={mobileHeaderActionsHost}
      mobileHeaderTitleHost={mobileHeaderTitleHost}
      areaName={areaName}
      mobileReportTitleOnScroll={mobileReportTitleOnScroll}
      onOpenMobileArea={openMobileArea}
      mobileTitleReadView={openReportArea === undefined ? undefined : (controls) => <TrackSelector track={track} controls={controls}
        onOpenTracks={() => openReportArea('report-title')} onVisible={restoreReturnFocus} />}
      track={track}
      onOpenOriginTrack={openRelatedTrack}
      canReopenTrack={canReopenTrack}
      canCloseTrack={canCloseTrack}
      terminals={terminals}
      /* Derived from the report's own blocks, so the panel and the document
         cannot disagree about what tasks exist. */
      tasks={tasks}
      existingSessionIds={existingSessionIds}
      outlineItems={outline}
      /* Tasks and the mobile Outline share one anchor landing. The URL carries
         it too, so the reader can hand the destination to somebody else. */
      onOpenTask={openReportAnchor}
      onOpenOutline={openReportAnchor}
      cardsAction={compactViewport ? undefined : <IconButton label="New terminal" tooltip="New terminal"
        variant="ghost" size="sm" icon={<Icon name="plus" size="sm" />} isDisabled={workbench.pending}
        onClick={event => workbench.newSession(event.currentTarget)} />}
      recentFiles={recentFilePaths.length === 0 ? undefined : <RecentFiles inline
        paths={recentFilePaths}
        onOpen={(path) => openReportFile({ path })}
      />}
      onOpenCard={workbench.reveal}
      onDeleteCard={terminalDeletion.request}
      fileViewer={fileViewer}
      panel={mobilePanel}
      onOpenPanel={(kind) => { openPanel(track.id, kind); }}
      onClosePanel={() => { closePanel(track.id); }}
      mobileBackLabel={shellBack.backLabel}
      onMobileBack={shellBack.onBack}
      mobileSurfaceBackLabel={surfaceBackLabel}
      report={<>
        {reportHeader}
        {effectiveCenter !== undefined && <div className={mobileChatStyles.embeddedSlot} hidden={!centerActive}>
          {effectiveCenter.render(<div ref={setCenterHost} className={mobileChatStyles.embeddedSlot} />)}
        </div>}
        {!centerActive && <>{(!chat.isOpen || chat.selectedConversationId !== plannerCard?.id) && workspaceNotice}
        {reportRegion}</>}
      </>}
      mobileChatComposer={chat.dock}
      onMarkAllConversationsRead={!centerActive || rows.length > 1 ? chat.markAllRead : undefined}
      conversationContextList={!centerActive || rows.length > 1 ? chat.contextList : undefined}
      conversationList={!centerActive || rows.length > 1 ? chat.mobileList : undefined}
      onStartConversation={!centerActive || rows.length > 1 ? chat.startConversation : undefined}
      conversationOpen={!centerActive && chat.isOpen}
      unread={trackReceipts.isTrackUnread(track.id, track.notifiableSessions)}
      onReply={() => openConversation(priorityConversation(rows, track.cards,
        row => trackReceipts.isUnread('conversation', row.id, row.lastTurnCompletedAt ?? null)))}
      onRenameTrack={isMemoryTrack ? undefined : (title) => trackMutations.patch(track.id, track.areaId, { title }).then(() => undefined)}
      closedControl={closedControl}
      onDeleteTrack={isMemoryTrack ? undefined : (signal) => trackMutations.remove(track.id, track.areaId, signal)}
      onTrackDeleted={() => go({ name: 'today' })}
    />
    {quickOpen.dialog}
    <DeleteConfirmDialog confirm={terminalDeletion} copy={DELETE_TERMINAL_COPY} />
    <div data-nc-conversation-drawer-host="">
      <div className={mobileChatStyles.history}>{chat.drawer}</div>
    </div>
    </>
  );
}
