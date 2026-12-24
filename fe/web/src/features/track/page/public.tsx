import { ActivityLocator } from './activity-locator.tsx';
import type { TrackActivitySource } from '../../../../../core/domain/activity.ts';
import { IconButton, Button } from '../../../ui/button/public.tsx';
import { activityLabelOf } from '../../../../../core/domain/activity.ts';
import inventoryStyles from './inventory.module.css';
import { LayerDismissal } from '../../../ui/dialog/public.tsx';
import { LayerDepthProvider } from '../../../ui/layer/public.tsx';
import type { TrackClosedControl } from './closed-control.ts';
import { NO_ISOLATION_LABEL, NO_ISOLATION_EXPLANATION } from '../../../../../core/domain/workspace-isolation.ts';
import { ExplanationBadge } from '../../../ui/explanation-badge/public.tsx';
import type { DialogOrigin } from '../../../ui/dialog/public.tsx';
import { ContextAction, ContextFrame, ContextGroup } from '../../../ui/panel-card/context.tsx';
import { EmptyState } from '../../../ui/empty-state/public.tsx';
import { TrackTitle } from '../title/public.tsx';
// The `/track/$trackId` surface. Presentational: every mutation and navigation leaves through a callback,
// and there is no `<a href>` anywhere on this page.

import { DropdownMenu, MoreMenu } from '../../../ui/menu/public.tsx';
import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useCompactViewport } from '../../../ui/viewport/public.ts';

import { DELETE_FAILURES, DELETE_TEXT, writeFailureText } from '../../../../../core/domain/failure-class.ts';
import type { ReportOutlineItem } from '../../../../../core/domain/report.ts';
import type { ReportTaskRow } from '../../../../../core/domain/track-task-inventory.ts';
import {
  TRACK_PATCH_FAILURES, TRACK_PATCH_TEXT, UNTITLED_TRACK_LABEL, trackActivityState, trackDisplayTitle, type Track,
} from '../../../../../core/domain/track.ts';
import type { TerminalDto } from '../../../../../core/api/perga-v1.ts';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { DELETE_TRACK_COPY } from '../delete-copy.ts';
import { EditableTitle, type EditableTitleProps } from '../../../ui/editable-title/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { MobileList, MobileListItem, MobileListPage } from '../../../ui/mobile-list/public.tsx';
import { MobileHeader } from '../../../ui/mobile-header/public.tsx';
import { PageHeader } from '../../../ui/page-header/public.tsx';
import {
  OperationFeedback, DeleteConfirmDialog, useDeleteConfirm,
} from '../../../ui/operation-feedback/public.tsx';
import { PanelCard } from '../../../ui/panel-card/public.tsx';
import { returnFocusProps } from '../../../ui/return-focus/public.ts';
import { useState } from '../../../ui/state/public.ts';
import { deriveTrackPageView } from '../../../../../core/view/track-page.ts';
import type { RowModuleView, TrackPageView } from '../../../../../core/view/panel.ts';
import { TrackClosedBadge } from '../closed-badge/public.tsx';
import { makeDesktopPainter, paintDesktopPanel, type DesktopPainterDeps } from './desktop-painter.tsx';
import { makeMobilePainter, paintMobileModule } from './mobile-painter.tsx';
import { MobileTitleReadView } from './mobile-title-read-view.tsx';
import styles from './page.module.css';

/** The mobile drill-down pages: two that are not row modules, plus one per row module the view model names. The renderer special-cases exactly those two and sends every other member through `paintMobileModule`. */
type MobilePanelKind = 'outline' | Exclude<RowModuleView['key'], 'work'> | 'conversations';

