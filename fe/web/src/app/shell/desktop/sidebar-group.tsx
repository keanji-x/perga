import { activityLabelOf } from '../../../../../core/domain/activity.ts';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { EmptyState, type EmptyStateSchema } from '../../../ui/empty-state/public.tsx';
import type { DialogOrigin } from '../../../ui/dialog/public.tsx';
// Shared disclosure and Track list for every desktop sidebar group.
import { memo, useEffect, useId, useRef, type DragEventHandler, type ReactNode } from 'react';
import { DropdownMenu, DropdownMenuItem, DropdownMenuDivider } from '../../../ui/menu/public.tsx';
import type { SidebarMove } from '../../../../../core/view/sidebar-layout.ts';
import { useCollapsible } from '../../../ui/collapsible/public.tsx';

import { areaOf, type Area } from '../../../../../core/domain/area.ts';
import { AREA_TRACK_LIMIT, limitAreaTracks, groupTrackIndicator, type Track, type TrackIndicator } from '../../../../../core/domain/track.ts';
import { TrackRow } from '../../../features/track/row/public.tsx';
import { SpringRotation } from '../../../ui/motion/rotation.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { ListText } from '../../../ui/list-typography/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import type { NavTarget } from '../../router/navigation.ts';
import styles from './sidebar.module.css';
import { navigationRowClass as rowLayout, navigationRowPresentation, type NavigationEntrySpec } from '../../../ui/navigation-row/public.ts';
import ownStyles from './area-group.module.css';

/** Reveal both shell-owned scrollports without moving an embedding host. */
export function revealSidebarRow(element: Element | null | undefined) {
  const options = { block: 'nearest', container: 'nearest' } as ScrollIntoViewOptions & { container: 'nearest' };
  element?.closest('[data-nc-sidebar-scrollport]')?.scrollIntoView?.(options);
  element?.scrollIntoView?.(options);
}

export type RowProps = Readonly<{
  onPrefetch?: (trackId: string) => void;
  isUnread: (track: Track) => boolean;
  onGo: (target: NavTarget) => void;
  nowMs?: number;
  onSetPinned: (trackId: string, pinned: boolean) => void;
  onDelete?: (trackId: string, origin: DialogOrigin) => void;
  trackActions?: (track: Track) => NonNullable<Parameters<typeof TrackRow>[0]['actions']>;
  trackRowRef?: (trackId: string, element: HTMLButtonElement | null) => void;
  renderTrackReportPreview?: (trackId: string, openReport: () => void) => ReactNode;
}>;

export type GroupManagement = Readonly<{
  menuLabel: string;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMove: (direction: SidebarMove) => void;
  onHide: () => void;
  onDragStart?: DragEventHandler<HTMLButtonElement>;
  dropEdge?: 'before' | 'after';
}>;

type GroupProps = Readonly<{
  title: string;
  /** Distinguishes an Area disclosure from a workspace-wide group. */
  label: string;
  expanded: boolean;
  onToggle: (expanded: boolean) => void;
  level: 'section' | 'area';
  management: GroupManagement;
  extraMenuItems?: (origin: DialogOrigin) => ReactNode;
  actions?: ReactNode;
  activity?: TrackIndicator;
  disclosureRef?: (element: HTMLButtonElement | null) => void;
}>;

/** Group geometry, disclosure and action slots; hosts supply membership and actions. */
export function SidebarGroup({ title, label, expanded, onToggle, level, management, extraMenuItems, actions, disclosureRef, activity, children }: GroupProps & {
  children: ReactNode;
}) {
  const activityId = useId();
  const actionRef = useRef<HTMLSpanElement | null>(null);
  const presentation = navigationRowPresentation({ kind: 'entry', depth: 0 });
  const disclosure = useCollapsible({ isCollapsible: { isOpen: expanded, onOpenChange: onToggle } });
  const isSection = level === 'section';
  const collapsedActivity = !expanded && activity?.indicatorState !== 'quiet' ? activity : undefined;
  const chevron = <SpringRotation className={styles.disclosureChevron} angle={disclosure.isOpen ? 90 : 0}>
    <Icon name="chevron-right" size="sm" />
  </SpringRotation>;
  const button = <button
    ref={disclosureRef}
    type="button"
    data-nc-role="row"
    className={`${styles.areaRow} ${rowLayout('content')} ${rowLayout('twoActions')} ${isSection ? styles.sectionDisclosure : ''}`}
    aria-expanded={disclosure.isOpen}
    aria-label={`${disclosure.isOpen ? 'Collapse' : 'Expand'} ${label}`}
    aria-describedby={collapsedActivity === undefined ? undefined : activityId}
    draggable={management.onDragStart !== undefined}
    onDragStart={management.onDragStart}
    onClick={disclosure.toggle}
  >
    {isSection ? <>
      <span className={styles.eyebrow} title={title}>{title}</span>
      {chevron}
    </> : <>
      <span className={rowLayout('leading')}>{chevron}</span>
      <ListText tone={presentation.tone} emphasis="medium" className={styles.areaName} title={title}>{title}</ListText>
    </>}
    {collapsedActivity !== undefined && <span id={activityId} className={`${styles.groupActivity} ${isSection ? '' : rowLayout('outer')}`}>
      <ActivityIndicator state={collapsedActivity.indicatorState} workingKind={collapsedActivity.workingKind}
        spoken={collapsedActivity.workingKind === 'agent'
          ? collapsedActivity.accessibleBit.replace(/^./, first => first.toUpperCase())
          : activityLabelOf(collapsedActivity.indicatorState, collapsedActivity.workingKind)} />
    </span>}
  </button>;
  return <div role="group" aria-label={label} className={styles.areaGroup} data-nc-drop-edge={management.dropEdge}>
    <div className={`${styles.areaRowWrap} ${presentation.className} ${isSection ? '' : rowLayout('revealActions')}`}>
      {isSection ? <h2 className={styles.groupHeading}>{button}</h2> : button}
      <span ref={actionRef} className={`${styles.areaActions} ${rowLayout('inner')}`}>
        <DropdownMenu placement="below" button={{
          label: management.menuLabel, icon: <Icon name="more" size="sm" />,
          isIconOnly: true, variant: 'ghost', size: 'sm', className: styles.areaActionsButton,
        }}>
          <DropdownMenuItem label="Move up" isDisabled={!management.canMoveUp} onClick={() => management.onMove('up')} />
          <DropdownMenuItem label="Move down" isDisabled={!management.canMoveDown} onClick={() => management.onMove('down')} />
          <DropdownMenuItem label="Hide group" onClick={management.onHide} />
          {extraMenuItems !== undefined && <><DropdownMenuDivider />{extraMenuItems({ kind: 'anchor', anchor: { ref: actionRef }, unavailable: 'surface-center' })}</>}
        </DropdownMenu>
      </span>
      {actions}
    </div>
    {disclosure.isOpen && children}
  </div>;
}

