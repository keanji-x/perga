import type { TrackAggregateSnapshotDto } from "../../../../core/api/perga-v1.ts";
import { DELETE_FAILURES,DELETE_TEXT,writeFailureText } from '../../../../core/domain/failure-class.ts';
import { TemplateProtocolBar } from '../../features/report/template-protocol/public.tsx';
import { useTrackClosedControl } from '../../features/track/page/closed-control.ts';
import { TerminalWorkbenchView,useTerminalWorkbench } from '../../features/track/workbench/public.tsx';
import { Banner } from '../../ui/banner/public.tsx';
import { ContextAction } from '../../ui/panel-card/context.tsx';
import { PanelModule } from '../../ui/panel-card/public.tsx';
import { useSessionOpenIntent } from './session-open-intent.ts';
import { SessionReferencePreview, useOpenSessionLink } from './session-reference.tsx';
import { trackCommandBindings } from './track-composer-command.ts';
import { useTrackFileViewer } from './use-track-file-viewer.tsx';

import { useQuery } from '@tanstack/react-query';
import {
useRouterState
} from '@tanstack/react-router';
import { useCallback,useEffect,useMemo,useRef,type ReactNode } from 'react';
import type { ReportPreparationPort } from '../../features/report/document/preparation.ts';
import { TrackReportRegion,useTrackReportArrival,useTrackReportPresentation } from './track-report-presentation.tsx';
import { useTrackViews, useTrackViewState } from './track-view-state.tsx';

import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { priorityConversation, type TrackActivitySource } from '../../../../core/domain/activity.ts';
import { NO_PENDING_APPROVALS } from '../../../../core/domain/approval.ts';
import { openAsksOf } from '../../../../core/domain/ask.ts';
import {
agentSessionDtoToConversation
} from '../../../../core/domain/conversation.ts';
import type { ReportSourceLinkTarget } from '../../../../core/domain/report-source.ts';
import type { FilePergaRef, ReportPergaRef } from '../../../../core/domain/perga-ref.ts';
import type { ReportLinkTarget, SessionLinkTarget } from '../../../../core/domain/report.ts';
import { trackTaskInventory } from '../../../../core/domain/track-task-inventory.ts';
import {
toTrack,trackActivityFromSnapshot,trackDisplayTitle
} from '../../../../core/domain/track.ts';
import { ReportEmpty } from '../../features/report/empty/public.tsx';
import { ReportOutline } from '../../features/report/outline/public.tsx';
import { reportSourcePosition,type ReportSourcePosition } from '../../features/report/source/placement.ts';
import { TrackPage } from '../../features/track/page/public.tsx';
import { DELETE_TERMINAL_COPY } from '../../features/track/delete-copy.ts';
import type { DialogOrigin } from '../../ui/dialog/public.tsx';
import { DeleteConfirmDialog,useDeleteConfirm } from '../../ui/operation-feedback/public.tsx';
import type { ReturnFocusKey } from '../../ui/return-focus/public.ts';
import { useState } from '../../ui/state/public.ts';
import { useCompactViewport } from '../../ui/viewport/public.ts';
import { useShortcutAction } from '../shortcuts/public.ts';
import {
useConversationCommands
} from '../conversations/public.tsx';
import { mintIdempotencyKey } from '../providers/idempotency-key.ts';
import { useReadReceipts } from '../providers/read-receipts.tsx';
import {
type RecentFileHistory
} from '../providers/recent-files.ts';
import { useTrackConversationMutations } from '../providers/track-conversation-mutations.ts';
import { useTrackMutations } from '../providers/track-mutations.ts';
import { trackToolsQueryOptions } from '../providers/track-queries.ts';
import { areaListQueryOptions } from '../providers/workspace-queries.ts';
import { useMobileHeaderActionsHost,useMobileHeaderTitleHost,useRegisterActiveSearchTrack } from '../shell/public.tsx';
import { mobileBackLabel, useMobileShellBack } from './mobile-back.ts';
import { visibleAreas } from '../../../../core/domain/area.ts';
import { useHistoryReturnFocus, useHistoryTrack } from './app-history.tsx';
import { useDocumentTitle } from './document-title.ts';
import { TrackSelector } from '../shell/mobile/track-selector.tsx';
import dailyStyles from './daily-planner.module.css';
import { deriveEmptyTrackCenter, type CenteredStagePresentation } from './centered-stage.tsx';
import conversationSurfaceStyles from './conversation-surface.module.css';
import {
isSameTrackEntry,renderedMobilePanel,
useAppBack,useGo,useGoSameTrack,
usePlannerOpenIntent,
useRouteCardId,useRouteHash,
useRoutePanel,
useTrackPanelNavigation
} from './navigation.ts';
import { ReportReferencePreview } from './report-reference.tsx';
import { ReportSourceInDocument,ReportSourcePreview } from './report-source.tsx';
import { hasFlowNodes } from '../../../../core/domain/report-flow.ts';
import { useFlowNodeControl, useTrackTemplateViews } from './report-views.ts';