export type TrackPageProps = Readonly<{
  track: Pick<Track, 'id' | 'title' | 'closedAt' | 'working' | 'attention' | 'cards' | 'originTrackId' | 'activitySources'> & Partial<Pick<Track, 'isolation' | 'updatedAt' | 'cwd'>>;
  onOpenOriginTrack?: (trackId: string) => void;
  /** Fill the reading column with an app-owned interactive surface. */
  fillReading?: boolean;
  /** Give a standalone reading surface the complete workspace width. */
  hideEmptyPanel?: boolean;
  /** The centered conversation owns this visit's reading column. */
  reportHidden?: boolean;
  /** Render the desktop title as an editorial masthead in the reading column (viewport-invariant). */
  articleMasthead?: boolean;
  isReportEmpty?: boolean;
  /** Daily planning surfaces have no checkout isolation to explain. */
  showWorkspaceIsolation?: boolean;
  onRevealActivitySource?: (source: TrackActivitySource) => void;
  /** Visit-scoped choice supplied by the route owner, independently for each Track. */
  progressDisclosure?: DesktopPainterDeps['progressDisclosure'];
  /** App-composed panel header: rendered at the top of the desktop card before Conversations, and before panelContent on compact screens. */
  panelHeader?: ReactNode;
  /** App-composed panel module: shares the desktop card, precedes the report on compact screens. */
  panelContent?: ReactNode;
  terminals: readonly TerminalDto[];
  /** Track sessions back the Progress entries. */
  existingSessionIds: ReadonlySet<string>;
  /** The Track snapshot's task rows with a Report anchor. */
  tasks: readonly ReportTaskRow[];
  /** Report anchors rendered as a separate mobile list instead of a margin rail. */
  outlineItems?: readonly ReportOutlineItem[];
  /** The panel card's second module, composed by `app/router` (features/chat). */
  /** The report document, composed by `app/router` (features/report). */
  report?: ReactNode;
  /** A compact reading introduction supplied by the page owner. */
  mobileReportIntro?: ReactNode;
  conversationList?: ReactNode;
  /** App-composed desktop conversation items; mobile retains its own history list. */
  conversationContextList?: ReactNode;
  /** The conversation module head's `+`, composed by `app/router`. */
  mobileChatComposer?: ReactNode;
  unread?: boolean;
  onReply?: () => void;
  conversationOpen?: boolean;
  /** Any active foreground drawer makes the painted mobile panel inaccessible. */
  mobilePanelObscured: boolean;
  /** Starts Chat from the desktop header or the mobile Report action. */
  onStartConversation?: () => void;
  onMarkAllConversationsRead?: () => void;
  shareLinks?: ReactNode;
  onShareTrack?: (origin: DialogOrigin) => void;
  onCreateMailLink?: (origin: DialogOrigin) => void;
  /** The Terminals module head's `+`, composed by `app/router`. */
  cardsAction?: ReactNode;
  /** Opens a new terminal from the desktop header when the companion panel is hidden. */
  onCreateTerminal?: (opener: HTMLButtonElement) => void;
  creatingTerminal?: boolean;
  /** Browser-local file history, composed by the report feature through app. */
  recentFiles?: ReactNode;
  onOpenCard?: (cardId: string) => void;
  onDeleteCard?: (cardId: string, origin: DialogOrigin) => void;
  /** Reveal a task's block in the document — the same landing the outline, a
   *  `perga://` link and a backlink all use. */
  onOpenTask?: (blockId: string) => void;
  onOpenOutline?: (blockId: string) => void;
  fileViewer?: Readonly<{ backLabel?: string; label: string; fullPath: string; title?: ReactNode; render: (hasBackFocus: () => boolean) => ReactNode; onClose: () => void }>;
  /** Which secondary panel the mobile report is showing, or `null`. The panel is a navigation destination, so its identity lives in the URL and `app/router` reads it. */
  panel?: MobilePanelKind | null;
  onOpenPanel?: (panel: MobilePanelKind) => void;
  onClosePanel?: () => void;
  mobileBackLabel?: string;
  mobileSurfaceBackLabel?: string;
  onMobileBack?: () => void;
  /** Optional app-owned phone header slot; this feature keeps ownership of actions and focus. */
  mobileHeaderActionsHost?: HTMLElement | null;
  /** `null` reserves the shell header while its title host mounts. */
  mobileHeaderTitleHost?: HTMLElement | null;
  areaName?: string;
  onOpenMobileArea?: () => void;
  mobileReportTitleOnScroll?: boolean;
  mobileTitleReadView?: EditableTitleProps['readView'];
  /** The server's capabilities; at most one is true, so the menu offers Close or Reopen, never both. */
  canReopenTrack: boolean;
  canCloseTrack: boolean;
  onRenameTrack?: (title: string) => void | Promise<void>;
  onRenamePrimaryConversation?: () => void;
  closedControl?: TrackClosedControl;
  onDeleteTrack?: (signal: AbortSignal) => void | Promise<void>;
  /** After a delete that holds, the server's answer or a 404 to a retry alike. */
  onTrackDeleted?: () => void;
}>;

function formatFolioDate(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `Updated ${yyyy}-${mm}-${dd}`;
}

function isPastMobileHeading(page: HTMLElement, heading: HTMLElement): boolean {
  return page.scrollTop > 0 && heading.getBoundingClientRect().bottom <= page.getBoundingClientRect().top;
}

function directoryLeafOf(cwd: string | undefined, trackId: string): string | null {
  if (cwd === undefined) return null;
  const trimmed = cwd.trim().replace(/[\\/]+$/, '');
  if (trimmed === '') return null;
  const parts = trimmed.split(/[\\/]/);
  const leaf = parts[parts.length - 1] || null;
  if (leaf === null || leaf === trackId) return null;
  return leaf;
}

/** The view model's module under `key`, by key rather than by index. Missing is an error rather than an empty page. */
function rowModule(view: TrackPageView, key: RowModuleView['key']): RowModuleView {
  const found = view.rowModules.find((module) => module.key === key);
  if (found === undefined) throw new Error(`the track page view has no ${key} module`);
  return found;
}