/** One list implementation: retain the active row, limit/reveal, navigate, pin and delete. */
export function SidebarTrackGroup({
  emptyState, tracks, activeTrackId, areas, navigation, markCurrent = true, forceExpandPreview = false, onGo, nowMs, onSetPinned, onDelete,
  isUnread, onPrefetch, trackActions, trackRowRef, renderTrackReportPreview, ...group
}: GroupProps & RowProps & {
  emptyState: EmptyStateSchema | null;
  tracks: readonly Track[];
  activeTrackId: string | null;
  /** Cross-Area groups identify the Area on each row; Area groups omit this. */
  areas?: readonly Area[];
  /** Only the canonical Area row owns aria-current; shortcuts still retain the active Track past the limit. */
  markCurrent?: boolean;
  /** Forces 2-line preview expansion (used by the Focus section). */
  forceExpandPreview?: boolean;
  navigation?: ReactNode;
}) {
  const [showAll, setShowAll] = useState(false);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const pendingRevealRef = useRef(false);
  const limited = limitAreaTracks(tracks, AREA_TRACK_LIMIT, activeTrackId);
  const rows = showAll ? tracks : limited.rows;
  const entryPresentation: NavigationEntrySpec = { kind: 'entry', depth: 0 };
  const revealPresentation = navigationRowPresentation(entryPresentation);
  useEffect(() => {
    if (!pendingRevealRef.current) return;
    pendingRevealRef.current = false;
    revealSidebarRow(toggleRef.current);
  }, [showAll]);

  const activity = group.expanded ? undefined : groupTrackIndicator(tracks, isUnread);

  return <SidebarGroup {...group} activity={activity}>
    {navigation}
    {tracks.length === 0 && emptyState !== null && <div className={styles.emptyArea}><EmptyState {...emptyState} variant="compact" /></div>}
    {tracks.length > 0 && <div className={styles.trackList}>
      {rows.map(track => <RailRow key={track.id} track={track} unread={isUnread(track)}
        active={markCurrent && track.id === activeTrackId} forceExpandPreview={forceExpandPreview} nowMs={nowMs}
        areaName={areas === undefined ? undefined : areaOf(track.areaId, areas)?.name}
        onGo={onGo} onPrefetch={onPrefetch} onSetPinned={onSetPinned} onDelete={onDelete}
        trackActions={trackActions} trackRowRef={trackRowRef} renderTrackReportPreview={renderTrackReportPreview} />)}
      {limited.hiddenCount > 0 && <button
        ref={toggleRef}
        type="button"
        data-nc-role="row"
        className={`${ownStyles.showMore} ${revealPresentation.className}`}
        aria-label={showAll ? `Show less in ${group.title}` : `Show ${limited.hiddenCount} more in ${group.title}`}
        onClick={() => { pendingRevealRef.current = showAll; setShowAll(!showAll); }}
      ><ListText tone={revealPresentation.tone} className={ownStyles.showMoreLabel}>{showAll ? 'Show less' : `Show ${limited.hiddenCount} more`}</ListText></button>}
    </div>}
  </SidebarGroup>;
}

/** Bind row-local menu, preview and ref callbacks only when this row changes. */
const RailRow = memo(function RailRow({ track, active, unread, forceExpandPreview, areaName, nowMs, onGo, onPrefetch,
  onSetPinned, onDelete, trackActions, trackRowRef, renderTrackReportPreview,
}: Omit<RowProps, 'isUnread'> & { track: Track; active: boolean; unread: boolean; forceExpandPreview: boolean; areaName?: string }) {
  return <TrackRow variant="rail" track={track} active={active} unread={unread} areaName={areaName}
    presentation={{ kind: 'entry', depth: 0 }} forceExpandPreview={forceExpandPreview} nowMs={nowMs} onPrefetch={onPrefetch}
    onOpen={trackId => onGo({ name: 'track', trackId })} onSetPinned={onSetPinned} onDelete={onDelete}
    actions={trackActions?.(track)}
    rowRef={trackRowRef === undefined ? undefined : element => trackRowRef(track.id, element)}
    renderReportPreview={renderTrackReportPreview === undefined ? undefined : open => renderTrackReportPreview(track.id, open)} />;
});
