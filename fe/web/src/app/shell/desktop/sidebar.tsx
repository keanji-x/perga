import { onlineManager } from '@tanstack/react-query';
import type { DialogOrigin } from '../../../ui/dialog/public.tsx';
import { EmptyState } from '../../../ui/empty-state/public.tsx';
import type { SidebarTrackGroups } from '../sidebar-track-groups.ts';
// The workspace rail: shared groups with owner-defined membership and actions.
import { DropdownMenu,DropdownMenuItem,DropdownMenuSubMenu } from '../../../ui/menu/public.tsx';
import { useCommittedCallback } from '../../../ui/state/committed-callback.ts';
import { useCallback,useEffect,useMemo,useRef,type DragEvent,type UIEvent } from 'react';

import { visibleAreas,type Area,type ExecutionTargetDto } from '../../../../../core/domain/area.ts';
import { DELETE_FAILURES,DELETE_TEXT,writeFailureText } from '../../../../../core/domain/failure-class.ts';
import { MARK_UNREAD_TEXT,READ_RECEIPT_FAILURES } from '../../../../../core/domain/read-receipts.ts';
import {
TRACK_PATCH_FAILURES,TRACK_PATCH_TEXT,trackDisplayTitle,userVisibleTracks,type Track,
} from '../../../../../core/domain/track.ts';
import { SIDEBAR_SECTION_IDS,moveSidebarGroup,type SidebarGroupId,type SidebarMove,type SidebarSectionId } from '../../../../../core/view/sidebar-layout.ts';
import { DELETE_TRACK_COPY } from '../../../features/track/delete-copy.ts';
import { deleteAreaCopy } from '../../../features/area/delete-copy.ts';
import { BrandMark } from '../../../ui/brand/mark.tsx';
import { Banner } from '../../../ui/banner/public.tsx';
import { Button } from '../../../ui/button/public.tsx';
import { Icon, type IconName } from '../../../ui/icon/public.tsx';
import { ListText } from '../../../ui/list-typography/public.tsx';
import { Menu } from '../../../ui/menu/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import { navigationRowPresentation,navigationRowClass as rowLayout } from '../../../ui/navigation-row/public.ts';
import {
DeleteConfirmDialog,
OperationFeedback,
useDeleteConfirm,useOperationFeedback,
} from '../../../ui/operation-feedback/public.tsx';
import { TypedDeleteBody,useTypedConfirm } from '../../../ui/typed-confirm/public.tsx';
import { useReadReceipts } from '../../providers/read-receipts.tsx';
import { useUiPreferences } from '../../providers/ui-preferences.tsx';
import type { NavTarget } from '../../router/navigation.ts';
import { pathFor, routeParamFromPath } from '../../router/navigation.ts';
import { useShortcutDisplay } from '../../shortcuts/public.ts';
import { AreaGroup } from './area-group.tsx';
import { ConnectionIndicator } from './connection-indicator.tsx';
import styles from './sidebar.module.css';
import { SidebarTrackGroup,revealSidebarRow,type GroupManagement,type RowProps } from './sidebar-group.tsx';
import { SystemUpgradeBannerHost } from '../system-upgrade-banner.tsx';

function focusSidebarRow(target: HTMLButtonElement | null | undefined) {
  target?.focus({ preventScroll: true });
  revealSidebarRow(target);
}

export type SidebarProps = Readonly<{
  areas: readonly Area[];
  executionTargets?: readonly ExecutionTargetDto[] | undefined;
  tracksByArea: ReadonlyMap<string, readonly Track[]>;
  tracks: readonly Track[];
  /** The shell's one membership projection, shared with mobile shortcuts. */
  trackGroups: SidebarTrackGroups;
  currentPath: string;
  onPrefetch?: (id: string) => void;
  renderTrackReportPreview?: RowProps['renderTrackReportPreview'];
  shareScope?: unknown;
  onSearchConversations?: () => void;
  onGo: (target: NavTarget) => void;
  onShareTrack?: (track: Track, origin: DialogOrigin) => void;
  onShareArea?: (area: Area, origin: DialogOrigin) => void;
  onRequestCreateArea: (origin: DialogOrigin) => void;
  onRequestEditArea: (area: Area, origin: DialogOrigin) => void;
  onDeleteArea: (areaId: string, signal: AbortSignal) => void | Promise<void>;
  /** Goes to the new-track page for this area, through the shell. */
  onNewTrack: (areaId: string) => void;
  onSetPinned: (trackId: string, pinned: boolean) => void | Promise<void>;
  onCloseTrack?: (trackId: string) => Promise<void>;
  onDeleteTrack: (trackId: string, signal: AbortSignal) => void | Promise<void>;
  onOpenSettings: () => void;
  /** Settings › Plugins, reachable without walking through Settings first. */
  onOpenPlugins?: (() => void) | undefined;
  /** Delegates sign-out to the session owner. */
  onSignOut?: (() => void) | undefined;
  onSetupAccount?: (() => void) | undefined;
  /** Hides the unimplemented Recipes row on Perga v1 servers. */
  /** Owned by the shell: collapsing changes the shell grid, not just the rail. */
  collapsed: boolean;
  onToggleCollapsed: () => void;
  userLabel?: string;
  nowMs?: number;
  readError?: string | null;
  activityError?: string | null;
  readLoading?: boolean;
  onRetryRead?: () => void;
}>;