export function TrackPage({ isReportEmpty = false, fillReading = false, hideEmptyPanel = false, reportHidden = false, articleMasthead = !fillReading, showWorkspaceIsolation = true, mobileReportIntro, mobileChatComposer,
  panelHeader, panelContent, progressDisclosure, onRevealActivitySource, track, terminals, existingSessionIds, tasks, outlineItems = [], report, conversationList, conversationContextList,
  shareLinks, onShareTrack, onCreateMailLink, onStartConversation, onMarkAllConversationsRead, conversationOpen = false, mobilePanelObscured, unread = false, onReply,
  cardsAction, onCreateTerminal, creatingTerminal = false, recentFiles, onOpenCard, onDeleteCard, onOpenTask, onOpenOutline, fileViewer,
  panel = null, onOpenPanel, onClosePanel,
  mobileBackLabel = 'Workspace', mobileSurfaceBackLabel = 'Report', onMobileBack, mobileHeaderActionsHost = null, mobileHeaderTitleHost, areaName, onOpenMobileArea, mobileReportTitleOnScroll = false, mobileTitleReadView,
  canReopenTrack, canCloseTrack, onRenameTrack, onRenamePrimaryConversation, onOpenOriginTrack, closedControl, onDeleteTrack, onTrackDeleted,
}: TrackPageProps) {
  const compactViewport = useCompactViewport();
  const desktopPanelHidden = !compactViewport && (hideEmptyPanel || reportHidden);
  const headerActionsHost = compactViewport ? mobileHeaderActionsHost : null;
  const titleSlotRef = useRef<HTMLDivElement | null>(null);
  const lastFocusedTitleRef = useRef<HTMLElement | null>(null);
  const titleReadControlRef = useRef<HTMLElement | null>(null);
  const mobileDocTitleRef = useRef<HTMLHeadingElement>(null);
  const mobileTitleEditRef = useRef<(() => void) | null>(null);
  const [canEditMobileTitle, setCanEditMobileTitle] = useState(false);
  const registerMobileTitleEdit = useCallback((begin: (() => void) | null) => {
    mobileTitleEditRef.current = begin;
    setCanEditMobileTitle(begin !== null);
  }, []);
  const desktopBackLabel = fileViewer?.backLabel !== undefined ? 'Back to ' + fileViewer.backLabel : 'Back to track';
  const closeSurface = fileViewer?.onClose;
  const usesShellHeader = compactViewport && mobileHeaderTitleHost !== undefined && closeSurface === undefined;
  const titleInHeader = usesShellHeader && mobileHeaderTitleHost !== null;
  const hasMobileTitleReadView = titleInHeader && onRenameTrack !== undefined && mobileTitleReadView !== undefined;
  useLayoutEffect(() => {
    const slot = titleSlotRef.current;
    // Only static titles follow the shell's centre slot. The read control uses
    // a portal and its editor uses the document column, even when scrolled.
    if (slot === null || !titleInHeader || mobileHeaderTitleHost == null || hasMobileTitleReadView) return;
    const place = () => {
      const box = mobileHeaderTitleHost.getBoundingClientRect();
      Object.assign(slot.style, {
        position: 'fixed', top: `${box.top}px`, left: `${box.left}px`,
        width: `${box.width}px`, height: `${box.height}px`,
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(mobileHeaderTitleHost);
    return () => {
      observer.disconnect();
      Object.assign(slot.style, { position: '', top: '', left: '', width: '', height: '' });
    };
  }, [mobileHeaderTitleHost, titleInHeader, hasMobileTitleReadView]);
  useLayoutEffect(() => {
    const focused = lastFocusedTitleRef.current;
    const restore = () => {
      if (focused !== null && lastFocusedTitleRef.current === focused && document.activeElement === document.body) {
        titleReadControlRef.current?.focus({ preventScroll: true });
      }
    };
    restore();
    const frame = requestAnimationFrame(restore);
    return () => cancelAnimationFrame(frame);
  }, [titleInHeader]);

  const deletion = useDeleteConfirm((_id, signal) => onDeleteTrack?.(signal), writeFailureText(DELETE_FAILURES, DELETE_TEXT), onTrackDeleted);
  const offeredClosedAction = closedControl === undefined ? null : canReopenTrack ? 'reopen' : (canCloseTrack ? 'close' : null);
  const activity = trackActivityState(track, unread);
  const activityLabel = activityLabelOf(activity);
  const headerBackRef = useRef<HTMLButtonElement>(null);
  const mobileBackRef = useRef<HTMLButtonElement>(null);
  const mobileHeaderRef = useRef<HTMLDivElement>(null);
  const hasBackFocus = () => {
    const active = document.activeElement;
    return active !== null && (
      headerBackRef.current === active
      || mobileBackRef.current === active
      || headerBackRef.current?.parentElement?.contains(active) === true
      || mobileHeaderRef.current?.contains(active) === true
    );
  };
  const mobilePanelOpen = panel !== null;
  const mobilePanelKind: MobilePanelKind = panel ?? 'cards';
  const trackWorkActions = [
    ...(offeredClosedAction === 'reopen' ? [
      { label: 'Reopen', isDisabled: closedControl?.pending, onClick: () => closedControl?.setClosed('reopen').catch(() => false) },
    ] : []),
    ...(offeredClosedAction === 'close' ? [
      { label: 'Close', isDisabled: closedControl?.pending, onClick: () => closedControl?.setClosed('close').catch(() => false) },
    ] : []),
  ];
  const desktopSourceRef = useRef<HTMLSpanElement | null>(null);
  const deleteTrackAction = (origin: DialogOrigin) => ({ label: 'Delete track', variant: 'destructive' as const, onClick: () => deletion.request(track.id, origin) });
  const trackMutationActions = [
    ...(onRenamePrimaryConversation === undefined ? [] : [{ label: 'Rename Primary conversation', onClick: onRenamePrimaryConversation }]),
    ...trackWorkActions,
    ...(!compactViewport && onCreateMailLink !== undefined ? [{ label: 'New mail link', onClick: () => {
      desktopActionsRef.current?.focus({ preventScroll: true });
      onCreateMailLink({ kind: 'anchor', anchor: { ref: desktopSourceRef }, unavailable: 'surface-center' });
    } }] : []),
    ...(!compactViewport && onShareTrack !== undefined ? [{ label: 'Share track', onClick: () => {
      desktopActionsRef.current?.focus({ preventScroll: true });
      onShareTrack({ kind: 'anchor', anchor: { ref: desktopSourceRef }, unavailable: 'surface-center' });
    } }] : []),
    ...(trackWorkActions.length > 0 && onDeleteTrack !== undefined ? [{ type: 'divider' as const }] : []),
    ...(onDeleteTrack === undefined ? [] : [deleteTrackAction({ kind: 'anchor', anchor: { ref: desktopSourceRef }, unavailable: 'surface-center' })]),
  ];
  /* The desktop panel goes through `core/view`: one derivation, one traversal, one painter. This file may not spell a projection marker; `desktop-projection.test.tsx` scans for that. */
  /* `activity` is the track itself: `Track` carries the overlay-derived
     `cards` verdicts, and that field is all the derivation is typed to read. */
  const panelView = deriveTrackPageView({ terminals, existingSessionIds, tasks, activity: track });
  const desktopConversations = conversationContextList ?? conversationList;
  const hasDesktopConversations = desktopConversations !== undefined || onStartConversation !== undefined;
  const [workbenchOpen, setWorkbenchOpen] = useState<boolean>();
  const extraProgressSources = track.activitySources.filter(({ target }) => target.kind === 'task'
    && !tasks.some(task => task.blockId === target.blockId));
  const desktopPainter = makeDesktopPainter({ cardsAction, onOpenCard, onOpenTask, onDeleteCard, progressDisclosure,
    workbenchDisclosure: { open: workbenchOpen, onOpenChange: setWorkbenchOpen },
    extraProgressSources,
    onRevealActivitySource,
    suppressEmpty: hasDesktopConversations || recentFiles !== undefined || panelHeader !== undefined,
  });
  const [desktopActionsOpen, setDesktopActionsOpen] = useState(false);
  const [pageScrolled, setPageScrolled] = useState(false);
  const scrollTitleInHeader = hasMobileTitleReadView && mobileReportTitleOnScroll;
  const hideMobileReadTitle = scrollTitleInHeader && !pageScrolled;
  const mobileDocHeaderRef = useRef<HTMLElement>(null);
  const pageRef = useRef<HTMLElement>(null);
  const reportOffset = useRef<number | null>(null);
  const fileOpen = fileViewer !== undefined;
  useLayoutEffect(() => {
    const page = pageRef.current;
    const top = reportOffset.current;
    if (page === null || top === null) return;
    if (fileOpen && top > page.scrollHeight - page.clientHeight) {
      // The sticky file surface can reduce the hidden Report's scroll range.
      // Keep its last offset available without changing the viewport's layout.
      page.style.setProperty('--file-scroll-end', `${top + page.clientHeight - 1}px`);
    } else {
      page.style.removeProperty('--file-scroll-end');
    }
    page.scrollTop = top;
  }, [fileOpen]);
  const mastheadRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const page = pageRef.current;
    const heading = mobileDocHeaderRef.current;
    if (!scrollTitleInHeader || page === null || heading === null) return;
    const sync = () => setPageScrolled(isPastMobileHeading(page, heading));
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(heading);
    return () => observer.disconnect();
  }, [scrollTitleInHeader]);
  const desktopActionsRef = useRef<HTMLButtonElement | null>(null);
  const mobilePanelRef = useRef<HTMLElement | null>(null);
  const shareTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mobileActionsRef = useRef<HTMLSpanElement | null>(null);
  const previousPanel = useRef<MobilePanelKind | null>(null);

  const dismissalLayer = <LayerDismissal {...{
    isActive: mobilePanelOpen && !mobilePanelObscured,
    onDismiss: () => onClosePanel?.(),
    getContainer: () => mobilePanelRef.current,
  }} />;

  /* Focus: opening moves it into the panel container; closing returns it to the menu that opened it. Driven off `panel`, not the click, so the hardware Back button and a cold-start `?panel=` deep link behave too. */
  useEffect(() => {
    const previous = previousPanel.current;
    previousPanel.current = panel;
    if (panel !== null) {
      if (previous === null) mobilePanelRef.current?.focus({ preventScroll: true });
      return;
    }
    if (previous === null) return;
    const titleControl = mobileHeaderTitleHost?.querySelector<HTMLElement>('[data-nc-page-title]');
    const trigger = titleControl?.closest('[inert]') === null ? titleControl : mobileActionsRef.current?.querySelector('button');
    trigger?.focus({ preventScroll: true });
  }, [panel, mobileHeaderTitleHost]);

  /** Panel changes are immediate; the route remains their navigation owner. */
  const openMobilePanel = (kind: MobilePanelKind) => {
    onOpenPanel?.(kind);
  };
  const closeMobilePanel = () => {
    onClosePanel?.();
  };

  /* Rebuilt per render, like the desktop's: the page chrome it closes over —
     where Back goes — is a fact about this render. */
  const mobilePainter = makeMobilePainter({
    extraProgressSources,
    onRevealActivitySource,
    // Task reveal owns clearing its panel route; do not close it a second time.
    onOpenTask,
    backLabel: mobileSurfaceBackLabel,
    onBack: closeMobilePanel,
  });

  const mobileActions = closeSurface === undefined && showWorkspaceIsolation ? (
    <span className={styles.mobilePanelButton} ref={mobileActionsRef}>
      <MoreMenu
        label="Track actions"
        alignment="end"
        variant="ghost"
        size="lg"
        items={[
          ...(outlineItems.length > 0
            ? [{ label: 'Outline', onClick: () => openMobilePanel('outline') }]
            : []),
          /* The module sequence is this menu: derived from `rowModules`, so a module the view model gains, loses or reorders moves the menu with it. `Outline` and `Conversations` are not row modules. */
          ...panelView.rowModules.filter(module => onDeleteTrack !== undefined || module.rows.length > 0).map((module) => ({
            label: module.title,
            onClick: () => openMobilePanel(module.key),
          })),
          { label: 'Conversations', onClick: () => openMobilePanel('conversations') },
          ...(trackWorkActions.length > 0 || canEditMobileTitle || onDeleteTrack !== undefined ? [{ type: 'divider' as const }] : []),
          ...trackWorkActions,
          ...(trackWorkActions.length > 0 && (canEditMobileTitle || onDeleteTrack !== undefined) ? [{ type: 'divider' as const }] : []),
          ...(canEditMobileTitle ? [{ label: 'Edit track', onClick: () => mobileTitleEditRef.current?.() }] : []),
          ...(onDeleteTrack === undefined ? [] : [deleteTrackAction({ kind: 'anchor', anchor: { ref: mobileActionsRef }, unavailable: 'surface-center' })]),
        ]}
      />
    </span>
  ) : undefined;

  // Keep the EditableTitle host viewport- and overlay-invariant so resizing or opening a file viewer never unmounts an active rename draft or shifts report scrollTop.
  const usesMastheadHost = articleMasthead;
  const showArticleMasthead = !compactViewport && usesMastheadHost;
  const isDirectFolder = showWorkspaceIsolation && track.isolation === 'none';
  const folioDate = isReportEmpty ? null : formatFolioDate(track.updatedAt);
  const folioScope = areaName ?? directoryLeafOf(track.cwd, track.id) ?? (isDirectFolder ? NO_ISOLATION_LABEL : null);
  const { originTrackId } = track;
  const originLink = originTrackId === undefined || onOpenOriginTrack === undefined ? null : (
    <button type="button" className={styles.originLink} onClick={() => { onOpenOriginTrack(originTrackId); }}>
      Origin track
    </button>
  );

  const titleBlock = (
    <div className={styles.titleSlot} ref={titleSlotRef}>
      <div
        className={titleInHeader ? styles.mobileHeaderIdentity : showArticleMasthead ? styles.mastheadCluster : styles.titleCluster}
        onFocusCapture={(event) => { lastFocusedTitleRef.current = event.target; }}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) lastFocusedTitleRef.current = null;
        }}
      >
        <h1 className={showArticleMasthead ? styles.mastheadHeading : styles.titleHeading}>
          {onRenameTrack === undefined
            ? <span className={showArticleMasthead ? styles.mastheadTitle : styles.title} data-nc-page-title={!usesMastheadHost || closeSurface === undefined ? '' : undefined}><TrackTitle track={track} /></span>
            : <EditableTitle value={track.title} placeholder={UNTITLED_TRACK_LABEL}
                displayContent={<TrackTitle track={track} />} emptyCommit="clear" onCommit={onRenameTrack}
                readCommitFailure={writeFailureText(TRACK_PATCH_FAILURES, TRACK_PATCH_TEXT.rename)} editLabel="Rename track" inputLabel="Track title"
                className={showArticleMasthead ? styles.mastheadTitle : hasMobileTitleReadView ? styles.mobileDocTitle : styles.title}
                isPageTitle={!usesMastheadHost || closeSurface === undefined} titleRef={titleReadControlRef}
                editActions={hasMobileTitleReadView ? ({ cancel, save, pending }) => (
                  <span className={styles.renameActions}>
                    {createPortal(<span hidden data-nc-track-header-state="editing" />, mobileHeaderTitleHost)}
                    <Button label="Cancel" variant="tertiary" isDisabled={pending} onClick={cancel} />
                    Edit track
                    <Button label="Save" variant="ghost" busy={pending} onClick={save} />
                  </span>
                ) : undefined}
                readView={hasMobileTitleReadView ? (controls) => <MobileTitleReadView
                  controls={controls} host={mobileHeaderTitleHost} register={registerMobileTitleEdit}
                  view={(readControls) => (
                    <div className={styles.mobileOriginTitle} inert={hideMobileReadTitle} aria-hidden={hideMobileReadTitle || undefined}>
                      {mobileTitleReadView(hideMobileReadTitle ? {
                        ...readControls,
                        isPageTitle: false,
                        titleRef: (node) => readControls.titleRef(node === null ? null : mobileDocTitleRef.current),
                      } : readControls)}
                      {!scrollTitleInHeader && originLink}
                      {!scrollTitleInHeader && areaName === undefined && activity !== 'working' && (
                        <ActivityIndicator state={activity} spoken={activityLabel} />
                      )}
                    </div>
                  )} /> : undefined} />}
        </h1>
        {(!compactViewport || (titleInHeader && !hasMobileTitleReadView)) && originLink}
        {!titleInHeader && !showArticleMasthead && isDirectFolder && <ExplanationBadge label={NO_ISOLATION_LABEL}>{NO_ISOLATION_EXPLANATION}</ExplanationBadge>}
        {!titleInHeader && <TrackClosedBadge closedAt={track.closedAt} />}
        {compactViewport && !hasMobileTitleReadView && activity !== 'working' && (
          <ActivityIndicator state={activity} spoken={activityLabel} />
        )}
      </div>
    </div>
  );

  const hasMobileDocArea = areaName !== undefined || onOpenMobileArea !== undefined;
  const fileTitle = fileViewer === undefined ? undefined
    : (fileViewer.title ?? <span className={styles.headerFilePath} title={fileViewer.fullPath}>{fileViewer.label}</span>);

  return (
    <section
      ref={pageRef}
      className={`${styles.page} ${fillReading ? styles.fillReading : ''} ${closeSurface !== undefined ? styles.pageOverlay : ''} ${fileOpen ? styles.pageFile : ''}`}
      data-nc-track-page=""
      data-nc-scrolled={pageScrolled ? '' : undefined}
      onScroll={(event) => {
        if (!fileOpen && !reportHidden) reportOffset.current = event.currentTarget.scrollTop;
        const mobileHeading = scrollTitleInHeader ? mobileDocHeaderRef.current : null;
        const next = mobileHeading === null
          ? event.currentTarget.scrollTop > (mastheadRef.current?.offsetHeight || 72)
          : isPastMobileHeading(event.currentTarget, mobileHeading);
        if (next !== pageScrolled) setPageScrolled(next);
      }}
    >
      {dismissalLayer}
      <PageHeader
        className={`${styles.workHeader} ${!usesMastheadHost && compactViewport && closeSurface === undefined ? styles.workHeaderInShell : ''}`}
        title={
          <>
            {closeSurface !== undefined && (
              <button
                type="button"
                data-nc-role="icon"
                className={styles.headerBack}
                aria-label={desktopBackLabel}
                title={desktopBackLabel}
                ref={headerBackRef}
                onClick={closeSurface}
              >
                <Icon name="arrow-left" />
              </button>
            )}
            {(!compactViewport && fileTitle !== undefined) ? fileTitle : usesMastheadHost ? (
              closeSurface !== undefined ? (
                <h1 className={styles.titleHeading}><span className={styles.title} tabIndex={-1} data-nc-page-title=""><TrackTitle track={track} /></span></h1>
              ) : (
                <div className={styles.runningHeadCluster}>
                  {isDirectFolder && <ExplanationBadge label={NO_ISOLATION_LABEL}>{NO_ISOLATION_EXPLANATION}</ExplanationBadge>}
                  <div className={styles.runningHeadSwap}>
                    <span className={styles.runningHeadFolio}>
                      {folioScope !== null && <span className={styles.folioScope}>{folioScope}</span>}
                      {folioScope !== null && folioDate !== null && <span className={styles.folioDot} aria-hidden="true">·</span>}
                      {folioDate !== null && <span>{folioDate}</span>}
                      {folioScope === null && folioDate === null && <span>Report</span>}
                    </span>
                    <span className={styles.runningHeadTitle} aria-hidden={!pageScrolled}><TrackTitle track={track} /></span>
                  </div>
                </div>
              )
            ) : titleBlock}
          </>
        }
        meta={!compactViewport && onShareTrack !== undefined && <Button ref={shareTriggerRef}
          isIconOnly label="Share" tooltip="Share" variant="ghost" size="sm" icon={<Icon name="share" size="sm" />} className={styles.shareTrigger}
          onClick={() => onShareTrack({ kind: 'anchor', anchor: { ref: shareTriggerRef }, unavailable: 'surface-center' })} />}
        actions={(
          <span className={styles.headerActions}>
            {!compactViewport && hideEmptyPanel && closeSurface === undefined && onCreateTerminal !== undefined && (
              <IconButton
                className={styles.headerAction}
                label="New terminal"
                tooltip="New terminal"
                variant="ghost"
                size="sm"
                icon={<Icon name="terminal" />}
                isDisabled={creatingTerminal}
                onClick={event => onCreateTerminal(event.currentTarget)}
              />
            )}
            {trackMutationActions.length > 0 && <span ref={desktopSourceRef} className={styles.trackActions}>
              <DropdownMenu
                alignment="end"
                button={{
                  ref: desktopActionsRef,
                  label: `Track actions for ${trackDisplayTitle(track.title)}`,
                  icon: <Icon name="more" />,
                  variant: 'ghost',
                  size: 'sm',
                  isIconOnly: true,
                }}
                items={trackMutationActions}
                hasChevron={false}
                isMenuOpen={desktopActionsOpen}
                onOpenChange={(isOpen) => {
                  setDesktopActionsOpen(isOpen);
                  if (!isOpen) {
                    requestAnimationFrame(() => {
                      if (document.querySelector('[role="dialog"][aria-modal="true"]') === null) desktopActionsRef.current?.focus();
                    });
                  }
                }}
              />
            </span>}
          </span>
        )}
      />

      {titleInHeader && createPortal(
        <span hidden data-nc-track-header-state={scrollTitleInHeader && pageScrolled ? 'scrolled' : undefined} />,
        mobileHeaderTitleHost,
      )}
      {headerActionsHost !== null && mobileActions !== undefined && createPortal(mobileActions, headerActionsHost)}
      {usesShellHeader ? null : <div className={styles.mobileTrackHeader} ref={mobileHeaderRef}>
        <MobileHeader
          title={trackDisplayTitle(track.title)}
          {...(compactViewport && fileTitle !== undefined
            ? { titleContent: fileTitle }
            : { titleText: <TrackTitle track={track} /> })}
          meta={fileViewer === undefined ? <>
            {isDirectFolder && <ExplanationBadge label={NO_ISOLATION_LABEL}>{NO_ISOLATION_EXPLANATION}</ExplanationBadge>}
            <TrackClosedBadge closedAt={track.closedAt} />
            {!titleInHeader && originLink}
          </> : undefined}
          level={1}
          backLabel={closeSurface === undefined ? mobileBackLabel : (fileViewer?.backLabel ?? mobileSurfaceBackLabel)}
          onBack={closeSurface ?? onMobileBack}
          backRef={mobileBackRef}
          actions={compactViewport && fileOpen && onReply !== undefined ? (
            <button type="button" className={styles.mobileFileChatAction}
              aria-label="Open conversation" aria-haspopup="dialog"
              onClick={event => {
                event.currentTarget.focus({ preventScroll: true });
                onReply();
              }}>
              <Icon name="chat" />
            </button>
          ) : headerActionsHost === null ? mobileActions : undefined}
        />
      </div>}

      <div className={styles.workspace}>
      <div
        className={hideEmptyPanel || reportHidden ? `${styles.content} ${styles.contentWithoutPanel}` : styles.content}
      >
        <div className={styles.doc} inert={fileViewer !== undefined} aria-hidden={fileViewer !== undefined ? true : undefined}>
          {usesMastheadHost && (
            <header ref={mastheadRef} className={`${styles.articleMasthead} ${titleInHeader ? styles.articleMastheadInShell : ''}`}>
              {titleBlock}
            </header>
          )}
          {compactViewport && titleInHeader && (
            <header ref={mobileDocHeaderRef} className={styles.mobileDocHeader}>
              {hasMobileTitleReadView ? (
                /* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Keep heading semantics and support F2 when focus returns here. */
                <h1 ref={mobileDocTitleRef} className={styles.mobileDocTitle}
                  tabIndex={hideMobileReadTitle ? -1 : undefined} data-nc-page-title={hideMobileReadTitle ? '' : undefined}
                  onKeyDown={hideMobileReadTitle ? (event) => {
                    if (event.key !== 'F2') return;
                    event.preventDefault();
                    mobileTitleEditRef.current?.();
                  } : undefined}><TrackTitle track={track} /></h1>
              ) : <h2 className={styles.mobileDocTitle}><TrackTitle track={track} /></h2>}
              {(hasMobileDocArea || folioDate !== null || track.closedAt !== null || (scrollTitleInHeader && originLink !== null)) && (
                <div className={styles.mobileDocMeta}>
                  {onOpenMobileArea === undefined ? (areaName !== undefined && <span>{areaName}</span>) : (
                    <button type="button" className={styles.mobileDocArea} {...returnFocusProps('report-area')}
                      aria-label={areaName === undefined ? 'Open workspace' : `Open area ${areaName}`}
                      onClick={(event) => {
                        event.currentTarget.focus({ preventScroll: true });
                        onOpenMobileArea();
                      }}>
                      <span>{areaName ?? 'Workspace'}</span>
                      <Icon name="chevron-right" size="sm" />
                    </button>
                  )}
                  {hasMobileDocArea && folioDate !== null && <span aria-hidden="true">·</span>}
                  {folioDate !== null && <span>{folioDate}</span>}
                  <TrackClosedBadge closedAt={track.closedAt} />
                  {scrollTitleInHeader && originLink}
                </div>
              )}
            </header>
          )}
          {compactViewport && mobileReportIntro}
          {compactViewport && (panelHeader !== undefined || panelContent !== undefined) && <div className={styles.compactPanelContent}><PanelCard>{panelHeader}{panelContent}</PanelCard></div>}
          {report}
        </div>
        {/* `data-nc-panel` is how `app/shell` hides this while the conversation
            drawer is open. */}
        <aside
          id="mobile-track-panel"
          ref={mobilePanelRef}
          className={`${styles.panel} ${mobilePanelOpen ? styles.mobilePanelOpen : styles.mobilePanelClosed}`}
          data-nc-panel=""
          data-nc-mobile-page={mobilePanelOpen ? 'open' : 'closed'}
          /* Programmatically focusable only — the container is where focus
             lands when the panel opens, never a Tab stop of its own. */
          tabIndex={mobilePanelOpen ? -1 : undefined}
        >
          <LayerDepthProvider><div
            className={styles.mobileListSurface}
            /* The projection's root on this surface: the two surfaces are siblings in the DOM at the same time, so a whole-page scan would read them as one tree. */
            data-nc-mobile-panel=""
            aria-hidden={mobilePanelOpen && !(compactViewport && mobilePanelObscured) ? undefined : true}
            inert={!mobilePanelOpen || (compactViewport && mobilePanelObscured)}
          >
            {mobilePanelOpen && (mobilePanelKind === 'outline' ? (
              <MobileListPage
                title="Outline"
                backLabel={mobileSurfaceBackLabel}
                onBack={closeMobilePanel}
              >
                <MobileList>
                  {outlineItems.flatMap((item) => [
                    <MobileListItem
                      key={item.blockId}
                      title={item.label}
                      meta={item.number === null ? undefined : String(item.number)}
                      onSelect={() => {
                        // The anchor navigation clears `?panel=` itself, so closing it here too would be two moves for one.
                        onOpenOutline?.(item.blockId);
                      }}
                    />,
                    ...item.children.map((child) => (
                      <MobileListItem
                        key={child.blockId}
                        title={child.label}
                        nested
                        onSelect={() => {
                          onOpenOutline?.(child.blockId);
                        }}
                      />
                    )),
                  ])}
                </MobileList>
              </MobileListPage>
            ) : mobilePanelKind === 'conversations' ? (
              <MobileListPage
                title="Conversations"
                actions={onMarkAllConversationsRead === undefined ? undefined : <IconButton
                  label="Mark all read" tooltip="Mark all read" icon={<Icon name="check-all" />}
                  variant="ghost" size="lg" onClick={onMarkAllConversationsRead} />}
                backLabel={mobileSurfaceBackLabel}
                onBack={closeMobilePanel}
              >
                {conversationList ?? <EmptyState variant="compact" icon={<Icon name="chat" />} title="No conversations yet" description="Conversations started here appear in this list." />}
              </MobileListPage>
            ) : (
              /* Every row module goes through `core/view`, in one branch: what is left of `MobilePanelKind` is exactly `RowModuleView['key']`. The four declaration words are deliberately not quoted anywhere in this file. */
              paintMobileModule(mobilePainter, rowModule(panelView, mobilePanelKind))
            ))}
          </div></LayerDepthProvider>
          <div
            className={styles.desktopPanelSurface}
            /* The projection's root on this surface; `.mobileListSurface` is a sibling in the DOM at the same time. */
            data-nc-desktop-panel=""
            aria-hidden={mobilePanelOpen || desktopPanelHidden ? true : undefined}
            inert={mobilePanelOpen || desktopPanelHidden}
          >
          <PanelCard className={inventoryStyles.workCard} companion>
            <ContextFrame companion>
              {!compactViewport && panelHeader !== undefined && <div className={inventoryStyles.panelContext}>{panelHeader}</div>}
              {onRevealActivitySource !== undefined && <ActivityLocator sources={track.activitySources} onReveal={onRevealActivitySource} />}
              {hasDesktopConversations && <ContextGroup title="Conversations" companion="conversations"
                secondaryAction={onMarkAllConversationsRead === undefined ? undefined : <ContextAction
                  companion label="Mark all read" tooltip="Mark all read" icon="check-all" onClick={onMarkAllConversationsRead} />}
                action={onStartConversation === undefined ? undefined : <ContextAction
                  companion label="New conversation" icon="plus" onClick={onStartConversation} />}>
                {desktopConversations}
              </ContextGroup>}
              {!compactViewport && panelContent !== undefined && <div className={inventoryStyles.panelContext}>{panelContent}</div>}
              {paintDesktopPanel(desktopPainter, panelView.desktop)}
              {!compactViewport && shareLinks}
              {recentFiles !== undefined && <ContextGroup title="Related" collapsible companion="section">
                {recentFiles}
              </ContextGroup>}
            </ContextFrame>
          </PanelCard>
          </div>
        </aside>
      </div>
      {fileViewer !== undefined && <LayerDepthProvider>
        <div className={styles.fileSurface}>{fileViewer.render(hasBackFocus)}</div>
      </LayerDepthProvider>}
      </div>

      {compactViewport && !conversationOpen && !mobilePanelObscured
        && closeSurface === undefined && !mobilePanelOpen && (mobileChatComposer !== undefined || onStartConversation !== undefined) && (
        mobileChatComposer !== undefined ? <div className={styles.mobileReportChatDock} data-nc-mobile-report-chat="">
          <div className={styles.mobileChatInput}>{mobileChatComposer}</div>
        </div> : (
        <Button
          className={styles.mobileReportChatFab}
          data-nc-mobile-report-chat=""
          label="Chat"
          aria-description={activityLabel ?? undefined}
          variant="primary"
          size="lg"
          icon={<><Icon name="chat" />{activity !== 'working' && <ActivityIndicator state={activity} />}</>}
          onClick={onReply ?? onStartConversation}
        />
      ))}

      <DeleteConfirmDialog confirm={deletion} copy={DELETE_TRACK_COPY} />
      {closedControl !== undefined && <OperationFeedback feedback={closedControl.feedback} />}
    </section>
  );
}
