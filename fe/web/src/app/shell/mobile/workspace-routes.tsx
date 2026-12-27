import { useEffect, useRef } from 'react';
import { DELETE_FAILURES, DELETE_TEXT, writeFailureText } from '../../../../../core/domain/failure-class.ts';
import { MARK_UNREAD_TEXT, READ_RECEIPT_FAILURES } from '../../../../../core/domain/read-receipts.ts';
import { TRACK_PATCH_FAILURES, TRACK_PATCH_TEXT, trackDisplayTitle, type Track } from '../../../../../core/domain/track.ts';
import { DELETE_TRACK_COPY } from '../../../features/track/delete-copy.ts';
import { DeleteConfirmDialog, OperationFeedback, useDeleteConfirm, useOperationFeedback } from '../../../ui/operation-feedback/public.tsx';
import { useCompactViewport } from '../../../ui/viewport/public.ts';
import { useAppHistory, useHistoryEntryIndex, useHistoryReturnFocus, useMobileHistoryView } from '../../router/app-history.tsx';
import { useMobileBack } from '../../router/mobile-back.ts';
import { routeParamFromPath, useGo } from '../../router/navigation.ts';
import type { ShellController } from '../use-shell-controller.ts';
import { AreaLevelTwo } from './area-level-two.tsx';
import styles from './navigation.module.css';
import { WorkspaceLevelOne } from './workspace-level-one.tsx';

export type WorkspaceRoutes = Readonly<{
  controller: ShellController;
  onOpenSettings: () => void;
  onSearchConversations?: () => void;
  onSignOut?: () => void;
  onSetupAccount?: () => void;
  userLabel?: string;
  nowMs?: number;
}>;
export function MobileWorkspaceRoute({ routes, areaId }: { routes: WorkspaceRoutes | null; areaId?: string }) {
  const compact = useCompactViewport();
  const historyIndex = useHistoryEntryIndex();
  const go = useGo();
  useEffect(() => {
    if (!compact) go({ name: 'today' }, { replace: true });
  }, [compact, go]);
  if (!compact || routes === null) return null;
  return <WorkspacePage key={`${areaId ?? 'workspace'}:${historyIndex}`} historyIndex={historyIndex} {...routes} areaId={areaId} />;
}

function WorkspacePage({ controller, areaId, historyIndex, onOpenSettings, onSearchConversations, onSignOut, onSetupAccount, userLabel, nowMs }: WorkspaceRoutes & {
  areaId?: string;
  historyIndex: number;
}) {
  const { go, areas, workspace, readError, readLoading, retryRead, isUnread } = controller;
  const back = useMobileBack({ name: 'today' }, 'Focus', areas);
  const { initialView, rememberView, scrollRef } = useMobileHistoryView<boolean>(historyIndex, !readLoading);
  const { rememberReturnFocus } = useHistoryReturnFocus(!readLoading);
  const { previousEntry } = useAppHistory();
  const feedback = useOperationFeedback();
  const focusAfterDelete = useRef(false);
  const trackConfirm = useDeleteConfirm(controller.deleteTrack, writeFailureText(DELETE_FAILURES, DELETE_TEXT), () => {
    focusAfterDelete.current = true;
  });
  // Wait for the dialog to release the inert page. Cancel keeps its normal focus return.
  useEffect(() => {
    if (trackConfirm.open || !focusAfterDelete.current) return;
    focusAfterDelete.current = false;
    scrollRef.current?.focus({ preventScroll: true });
  }, [scrollRef, trackConfirm.open]);

  const deletingTrack = areaId === undefined || trackConfirm.target === null ? undefined
    : workspace.tracksByArea.get(areaId)?.find(track => track.id === trackConfirm.target);
  const closingTracks = useRef(new Set<string>());
  const closeTrack = async (id: string, source: HTMLElement | null) => {
    if (closingTracks.current.has(id)) return;
    closingTracks.current.add(id);
    try {
      const closed = await feedback.run(controller.closeTrack(id), writeFailureText(TRACK_PATCH_FAILURES, TRACK_PATCH_TEXT.close));
      // Closing moves the row to another section. Keep keyboard focus in the list unless the user moved on.
      if (closed && (document.activeElement === document.body || source?.contains(document.activeElement))) {
        scrollRef.current?.focus({ preventScroll: true });
      }
    } finally {
      closingTracks.current.delete(id);
    }
  };
  const trackActions = (track: Track) => ({
    areaPinned: controller.preferences.areaTrackPinned(track.areaId, track.id),
    onSetPinned: (id: string, next: boolean) => {
      void feedback.run(controller.setTrackPinned(id, next), writeFailureText(TRACK_PATCH_FAILURES, TRACK_PATCH_TEXT.pin));
    },
    onSetAreaPinned: (id: string, next: boolean) => controller.preferences.setAreaTrackPinned(track.areaId, id, next),
    onSetUnread: !controller.trackReadReady ? undefined : (id: string, unread: boolean) => {
      if (!unread) return controller.markTrackRead(track);
      void feedback.run(controller.markTrackUnread(id), writeFailureText(READ_RECEIPT_FAILURES, MARK_UNREAD_TEXT));
    },
    onClose: (source: HTMLElement | null) => { void closeTrack(track.id, source); },
    onDelete: trackConfirm.request,
  });
  const props = {
    currentTrackId: routeParamFromPath(previousEntry?.pathname ?? '', '/track/'),
    ...back, scrollRef, initialClosedExpanded: initialView, onClosedExpandedChange: rememberView, areas, tracksByArea: workspace.tracksByArea, readError, readLoading,
    onRetryRead: retryRead, isUnread, nowMs,
    onOpenTrack: (trackId: string) => go({ name: 'track', trackId }),
  };
  return <>
    {areaId === undefined
      ? <WorkspaceLevelOne {...props} accountLabel={userLabel} onOpenSettings={onOpenSettings} onSearchConversations={onSearchConversations}
          onSignOut={onSignOut} onSetupAccount={onSetupAccount}
          onSelectArea={(id) => {
            rememberReturnFocus(`workspace-area:${id}`);
            go({ name: 'area', areaId: id });
          }}
          onCreateArea={controller.requestCreateArea}
          onOpenToday={() => go({ name: 'today', view: 'today' })}
          onOpenMemory={() => go({ name: 'memory' })} />
      : <AreaLevelTwo {...props} areaId={areaId}
          onEditArea={controller.requestEditArea} trackActions={trackActions}
          onNewTrack={controller.openNewTrack}
          onOpenAreaMemory={(id) => go({ name: 'area-memory', areaId: id })} />}
    <OperationFeedback feedback={feedback} />
    <DeleteConfirmDialog confirm={trackConfirm} copy={DELETE_TRACK_COPY} blocked={deletingTrack === undefined}
      body={deletingTrack === undefined ? 'This track is no longer in this area.' : <>
        <strong className={styles.deleteTrackTitle}>{trackDisplayTitle(deletingTrack.title)}</strong>
        {DELETE_TRACK_COPY.description}
      </>} />
  </>;
}