/** Two initials at most; the avatar is decoration on top of a labelled button. */
export function initialsOf(label: string): string {
  const parts = label.split(/\s+/).filter((part) => part.length > 0);
  return parts.slice(0, 2).map((part) => part[0]?.toUpperCase() ?? '').join('') || '?';
}

/**
 * Pinning is not relocation: a pinned track appears in Pinned and in its area's
 * list, and in "Waiting on you" too if it needs attention. There is intentionally
 * no skip-to-main link. `userVisibleTracks` filters the kernel system area here
 * as well as in the query layer.
 */
export function Sidebar({
  areas, executionTargets, tracksByArea, tracks, trackGroups: memberships, currentPath, onPrefetch, renderTrackReportPreview, shareScope = null, onSearchConversations, onGo,
  onShareTrack, onShareArea, onRequestCreateArea, onRequestEditArea, onDeleteArea, onNewTrack, onSetPinned, onCloseTrack, onDeleteTrack,
  onOpenSettings, onOpenPlugins, onSignOut, onSetupAccount, collapsed, onToggleCollapsed,
  userLabel = 'You', nowMs, readError = null, activityError = null,
  readLoading = false, onRetryRead = () => undefined,
}: SidebarProps) {
  const preferences = useUiPreferences();
  const searchShortcut = useShortcutDisplay('search.open');
  const toggleShortcut = useShortcutDisplay('workspace.toggleSidebar');
  const createRef = useRef<HTMLSpanElement | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const areaDisclosureRefs = useRef(new Map<string, HTMLButtonElement>());
  const shortcutDisclosureRefs = useRef(new Map<Exclude<SidebarSectionId, 'areas'>, HTMLButtonElement>());
  const groupTrackRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingRead = useRef<{ id: string; group: string; index: number; path: string } | null>(null);
  const [recentReadId, setRecentReadId] = useState<string | null>(null);
  const pendingOptionsFocusRef = useRef(false);
  const pendingPinFocusRef = useRef<Readonly<{
    from: Exclude<SidebarSectionId, 'areas'>;
    trackId: string;
    expectedPinned: boolean;
  }> | null>(null);
  const trackConfirm = useDeleteConfirm(onDeleteTrack, writeFailureText(DELETE_FAILURES, DELETE_TEXT));
  const areaConfirm = useDeleteConfirm(onDeleteArea, writeFailureText(DELETE_FAILURES, DELETE_TEXT), () => onGo({ name: 'today' }));
  const writeFeedback = useOperationFeedback();
  const closingTracks = useRef(new Set<string>());

  const userAreas = useMemo(() => visibleAreas(areas), [areas]);
  const userTracks = userVisibleTracks(tracks, areas);
  const receipts = useReadReceipts();
  const isUnread = useCallback((track: Track) => receipts.isTrackUnread(track.id, track.notifiableSessions), [receipts]);
  const groups: ReadonlyArray<{ id: Exclude<SidebarSectionId, 'areas'>; title: string; tracks: readonly Track[] }> = [
    { id: 'focus', title: 'Focus', tracks: memberships.focus },
    { id: 'pinned', title: 'Pinned', tracks: memberships.pinned },
  ];

  // Saved section slots remain intact; only shortcut siblings may swap within the top region.
  const revision = preferences.getSnapshot();
  const layout = useMemo(() => {
    const areaOrder = preferences.sidebarOrder('areas', userAreas.map(area => area.id));
    const orderedAreas = areaOrder.map(id => userAreas.find(area => area.id === id)!);
    const shownAreas = orderedAreas.filter(area => preferences.sidebarGroupVisible(`area:${area.id}`));
    return { revision, preferences, areaOrder, orderedAreas, shownAreas, shownAreaIds: shownAreas.map(area => area.id),
      sectionOrder: preferences.sidebarOrder('sections', SIDEBAR_SECTION_IDS) };
  }, [revision, preferences, userAreas]);
  const { areaOrder, orderedAreas, shownAreas, shownAreaIds, sectionOrder } = layout;
  const sectionVisible = (id: SidebarSectionId) => preferences.sidebarGroupVisible(id)
    && (id === 'areas' || groups.find((group) => group.id === id)!.tracks.length > 0);
  const shownShortcuts = sectionOrder.filter((id): id is Exclude<SidebarSectionId, 'areas'> => id !== 'areas' && sectionVisible(id));
  const areaDrag = useRef<{ id: string; clientY: number | null } | null>(null);
  const [dropGap, setDropGap] = useState<number | null>(null);
  const endAreaDrag = () => {
    areaDrag.current = null;
    setDropGap(null);
  };
  // A removed disclosure can no longer deliver dragend to the list.
  useEffect(() => {
    if (areaDrag.current && !areaDisclosureRefs.current.has(areaDrag.current.id)) endAreaDrag();
  });
  const updateAreaDrop = (event: DragEvent<HTMLDivElement> | UIEvent<HTMLDivElement>) => {
    const drag = areaDrag.current;
    if (drag === null) return;
    const from = shownAreaIds.indexOf(drag.id);
    if (from < 0) return endAreaDrag();
    if ('dataTransfer' in event) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      drag.clientY = event.clientY;
    }
    const { clientY } = drag;
    if (clientY === null) return;
    // Use header midpoints so expanded Tracks don't change the target of a header drop.
    const before = shownAreaIds.findIndex(id => {
      const rect = areaDisclosureRefs.current.get(id)?.getBoundingClientRect();
      return rect !== undefined && clientY < rect.top + rect.height / 2;
    });
    const gap = before < 0 ? shownAreaIds.length : before;
    const to = gap > from ? gap - 1 : gap;
    if (event.type === 'drop') {
      if (to !== from) preferences.setSidebarOrder('areas', moveSidebarGroup(areaOrder, shownAreaIds, drag.id, to));
      endAreaDrag();
    } else {
      setDropGap(to === from ? null : gap);
      // Some browsers don't auto-scroll nested lists. Scroll events keep the line
      // and the list moving while the pointer rests at an edge.
      const { top, bottom } = event.currentTarget.getBoundingClientRect();
      const edge = 12;
      if (clientY < top + edge) event.currentTarget.scrollBy(0, clientY - top - edge);
      else if (clientY > bottom - edge) event.currentTarget.scrollBy(0, clientY - bottom + edge);
    }
  };
  const hiddenGroups = [
    ...sectionOrder.filter((id) => !preferences.sidebarGroupVisible(id)).map((id) => ({
      id, title: id === 'areas' ? 'Areas' : groups.find((group) => group.id === id)!.title,
      restore: () => preferences.setSidebarGroupVisible(id, true),
    })),
    ...orderedAreas.filter((area) => !preferences.sidebarGroupVisible(`area:${area.id}`)).map((area) => ({
      id: `area:${area.id}` as SidebarGroupId, title: `area ${area.name}`,
      restore: () => {
        preferences.setSidebarGroupVisible('areas', true);
        preferences.setSidebarGroupVisible(`area:${area.id}`, true);
      },
    })),
  ];
  const management = useCallback((id: SidebarGroupId, menuLabel: string, shortcuts: readonly string[]): GroupManagement => {
    const isArea = id.startsWith('area:');
    const key = isArea ? id.slice('area:'.length) : id;
    const shown: readonly string[] = isArea ? shownAreaIds : shortcuts;
    const order = isArea ? areaOrder : sectionOrder;
    const index = shown.indexOf(key);
    return {
      menuLabel, canMoveUp: index > 0, canMoveDown: index >= 0 && index < shown.length - 1,
      ...(isArea && shown.length > 1 && {
        onDragStart: (event: DragEvent<HTMLButtonElement>) => {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('application/x-perga-area', 'move');
          areaDrag.current = { id: key, clientY: null };
        },
        dropEdge: dropGap === index ? 'before' : dropGap === shown.length && index === shown.length - 1 ? 'after' : undefined,
      }),
      onMove: (direction: SidebarMove) => preferences.setSidebarOrder(isArea ? 'areas' : 'sections', moveSidebarGroup<string>(order, shown, key, direction)),
      onHide: () => { pendingOptionsFocusRef.current = true; preferences.setSidebarGroupVisible(id, false); },
    };
  }, [areaOrder, shownAreaIds, sectionOrder, dropGap, preferences]);
  const optionsButton = () => railRef.current?.querySelector<HTMLButtonElement>('[aria-label="Sidebar view options"]');
  useEffect(() => {
    if (!pendingOptionsFocusRef.current) return;
    pendingOptionsFocusRef.current = false;
    optionsButton()?.focus();
  });

  const activeTrackId = routeParamFromPath(currentPath, '/track/') ?? null;
  const todayActive = currentPath === '/';
  const memoryActive = currentPath === pathFor({ name: 'memory' });

  const deletingArea = userAreas.find((area) => area.id === areaConfirm.target);
  const typed = useTypedConfirm(deletingArea?.name ?? '');
  const areaCopy = deleteAreaCopy(
    deletingArea?.name ?? '',
    tracksByArea.get(areaConfirm.target ?? '')?.length,
  );

  // Reveal through both shell-owned scrollports, preserving embedding hosts and manual Area collapse.
  const areasVisible = sectionVisible('areas');
  const activeAreaId = userTracks.find((track) => track.id === activeTrackId)?.areaId;
  const activeAreaExpanded = activeAreaId === undefined ? true : preferences.areaExpanded(activeAreaId);
  useEffect(() => {
    if (collapsed || activeTrackId === null) return;
    revealSidebarRow(railRef.current?.querySelector('[aria-current="page"]'));
  }, [activeTrackId, collapsed, activeAreaExpanded, areasVisible]);

  /* Pinning from Focus or unpinning from Pinned removes that shortcut row (and its
     group when empty); transfer dropped focus to the Track's surviving row or group. */
  useEffect(() => {
    if (collapsed || pendingPinFocusRef.current === null) return;
    const pending = pendingPinFocusRef.current;
    const track = userTracks.find((item) => item.id === pending.trackId);
    if (track !== undefined && (track.pinnedAt !== null) !== pending.expectedPinned) return;
    pendingPinFocusRef.current = null;
    const active = document.activeElement;
    if (active !== null && active !== document.body && active !== document.documentElement) return;
    const targetShortcut = pending.from === 'focus' ? 'pinned' : 'focus';
    const inShortcut = memberships[targetShortcut].some(row => row.id === pending.trackId);
    const target = (track === undefined ? undefined : (
      groupTrackRefs.current.get(`${targetShortcut}:${track.id}`)
      ?? groupTrackRefs.current.get(`area:${track.areaId}:${track.id}`)
      ?? (inShortcut ? shortcutDisclosureRefs.current.get(targetShortcut) : undefined)
      ?? areaDisclosureRefs.current.get(track.areaId)
    ))
      ?? shortcutDisclosureRefs.current.get(pending.from)
      ?? optionsButton();
    focusSidebarRow(target);
  });

  // Only the next projection can transfer focus. A later retry or visit must not revive this gesture.
  useEffect(() => {
    const pending = pendingRead.current;
    if (!pending) return;
    pendingRead.current = null;
    if (collapsed || pending.path !== currentPath || memberships.unread.some(row => row.id === pending.id)
      || groupTrackRefs.current.has(`${pending.group}:${pending.id}`)) return;
    const track = tracks.find(row => row.id === pending.id);
    if (!track) return;
    setRecentReadId(track.id);
    const active = document.activeElement;
    if (active !== null && active !== document.body && active !== document.documentElement) return;
    const visible = pending.group === 'focus'
      ? memberships.focus.filter(row => groupTrackRefs.current.has(`focus:${row.id}`)) : [];
    const next = visible[pending.index] ?? visible.at(-1);
    const target = (next && groupTrackRefs.current.get(`focus:${next.id}`))
      ?? areaDisclosureRefs.current.get(track.areaId) ?? optionsButton();
    focusSidebarRow(target);
  }, [memberships, tracks, currentPath, collapsed]);

  const recentRead = recentReadId === null ? undefined : userTracks.find(row => row.id === recentReadId);
  const showReadNotice = !collapsed && recentRead !== undefined && !isUnread(recentRead);
  const [noticeHovered, setNoticeHovered] = useState(false);
  const [noticeFocused, setNoticeFocused] = useState(false);
  useEffect(() => {
    if (!showReadNotice) {
      setRecentReadId(null);
      setNoticeHovered(false);
      setNoticeFocused(false);
      return;
    }
    if (noticeHovered || noticeFocused) return;
    const timer = setTimeout(() => setRecentReadId(null), 8000);
    return () => clearTimeout(timer);
  }, [recentReadId, showReadNotice, noticeHovered, noticeFocused]);
  const markUnread = (id: string) => {
    pendingRead.current = null;
    void writeFeedback.run(receipts.markUnread('track', id), writeFailureText(READ_RECEIPT_FAILURES, MARK_UNREAD_TEXT));
  };
  const setTrackRef = useCallback((groupKey: string, trackId: string, element: HTMLButtonElement | null) => {
    const key = `${groupKey}:${trackId}`;
    if (element === null) groupTrackRefs.current.delete(key);
    else groupTrackRefs.current.set(key, element);
  }, []);
  const setPinnedFrom = useCommittedCallback(null, (trackId: string, next: boolean, origin?: Exclude<SidebarSectionId, 'areas'>) => {
    const pending = (origin === 'focus' && next) || (origin === 'pinned' && !next)
      ? { from: origin, trackId, expectedPinned: next }
      : null;
    if (pending !== null) pendingPinFocusRef.current = pending;
    void writeFeedback.run(
      Promise.resolve(onSetPinned(trackId, next)),
      writeFailureText(TRACK_PATCH_FAILURES, TRACK_PATCH_TEXT.pin),
    ).then((ok) => {
      if (!ok && pending !== null && pendingPinFocusRef.current === pending) {
        pendingPinFocusRef.current = null;
      }
    });
  });
  const closeTrack = useCommittedCallback(null, (track: Track, source: HTMLElement | null, origin?: Exclude<SidebarSectionId, 'areas'>) => {
    if (onCloseTrack === undefined || closingTracks.current.has(track.id)) return;
    closingTracks.current.add(track.id);
    void writeFeedback.run(onCloseTrack(track.id), writeFailureText(TRACK_PATCH_FAILURES, TRACK_PATCH_TEXT.close))
      .then(closed => {
        if (!closed) return;
        const active = document.activeElement;
        const focusMoved = active !== null && active !== document.body && active !== document.documentElement
          && !source?.contains(active);
        if (focusMoved) return;

        // Only execution or attention can have kept this row above the Area limit.
        const withinLimit = !track.working && track.attention === 'none';
        const areaKeepsRow = origin === undefined && (track.id === activeTrackId
          || (withinLimit && (preferences.areaShowsClosed(track.areaId) || isUnread(track))));
        if (source?.isConnected && areaKeepsRow) return;

        // The Track row and its shortcut group can disappear on separate refreshes.
        focusSidebarRow(areaDisclosureRefs.current.get(track.areaId) ?? optionsButton());
      })
      .finally(() => closingTracks.current.delete(track.id));
  });
  const setUnread = useCommittedCallback(null, (track: Track, id: string, unread: boolean, groupKey: string, origin?: string) => {
    if (unread) return markUnread(id);
    // Offline receipts are still queued, but reconnecting is not a sidebar interaction.
    pendingRead.current = onlineManager.isOnline() && (origin === 'focus' || track.closedAt !== null)
      ? { id, group: groupKey, index: memberships.focus.findIndex(row => row.id === id), path: currentPath }
      : null;
    receipts.markTrackRead(track);
  });
  const canMarkRead = receipts.ready && !readLoading && activityError === null;
  const canClose = onCloseTrack !== undefined;
  const requestDelete = useCommittedCallback(null, trackConfirm.request);
  const rowPropsFor = useCallback((groupKey: string, origin?: Exclude<SidebarSectionId, 'areas'>) => {
    const handleSetPinned = (id: string, next: boolean) => setPinnedFrom(id, next, origin);
    return {
      onGo,
      nowMs,
      renderTrackReportPreview,
      onSetPinned: handleSetPinned,
      onDelete: requestDelete,
      onPrefetch,
      trackRowRef: (trackId: string, element: HTMLButtonElement | null) => setTrackRef(groupKey, trackId, element),
      trackActions: (track: Track) => ({
        onShare: onShareTrack !== undefined && areas.some(area => area.id === track.areaId && area.kind === 'user')
          ? (_id: string, origin: DialogOrigin) => onShareTrack(track, origin) : undefined,
        areaPinned: layout.preferences.areaTrackPinned(track.areaId, track.id),
        onSetPinned: handleSetPinned,
        onSetAreaPinned: (id: string, next: boolean) => preferences.setAreaTrackPinned(track.areaId, id, next),
        onSetUnread: !canMarkRead ? undefined : (id: string, unread: boolean) => setUnread(track, id, unread, groupKey, origin),
        onClose: !canClose ? undefined : (source: HTMLElement | null) => closeTrack(track, source, origin),
      }),
    };
  }, [areas, canClose, canMarkRead, closeTrack, layout, nowMs, onGo, onPrefetch, onShareTrack,
    preferences, renderTrackReportPreview, requestDelete, setPinnedFrom, setTrackRef, setUnread]);

  const editArea = useCommittedCallback(null, onRequestEditArea);
  const deleteArea = useCommittedCallback(null, areaConfirm.request);
  const newTrack = useCommittedCallback(null, onNewTrack);
  const areaGroups = useMemo(() => shownAreas.map(area => ({
    area,
    management: management(`area:${area.id}`, `Area actions for ${area.name}`, []),
    onToggle: (expanded: boolean) => preferences.setAreaExpanded(area.id, expanded),
    onSetShowClosed: (show: boolean) => preferences.setAreaShowsClosed(area.id, show),
    disclosureRef: (element: HTMLButtonElement | null) => {
      if (element === null) areaDisclosureRefs.current.delete(area.id);
      else areaDisclosureRefs.current.set(area.id, element);
    },
    onShare: onShareArea === undefined ? undefined : (origin: DialogOrigin) => onShareArea(area, origin),
    onEdit: (origin: DialogOrigin) => editArea(area, origin),
    onRequestDelete: deleteArea,
    onNewTrack: newTrack,
    ...rowPropsFor(`area:${area.id}`),
  })), [shownAreas, management, preferences, onShareArea, editArea, deleteArea, newTrack, rowPropsFor]);
  const shortcutRows = useMemo(() => ({
    focus: rowPropsFor('focus', 'focus'), pinned: rowPropsFor('pinned', 'pinned'),
  }), [rowPropsFor]);

  const toggleLabel = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
  const toggleButton = (
    <button
      type="button"
      data-nc-role="icon"
      className={styles.iconButton}
      aria-label={toggleLabel}
      aria-expanded={!collapsed}
      aria-keyshortcuts={toggleShortcut.ariaKeyshortcuts}
      title={toggleShortcut.label === null ? toggleLabel : `${toggleLabel} (${toggleShortcut.label})`}
      onClick={onToggleCollapsed}
    >
      <Icon name="panel-left" />
    </button>
  );

  return (
    <nav ref={railRef} className={`${rowLayout('row')} ${styles.rail} ${collapsed ? styles.railCollapsed : ''}`} aria-label="Workspace">
      <div className={styles.brandRow}>
        {!collapsed && (
          <button
            type="button"
            data-nc-role="row"
            className={styles.brand}
            aria-label="Go to Today"
            onClick={() => onGo({ name: 'today' })}
          >
            <span className={styles.brandBadge} aria-hidden="true"><BrandMark className={styles.brandMark} /></span>
            <span className={styles.brandText}>Perga</span>
          </button>
        )}
        {collapsed && toggleButton}
        {collapsed && shareScope === null && onSearchConversations !== undefined &&
          <button type="button" data-nc-role="icon" className={styles.iconButton}
            aria-label="Search conversations"
            title={searchShortcut.label !== null ? `Search conversations (${searchShortcut.label})` : 'Search conversations'}
            aria-keyshortcuts={searchShortcut.ariaKeyshortcuts}
            onClick={onSearchConversations}><Icon name="search" /></button>}
        {collapsed && <>
          <ConnectionIndicator readError={readError} activityError={activityError} loading={readLoading} onRetry={onRetryRead} />
          <SystemUpgradeBannerHost variant="collapsed" />
        </>}
        {!collapsed && (
          <div className={`${styles.brandActions} ${rowLayout('inlineActions')}`}>
            <DropdownMenu placement="below" button={{
              label: 'Sidebar view options', icon: <Icon name="more" />,
              isIconOnly: true, variant: 'ghost', size: 'sm', className: styles.areaActionsButton,
            }}>
              <DropdownMenuSubMenu label="Hidden groups" isDisabled={hiddenGroups.length === 0}>
                {hiddenGroups.map((group) => <DropdownMenuItem key={group.id} label={`Show ${group.title}`} onClick={group.restore} />)}
              </DropdownMenuSubMenu>
            </DropdownMenu>
            {toggleButton}
          </div>
        )}
      </div>
      {!collapsed && <OperationFeedback feedback={writeFeedback} />}

      {!collapsed && (
        <>
          <div className={styles.primaryNav} data-nc-primary-nav="">
            {shareScope === null && onSearchConversations !== undefined &&
              <SearchTrigger onSearchConversations={onSearchConversations} />}
            <div className={styles.primaryNavGrid}>
              <PrimaryNavButton title="Today" icon="calendar" active={todayActive} onSelect={() => onGo({ name: 'today' })} />
              {shareScope === null && <PrimaryNavButton title="Memory" icon="book-open" active={memoryActive} onSelect={() => onGo({ name: 'memory' })} />}
            </div>
          </div>
          <div className={styles.sidebarSections}>
          {shownShortcuts.length > 0 && <div className={styles.shortcuts} data-nc-sidebar-scrollport="">
            {shownShortcuts.map((id) => {
              const group = groups.find((group) => group.id === id)!;
              return <SidebarTrackGroup key={id} title={group.title} label={group.title} level="section"
                management={management(id, `Group actions for ${group.title}`, shownShortcuts)}
                emptyState={null} tracks={group.tracks} areas={userAreas} activeTrackId={activeTrackId} markCurrent={false}
                forceExpandPreview={id === 'focus'}
                expanded={preferences.sidebarGroupExpanded(id)}
                onToggle={(value) => preferences.setSidebarGroupExpanded(id, value)}
                disclosureRef={(element) => {
                  if (element === null) shortcutDisclosureRefs.current.delete(id);
                  else shortcutDisclosureRefs.current.set(id, element);
                }}
                isUnread={isUnread} {...shortcutRows[id]} />;
            })}
          </div>}
          {areasVisible && <>
            <div className={styles.areasHeader}>
              <span className={styles.eyebrow}>Areas</span>
              <span ref={createRef} className={styles.newAreaAnchor}>
                <button
                  type="button"
                  data-nc-role="icon"
                  className={styles.newAreaButton}
                  aria-label="New area"
                  title="New area"
                  onClick={() => onRequestCreateArea({ kind: 'anchor', anchor: { ref: createRef }, unavailable: 'surface-center' })}
                >
                  <Icon name="plus" size="sm" />
                </button>
              </span>
            </div>
            <div className={styles.areaGroups} data-nc-sidebar-scrollport=""
              onDragEnter={updateAreaDrop} onDragOver={updateAreaDrop} onDrop={updateAreaDrop} onDragEnd={endAreaDrag}
              onScroll={updateAreaDrop}
              onDragLeave={event => {
                if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
                if (areaDrag.current) areaDrag.current.clientY = null;
                setDropGap(null);
              }}>
              {readError === null && !readLoading && userAreas.length === 0 && (
                <div className={styles.emptyArea}>
                  <EmptyState variant="compact" icon={<Icon name="folder" />} title="No areas yet" description="Projects and tracks are organized by area." />
                </div>
              )}

              {areaGroups.map(props => (
                <AreaGroup
                  key={props.area.id}
                  {...props} isUnread={isUnread}
                  targetLabel={executionTargets?.find(target => target.id === props.area.executionTargetId)?.label}
                  readReady={readError === null && !readLoading && activityError === null}
                  areaTracks={tracksByArea.get(props.area.id) ?? []}
                  activeTrackId={props.area.id === activeAreaId ? activeTrackId : null}
                  expanded={preferences.areaExpanded(props.area.id)}
                  showClosed={preferences.areaShowsClosed(props.area.id)}
                  memoryEnabled={shareScope === null}
                  memoryActive={currentPath === pathFor({ name: 'area-memory', areaId: props.area.id })}
                />
              ))}
            </div>
          </>}
          </div>

        </>
      )}

      {!collapsed && <div className={styles.railFooter}>
        {showReadNotice && <Banner title="Marked as read"
          description={<span className={styles.readTitle}>{trackDisplayTitle(recentRead.title)}</span>}
          onPointerEnter={() => setNoticeHovered(true)} onPointerLeave={() => setNoticeHovered(false)}
          onFocus={() => setNoticeFocused(true)} onBlur={() => setNoticeFocused(false)}
          endContent={<Button size="sm" variant="ghost" label="Mark as unread" onClick={() => {
            setRecentReadId(null);
            markUnread(recentRead.id);
            focusSidebarRow(areaDisclosureRefs.current.get(recentRead.areaId) ?? optionsButton());
          }} />} />}
        <SystemUpgradeBannerHost variant="sidebar" />
        <div className={styles.userRow}>
            <Menu
              items={[
                { label: 'Settings', onSelect: onOpenSettings },
                ...(onOpenPlugins === undefined ? [] : [{ label: 'Plugins', onSelect: onOpenPlugins }]),
                ...(onSetupAccount === undefined
                  ? (onSignOut === undefined ? [] : [{ label: 'Sign out', onSelect: onSignOut }])
                  : [{ label: 'Set up account & password…', onSelect: onSetupAccount }]),
              ]}
              wrapClassName={styles.menuWrap}
              menuClassName={styles.menu}
              itemClassName={styles.menuItem}
              trigger={(triggerProps) => (
                <button
                  {...triggerProps}
                  type="button"
                  data-nc-role="icon"
                  className={styles.avatar}
                  aria-label={`Account menu for ${userLabel}`}
                >
                  {initialsOf(userLabel)}
                </button>
              )}
            />
            <span className={styles.userName} aria-hidden="true">{userLabel}</span>
            <ConnectionIndicator readError={readError} activityError={activityError} loading={readLoading} onRetry={onRetryRead} />
            <button
              type="button"
              data-nc-role="icon"
              className={`${styles.iconButton} ${styles.userSettingsButton}`}
              aria-label="Open settings"
              title="Settings"
              onClick={onOpenSettings}
            >
              <Icon name="settings" size="sm" />
            </button>
        </div>
      </div>}

      <DeleteConfirmDialog confirm={trackConfirm} copy={DELETE_TRACK_COPY} />
      {/* Deleting an area cascades to every track inside it: the one operation that
                earns a typed confirm. */}
      <DeleteConfirmDialog confirm={areaConfirm} copy={areaCopy} blocked={!typed.matches} initialFocusRef={typed.inputRef}
        body={<TypedDeleteBody copy={areaCopy} expected={deletingArea?.name ?? ''}
          value={typed.value} inputRef={typed.inputRef} onChange={typed.setValue} />} />
    </nav>
  );
}