import { useConversationPanel } from './conversation-panel.tsx';
import { useTrackMailLinksRoute } from './track-mail-links-dialog.tsx';
export function TrackRouteBody({
  ownsTabTitle = true,
  transport, unauthorized, snapshot, snapshotReady = true, memoryAreaId, trackPath, showWorkspaceIsolation = true, recentFiles, reportEvidence, reportHeader, reportEmpty, panelContent, mobileReportIntro, mobileReportTitleOnScroll, prepareReport, center, workspaceWaiting = false, workspaceNotice,
}: {
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  snapshot: TrackAggregateSnapshotDto;
  ownsTabTitle?: boolean;
  snapshotReady?: boolean;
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
  const sessionSearchEnabled = useRegisterActiveSearchTrack({
    trackId: track.id, areaId: track.areaId, isSystemArea: isMemoryTrack || memoryAreaId === null,
  });
  const sessionArrival = useSessionOpenIntent(snapshot, sessionSearchEnabled, snapshotReady);
  const canReopenTrack = !isMemoryTrack && snapshot.track.closedAtMs != null;
  const canCloseTrack = !isMemoryTrack && !canReopenTrack;
  const canManageMailLinks = !isMemoryTrack && memoryAreaId !== null && memoryAreaId !== false;
  const [mailLinksOrigin, setMailLinksOrigin] = useState<DialogOrigin>();
  const mobileAreaId = isMemoryTrack ? (typeof memoryAreaId === 'string' ? memoryAreaId : null) : track.areaId;
  const areasQuery = useQuery({ ...areaListQueryOptions(transport, unauthorized), enabled: mobileAreaId !== null && memoryAreaId !== false });
  const areas = visibleAreas(areasQuery.data ?? []);
  const areaName = mobileAreaId === null ? undefined : areas.find((area) => area.id === mobileAreaId)?.name;
  const alias = useMemo(() => trackPath === undefined ? undefined : { trackId: track.id, path: trackPath }, [track.id, trackPath]);
  const toolsQuery = useQuery(trackToolsQueryOptions(transport, snapshot.track.id, unauthorized));
  const terminals = toolsQuery.data ?? [];
  const [centerHost, setCenterHost] = useState<HTMLDivElement | null>(null);
  const [reportHiddenIn, setReportHiddenIn] = useState<string>();
  const reportPresentation = useTrackReportPresentation(track.id, snapshot.report, prepareReport);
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
  const { openPanel, closePanel } = useTrackPanelNavigation(alias);
  const requestedCardId = useRouteCardId();
  const fileViewer = useTrackFileViewer({ trackId: track.id, fileRoot: track.agentCwd, alias, transport, unauthorized, recentFiles });
  const routePanel = useRoutePanel();
  /* Whether `?panel=` describes anything at all on this viewport. */
  const compactViewport = useCompactViewport();
  const mailLinks = useTrackMailLinksRoute({
    transport, unauthorized, trackId: track.id, enabled: canManageMailLinks && !compactViewport,
    dialogOrigin: mailLinksOrigin, onCloseDialog: () => setMailLinksOrigin(undefined),
  });
  const mobilePanel = renderedMobilePanel(routePanel, {
    compact: compactViewport,
    overlayOpen: fileViewer.path !== null,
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
  // Role and conversation metadata come directly from the aggregate sessions.
  const trackReceipts = useReadReceipts();
  const plannerCard = snapshot.sessions.find(session => session.isLead);
  const registry = useConversationCommands();
  const trackTitle = trackDisplayTitle(track.title);
  const tabTitle = isMemoryTrack ? 'Memory' : trackTitle;
  useDocumentTitle(ownsTabTitle ? tabTitle : null, areaName);
  const templateViews = useTrackTemplateViews(transport, track.id, unauthorized);
  const controlFlowNode = useFlowNodeControl(transport, track.id, unauthorized);
  const loadingSpec = templateViews?.status === 'loading' ? snapshot.track.flowSpecJson : null;
  const pendingFlow = useMemo(() => hasFlowNodes(loadingSpec), [loadingSpec]);
  const flow = templateViews?.status === 'ready' ? templateViews.projection.flow : null;
  const hasFlowContent = pendingFlow || (flow != null && (flow.nodes.length > 0 || flow.archived.length > 0));
  const hasTrackReportContent = reportPresentation.hasBody || hasFlowContent;
  const centerLead = center === undefined && reportEmpty === undefined && !isMemoryTrack
    && plannerCard !== undefined && !hasTrackReportContent && !compactViewport;
  const effectiveCenter = center ?? (centerLead ? deriveEmptyTrackCenter(track.title) : undefined);
  const centerAvailable = effectiveCenter !== undefined && !compactViewport && (!centerLead || fileViewer.path === null);
  const reportCanHide = !compactViewport && !isMemoryTrack && track.areaId !== 'sys_daily'
    && center === undefined && reportEmpty === undefined && requestedCardId === null && fileViewer.path === null
    && reportPresentation.presentable && (reportPresentation.report !== null || hasFlowContent);
  // A Report link enters a new history entry, even when it targets the same anchor.
  const entryKey = useRouterState({ select: ({ location }) => location.state.__TSR_key ?? location.href });
  const reportHidden = reportCanHide && reportHiddenIn === entryKey;
  const progressDisclosure = useTrackViewState(track.id, reportPresentation.presentable && !pendingFlow, { hidden: reportHidden, entryKey });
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
  const { openSessionLink, sessionLinkError } = useOpenSessionLink({ transport, unauthorized, currentTrackId: track.id, existingSessionIds });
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
      trackClosed: track.closedAt != null,
      defaultProvider: plannerCard === undefined ? undefined : agentSessionDtoToConversation(plannerCard).provider,
      executionTargetId: snapshot.track.executionTargetId,
      /* The track's own overlay-derived verdicts (`toTrack(detail, detailActivity)`). */
      cards: track.cards,
      activitySources: track.activitySources,
      /* These rows are on a track the reader can be sent to, so Today may hold and
               open them; the store checks each row's `trackId` against this. */
      rememberOn: track.id,
      workspaceRoot: track.agentCwd,
      openFile: fileViewer.open,
      openFileCommand: fileViewer.command,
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
        hideMemoryCommand: isMemoryTrack,
        answerAsk: (askId, answers) => {
          const ask = openAsks.find(item => item.askId === askId);
          return trackMutations.answerAsk(track.id, askId, answers, ask?.questions);
        },
        commands: plannerCommands,
      },
    },
    {
      initialOpen: plannerInitialOpen,
      onRevealActivitySource: revealActivitySource,
      workspace: { waiting: workspaceWaiting, notice: workspaceNotice },
      defaultRowId: effectiveCenter === undefined ? null : plannerCard?.id ?? null,
      onPresent: effectiveCenter?.onOpenAssistant,
      presented: centerAvailable ? effectiveCenter.presented : undefined,
      embedded: effectiveCenter !== undefined ? {
        active: centerAvailable, host: centerHost, footerPrefix: effectiveCenter.footerPrefix,
        emptyIntroduction: effectiveCenter.emptyIntroduction, label: effectiveCenter.title,
        defaultRowOnly: centerLead, retainDefaultOnSend: centerLead,
      } : reportCanHide ? { active: reportHidden, host: centerHost } : undefined,
      onArchive: conversationMutations.archive,
      onRename: !isMemoryTrack && track.closedAt === null ? conversationMutations.rename : undefined,
      terminal: { workbench, render: (slot, visible) => <TerminalWorkbenchView workbench={workbench}
        terminals={terminals} visible={!compactViewport && visible}
        animating={slot.animating}
        onOpenConversation={slot.primaryOpen || centerAvailable ? undefined : () => openConversation(priorityConversation(rows, track.cards,
          row => trackReceipts.isUnread('conversation', row.id, row.lastTurnCompletedAt ?? null)))}
        onRemove={(id) => terminalDeletion.request(id, { kind: 'surface-center' })} /> },
      showTrack: false,
      reportComposer: { ready: true, returnLabel: routePanel === 'conversations' ? 'Conversations' : 'Report' },
    },
  );
  const canToggleReport = reportCanHide && chat.isOpen && !chat.companionOpen;
  if (reportHiddenIn !== undefined && (!reportHidden || !canToggleReport)) setReportHiddenIn(undefined);
  const toggleReport = useCallback((event: KeyboardEvent) => {
    if (event.repeat) return;
    if (!reportHidden) trackViews.captureScroll();
    setReportHiddenIn(hiddenIn => hiddenIn === entryKey ? undefined : entryKey);
  }, [entryKey, reportHidden, setReportHiddenIn, trackViews]);
  // Compare the typed slash so layouts that need Shift to produce it also work on default bindings.
  useShortcutAction('track.toggleReport', canToggleReport ? toggleReport : undefined, { overrideBrowserShortcut: false });
  const centerActive = chat.embeddedActive;
  const defaultCenterActive = centerActive && !reportHidden;
  const showPanelConversations = !centerActive || centerLead || rows.length > 1;
  const panelConversationsHidden = reportHidden || !showPanelConversations;
  const primaryRow = rows.find(row => row.isLead);
  const centeredPrimary = panelConversationsHidden && primaryRow !== undefined
    && (rows.length === 1 || chat.selectedConversationId === primaryRow.id)
    ? primaryRow : undefined;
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

  /* Every report arrival follows the current committed content boundary. */
  const arrivalAnchorId = useRouteHash();
  const reportAnchorIntent = useRouterState({ select: (state) => state.location.state.ncReportAnchorIntent });
  const reportCurrent = reportPresentation.current;
  const flowArrival = useMemo(() => reportCurrent && arrivalAnchorId?.startsWith('flow:')
    ? { anchorId: arrivalAnchorId, intent: reportAnchorIntent } : undefined,
  [reportCurrent, arrivalAnchorId, reportAnchorIntent]);
  useTrackReportArrival(flowArrival === undefined ? arrivalAnchorId : null, reportAnchorIntent, reportCurrent && !reportHidden);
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
  if (sourceSelection !== null && sourceSelection.filePath !== fileViewer.path) setSourceSelection(null);
  const openSource = (trackId: string, target: ReportSourceLinkTarget) => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSourceSelection({ trackId, target, opener, filePath: fileViewer.path, position: reportSourcePosition(opener) });
  };
  const openReportSource = (target: ReportSourceLinkTarget) => { openSource(track.id, target); };
  const linkPreview = { files: fileViewer.files, trackId: track.id, report,
    renderSession: (target: SessionLinkTarget) => <SessionReferencePreview transport={transport} unauthorized={unauthorized} target={target} />,
    renderSource: (target: ReportSourceLinkTarget) => <ReportSourcePreview transport={transport} trackId={track.id} target={target} unauthorized={unauthorized} />,
    renderReference: (target: ReportLinkTarget) => <ReportReferencePreview transport={transport} unauthorized={unauthorized} target={target}
      onOpenLink={openReportLink} onOpenSessionLink={openSessionLink} onOpenSource={openSource}
      onOpenFile={fileViewer.openForTrack} />,
  };
  const sourceInsertion = sourceSelection === null ? undefined : {
    position: sourceSelection.position,
    content: <ReportSourceInDocument key={`${sourceSelection.trackId}:${sourceSelection.target.destination}`}
      transport={transport} unauthorized={unauthorized} selection={sourceSelection} onClose={() => { setSourceSelection(null); }} />,
  };

  const openReportAnchor = (blockId: string) => {
    go({ name: 'track', trackId: track.id, blockId });
  };
  function revealActivitySource({ target }: TrackActivitySource) {
    const sessionId = target.kind === 'workspace' ? null : target.sessionId;
    if (sessionId != null && (target.kind === 'conversation' || rows.some(row => row.id === sessionId))) {
      effectiveCenter?.onOpenAssistant();
      registry.requestOpen(sessionId, { focusComposer: false });
      return;
    }
    const anchor = target.kind === 'workspace' ? 'workspace-setup'
      : target.kind === 'task' ? target.blockId : undefined;
    if (anchor === undefined) return;
    chat.close();
    openReportAnchor(anchor);
  }
  const openRelatedTrack = (trackId: string) => { go({ name: 'track', trackId }); };

  const openConversation = (destination: (typeof rows)[number] | undefined) => {
    if (destination === undefined) { chat.startConversation(); return; }
    chat.openConversation(destination);
  };
  const { addDraftRef } = chat;
  const quoteReportSelection = useCallback((ref: ReportPergaRef) => {
    addDraftRef(ref.trackId === undefined ? { ...ref, trackId: track.id } : ref);
  }, [addDraftRef, track.id]);
  const quoteFileSelection = useCallback((ref: FilePergaRef) => {
    addDraftRef(ref);
  }, [addDraftRef]);
  const emptyState = workspaceWaiting ? 'workspace-waiting'
    : track.working ? 'working'
    : rows.some(row => (row.turns ?? 0) > 0 || row.lastTurnCompletedAt != null) ? 'conversing' : 'blank';

  const reportRegion = <>
    {!reportHidden && <TemplateProtocolBar track={track} />}
    {fileViewer.path === null && sessionLinkError}
    {centerActive && !hasTrackReportContent ? null : (
        <TrackReportRegion
        presentation={reportPresentation}
        pendingFlow={pendingFlow}
        hidden={reportHidden}
        sourceInsertion={fileViewer.path === null ? sourceInsertion : undefined}
        trackId={track.id}
        openedAt={navigationCompletedAt}
        templateViews={templateViews}
        flowArrival={flowArrival}
        onControlFlowNode={track.closedAt == null ? controlFlowNode : undefined}
        taskRows={tasks}
        rail={<ReportOutline items={outline} />}

        onOpenLink={openReportLink}
        onOpenSessionLink={openSessionLink}
        onOpenFileLink={fileViewer.open}
        onOpenTrack={openRelatedTrack}
        onOpenWorker={id => { if (existingSessionIds.has(id)) registry.requestOpen(id, { focusComposer: false }); }}
        onOpenSourceLink={openReportSource}
        onQuoteSelection={compactViewport || track.closedAt != null || fileViewer.path !== null ? undefined : quoteReportSelection}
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
  return (
    <>
    <TrackPage
      isReportEmpty={report === null}
      fillReading={centerActive}
      articleMasthead={effectiveCenter === undefined && !reportHidden}
      reportHidden={reportHidden}
      showWorkspaceIsolation={showWorkspaceIsolation}
      shareLinks={mailLinks.panel}
      onCreateMailLink={canManageMailLinks && track.closedAt == null ? setMailLinksOrigin : undefined}
      progressDisclosure={progressDisclosure}
      panelHeader={panelContent !== undefined ? <div className={dailyStyles.calendarPanel}>{panelContent}</div> : undefined}
      panelContent={defaultCenterActive && hasTrackReportContent ? <div className={dailyStyles.reportPanel}><PanelModule title="Daily report" icon="file">{reportRegion}</PanelModule></div> : undefined}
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
      onRevealActivitySource={revealActivitySource}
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
      cardsAction={compactViewport ? undefined : <ContextAction companion label="New terminal" tooltip="New terminal"
        icon="plus" isDisabled={workbench.pending}
        onClick={event => workbench.newSession(event.currentTarget)} />}
      recentFiles={fileViewer.recent}
      onOpenCard={workbench.reveal}
      onDeleteCard={terminalDeletion.request}
      fileViewer={fileViewer.overlay({
        sourceInsertion,
        linkPreview,
        onOpenLink: openReportLink,
        onOpenSessionLink: openSessionLink,
        linkFeedback: sessionLinkError,
        onOpenSourceLink: openReportSource,
        onQuoteSelection: compactViewport || track.closedAt != null ? undefined : quoteFileSelection,
      })}
      panel={mobilePanel}
      onOpenPanel={(kind) => { openPanel(track.id, kind); }}
      onClosePanel={() => { closePanel(track.id); }}
      mobileBackLabel={shellBack.backLabel}
      onMobileBack={shellBack.onBack}
      mobileSurfaceBackLabel={surfaceBackLabel}
      report={<>
        {sessionArrival.missing && <Banner title="This conversation no longer exists." onDismiss={sessionArrival.dismiss} />}
        {reportHeader}
        {(effectiveCenter !== undefined || reportCanHide) && <div className={conversationSurfaceStyles.embeddedSlot} hidden={!centerActive}>
          {effectiveCenter === undefined ? <div ref={setCenterHost} className={conversationSurfaceStyles.embeddedSlot} />
            : effectiveCenter.render(<div ref={setCenterHost} className={conversationSurfaceStyles.embeddedSlot} />)}
        </div>}
        {workspaceNotice != null && (arrivalAnchorId === 'workspace-setup'
          || (!centerActive && (!chat.isOpen || chat.selectedConversationId !== plannerCard?.id)))
          && <div id="workspace-setup">{workspaceNotice}</div>}
        {!defaultCenterActive && reportRegion}
      </>}
      mobileChatComposer={chat.dock}
      onMarkAllConversationsRead={showPanelConversations ? chat.markAllRead : undefined}
      conversationContextList={showPanelConversations ? chat.contextList : undefined}
      conversationList={showPanelConversations ? chat.mobileList : undefined}
      onStartConversation={showPanelConversations && track.closedAt === null ? chat.startConversation : undefined}
      conversationOpen={!centerActive && chat.isOpen}
      unread={trackReceipts.isTrackUnread(track.id, track.notifiableSessions)}
      onReply={() => openConversation(priorityConversation(rows, track.cards,
        row => trackReceipts.isUnread('conversation', row.id, row.lastTurnCompletedAt ?? null)))}
      onRenamePrimaryConversation={centeredPrimary !== undefined && chat.requestRename !== undefined
        ? () => chat.requestRename?.(centeredPrimary) : undefined}
      onRenameTrack={isMemoryTrack ? undefined : (title) => trackMutations.patch(track.id, track.areaId, { title }).then(() => undefined)}
      closedControl={closedControl}
      onDeleteTrack={isMemoryTrack ? undefined : (signal) => trackMutations.remove(track.id, track.areaId, signal)}
      onTrackDeleted={() => go({ name: 'today' })}
    />
    {mailLinks.dialog}
    {fileViewer.dialog}
    <DeleteConfirmDialog confirm={terminalDeletion} copy={DELETE_TERMINAL_COPY} />
    <div data-nc-conversation-drawer-host="">
      <div className={conversationSurfaceStyles.history}>{chat.drawer}</div>
    </div>
    </>
  );
}