function SearchTrigger({ onSearchConversations }: Readonly<{ onSearchConversations: () => void }>) {
  const row = navigationRowPresentation({ kind: 'entry', depth: 0 });
  const shortcut = useShortcutDisplay('search.open');
  return <div className={`${styles.areaRowWrap} ${styles.searchTriggerWrap} ${row.className}`}>
    <button type="button" data-nc-role="row" className={`${styles.searchTrigger} ${rowLayout('content')}`}
      aria-label="Search conversations" aria-keyshortcuts={shortcut.ariaKeyshortcuts} onClick={onSearchConversations}>
      <span className={rowLayout('leading')} aria-hidden="true"><Icon name="search" /></span>
      <span className={styles.searchTriggerLabel}>Search</span>
      {shortcut.label !== null && (
        <span className={styles.searchShortcut} aria-hidden="true">{shortcut.label}</span>
      )}
    </button>
  </div>;
}

function PrimaryNavButton({ title, icon, active, onSelect }: Readonly<{
  title: string; icon: IconName; active: boolean; onSelect: () => void;
}>) {
  const row = navigationRowPresentation({ kind: 'entry', depth: 0 });
  return <button
    type="button"
    data-nc-role="row"
    className={`${styles.primaryNavButton} ${active ? styles.primaryNavActive : ''}`}
    aria-current={active ? 'page' : undefined}
    onClick={onSelect}
  >
    <span className={styles.primaryNavIcon} aria-hidden="true"><Icon name={icon} size="sm" /></span>
    <ListText tone={row.tone} emphasis={active ? 'selected' : 'medium'} className={styles.primaryNavLabel} title={title}>{title}</ListText>
  </button>;
}
